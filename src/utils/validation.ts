import { randomBytes } from 'node:crypto';
import type {
  AgentEligibility,
  NamespaceMeta,
  NodeAgentInfo,
  ResourceSpec,
  VisibilityMode,
} from '../types/k8s.js';

export const TSURE_PREFIX = 'tsure.io/';
export const TSURE_MANAGED_LABEL_KEY = 'tsure.io/managed';

/** Marks every k8s resource owned by kploy */
export const KPLOY_MANAGED_LABEL_KEY = 'tsure.io/kploy';
export const KPLOY_UNIT_LABEL_KEY = 'tsure.io/kploy-unit';
export const KPLOY_ID_LABEL_KEY = 'tsure.io/kploy-id';
export const KPLOY_SERVICE_LABEL_KEY = 'tsure.io/kploy-service';
export const KPLOY_KIND_LABEL_KEY = 'tsure.io/kploy-kind';

/** Node & namespace label prefix: tsure.io/kploy-<id>=true */
export const KPLOY_NODE_LABEL_PREFIX = 'tsure.io/kploy-';
export const KPLOY_NS_LABEL_PREFIX = 'tsure.io/kploy-';

/** Reserved label keys under tsure.io/kploy- that are NOT unit IDs */
export const KPLOY_RESERVED_LABEL_KEYS = new Set<string>([
  KPLOY_UNIT_LABEL_KEY,
  KPLOY_ID_LABEL_KEY,
  KPLOY_SERVICE_LABEL_KEY,
  KPLOY_KIND_LABEL_KEY,
]);

/** Annotations used by kploy for metadata, state & audit */
export const KPLOY_ID_ANNOTATION = 'tsure.io/kploy-id';
export const KPLOY_KIND_ANNOTATION = 'tsure.io/kploy-kind';
export const KPLOY_VISIBILITY_ANNOTATION = 'tsure.io/kploy-visibility';
export const KPLOY_PAUSED_ANNOTATION = 'tsure.io/kploy-paused';
export const KPLOY_DESIRED_REPLICAS_ANNOTATION = 'tsure.io/kploy-desired-replicas';
export const KPLOY_ENTRYPOINT_ANNOTATION = 'tsure.io/kploy-entrypoint';
export const KPLOY_DNS_MODE_ANNOTATION = 'tsure.io/kploy-dns-mode';
export const KPLOY_HAS_PERSISTENCE_ANNOTATION = 'tsure.io/kploy-persistence';
export const KPLOY_SERVICE_NAME_ANNOTATION = 'tsure.io/kploy-service';
export const AGENTS_ANNOTATION = 'tsure.io/agents';
export const DESCRIPTION_ANNOTATION = 'tsure.io/description';

/** Read-only namespace affinity annotations managed by k3access */
export const K8S_NODE_SELECTOR_ANNOTATION =
  'scheduler.alpha.kubernetes.io/node-selector';
export const TSURE_NODE_SELECTOR_ANNOTATION = 'tsure.io/node-selector';

export const DEFAULT_STORAGE_CLASS = 'local-path';

export const DEFAULT_RESOURCES: ResourceSpec = {
  cpuRequest: '50m',
  memRequest: '64Mi',
  cpuLimit: '500m',
  memLimit: '256Mi',
};

export const RESOURCE_PRESETS: Array<{ label: string; spec: ResourceSpec }> = [
  {
    label: 'Mínimo (25m/32Mi -> 200m/128Mi)',
    spec: { cpuRequest: '25m', memRequest: '32Mi', cpuLimit: '200m', memLimit: '128Mi' },
  },
  {
    label: 'Estándar (50m/64Mi -> 500m/256Mi)',
    spec: { cpuRequest: '50m', memRequest: '64Mi', cpuLimit: '500m', memLimit: '256Mi' },
  },
  {
    label: 'Medio (100m/128Mi -> 1000m/512Mi)',
    spec: { cpuRequest: '100m', memRequest: '128Mi', cpuLimit: '1000m', memLimit: '512Mi' },
  },
  {
    label: 'Alto (250m/256Mi -> 1500m/1Gi)',
    spec: { cpuRequest: '250m', memRequest: '256Mi', cpuLimit: '1500m', memLimit: '1Gi' },
  },
  {
    label: 'Muy alto (250m/512Mi -> 2000m/2Gi)',
    spec: { cpuRequest: '250m', memRequest: '512Mi', cpuLimit: '2000m', memLimit: '2Gi' },
  },
  {
    label: 'Sin límite (req 100m/128Mi · límite libre)',
    spec: { cpuRequest: '100m', memRequest: '128Mi' },
  },
];

export const SYSTEM_NAMESPACES = new Set<string>([
  'kube-system',
  'kube-public',
  'kube-node-lease',
  'cnpg-system',
]);

