import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  ComposeBuildSpec,
  ComposeServiceSpec,
  ComposeUnitSpec,
  ConfigFileMountSpec,
  PortMapping,
  VolumeMountSpec,
} from '../types/k8s.js';
import { loadEnvFile, mergeEnvVars } from './envParser.js';
import {
  DEFAULT_RESOURCES,
  DEFAULT_STORAGE_CLASS,
  sanitizeDeployName,
  validatePortNumber,
} from './validation.js';

interface RawComposeFile {
  version?: string;
  services?: Record<string, RawComposeService>;
  volumes?: Record<string, unknown>;
}

interface RawBuildObject {
  context?: string;
  dockerfile?: string;
  args?: string[] | Record<string, string | number | boolean | null>;
  target?: string;
}

interface RawComposeService {
  image?: string;
  build?: string | RawBuildObject;
  init?: boolean;
  shm_size?: string | number;
  mem_limit?: string | number;
  cpus?: string | number;
  deploy?: {
    resources?: {
      limits?: { cpus?: string | number; memory?: string | number };
      reservations?: { cpus?: string | number; memory?: string | number };
    };
  };
  ports?: Array<string | number | RawPortObject>;
  expose?: Array<string | number>;
  environment?: string[] | Record<string, string | number | boolean | null>;
  env_file?: string | Array<string | { path?: string; required?: boolean }>;
  volumes?: Array<string | RawVolumeObject>;
  command?: string | string[];
  entrypoint?: string | string[];
  depends_on?: string[] | Record<string, unknown>;
}

interface RawPortObject {
  target?: number | string;
  published?: number | string;
  protocol?: string;
}

interface RawVolumeObject {
  type?: string;
  source?: string;
  target?: string;
}

export interface ParsedContainerfileMeta {
  exposePorts: number[];
  envVars: Record<string, string>;
  volumes: string[];
}

/**
 * Parses a Containerfile (or Dockerfile) to extract EXPOSE ports, default ENV
 * values and declared VOLUME paths. Handles line continuations (`\`).
 */
export function parseContainerfileContent(
  content: string,
): ParsedContainerfileMeta {
  const exposePorts: number[] = [];
  const seenPorts = new Set<number>();
  const envVars: Record<string, string> = {};
  const volumes: string[] = [];

  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  const logicalLines: string[] = [];
  let buffer = '';

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!buffer && (!trimmed || trimmed.startsWith('#'))) continue;
    if (trimmed.endsWith('\\')) {
      buffer += `${trimmed.slice(0, -1)} `;
    } else {
      buffer += trimmed;
      if (buffer.trim()) logicalLines.push(buffer.trim());
      buffer = '';
    }
  }
  if (buffer.trim()) logicalLines.push(buffer.trim());

  for (const line of logicalLines) {
    const spaceIdx = line.search(/\s/);
    if (spaceIdx <= 0) continue;
    const instruction = line.slice(0, spaceIdx).toUpperCase();
    const rest = line.slice(spaceIdx + 1).trim();

    if (instruction === 'EXPOSE') {
      for (const token of rest.split(/\s+/)) {
        const portNum = Number(token.split('/')[0]);
        if (validatePortNumber(portNum) && !seenPorts.has(portNum)) {
          seenPorts.add(portNum);
          exposePorts.push(portNum);
        }
      }
      continue;
    }

    if (instruction === 'ENV') {
      if (rest.includes('=')) {
        // ENV KEY=VAL KEY2="VAL 2"
        const pairRegex = /([A-Za-z_][A-Za-z0-9_]*)=("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+)/g;
        let match: RegExpExecArray | null;
        while ((match = pairRegex.exec(rest)) !== null) {
          const k = match[1]!;
          let v = match[2] ?? '';
          if (
            (v.startsWith('"') && v.endsWith('"')) ||
            (v.startsWith("'") && v.endsWith("'"))
          ) {
            v = v.slice(1, -1);
          }
          envVars[k] = v;
        }
      } else {
        // Legacy form: ENV KEY value with spaces
        const sep = rest.search(/\s/);
        if (sep > 0) {
          const k = rest.slice(0, sep).trim();
          const v = rest.slice(sep + 1).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
            envVars[k] = v;
          }
        }
      }
      continue;
    }

    if (instruction === 'VOLUME') {
      if (rest.startsWith('[')) {
        try {
          const arr = JSON.parse(rest) as unknown;
          if (Array.isArray(arr)) {
            for (const item of arr) {
              const p = String(item).trim();
              if (p.startsWith('/')) volumes.push(p);
            }
          }
        } catch {
          // ignore invalid JSON array
        }
      } else {
        for (const token of rest.split(/\s+/)) {
          if (token.startsWith('/')) volumes.push(token);
        }
      }
    }
  }

  return { exposePorts, envVars, volumes };
}

