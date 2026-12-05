import type {
  NamespaceMeta,
  NodeAgentInfo,
  NodeResourceMetrics,
} from '../types/k8s.js';
import {
  parseK8sCpuToMilli,
  parseK8sMemoryToBytes,
} from '../utils/metrics.js';
import {
  buildNamespaceLabelKey,
  buildNodeLabelKey,
  DESCRIPTION_ANNOTATION,
  extractKployIdFromLabelKey,
  isDefaultNamespace,
  isProtectedNamespace,
  isSystemNamespace,
  K8S_NODE_SELECTOR_ANNOTATION,
  TSURE_MANAGED_LABEL_KEY,
  TSURE_NODE_SELECTOR_ANNOTATION,
  TSURE_PREFIX,
} from '../utils/validation.js';
import { runKubectl, runKubectlJson } from './kubectl.js';

interface K8sNodeList {
  items: Array<{
    metadata?: {
      name?: string;
      labels?: Record<string, string>;
    };
    spec?: {
      unschedulable?: boolean;
    };
    status?: {
      conditions?: Array<{
        type?: string;
        status?: string;
      }>;
      addresses?: Array<{
        type?: string;
        address?: string;
      }>;
      nodeInfo?: {
        kubeletVersion?: string;
        osImage?: string;
      };
      allocatable?: {
        cpu?: string;
        memory?: string;
      };
      capacity?: {
        cpu?: string;
        memory?: string;
      };
    };
  }>;
}

interface KubeletStatsSummary {
  node?: {
    cpu?: {
      usageNanoCores?: number;
    };
    memory?: {
      workingSetBytes?: number;
      usageBytes?: number;
    };
  };
}

interface K8sNamespaceList {
  items: Array<{
    metadata?: {
      name?: string;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
    };
    status?: {
      phase?: string;
    };
  }>;
}

export async function listNodes(): Promise<NodeAgentInfo[]> {
  const data = await runKubectlJson<K8sNodeList>(['get', 'nodes', '-o', 'json'], {
    timeoutMs: 12_000,
  });

  const nodes: NodeAgentInfo[] = (data.items ?? []).map((item) => {
    const name = item.metadata?.name ?? 'desconocido';
    const labels = item.metadata?.labels ?? {};
    const roles = Object.keys(labels)
      .filter((k) => k.startsWith('node-role.kubernetes.io/'))
      .map((k) => k.slice('node-role.kubernetes.io/'.length))
      .filter(Boolean)
      .sort();

    const isControlPlane =
      roles.includes('control-plane') || roles.includes('master');

    const readyCondition = item.status?.conditions?.find(
      (c) => c.type === 'Ready',
    );
    const ready = readyCondition?.status === 'True';
    const unschedulable = Boolean(item.spec?.unschedulable);
    const baseStatus = ready ? 'Ready' : 'NotReady';
    const status = unschedulable
      ? `${baseStatus},SchedulingDisabled`
      : baseStatus;

    const internalIp =
      item.status?.addresses?.find((a) => a.type === 'InternalIP')?.address ??
      '-';

    const kployUnitIds = Object.entries(labels)
      .filter(([, v]) => v.toLowerCase() !== 'false')
      .map(([k]) => extractKployIdFromLabelKey(k))
      .filter((id): id is string => id !== null)
      .sort();

    const cpuCapacityMilli = parseK8sCpuToMilli(
      item.status?.allocatable?.cpu ?? item.status?.capacity?.cpu,
    );
    const memCapacityBytes = parseK8sMemoryToBytes(
      item.status?.allocatable?.memory ?? item.status?.capacity?.memory,
    );

    return {
      name,
      roles: roles.length > 0 ? roles : ['agent'],
      isControlPlane,
      ready,
      unschedulable,
      status,
      version: item.status?.nodeInfo?.kubeletVersion ?? '-',
      internalIp,
      osImage: item.status?.nodeInfo?.osImage ?? '-',
      labels,
      kployUnitIds,
      cpuCapacityMilli,
      memCapacityBytes,
    };
  });

  nodes.sort((a, b) => a.name.localeCompare(b.name));
  return nodes;
}

/**
 * Fetches live CPU and RAM usage from each Ready node's built-in kubelet
 * `/proxy/stats/summary` endpoint (works in minimal k3s without metrics-server).
 */
