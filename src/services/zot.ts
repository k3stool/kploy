import { spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type {
  NodeAgentInfo,
  ProgressUpdate,
  RegistryImageEntry,
  ZotConfig,
  ZotNodeValidation,
} from '../types/k8s.js';
import { redactSecrets } from '../utils/validation.js';
import { listNodes } from './nodes.js';

export const K3S_REGISTRIES_PATH = '/etc/rancher/k3s/registries.yaml';

export function getZotConfigPath(): string {
  const custom = process.env['KPLOY_ZOT_CONFIG_PATH'];
  if (custom) return custom;
  return join(homedir(), '.config', 'kploy', 'zot.json');
}

export function loadZotConfig(): ZotConfig | null {
  const filePath = getZotConfigPath();
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ZotConfig>;
    if (!raw || typeof raw.host !== 'string' || !raw.host.trim()) return null;
    return {
      host: cleanZotHost(raw.host),
      https: Boolean(raw.https),
      port:
        typeof raw.port === 'number' && raw.port >= 1 && raw.port <= 65535
          ? raw.port
          : raw.https
            ? 443
            : 5000,
      useAuth: Boolean(raw.useAuth),
      username: raw.username || undefined,
      password: raw.password || undefined,
      insecureSkipVerify: Boolean(raw.insecureSkipVerify),
      sshUser: raw.sshUser || undefined,
      sshPort:
        typeof raw.sshPort === 'number' && raw.sshPort >= 1 && raw.sshPort <= 65535
          ? raw.sshPort
          : 22,
      sshKeyPath: raw.sshKeyPath || undefined,
      configuredNodes: Array.isArray(raw.configuredNodes)
        ? raw.configuredNodes.filter((n): n is string => typeof n === 'string')
        : undefined,
      configuredAuthority:
        typeof raw.configuredAuthority === 'string'
          ? raw.configuredAuthority
          : undefined,
    };
  } catch {
    return null;
  }
}