function interpolateEnv(
  value: string,
  env: Record<string, string>,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-)([^}]*))?\}/g,
    (_match, varName: string, op?: string, fallback?: string) => {
      const val = env[varName];
      if (op === ':-') {
        return val !== undefined && val !== '' ? val : (fallback ?? '');
      }
      if (op === '-') {
        return val !== undefined ? val : (fallback ?? '');
      }
      return val ?? '';
    },
  );
}

function splitCommand(cmd: string | string[] | undefined): string[] {
  if (!cmd) return [];
  if (Array.isArray(cmd)) {
    return cmd.map((item) => String(item));
  }
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function parsePortEntry(
  entry: string | number | RawPortObject,
  env: Record<string, string>,
): PortMapping | null {
  if (typeof entry === 'number') {
    if (!validatePortNumber(entry)) return null;
    return { containerPort: entry, servicePort: entry, protocol: 'TCP' };
  }

  if (typeof entry === 'object' && entry !== null) {
    const target = Number(entry.target);
    const published =
      entry.published !== undefined ? Number(entry.published) : target;
    const protocol =
      String(entry.protocol ?? 'tcp').toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
    if (!validatePortNumber(target)) return null;
    return {
      containerPort: target,
      servicePort: validatePortNumber(published) ? published : target,
      protocol,
    };
  }

  const interpolated = interpolateEnv(String(entry).trim(), env);
  const [portSpec, protoRaw] = interpolated.split('/');
  const protocol = protoRaw?.toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  const parts = (portSpec ?? '').split(':');

  let servicePortNum: number;
  let containerPortNum: number;

  if (parts.length === 1) {
    containerPortNum = Number(parts[0]);
    servicePortNum = containerPortNum;
  } else if (parts.length === 2) {
    servicePortNum = Number(parts[0]);
    containerPortNum = Number(parts[1]);
  } else if (parts.length >= 3) {
    servicePortNum = Number(parts[1]);
    containerPortNum = Number(parts[2]);
  } else {
    return null;
  }

  if (!validatePortNumber(containerPortNum)) return null;
  if (!validatePortNumber(servicePortNum)) servicePortNum = containerPortNum;

  return {
    containerPort: containerPortNum,
    servicePort: servicePortNum,
    protocol,
  };
}

function parseComposeEnvironment(
  raw: RawComposeService['environment'],
  globalEnv: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw) return result;

  if (Array.isArray(raw)) {
    for (const item of raw) {
      const str = String(item);
      const eq = str.indexOf('=');
      if (eq > 0) {
        const key = str.slice(0, eq).trim();
        const val = interpolateEnv(str.slice(eq + 1), globalEnv);
        if (key) result[key] = val;
      } else if (str.trim() && globalEnv[str.trim()] !== undefined) {
        result[str.trim()] = globalEnv[str.trim()]!;
      }
    }
    return result;
  }

  for (const [key, val] of Object.entries(raw)) {
    if (val === null || val === undefined) {
      if (globalEnv[key] !== undefined) {
        result[key] = globalEnv[key]!;
      }
      continue;
    }
    result[key] = interpolateEnv(String(val), globalEnv);
  }
  return result;
}

