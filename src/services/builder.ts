import { spawn } from 'node:child_process';
import type { ComposeServiceSpec, ZotConfig } from '../types/k8s.js';
import { redactSecrets, sanitizeDeployName } from '../utils/validation.js';
import { buildZotEndpoint } from './zot.js';

export type ContainerRuntime = 'podman' | 'docker';

export interface BuilderExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type BuilderExecutor = (
  binary: ContainerRuntime,
  args: string[],
  options?: {
    stdin?: string;
    timeoutMs?: number;
    redact?: string[];
  },
) => Promise<BuilderExecResult>;

function spawnBuilder(
  binary: ContainerRuntime,
  args: string[],
  options?: {
    stdin?: string;
    timeoutMs?: number;
    redact?: string[];
  },
): Promise<BuilderExecResult> {
  const timeoutMs = options?.timeoutMs ?? 300_000;
  const secrets = options?.redact ?? [];

  return new Promise<BuilderExecResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      stdio: [options?.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(
        new Error(
          redactSecrets(
            `Tiempo agotado (${Math.round(timeoutMs / 1000)}s) ejecutando ${binary} ${args[0] ?? ''}`,
            secrets,
          ),
        ),
      );
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        resolve({ stdout: '', stderr: 'ENOENT', exitCode: 127 });
        return;
      }
      reject(new Error(redactSecrets(err.message, secrets)));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: redactSecrets(stdout, secrets),
        stderr: redactSecrets(stderr, secrets),
        exitCode: code ?? 1,
      });
    });

    if (options?.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // handled by close/error
      });
      child.stdin.write(options.stdin, 'utf8');
      child.stdin.end();
    }
  });
}

let activeBuilderExecutor: BuilderExecutor = (binary, args, options) =>
  spawnBuilder(binary, args, options);

export function setBuilderExecutorForTesting(
  executor: BuilderExecutor | null,
): void {
  activeBuilderExecutor =
    executor ?? ((binary, args, options) => spawnBuilder(binary, args, options));
}

export async function detectContainerRuntime(): Promise<ContainerRuntime | null> {
  // Prefer podman first (native to Containerfile), fallback to docker
  for (const runtime of ['podman', 'docker'] as const) {
    try {
      const res = await activeBuilderExecutor(runtime, ['--version'], {
        timeoutMs: 5_000,
      });
      if (res.exitCode === 0) return runtime;
    } catch {
      // try next
    }
  }
  return null;
}

export function buildZotTargetImageRef(
  unitName: string,
  serviceName: string,
  zotConfig: ZotConfig,
  tag?: string,
): string {
  const { authority } = buildZotEndpoint(zotConfig);
  const cleanUnit = sanitizeDeployName(unitName) || 'app';
  const cleanSvc = sanitizeDeployName(serviceName) || 'svc';
  const finalTag =
    tag ||
    new Date()
      .toISOString()
      .replace(/[-:TZ.]/g, '')
      .slice(0, 12);
  return `${authority}/${cleanUnit}-${cleanSvc}:${finalTag}`;
}

export async function buildAndPushComposeService(params: {
  runtime: ContainerRuntime;
  unitName: string;
  service: ComposeServiceSpec;
  zotConfig: ZotConfig;
  tag?: string;
}): Promise<string> {
  const { runtime, unitName, service, zotConfig, tag } = params;
  const build = service.build;
  if (!build || !build.exists) {
    throw new Error(
      `El servicio "${service.name}" no tiene un ${build?.containerfileName ?? 'Containerfile'} válido en disco.`,
    );
  }

  const { authority } = buildZotEndpoint(zotConfig);
  const targetRef = buildZotTargetImageRef(unitName, service.name, zotConfig, tag);
  const secrets = [
    zotConfig.password ?? '',
    ...Object.values(build.args),
  ].filter((s) => s.length >= 4);

  // 1. Build image from Containerfile
  const buildArgs: string[] = [
    'build',
    '-f',
    build.containerfilePath,
    '-t',
    targetRef,
  ];
  if (build.target) {
    buildArgs.push('--target', build.target);
  }
  for (const [k, v] of Object.entries(build.args)) {
    buildArgs.push('--build-arg', `${k}=${v}`);
  }
  buildArgs.push(build.contextDir);

  const buildRes = await activeBuilderExecutor(runtime, buildArgs, {
    timeoutMs: 300_000,
    redact: secrets,
  });
  if (buildRes.exitCode !== 0) {
    throw new Error(
      `Fallo al construir "${service.name}" (${build.containerfileName}) con ${runtime}: ${
        buildRes.stderr.trim() || buildRes.stdout.trim() || `código ${buildRes.exitCode}`
      }`,
    );
  }

  // 2. Authenticate with Zot if auth is enabled (password via stdin only)
  const insecureTls = !zotConfig.https || Boolean(zotConfig.insecureSkipVerify);
  if (zotConfig.useAuth && zotConfig.username && zotConfig.password) {
    const loginArgs = ['login', '-u', zotConfig.username, '--password-stdin'];
    if (runtime === 'podman' && insecureTls) {
      loginArgs.push('--tls-verify=false');
    }
    loginArgs.push(authority);

    const loginRes = await activeBuilderExecutor(runtime, loginArgs, {
      stdin: `${zotConfig.password}\n`,
      timeoutMs: 20_000,
      redact: secrets,
    });
    if (loginRes.exitCode !== 0) {
      throw new Error(
        `Error autenticando ${runtime} en Zot (${authority}): ${
          loginRes.stderr.trim() || `código ${loginRes.exitCode}`
        }`,
      );
    }
  }

  // 3. Push freshly built image to Zot
  const pushArgs = ['push'];
  if (runtime === 'podman' && insecureTls) {
    pushArgs.push('--tls-verify=false');
  }
  pushArgs.push(targetRef);

  const pushRes = await activeBuilderExecutor(runtime, pushArgs, {
    timeoutMs: 180_000,
    redact: secrets,
  });
  if (pushRes.exitCode !== 0) {
    throw new Error(
      `Error subiendo "${targetRef}" a Zot con ${runtime}: ${
        pushRes.stderr.trim() || pushRes.stdout.trim() || `código ${pushRes.exitCode}`
      }`,
    );
  }

  return targetRef;
}

/**
 * Best-effort removal of a locally built image from podman/docker cache.
 */
export async function removeLocalImage(
  imageRef: string,
): Promise<{ removed: boolean; runtime: ContainerRuntime | null }> {
  const runtime = await detectContainerRuntime();
  if (!runtime) return { removed: false, runtime: null };
  try {
    const res = await activeBuilderExecutor(runtime, ['rmi', '-f', imageRef], {
      timeoutMs: 20_000,
    });
    return { removed: res.exitCode === 0, runtime };
  } catch {
    return { removed: false, runtime };
  }
}