export async function enrichNodesWithMetrics(
  nodes: NodeAgentInfo[],
): Promise<NodeAgentInfo[]> {
  return Promise.all(
    nodes.map(async (node): Promise<NodeAgentInfo> => {
      if (!node.ready || !node.cpuCapacityMilli || !node.memCapacityBytes) {
        return node;
      }
      try {
        const summary = await runKubectlJson<KubeletStatsSummary>(
          ['get', '--raw', `/api/v1/nodes/${node.name}/proxy/stats/summary`],
          { timeoutMs: 4_500 },
        );
        const nanoCores = summary.node?.cpu?.usageNanoCores;
        const memBytes =
          summary.node?.memory?.workingSetBytes ??
          summary.node?.memory?.usageBytes;
        if (typeof nanoCores !== 'number' || typeof memBytes !== 'number') {
          return node;
        }
        const cpuUsedMilli = Math.max(0, Math.round(nanoCores / 1_000_000));
        const cpuPercent = Math.min(
          100,
          Math.round((cpuUsedMilli / node.cpuCapacityMilli) * 100),
        );
        const memPercent = Math.min(
          100,
          Math.round((memBytes / node.memCapacityBytes) * 100),
        );
        const metrics: NodeResourceMetrics = {
          cpuUsedMilli,
          cpuCapacityMilli: node.cpuCapacityMilli,
          cpuPercent,
          memUsedBytes: memBytes,
          memCapacityBytes: node.memCapacityBytes,
          memPercent,
        };
        return { ...node, metrics };
      } catch {
        return node;
      }
    }),
  );
}

export function getWorkerAgents(nodes: NodeAgentInfo[]): NodeAgentInfo[] {
  return nodes.filter((n) => !n.isControlPlane);
}

export function getSchedulableNodes(nodes: NodeAgentInfo[]): NodeAgentInfo[] {
  const workers = getWorkerAgents(nodes);
  return workers.length > 0 ? workers : nodes;
}

export async function listNamespacesMeta(): Promise<NamespaceMeta[]> {
  const data = await runKubectlJson<K8sNamespaceList>(
    ['get', 'namespaces', '-o', 'json'],
    { timeoutMs: 12_000 },
  );

  const list: NamespaceMeta[] = (data.items ?? []).map((item) => {
    const name = item.metadata?.name ?? 'desconocido';
    const labels = item.metadata?.labels ?? {};
    const annotations = item.metadata?.annotations ?? {};

    const k8sSel = annotations[K8S_NODE_SELECTOR_ANNOTATION]?.trim() || null;
    const tsureSel = annotations[TSURE_NODE_SELECTOR_ANNOTATION]?.trim() || null;

    let nodeSelector: string | null = null;
    let nodeSelectorSource: NamespaceMeta['nodeSelectorSource'] = null;
    if (k8sSel && tsureSel) {
      nodeSelector = k8sSel;
      nodeSelectorSource = 'k8s+tsure';
    } else if (k8sSel) {
      nodeSelector = k8sSel;
      nodeSelectorSource = 'k8s';
    } else if (tsureSel) {
      nodeSelector = tsureSel;
      nodeSelectorSource = 'tsure';
    }

    const kployIds = Object.entries(labels)
      .filter(([, v]) => v.toLowerCase() !== 'false')
      .map(([k]) => extractKployIdFromLabelKey(k))
      .filter((id): id is string => id !== null)
      .sort();

    const toolLabels = Object.entries(labels)
      .filter(
        ([k, v]) =>
          k.startsWith(TSURE_PREFIX) &&
          k !== TSURE_MANAGED_LABEL_KEY &&
          v.toLowerCase() !== 'false',
      )
      .map(([k]) => k.slice(TSURE_PREFIX.length))
      .filter(Boolean)
      .sort();

    return {
      name,
      phase: item.status?.phase ?? 'Active',
      isSystem: isSystemNamespace(name),
      isDefault: isDefaultNamespace(name),
      isProtected: isProtectedNamespace(name),
      isManaged: labels[TSURE_MANAGED_LABEL_KEY] === 'true',
      description: annotations[DESCRIPTION_ANNOTATION] ?? '',
      nodeSelector,
      nodeSelectorSource,
      labels,
      toolLabels,
      kployIds,
    };
  });

  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

export async function labelNodeForUnit(
  nodeName: string,
  unitId: string,
): Promise<void> {
  const key = buildNodeLabelKey(unitId);
  await runKubectl(['label', 'node', nodeName, `${key}=true`, '--overwrite'], {
    timeoutMs: 12_000,
  });
}

export async function unlabelNodeForUnit(
  nodeName: string,
  unitId: string,
): Promise<void> {
  const key = buildNodeLabelKey(unitId);
  await runKubectl(['label', 'node', nodeName, `${key}-`], {
    timeoutMs: 12_000,
  });
}

/**
 * Applies tsure.io/kploy-<id>=true to a non-protected (k3access managed) namespace
 * so k3access protects it from accidental edit/deletion while the unit exists.
 * Never labels default or system namespaces.
 */
export async function labelNamespaceForUnit(
  namespace: string,
  unitId: string,
): Promise<void> {
  if (isProtectedNamespace(namespace)) return;
  const key = buildNamespaceLabelKey(unitId);
  await runKubectl(
    ['label', 'namespace', namespace, `${key}=true`, '--overwrite'],
    { timeoutMs: 12_000 },
  );
}

export async function unlabelNamespaceForUnit(
  namespace: string,
  unitId: string,
): Promise<void> {
  if (isProtectedNamespace(namespace)) return;
  const key = buildNamespaceLabelKey(unitId);
  await runKubectl(['label', 'namespace', namespace, `${key}-`], {
    timeoutMs: 12_000,
  });
}