function parseBuildSpec(
  rawBuild: RawComposeService['build'],
  baseDir: string,
  globalEnv: Record<string, string>,
  svcWarnings: string[],
): { buildSpec: ComposeBuildSpec; containerfileEnv: Record<string, string> } | null {
  if (!rawBuild) return null;

  let contextRel = '.';
  let explicitFile: string | undefined;
  let target: string | undefined;
  let buildArgs: Record<string, string> = {};

  if (typeof rawBuild === 'string') {
    contextRel = interpolateEnv(rawBuild.trim(), globalEnv) || '.';
  } else if (typeof rawBuild === 'object') {
    contextRel = rawBuild.context
      ? interpolateEnv(String(rawBuild.context).trim(), globalEnv)
      : '.';
    if (rawBuild.dockerfile) {
      explicitFile = interpolateEnv(
        String(rawBuild.dockerfile).trim(),
        globalEnv,
      );
    }
    if (rawBuild.target) {
      target = interpolateEnv(String(rawBuild.target).trim(), globalEnv);
    }
    if (rawBuild.args) {
      buildArgs = parseComposeEnvironment(rawBuild.args, globalEnv);
    }
  } else {
    return null;
  }

  const contextDir = resolve(baseDir, contextRel);
  let containerfilePath: string;
  let containerfileName: string;

  if (explicitFile) {
    containerfilePath = resolve(contextDir, explicitFile);
    containerfileName = basename(containerfilePath);
  } else {
    // Prefer Containerfile first, then Dockerfile
    const cfCandidate = resolve(contextDir, 'Containerfile');
    const dfCandidate = resolve(contextDir, 'Dockerfile');
    if (existsSync(cfCandidate)) {
      containerfilePath = cfCandidate;
      containerfileName = 'Containerfile';
    } else if (existsSync(dfCandidate)) {
      containerfilePath = dfCandidate;
      containerfileName = 'Dockerfile';
    } else {
      containerfilePath = cfCandidate;
      containerfileName = 'Containerfile';
    }
  }

  const exists = existsSync(containerfilePath);
  let detectedExposePorts: number[] = [];
  let detectedVolumes: string[] = [];
  let containerfileEnv: Record<string, string> = {};

  if (exists) {
    try {
      const cfText = readFileSync(containerfilePath, 'utf8');
      const meta = parseContainerfileContent(cfText);
      detectedExposePorts = meta.exposePorts;
      detectedVolumes = meta.volumes;
      containerfileEnv = meta.envVars;
    } catch (err) {
      svcWarnings.push(
        `No se pudo leer ${containerfileName}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    svcWarnings.push(
      `No se encontró "${containerfileName}" en ${contextDir}. Elige una imagen existente o revisa la ruta build.`,
    );
  }

  return {
    buildSpec: {
      contextDir,
      containerfilePath,
      containerfileName,
      exists,
      args: buildArgs,
      target,
      detectedExposePorts,
      detectedVolumes,
    },
    containerfileEnv,
  };
}

/**
 * Normalizes Docker Compose shm_size values (e.g. "2gb", "512m", "256mb", "1Gi", 67108864)
 * into valid Kubernetes resource quantities ("2Gi", "512Mi", "256Mi", "1Gi", "64Mi").
 */
export function normalizeComposeSizeToK8s(
  raw: string | number | undefined,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const mi = Math.max(1, Math.round(raw / (1024 * 1024)));
    return `${mi}Mi`;
  }
  const str = String(raw).trim();
  if (!str) return undefined;
  if (/^[1-9][0-9]*(Ki|Mi|Gi|Ti)$/.test(str)) {
    return str;
  }
  const match = str.match(/^([1-9][0-9]*)\s*(b|k|kb|ki|m|mb|mi|g|gb|gi|t|tb|ti)?$/i);
  if (!match) return undefined;
  const num = Number(match[1]);
  const unit = (match[2] ?? 'b').toLowerCase();
  if (unit === 'b') return `${Math.max(1, Math.round(num / (1024 * 1024)))}Mi`;
  if (unit === 'k' || unit === 'kb' || unit === 'ki') return `${num}Ki`;
  if (unit === 'm' || unit === 'mb' || unit === 'mi') return `${num}Mi`;
  if (unit === 'g' || unit === 'gb' || unit === 'gi') return `${num}Gi`;
  if (unit === 't' || unit === 'tb' || unit === 'ti') return `${num}Ti`;
  return undefined;
}

const MAX_CONFIG_FILE_BYTES = 512 * 1024; // 512 KiB safety limit for Kubernetes ConfigMap

function sanitizeConfigMapKey(raw: string, idx: number): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  return `f${idx}-${cleaned || 'file'}`.slice(0, 63);
}

function parseComposeVolumes(
  rawVolumes: RawComposeService['volumes'],
  baseDir: string,
  hasBuild: boolean,
  warnings: string[],
  serviceName: string,
): { volumes: VolumeMountSpec[]; configFiles: ConfigFileMountSpec[] } {
  const mounts: VolumeMountSpec[] = [];
  const configFiles: ConfigFileMountSpec[] = [];
  if (!rawVolumes) return { volumes: mounts, configFiles };

  let volCounter = 1;
  for (const entry of rawVolumes) {
    let source = '';
    let target = '';
    let readOnly = false;

    if (typeof entry === 'string') {
      const parts = entry.split(':');
      if (parts.length === 1) {
        target = parts[0]!.trim();
        source = `vol-${volCounter}`;
      } else {
        source = parts[0]!.trim();
        target = parts[1]!.trim();
        if (parts[2]?.toLowerCase().includes('ro')) {
          readOnly = true;
        }
      }
    } else if (entry && typeof entry === 'object') {
      source = String(entry.source ?? `vol-${volCounter}`).trim();
      target = String(entry.target ?? '').trim();
    }

    if (!target.startsWith('/')) {
      warnings.push(
        `Servicio "${serviceName}": volumen "${String(entry)}" omitido (ruta destino inválida).`,
      );
      continue;
    }

    const isHostBind =
      source.startsWith('./') ||
      source.startsWith('../') ||
      source.startsWith('/') ||
      source === '.';

    if (isHostBind) {
      const resolvedSource = resolve(baseDir, source);
      if (existsSync(resolvedSource)) {
        try {
          const st = statSync(resolvedSource);
          if (st.isFile()) {
            if (st.size > MAX_CONFIG_FILE_BYTES) {
              warnings.push(
                `Servicio "${serviceName}": archivo "${source}" supera 512 KiB (límite de ConfigMap); omitido.`,
              );
              continue;
            }
            const content = readFileSync(resolvedSource, 'utf8');
            const fileName = basename(resolvedSource);
            configFiles.push({
              key: sanitizeConfigMapKey(fileName, configFiles.length),
              fileName,
              sourcePath: resolvedSource,
              mountPath: target,
              content,
              readOnly,
            });
            continue;
          }
          if (st.isDirectory() && hasBuild) {
            warnings.push(
              `Servicio "${serviceName}": bind mount de carpeta local "${source}:${target}" omitido para no tapar el código construido por Containerfile.`,
            );
            continue;
          }
        } catch {
          // fall through to standard warning
        }
      } else if (hasBuild) {
        warnings.push(
          `Servicio "${serviceName}": bind mount local "${source}:${target}" omitido (usa Containerfile para empaquetar código o volumen nombrado para datos).`,
        );
        continue;
      }

      warnings.push(
        `Servicio "${serviceName}": bind mount local "${source}:${target}" convertido a PVC local-path (1Gi).`,
      );
      source = `data-${volCounter}`;
    } else if (
      hasBuild &&
      (target === '/node_modules' || target.endsWith('/node_modules'))
    ) {
      warnings.push(
        `Servicio "${serviceName}": volumen "${source}:${target}" omitido para no tapar los node_modules construidos en el Containerfile.`,
      );
      continue;
    }

    const volName = sanitizeDeployName(source) || `vol-${volCounter}`;
    mounts.push({
      name: volName,
      mountPath: target,
      size: '1Gi',
      storageClass: DEFAULT_STORAGE_CLASS,
    });
    volCounter += 1;
  }

  return { volumes: mounts, configFiles };
}

export function parseComposeContent(
  yamlContent: string,
  sourceFilePath: string,
  extraGlobalEnv: Record<string, string> = {},
  options?: { zotAvailable?: boolean },
): ComposeUnitSpec {
  const parsed = parseYaml(yamlContent) as RawComposeFile | null;
  if (!parsed || typeof parsed !== 'object' || !parsed.services) {
    throw new Error(
      'El archivo Compose no contiene una sección "services:" válida.',
    );
  }

  const baseDir = dirname(resolve(sourceFilePath));
  const warnings: string[] = [];
  const globalEnvSources: string[] = [];
  let globalEnvVars: Record<string, string> = { ...extraGlobalEnv };

  // Auto-detect sibling .env file next to docker-compose.yml / compose.yaml
  const siblingEnvPath = resolve(baseDir, '.env');
  if (existsSync(siblingEnvPath)) {
    try {
      const envRes = loadEnvFile(siblingEnvPath);
      globalEnvVars = mergeEnvVars(envRes.vars, globalEnvVars);
      globalEnvSources.push(siblingEnvPath);
      warnings.push(...envRes.warnings.map((w) => `.env: ${w}`));
    } catch (err) {
      warnings.push(
        `No se pudo leer .env junto al compose: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const services: ComposeServiceSpec[] = [];

  for (const [rawSvcName, rawSvc] of Object.entries(parsed.services)) {
    if (!rawSvc || typeof rawSvc !== 'object') continue;
    const svcName = sanitizeDeployName(rawSvcName);
    if (!svcName) {
      warnings.push(`Servicio "${rawSvcName}" omitido por nombre inválido.`);
      continue;
    }

    const svcWarnings: string[] = [];
    const image = rawSvc.image
      ? interpolateEnv(String(rawSvc.image).trim(), globalEnvVars)
      : '';

    const parsedBuild = parseBuildSpec(
      rawSvc.build,
      baseDir,
      globalEnvVars,
      svcWarnings,
    );
    const buildSpec = parsedBuild?.buildSpec;
    // If both build: and image: exist and Zot is unavailable, default to the declared public image
    // so deploys never get blocked when Zot is not configured.
    const zotAvailable = options?.zotAvailable ?? true;
    const useBuild = Boolean(
      buildSpec && buildSpec.exists && (zotAvailable || !image),
    );

    if (!image && !buildSpec) {
      svcWarnings.push(
        `No define "image:" ni "build:". Selecciona una imagen de Zot/Hub antes de desplegar.`,
      );
    }

    // Parse ports + expose (+ fallback to Containerfile EXPOSE if none declared)
    const ports: PortMapping[] = [];
    const seenPorts = new Set<string>();
    const addPort = (pm: PortMapping | null) => {
      if (!pm) return;
      const key = `${pm.containerPort}/${pm.protocol}`;
      if (seenPorts.has(key)) return;
      seenPorts.add(key);
      ports.push(pm);
    };

    for (const p of rawSvc.ports ?? []) {
      addPort(parsePortEntry(p, globalEnvVars));
    }
    for (const p of rawSvc.expose ?? []) {
      addPort(parsePortEntry(p, globalEnvVars));
    }
    if (ports.length === 0 && buildSpec && buildSpec.detectedExposePorts.length > 0) {
      for (const p of buildSpec.detectedExposePorts) {
        addPort({ containerPort: p, servicePort: p, protocol: 'TCP' });
      }
    }

    // Parse env_file(s)
    const envSources: string[] = [];
    let svcEnv: Record<string, string> = {
      ...(parsedBuild?.containerfileEnv ?? {}),
    };
    const rawEnvFiles = rawSvc.env_file
      ? Array.isArray(rawSvc.env_file)
        ? rawSvc.env_file
        : [rawSvc.env_file]
      : [];

    for (const ef of rawEnvFiles) {
      const relPath = typeof ef === 'string' ? ef : (ef.path ?? '');
      if (!relPath) continue;
      const fullPath = resolve(baseDir, relPath);
      if (existsSync(fullPath)) {
        try {
          const loaded = loadEnvFile(fullPath);
          svcEnv = mergeEnvVars(svcEnv, loaded.vars);
          envSources.push(fullPath);
        } catch (err) {
          svcWarnings.push(
            `Error leyendo env_file "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        svcWarnings.push(`env_file "${relPath}" no encontrado en el equipo local.`);
      }
    }

    // Inline environment overrides env_file & Containerfile ENV defaults
    const inlineEnv = parseComposeEnvironment(rawSvc.environment, globalEnvVars);
    svcEnv = mergeEnvVars(svcEnv, inlineEnv);

    // Volumes (named PVC + local file -> ConfigMap subPath + skip dev dir bind on Containerfile)
    const { volumes, configFiles } = parseComposeVolumes(
      rawSvc.volumes,
      baseDir,
      Boolean(buildSpec),
      svcWarnings,
      svcName,
    );

    // Command / entrypoint
    const command = splitCommand(rawSvc.entrypoint);
    const args = splitCommand(rawSvc.command);

    // depends_on
    const dependsOn: string[] = [];
    if (Array.isArray(rawSvc.depends_on)) {
      for (const dep of rawSvc.depends_on) {
        const clean = sanitizeDeployName(String(dep));
        if (clean) dependsOn.push(clean);
      }
    } else if (rawSvc.depends_on && typeof rawSvc.depends_on === 'object') {
      for (const dep of Object.keys(rawSvc.depends_on)) {
        const clean = sanitizeDeployName(dep);
        if (clean) dependsOn.push(clean);
      }
    }

    const shmSize = normalizeComposeSizeToK8s(rawSvc.shm_size);
    const init = Boolean(rawSvc.init);

    // Derive sensible CPU/RAM resources: respect compose limits or scale up if shm_size is set (e.g. Chromium)
    const explicitMemLimit = normalizeComposeSizeToK8s(
      rawSvc.deploy?.resources?.limits?.memory ?? rawSvc.mem_limit,
    );
    const explicitMemReq = normalizeComposeSizeToK8s(
      rawSvc.deploy?.resources?.reservations?.memory,
    );
    const rawCpuLimit = rawSvc.deploy?.resources?.limits?.cpus ?? rawSvc.cpus;
    const explicitCpuLimit =
      rawCpuLimit !== undefined && Number.isFinite(Number(rawCpuLimit))
        ? `${Math.max(50, Math.round(Number(rawCpuLimit) * 1000))}m`
        : undefined;

    const resources = shmSize
      ? {
          cpuRequest: '200m',
          memRequest: explicitMemReq ?? '512Mi',
          cpuLimit: explicitCpuLimit ?? '2000m',
          memLimit: explicitMemLimit ?? '2Gi',
        }
      : {
          ...DEFAULT_RESOURCES,
          ...(explicitMemReq ? { memRequest: explicitMemReq } : {}),
          ...(explicitCpuLimit ? { cpuLimit: explicitCpuLimit } : {}),
          ...(explicitMemLimit ? { memLimit: explicitMemLimit } : {}),
        };

    services.push({
      name: svcName,
      image,
      build: buildSpec,
      useBuild,
      ports,
      envVars: svcEnv,
      envSources,
      volumes,
      configFiles,
      command,
      args,
      dependsOn,
      shmSize,
      init,
      resources,
      warnings: svcWarnings,
    });
  }

  if (services.length === 0) {
    throw new Error('No se detectaron servicios válidos en el archivo Compose.');
  }

  const entrypointCandidate =
    services.find((s) => s.ports.length > 0) ?? services[0]!;
  const entrypointPort =
    entrypointCandidate.ports[0]?.servicePort ??
    entrypointCandidate.ports[0]?.containerPort ??
    80;

  return {
    sourceFile: resolve(sourceFilePath),
    services,
    entrypointService: entrypointCandidate.name,
    entrypointPort,
    dnsMode: 'prefixed',
    globalEnvVars,
    globalEnvSources,
    warnings,
  };
}

export function loadComposeFile(
  filePath: string,
  options?: { zotAvailable?: boolean },
): ComposeUnitSpec {
  const fullPath = resolve(filePath);
  const content = readFileSync(fullPath, 'utf8');
  return parseComposeContent(content, fullPath, {}, options);
}

export function composeHasPersistence(compose: ComposeUnitSpec | null): boolean {
  if (!compose) return false;
  return compose.services.some((s) => s.volumes.length > 0);
}