export function saveZotConfig(config: ZotConfig): void {
  const filePath = getZotConfigPath();
  mkdirSync(dirname(filePath), { recursive: true });
  const sanitized: ZotConfig = {
    host: cleanZotHost(config.host),
    https: Boolean(config.https),
    port: config.port,
    useAuth: Boolean(config.useAuth),
    username: config.useAuth ? config.username?.trim() || undefined : undefined,
    password: config.useAuth ? config.password || undefined : undefined,
    insecureSkipVerify: config.https ? Boolean(config.insecureSkipVerify) : false,
    sshUser: config.sshUser?.trim() || undefined,
    sshPort: config.sshPort || 22,
    sshKeyPath: config.sshKeyPath?.trim() || undefined,
    configuredNodes: config.configuredNodes,
    configuredAuthority: config.configuredAuthority,
  };
  writeFileSync(filePath, JSON.stringify(sanitized, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function deleteZotConfig(): void {
  const filePath = getZotConfigPath();
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

export function cleanZotHost(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

export function buildZotEndpoint(cfg: ZotConfig): {
  scheme: 'http' | 'https';
  authority: string;
  baseUrl: string;
} {
  const scheme = cfg.https ? 'https' : 'http';
  const host = cleanZotHost(cfg.host);
  const isDefaultPort =
    (cfg.https && cfg.port === 443) || (!cfg.https && cfg.port === 80);
  const authority = isDefaultPort ? host : `${host}:${cfg.port}`;
  const baseUrl = `${scheme}://${authority}`;
  return { scheme, authority, baseUrl };
}

function buildAuthHeaders(cfg: ZotConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (cfg.useAuth && cfg.username && cfg.password) {
    const encoded = Buffer.from(
      `${cfg.username}:${cfg.password}`,
      'utf8',
    ).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  }
  return headers;
}

async function fetchJsonWithTimeout<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 5_000,
  insecureSkipVerify = false,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const reqFn = isHttps ? httpsRequest : httpRequest;

    const req = reqFn(
      parsed,
      {
        method: 'GET',
        headers,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !insecureSkipVerify } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            reject(
              new Error(`HTTP ${status} ${res.statusMessage ?? ''}`.trim()),
            );
            return;
          }
          try {
            resolve(JSON.parse(body) as T);
          } catch (err) {
            reject(
              new Error(
                `Respuesta JSON inválida: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Tiempo agotado (${timeoutMs}ms)`));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

export async function testZotServer(
  cfg: ZotConfig,
): Promise<{ ok: boolean; repoCount: number; baseUrl: string; error?: string }> {
  const { baseUrl } = buildZotEndpoint(cfg);
  if (!cleanZotHost(cfg.host)) {
    return {
      ok: false,
      repoCount: 0,
      baseUrl,
      error: 'Debes indicar la IP o URL del servidor Zot.',
    };
  }
  try {
    const catalog = await fetchJsonWithTimeout<{ repositories?: string[] }>(
      `${baseUrl}/v2/_catalog`,
      buildAuthHeaders(cfg),
      5_000,
      Boolean(cfg.insecureSkipVerify),
    );
    const repos = Array.isArray(catalog.repositories)
      ? catalog.repositories
      : [];
    return { ok: true, repoCount: repos.length, baseUrl };
  } catch (err) {
    return {
      ok: false,
      repoCount: 0,
      baseUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listZotImages(
  cfg: ZotConfig | null,
): Promise<{ images: RegistryImageEntry[]; error: string | null }> {
  if (!cfg || !cleanZotHost(cfg.host)) {
    return { images: [], error: null };
  }
  const { baseUrl, authority } = buildZotEndpoint(cfg);
  const headers = buildAuthHeaders(cfg);
  const skipTls = Boolean(cfg.insecureSkipVerify);

  try {
    const catalog = await fetchJsonWithTimeout<{ repositories?: string[] }>(
      `${baseUrl}/v2/_catalog`,
      headers,
      3_000,
      skipTls,
    );
    const repos = (catalog.repositories ?? []).slice(0, 100);
    const entries = await Promise.all(
      repos.map(async (repo): Promise<RegistryImageEntry | null> => {
        try {
          const tagResp = await fetchJsonWithTimeout<{ tags?: string[] | null }>(
            `${baseUrl}/v2/${repo}/tags/list`,
            headers,
            4_000,
            skipTls,
          );
          const tags = Array.isArray(tagResp.tags)
            ? [...tagResp.tags].sort((a, b) => b.localeCompare(a))
            : [];
          if (tags.length === 0) return null;
          const selectedTag = tags[0]!;
          return {
            registryName: 'Zot',
            registryHost: authority,
            repository: repo,
            tags,
            selectedTag,
            fullRef: `${authority}/${repo}:${selectedTag}`,
            source: 'local',
          };
        } catch {
          return null;
        }
      }),
    );

    const images = entries
      .filter((e): e is RegistryImageEntry => e !== null)
      .sort((a, b) => a.repository.localeCompare(b.repository));
    return { images, error: null };
  } catch (err) {
    return {
      images: [],
      error: `Zot (${baseUrl}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function detectZotExposedPorts(
  cfg: ZotConfig,
  repository: string,
  tag: string,
): Promise<number[]> {
  try {
    const { baseUrl } = buildZotEndpoint(cfg);
    const skipTls = Boolean(cfg.insecureSkipVerify);
    const headers = {
      ...buildAuthHeaders(cfg),
      Accept: [
        'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.docker.distribution.manifest.v2+json',
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
      ].join(', '),
    };

    const manifest = await fetchJsonWithTimeout<{
      config?: { digest?: string };
      manifests?: Array<{
        digest?: string;
        platform?: { architecture?: string; os?: string };
      }>;
    }>(`${baseUrl}/v2/${repository}/manifests/${tag}`, headers, 4_000, skipTls);

    let configDigest = manifest.config?.digest;
    if (
      !configDigest &&
      Array.isArray(manifest.manifests) &&
      manifest.manifests.length > 0
    ) {
      const linuxManifest =
        manifest.manifests.find(
          (m) =>
            m.platform?.os === 'linux' && m.platform?.architecture === 'amd64',
        ) ?? manifest.manifests[0];
      if (linuxManifest?.digest) {
        const sub = await fetchJsonWithTimeout<{
          config?: { digest?: string };
        }>(
          `${baseUrl}/v2/${repository}/manifests/${linuxManifest.digest}`,
          headers,
          4_000,
          skipTls,
        );
        configDigest = sub.config?.digest;
      }
    }

    if (!configDigest) return [];
    const blob = await fetchJsonWithTimeout<{
      config?: { ExposedPorts?: Record<string, unknown> };
    }>(
      `${baseUrl}/v2/${repository}/blobs/${configDigest}`,
      buildAuthHeaders(cfg),
      4_000,
      skipTls,
    );

    const exposed = blob.config?.ExposedPorts;
    if (!exposed) return [];
    const ports: number[] = [];
    for (const key of Object.keys(exposed)) {
      const num = Number(key.split('/')[0]);
      if (Number.isInteger(num) && num >= 1 && num <= 65535) {
        ports.push(num);
      }
    }
    return ports.sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function sendZotRequest(
  method: 'HEAD' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  timeoutMs = 6_000,
  insecureSkipVerify = false,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const reqFn = isHttps ? httpsRequest : httpRequest;

    const req = reqFn(
      parsed,
      {
        method,
        headers,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !insecureSkipVerify } : {}),
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`Tiempo agotado (${timeoutMs}ms)`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Deletes an image manifest tag from the configured Zot server using OCI Distribution API
 * (HEAD to resolve Docker-Content-Digest -> DELETE /v2/<repo>/manifests/<digest>).
 * Only acts on image references belonging to the configured Zot authority.
 */
export async function deleteZotImageRef(
  cfg: ZotConfig,
  imageRef: string,
): Promise<{ deleted: boolean; detail: string }> {
  const { baseUrl, authority } = buildZotEndpoint(cfg);
  const trimmed = imageRef.trim();
  if (!trimmed.startsWith(`${authority}/`)) {
    return { deleted: false, detail: 'Imagen externa (no pertenece a Zot)' };
  }

  const withoutHost = trimmed.slice(authority.length + 1);
  const lastColon = withoutHost.lastIndexOf(':');
  if (lastColon <= 0) {
    return { deleted: false, detail: 'Referencia sin tag explícito' };
  }
  const repository = withoutHost.slice(0, lastColon);
  const tag = withoutHost.slice(lastColon + 1);
  const skipTls = Boolean(cfg.insecureSkipVerify);
  const acceptHeaders = {
    ...buildAuthHeaders(cfg),
    Accept: [
      'application/vnd.oci.image.manifest.v1+json',
      'application/vnd.docker.distribution.manifest.v2+json',
      'application/vnd.oci.image.index.v1+json',
      'application/vnd.docker.distribution.manifest.list.v2+json',
    ].join(', '),
  };

  try {
    const headRes = await sendZotRequest(
      'HEAD',
      `${baseUrl}/v2/${repository}/manifests/${tag}`,
      acceptHeaders,
      6_000,
      skipTls,
    );
    if (headRes.status === 404) {
      return { deleted: false, detail: 'Ya no existía en Zot (404)' };
    }
    const digestHeader = headRes.headers['docker-content-digest'];
    const digest = Array.isArray(digestHeader) ? digestHeader[0] : digestHeader;
    if (!digest) {
      return { deleted: false, detail: `Zot no devolvió digest (HTTP ${headRes.status})` };
    }

    const delRes = await sendZotRequest(
      'DELETE',
      `${baseUrl}/v2/${repository}/manifests/${digest}`,
      acceptHeaders,
      6_000,
      skipTls,
    );
    if (delRes.status >= 200 && delRes.status < 300) {
      return { deleted: true, detail: `Eliminada de Zot (${repository}:${tag})` };
    }
    return { deleted: false, detail: `Zot respondió HTTP ${delRes.status}` };
  } catch (err) {
    return {
      deleted: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

interface DockerHubSearchResult {
  results?: Array<{
    repo_name?: string;
    short_description?: string;
    star_count?: number;
  }>;
}

export async function searchDockerHub(
  query: string,
  limit = 12,
): Promise<RegistryImageEntry[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const url = `https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(trimmed)}&page_size=${limit}`;
  const data = await fetchJsonWithTimeout<DockerHubSearchResult>(
    url,
    { Accept: 'application/json' },
    6_000,
  );
  return (data.results ?? [])
    .filter((r) => Boolean(r.repo_name))
    .map((r) => {
      const repo = r.repo_name!;
      return {
        registryName: 'Docker Hub',
        registryHost: 'docker.io',
        repository: repo,
        tags: ['latest'],
        selectedTag: 'latest',
        fullRef: `${repo}:latest`,
        source: 'hub' as const,
        description: r.short_description ?? '',
        stars: r.star_count ?? 0,
      };
    });
}

export async function listDockerHubTags(
  repository: string,
  limit = 15,
): Promise<string[]> {
  const normalizedRepo = repository.includes('/')
    ? repository
    : `library/${repository}`;
  const url = `https://hub.docker.com/v2/repositories/${normalizedRepo}/tags?page_size=${limit}&ordering=last_updated`;
  try {
    const data = await fetchJsonWithTimeout<{
      results?: Array<{ name?: string }>;
    }>(url, { Accept: 'application/json' }, 5_000);
    const tags = (data.results ?? [])
      .map((t) => t.name)
      .filter((n): n is string => Boolean(n));
    return tags.length > 0 ? tags : ['latest'];
  } catch {
    return ['latest'];
  }
}

/* ============================================================================
 * Validación y auto-configuración del cliente Zot en k3s (registries.yaml)
 * ========================================================================== */

interface RawK3sRegistriesYaml {
  mirrors?: Record<string, { endpoint?: string[] }>;
  configs?: Record<
    string,
    {
      auth?: { username?: string; password?: string; auth?: string };
      tls?: { insecure_skip_verify?: boolean; ca_file?: string };
    }
  >;
}

/**
 * Checks whether an existing /etc/rancher/k3s/registries.yaml already configures
 * the given Zot server (mirror endpoint + matching auth/TLS if requested).
 */
export function checkRegistriesYamlHasZot(
  yamlContent: string | null | undefined,
  cfg: ZotConfig,
): { configured: boolean; detail: string } {
  const { authority, baseUrl } = buildZotEndpoint(cfg);
  if (!yamlContent || !yamlContent.trim()) {
    return {
      configured: false,
      detail: `sin ${K3S_REGISTRIES_PATH}`,
    };
  }

  let parsed: RawK3sRegistriesYaml | null = null;
  try {
    parsed = parseYaml(yamlContent) as RawK3sRegistriesYaml | null;
  } catch {
    return {
      configured: false,
      detail: 'registries.yaml con sintaxis YAML inválida',
    };
  }

  const mirror = parsed?.mirrors?.[authority];
  const endpoints = Array.isArray(mirror?.endpoint) ? mirror.endpoint : [];
  const normalizedTarget = baseUrl.replace(/\/+$/, '').toLowerCase();
  const hasEndpoint = endpoints.some(
    (e) => String(e).trim().replace(/\/+$/, '').toLowerCase() === normalizedTarget,
  );

  if (!hasEndpoint) {
    return {
      configured: false,
      detail: `falta mirror "${authority}" -> ${baseUrl}`,
    };
  }

  if (cfg.useAuth) {
    const authCfg = parsed?.configs?.[authority]?.auth;
    if (!authCfg?.username && !authCfg?.auth) {
      return {
        configured: false,
        detail: `mirror existe pero faltan credenciales auth para "${authority}"`,
      };
    }
  }

  if (cfg.https && cfg.insecureSkipVerify) {
    const skip = parsed?.configs?.[authority]?.tls?.insecure_skip_verify;
    if (!skip) {
      return {
        configured: false,
        detail: `mirror existe pero falta tls.insecure_skip_verify para "${authority}"`,
      };
    }
  }

  return {
    configured: true,
    detail: `registries.yaml configurado (${authority} -> ${baseUrl})`,
  };
}

/**
 * Safely merges the Zot client configuration into /etc/rancher/k3s/registries.yaml
 * while preserving all existing mirrors and configs for other registries.
 */
export function mergeZotIntoRegistriesYaml(
  existingContent: string | null | undefined,
  cfg: ZotConfig,
): string {
  const { authority, baseUrl } = buildZotEndpoint(cfg);
  let doc: RawK3sRegistriesYaml = {};

  if (existingContent && existingContent.trim()) {
    try {
      const parsed = parseYaml(existingContent) as RawK3sRegistriesYaml | null;
      if (parsed && typeof parsed === 'object') {
        doc = { ...parsed };
      }
    } catch {
      doc = {};
    }
  }

  const mirrors: Record<string, { endpoint?: string[] }> = {
    ...(doc.mirrors ?? {}),
  };
  mirrors[authority] = {
    endpoint: [baseUrl],
  };
  doc.mirrors = mirrors;

  const needConfigBlock =
    (cfg.useAuth && Boolean(cfg.username) && Boolean(cfg.password)) ||
    (cfg.https && Boolean(cfg.insecureSkipVerify));

  if (needConfigBlock) {
    const configs = { ...(doc.configs ?? {}) };
    const existingEntry = { ...(configs[authority] ?? {}) };

    if (cfg.useAuth && cfg.username && cfg.password) {
      existingEntry.auth = {
        username: cfg.username,
        password: cfg.password,
      };
    } else if (!cfg.useAuth) {
      delete existingEntry.auth;
    }

    if (cfg.https && cfg.insecureSkipVerify) {
      existingEntry.tls = {
        ...(existingEntry.tls ?? {}),
        insecure_skip_verify: true,
      };
    } else if (!cfg.https) {
      delete existingEntry.tls;
    }

    configs[authority] = existingEntry;
    doc.configs = configs;
  }

  return stringifyYaml(doc);
}

export interface SshConnectionOptions {
  user: string;
  port: number;
  keyPath?: string;
  sshPassword?: string;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SshExecutor = (
  host: string,
  remoteCmd: string,
  options: SshConnectionOptions & {
    stdin?: string;
    timeoutMs?: number;
    redact?: string[];
  },
) => Promise<SshExecResult>;

export function isReadableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectDefaultSshDefaults(): SshConnectionOptions {
  let user = process.env['USER'] || 'root';
  try {
    user = userInfo().username || user;
  } catch {
    // ignore
  }
  const home = homedir();
  const candidates = [
    join(home, '.ssh', 'id_ed25519'),
    join(home, '.ssh', 'id_rsa'),
  ];
  const keyPath = candidates.find((p) => existsSync(p) && isReadableFile(p)) ?? '';
  return { user, port: 22, keyPath };
}

export function spawnSsh(
  host: string,
  remoteCmd: string,
  options: SshConnectionOptions & {
    stdin?: string;
    timeoutMs?: number;
    redact?: string[];
  },
): Promise<SshExecResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const secrets = [
    ...(options.redact ?? []),
    ...(options.sshPassword ? [options.sshPassword] : []),
  ];

  const args: string[] = [
    '-o',
    'ConnectTimeout=6',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-p',
    String(options.port || 22),
  ];

  const hasPassword = Boolean(options.sshPassword);
  if (!hasPassword) {
    args.push('-o', 'BatchMode=yes');
  } else {
    args.push('-o', 'NumberOfPasswordPrompts=1');
  }

  if (options.keyPath?.trim()) {
    const resolvedKey = options.keyPath.startsWith('~/')
      ? join(homedir(), options.keyPath.slice(2))
      : options.keyPath.trim();
    if (isReadableFile(resolvedKey)) {
      args.push('-i', resolvedKey);
    }
  }

  args.push(`${options.user}@${host}`, remoteCmd);

  // Ephemeral SSH_ASKPASS helper (never writes password to disk; reads from env var)
  let askpassDir: string | null = null;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (hasPassword && options.sshPassword) {
    askpassDir = mkdtempSync(join(tmpdir(), 'kploy-askpass-'));
    chmodSync(askpassDir, 0o700);
    const scriptPath = join(askpassDir, 'askpass.sh');
    writeFileSync(
      scriptPath,
      '#!/bin/sh\nprintf "%s\\n" "$KPLOY_SSH_ASKPASS_VAL"\n',
      { encoding: 'utf8', mode: 0o700 },
    );
    chmodSync(scriptPath, 0o700);
    env['SSH_ASKPASS'] = scriptPath;
    env['SSH_ASKPASS_REQUIRE'] = 'force';
    env['DISPLAY'] = env['DISPLAY'] || ':0';
    env['KPLOY_SSH_ASKPASS_VAL'] = options.sshPassword;
  }

  const cleanupAskpass = () => {
    if (!askpassDir) return;
    try {
      rmSync(askpassDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    askpassDir = null;
  };

  return new Promise<SshExecResult>((resolve, reject) => {
    const child = spawn('ssh', args, {
      shell: false,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAskpass();
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(
        new Error(
          redactSecrets(
            `Tiempo agotado (${timeoutMs}ms) conectando por SSH a ${host}`,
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
      cleanupAskpass();
      if (err.code === 'ENOENT') {
        reject(new Error('No se encontró el binario "ssh" en el PATH.'));
        return;
      }
      reject(new Error(redactSecrets(err.message, secrets)));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAskpass();
      resolve({
        stdout: redactSecrets(stdout, secrets),
        stderr: redactSecrets(stderr, secrets),
        exitCode: code ?? 1,
      });
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // handled by close/error
      });
      child.stdin.write(options.stdin, 'utf8');
      child.stdin.end();
    }
  });
}

let activeSshExecutor: SshExecutor = (host, cmd, opts) =>
  spawnSsh(host, cmd, opts);

export function setSshExecutorForTesting(executor: SshExecutor | null): void {
  activeSshExecutor = executor ?? ((host, cmd, opts) => spawnSsh(host, cmd, opts));
}

function runSsh(
  host: string,
  remoteCmd: string,
  options: SshConnectionOptions & {
    stdin?: string;
    timeoutMs?: number;
    redact?: string[];
  },
): Promise<SshExecResult> {
  return activeSshExecutor(host, remoteCmd, options);
}

/**
 * Validates whether /etc/rancher/k3s/registries.yaml on each k3s node already
 * contains the Zot server configuration.
 */
export async function validateZotInK3sNodes(
  nodes: NodeAgentInfo[],
  cfg: ZotConfig,
  sshOpts: SshConnectionOptions,
  sudoPassword?: string,
): Promise<ZotNodeValidation[]> {
  const results = await Promise.all(
    nodes.map(async (node): Promise<ZotNodeValidation> => {
      if (!node.internalIp || node.internalIp === '-') {
        return {
          nodeName: node.name,
          internalIp: node.internalIp,
          isControlPlane: node.isControlPlane,
          status: 'ssh-error',
          detail: 'Sin IP interna conocida para conectar por SSH',
        };
      }

      try {
        const effectiveSshOpts: SshConnectionOptions = {
          ...sshOpts,
          sshPassword: sshOpts.sshPassword || sudoPassword,
        };
        // First try direct read (works if readable or root), fallback to sudo -S if password provided
        let res = await runSsh(
          node.internalIp,
          `if [ -r ${K3S_REGISTRIES_PATH} ]; then cat ${K3S_REGISTRIES_PATH}; elif [ -e ${K3S_REGISTRIES_PATH} ]; then echo "__NEED_SUDO__"; else echo "__MISSING__"; fi`,
          { ...effectiveSshOpts, timeoutMs: 10_000 },
        );

        if (res.exitCode !== 0) {
          const msg = res.stderr.trim() || `SSH exit ${res.exitCode}`;
          return {
            nodeName: node.name,
            internalIp: node.internalIp,
            isControlPlane: node.isControlPlane,
            status: 'ssh-error',
            detail: msg.slice(0, 80),
          };
        }

        let content = res.stdout;
        if (content.trim() === '__NEED_SUDO__') {
          if (sudoPassword) {
            res = await runSsh(
              node.internalIp,
              `sudo -S -p '' cat ${K3S_REGISTRIES_PATH}`,
              {
                ...effectiveSshOpts,
                stdin: `${sudoPassword}\n`,
                redact: [sudoPassword],
                timeoutMs: 10_000,
              },
            );
            if (res.exitCode !== 0) {
              return {
                nodeName: node.name,
                internalIp: node.internalIp,
                isControlPlane: node.isControlPlane,
                status: 'ssh-error',
                detail: 'requiere contraseña sudo para leer registries.yaml',
              };
            }
            content = res.stdout;
          } else {
            // Try passwordless sudo -n
            res = await runSsh(
              node.internalIp,
              `sudo -n cat ${K3S_REGISTRIES_PATH}`,
              { ...sshOpts, timeoutMs: 10_000 },
            );
            if (res.exitCode !== 0) {
              const { authority } = buildZotEndpoint(cfg);
              const previouslyConfigured =
                cfg.configuredAuthority === authority &&
                Boolean(cfg.configuredNodes?.includes(node.name));
              return {
                nodeName: node.name,
                internalIp: node.internalIp,
                isControlPlane: node.isControlPlane,
                status: previouslyConfigured ? 'configured' : 'missing',
                detail: previouslyConfigured
                  ? `registries.yaml presente (0600) — configurado previamente para ${authority}`
                  : 'registries.yaml protegido (0600) — abre Configurar cliente para validar/aplicar con sudo',
              };
            }
            content = res.stdout;
          }
        } else if (content.trim() === '__MISSING__') {
          content = '';
        }

        const check = checkRegistriesYamlHasZot(content, cfg);
        return {
          nodeName: node.name,
          internalIp: node.internalIp,
          isControlPlane: node.isControlPlane,
          status: check.configured ? 'configured' : 'missing',
          detail: check.detail,
        };
      } catch (err) {
        return {
          nodeName: node.name,
          internalIp: node.internalIp,
          isControlPlane: node.isControlPlane,
          status: 'ssh-error',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  return results;
}

async function waitForNodeReady(
  nodeName: string,
  timeoutMs = 60_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fresh = await listNodes();
      const target = fresh.find((n) => n.name === nodeName);
      if (target?.ready) return true;
    } catch {
      // retry while k3s restarts
    }
    await new Promise((r) => setTimeout(r, 2_500));
  }
  return false;
}

/**
 * Auto-installs / configures the Zot client (/etc/rancher/k3s/registries.yaml)
 * on the selected k3s nodes over SSH, backs up existing config, merges safely,
 * restarts k3s-agent (or k3s on control-plane), and verifies node Ready state.
 */
export async function installZotClientOnK3sNodes(
  selectedNodes: NodeAgentInfo[],
  cfg: ZotConfig,
  sshOpts: SshConnectionOptions,
  sudoPassword: string,
  onProgress?: (upd: ProgressUpdate) => void,
  options?: { skipReadyWait?: boolean },
): Promise<void> {
  if (selectedNodes.length === 0) {
    throw new Error('Selecciona al menos un nodo k3s para configurar.');
  }

  const secretsToRedact = [
    sudoPassword,
    cfg.password ?? '',
  ].filter((s) => s.length >= 3);

  const stepsPerNode = 3;
  const totalSteps = selectedNodes.length * stepsPerNode;
  let currentStep = 0;

  for (const node of selectedNodes) {
    if (!node.internalIp || node.internalIp === '-') {
      throw new Error(`El nodo "${node.name}" no tiene IP interna disponible.`);
    }

    const useSudoPrefix = sudoPassword
      ? "sudo -S -p ''"
      : 'sudo -n';
    const sudoStdin = sudoPassword ? `${sudoPassword}\n` : undefined;
    const effectiveSshOpts: SshConnectionOptions = {
      ...sshOpts,
      sshPassword: sshOpts.sshPassword || sudoPassword || undefined,
    };

    // 1. Read existing registries.yaml
    currentStep += 1;
    onProgress?.({
      step: currentStep,
      total: totalSteps,
      label: `[${node.name}] Leyendo ${K3S_REGISTRIES_PATH} actual...`,
    });

    const readRes = await runSsh(
      node.internalIp,
      `${useSudoPrefix} sh -c 'if [ -f ${K3S_REGISTRIES_PATH} ]; then cat ${K3S_REGISTRIES_PATH}; fi'`,
      {
        ...effectiveSshOpts,
        stdin: sudoStdin,
        redact: secretsToRedact,
        timeoutMs: 15_000,
      },
    );
    if (readRes.exitCode !== 0) {
      throw new Error(
        `[${node.name}] Error SSH/sudo al leer registries.yaml: ${readRes.stderr.trim() || `código ${readRes.exitCode}`}`,
      );
    }

    // 2. Merge Zot config + write with backup & 0600 permissions
    currentStep += 1;
    onProgress?.({
      step: currentStep,
      total: totalSteps,
      label: `[${node.name}] Respaldando y actualizando ${K3S_REGISTRIES_PATH}...`,
    });

    const mergedYaml = mergeZotIntoRegistriesYaml(readRes.stdout, cfg);
    const b64Yaml = Buffer.from(mergedYaml, 'utf8').toString('base64');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const serviceName = node.isControlPlane ? 'k3s' : 'k3s-agent';

    const fileMode = cfg.useAuth ? '600' : '644';
    const writeCmd = [
      `${useSudoPrefix} sh -c '`,
      `mkdir -p /etc/rancher/k3s && `,
      `if [ -f ${K3S_REGISTRIES_PATH} ]; then cp ${K3S_REGISTRIES_PATH} ${K3S_REGISTRIES_PATH}.bak-${stamp}; fi && `,
      `printf "%s" "${b64Yaml}" | base64 -d > ${K3S_REGISTRIES_PATH} && `,
      `chmod ${fileMode} ${K3S_REGISTRIES_PATH} && `,
      `systemctl restart ${serviceName}`,
      `'`,
    ].join('');

    const writeRes = await runSsh(node.internalIp, writeCmd, {
      ...effectiveSshOpts,
      stdin: sudoStdin,
      redact: [...secretsToRedact, b64Yaml],
      timeoutMs: 35_000,
    });

    if (writeRes.exitCode !== 0) {
      throw new Error(
        `[${node.name}] Falló la escritura o reinicio de ${serviceName}: ${writeRes.stderr.trim() || `código ${writeRes.exitCode}`}`,
      );
    }

    // 3. Verify node returns to Ready
    currentStep += 1;
    onProgress?.({
      step: currentStep,
      total: totalSteps,
      label: `[${node.name}] Verificando que el nodo vuelva a Ready tras reiniciar ${serviceName}...`,
    });

    if (!options?.skipReadyWait) {
      const ready = await waitForNodeReady(node.name, 60_000);
      if (!ready) {
        throw new Error(
          `[${node.name}] El servicio ${serviceName} se reinició pero el nodo no volvió a Ready en 60s.`,
        );
      }
    }
  }
}