export const PROTECTED_NAMESPACES = new Set<string>([
  'default',
  ...SYSTEM_NAMESPACES,
]);

const DNS_1123_REGEX = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const UNIT_ID_REGEX = /^[a-f0-9]{6,8}$/;
const STORAGE_SIZE_REGEX = /^[1-9][0-9]*(Mi|Gi|Ti)$/;
const LABEL_KEY_PREFIX_REGEX =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const LABEL_NAME_REGEX = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
const LABEL_VALUE_REGEX = /^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$/;

/** Max unit name length so "<unit>-<subsvc>-env" stays within 63 chars */
export const MAX_DEPLOY_NAME_LENGTH = 42;

export function isSystemNamespace(name: string): boolean {
  return SYSTEM_NAMESPACES.has(name);
}

export function isDefaultNamespace(name: string): boolean {
  return name === 'default';
}

export function isProtectedNamespace(name: string): boolean {
  return PROTECTED_NAMESPACES.has(name);
}

/**
 * Returns ONLY Active namespaces managed by the k3access environment
 * (`tsure.io/managed=true`) sorted alphabetically, plus `default` at the end
 * as the sole exception. All system and unmanaged namespaces are excluded.
 */
export function getSelectableNamespaces(
  namespaces: NamespaceMeta[],
): NamespaceMeta[] {
  return namespaces
    .filter((ns) => ns.phase === 'Active' && (ns.isManaged || ns.isDefault))
    .sort((a, b) => {
      const rank = (ns: NamespaceMeta) => (ns.isManaged ? 0 : 1);
      const diff = rank(a) - rank(b);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
}

/**
 * Auto-sanitizes user input while typing a deploy name:
 * - lowercases
 * - replaces spaces, underscores and dots with "-"
 * - strips any character outside [a-z0-9-]
 * - collapses consecutive "-" and trims leading "-"
 * Allows a single trailing "-" while the user is actively typing.
 */
export function sanitizeDeployNameLive(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s_.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_DEPLOY_NAME_LENGTH);
}

/**
 * Produces the final valid DNS-1123 deploy name (removes leading/trailing hyphens).
 */
export function sanitizeDeployName(raw: string): string {
  return sanitizeDeployNameLive(raw).replace(/-+$/, '');
}

export function validateDns1123Name(
  name: string,
  fieldLabel = 'nombre',
  maxLength = 63,
): { valid: boolean; error?: string } {
  const trimmed = name.trim();
  if (!trimmed) {
    return { valid: false, error: `El ${fieldLabel} es obligatorio.` };
  }
  if (trimmed.length > maxLength) {
    return {
      valid: false,
      error: `Máximo ${maxLength} caracteres según DNS-1123.`,
    };
  }
  if (!DNS_1123_REGEX.test(trimmed)) {
    return {
      valid: false,
      error:
        'Solo minúsculas (a-z), números (0-9) y guiones (-); debe iniciar y terminar en alfanumérico.',
    };
  }
  return { valid: true };
}

export function validateDeployName(name: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const normalized = sanitizeDeployName(name);
  const check = validateDns1123Name(
    normalized,
    'nombre del deploy',
    MAX_DEPLOY_NAME_LENGTH,
  );
  return { ...check, normalized };
}

export function validateImageRef(image: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = image.trim();
  if (!trimmed) {
    return { valid: false, error: 'La imagen del contenedor es obligatoria.' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, error: 'La referencia de imagen no puede contener espacios.' };
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/.test(trimmed)) {
    return { valid: false, error: 'La imagen contiene caracteres no válidos.' };
  }
  return { valid: true };
}

export function validatePortNumber(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function validateStorageSize(size: string): {
  valid: boolean;
  error?: string;
} {
  const trimmed = size.trim();
  if (!STORAGE_SIZE_REGEX.test(trimmed)) {
    return {
      valid: false,
      error: 'Usa formato Kubernetes válido: 512Mi, 1Gi, 10Gi, 1Ti.',
    };
  }
  return { valid: true };
}

export function generateDeployId(existingIds: Iterable<string> = []): string {
  const taken = new Set(existingIds);
  for (let i = 0; i < 64; i += 1) {
    const candidate = randomBytes(3).toString('hex');
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return randomBytes(4).toString('hex');
}

export function validateUnitId(id: string): boolean {
  return UNIT_ID_REGEX.test(id);
}

export function buildNodeLabelKey(unitId: string): string {
  return `${KPLOY_NODE_LABEL_PREFIX}${unitId}`;
}

export function buildNamespaceLabelKey(unitId: string): string {
  return `${KPLOY_NS_LABEL_PREFIX}${unitId}`;
}

export function extractKployIdFromLabelKey(key: string): string | null {
  if (!key.startsWith(KPLOY_NODE_LABEL_PREFIX)) return null;
  if (KPLOY_RESERVED_LABEL_KEYS.has(key)) return null;
  const suffix = key.slice(KPLOY_NODE_LABEL_PREFIX.length);
  return validateUnitId(suffix) ? suffix : null;
}

export function buildSubDeploymentName(
  unitName: string,
  serviceName: string,
  isCompose: boolean,
): string {
  if (!isCompose) {
    return sanitizeDeployName(unitName);
  }
  const cleanUnit = sanitizeDeployName(unitName);
  const cleanSvc = sanitizeDeployName(serviceName);
  return `${cleanUnit}-${cleanSvc}`.slice(0, 63).replace(/-+$/, '');
}

export function buildEnvSecretName(deploymentName: string): string {
  const base = sanitizeDeployName(deploymentName);
  return `${base.slice(0, 58)}-env`.replace(/--+/g, '-');
}

export function buildPvcName(
  deploymentName: string,
  volumeName: string,
): string {
  const base = sanitizeDeployName(deploymentName).slice(0, 40);
  const vol = sanitizeDeployName(volumeName).slice(0, 18) || 'data';
  return `${base}-${vol}-pvc`.slice(0, 63).replace(/-+$/, '');
}

export function buildInternalServiceName(
  unitName: string,
  serviceName: string,
  dnsMode: 'prefixed' | 'direct',
): string {
  if (dnsMode === 'direct') {
    return sanitizeDeployName(serviceName) || 'service';
  }
  return buildSubDeploymentName(unitName, serviceName, true);
}

export function formatVisibilityLabel(visibility: VisibilityMode): string {
  switch (visibility) {
    case 'none':
      return 'Ninguno';
    case 'internal':
      return 'Interno';
    case 'exposed':
      return 'Expuesto';
  }
}

export interface NodeSelectorPair {
  key: string;
  value: string;
}

export function parseNodeSelector(raw: string | null | undefined): {
  valid: boolean;
  pairs: NodeSelectorPair[];
  error?: string;
} {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { valid: true, pairs: [] };
  }

  const pairs: NodeSelectorPair[] = [];
  for (const segment of trimmed.split(',').map((s) => s.trim())) {
    if (!segment) {
      return { valid: false, pairs: [], error: 'Selector vacío entre comas.' };
    }
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      return {
        valid: false,
        pairs: [],
        error: `Selector inválido "${segment}". Usa clave=valor.`,
      };
    }
    const key = segment.slice(0, eqIndex).trim();
    const value = segment.slice(eqIndex + 1).trim();

    const slashIdx = key.indexOf('/');
    if (slashIdx >= 0) {
      const prefix = key.slice(0, slashIdx);
      const name = key.slice(slashIdx + 1);
      if (
        !LABEL_KEY_PREFIX_REGEX.test(prefix) ||
        !LABEL_NAME_REGEX.test(name)
      ) {
        return { valid: false, pairs: [], error: `Clave inválida "${key}".` };
      }
    } else if (!LABEL_NAME_REGEX.test(key)) {
      return { valid: false, pairs: [], error: `Clave inválida "${key}".` };
    }

    if (!LABEL_VALUE_REGEX.test(value)) {
      return { valid: false, pairs: [], error: `Valor inválido "${value}".` };
    }
    pairs.push({ key, value });
  }

  return { valid: true, pairs };
}

export function nodeMatchesSelector(
  node: NodeAgentInfo,
  selector: string | null | undefined,
): boolean {
  const parsed = parseNodeSelector(selector);
  if (!parsed.valid || parsed.pairs.length === 0) return true;
  return parsed.pairs.every((pair) => node.labels[pair.key] === pair.value);
}

export function evaluateAgentEligibility(
  agents: NodeAgentInfo[],
  namespace: NamespaceMeta | null,
): AgentEligibility[] {
  const selector = namespace?.nodeSelector ?? null;
  return agents.map((node) => {
    const reasons: string[] = [];
    if (!node.ready) {
      reasons.push('NotReady');
    }
    if (node.unschedulable) {
      reasons.push('SchedulingDisabled');
    }
    if (selector && !nodeMatchesSelector(node, selector)) {
      reasons.push(`incompatible con ${selector}`);
    }
    return {
      node,
      eligible: reasons.length === 0,
      reasons,
    };
  });
}

export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 3) continue;
    result = result.split(secret).join('[REDACTED]');
  }
  return result;
}

export function formatRelativeAge(isoTimestamp?: string): string {
  if (!isoTimestamp) return '-';
  const parsed = Date.parse(isoTimestamp);
  if (Number.isNaN(parsed)) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d`;
}
