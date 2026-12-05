import type {
  NamespaceMeta,
  NodeAgentInfo,
  PreFlightResult,
  PreFlightStep,
} from '../types/k8s.js';
import { getSelectableNamespaces } from '../utils/validation.js';
import { KubectlError, runKubectl, runKubectlJson } from './kubectl.js';
import {
  enrichNodesWithMetrics,
  getWorkerAgents,
  listNamespacesMeta,
  listNodes,
} from './nodes.js';

interface KubectlVersionOutput {
  clientVersion?: {
    gitVersion?: string;
  };
}

export async function runPreFlight(
  onProgress?: (steps: PreFlightStep[]) => void,
): Promise<PreFlightResult> {
  const steps: PreFlightStep[] = [
    { id: 'binary', label: 'Verificar instalación de kubectl', status: 'pending' },
    { id: 'context', label: 'Validar contexto activo de kubeconfig', status: 'pending' },
    {
      id: 'cluster',
      label: 'Comprobar conexión al servidor k3s y agentes Ready',
      status: 'pending',
    },
    {
      id: 'rbac',
      label: 'Validar permisos RBAC (Deployments, Services, Secrets, PVCs, Nodes)',
      status: 'pending',
    },
    {
      id: 'namespaces',
      label: 'Leer namespaces del entorno (k3access + default)',
      status: 'pending',
    },
  ];

  const notify = () => {
    onProgress?.(steps.map((s) => ({ ...s })));
  };

  const setStep = (
    id: string,
    patch: Partial<Omit<PreFlightStep, 'id' | 'label'>>,
  ) => {
    const step = steps.find((s) => s.id === id);
    if (step) {
      Object.assign(step, patch);
    }
    notify();
  };

  let kubectlVersion = '-';
  let context = '-';
  let clusterVersion = '-';
  let nodes: NodeAgentInfo[] = [];
  let agents: NodeAgentInfo[] = [];
  let namespaces: NamespaceMeta[] = [];
  let canManageWorkloads = false;
  let canPatchNodes = false;
  let canPatchNamespaces = false;

  const failResult = (): PreFlightResult => ({
    ok: false,
    steps,
    kubectlVersion,
    context,
    clusterVersion,
    nodes,
    agents,
    namespaces,
    canManageWorkloads,
    canPatchNodes,
    canPatchNamespaces,
  });

  // 1. Verificar binario kubectl
  setStep('binary', { status: 'running' });
  try {
    const ver = await runKubectlJson<KubectlVersionOutput>(
      ['version', '--client', '-o', 'json'],
      { timeoutMs: 8_000 },
    );
    kubectlVersion = ver.clientVersion?.gitVersion ?? 'instalado';
    setStep('binary', {
      status: 'ok',
      detail: `kubectl ${kubectlVersion}`,
    });
  } catch (err) {
    const isMissing = err instanceof KubectlError && err.code === 'NOT_INSTALLED';
    setStep('binary', {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err),
      hint: isMissing
        ? 'Instala kubectl en el equipo local y asegúrate de que esté en el PATH.'
        : 'Verifica que el binario kubectl sea ejecutable.',
    });
    return failResult();
  }

  // 2. Validar contexto activo
  setStep('context', { status: 'running' });
  try {
    const ctxResult = await runKubectl(['config', 'current-context'], {
      timeoutMs: 8_000,
    });
    context = ctxResult.stdout.trim();
    if (!context) {
      throw new Error('No hay ningún contexto activo configurado en kubeconfig.');
    }
    setStep('context', {
      status: 'ok',
      detail: `Contexto activo: ${context}`,
    });
  } catch (err) {
    setStep('context', {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err),
      hint: 'Configura ~/.kube/config (o KUBECONFIG) y selecciona un contexto activo.',
    });
    return failResult();
  }

  // 3. Conectividad con servidor k3s y agentes Ready
  setStep('cluster', { status: 'running' });
  try {
    const baseNodes = await listNodes();
    if (baseNodes.length === 0) {
      throw new Error('El clúster respondió pero no devolvió nodos.');
    }
    nodes = await enrichNodesWithMetrics(baseNodes);
    clusterVersion = nodes[0]?.version ?? '-';
    const workerAgents = getWorkerAgents(nodes);
    agents = workerAgents.length > 0 ? workerAgents : nodes;

    const readyAgents = agents.filter((a) => a.ready && !a.unschedulable);
    const namesSummary = agents
      .map((a) => `${a.name} (${a.status})`)
      .join(', ');

    if (readyAgents.length === 0) {
      setStep('cluster', {
        status: 'error',
        detail: `0/${agents.length} nodos Ready (${clusterVersion}) · ${namesSummary}`,
        hint: 'Verifica que al menos un agente k3s esté en estado Ready y schedulable.',
      });
      return failResult();
    }

    const usingControlPlaneOnly = workerAgents.length === 0;
    setStep('cluster', {
      status:
        !usingControlPlaneOnly && readyAgents.length === agents.length
          ? 'ok'
          : 'warn',
      detail: `${readyAgents.length}/${agents.length} ${
        usingControlPlaneOnly ? 'nodos (control-plane)' : 'agentes'
      } Ready (${clusterVersion}) · ${namesSummary}`,
    });
  } catch (err) {
    setStep('cluster', {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err),
      hint: 'Revisa conectividad con el servidor k3s y credenciales en ~/.kube/config.',
    });
    return failResult();
  }

  // 4. Permisos RBAC
  setStep('rbac', { status: 'running' });
  try {
    const canI = async (verb: string, resource: string): Promise<boolean> => {
      try {
        const res = await runKubectl(['auth', 'can-i', verb, resource], {
          timeoutMs: 8_000,
        });
        return res.stdout.trim().toLowerCase() === 'yes';
      } catch {
        return false;
      }
    };

    const [
      deployCreate,
      deployDelete,
      svcCreate,
      secCreate,
      pvcCreate,
      nodePatch,
      nsList,
      nsPatch,
    ] = await Promise.all([
      canI('create', 'deployments.apps'),
      canI('delete', 'deployments.apps'),
      canI('create', 'services'),
      canI('create', 'secrets'),
      canI('create', 'persistentvolumeclaims'),
      canI('patch', 'nodes'),
      canI('list', 'namespaces'),
      canI('patch', 'namespaces'),
    ]);

    canManageWorkloads =
      deployCreate && deployDelete && svcCreate && secCreate && pvcCreate;
    canPatchNodes = nodePatch;
    canPatchNamespaces = nsPatch;

    const missing: string[] = [];
    if (!deployCreate || !deployDelete) missing.push('deployments');
    if (!svcCreate) missing.push('services');
    if (!secCreate) missing.push('secrets');
    if (!pvcCreate) missing.push('pvcs');
    if (!nodePatch) missing.push('patch nodes');
    if (!nsList) missing.push('list namespaces');

    if (missing.length > 0) {
      setStep('rbac', {
        status: 'error',
        detail: `Faltan permisos RBAC: ${missing.join(', ')}`,
        hint: 'Usa un kubeconfig con permisos administrativos sobre workloads, nodos y namespaces.',
      });
      return failResult();
    }

    setStep('rbac', {
      status: canPatchNamespaces ? 'ok' : 'warn',
      detail: canPatchNamespaces
        ? 'Deployments, Services, Secrets, PVCs, Nodes y Namespaces verificados'
        : 'Permisos base OK (sin patch en namespaces; no se etiquetarán namespaces k3access)',
    });
  } catch (err) {
    setStep('rbac', {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err),
    });
    return failResult();
  }

  // 5. Namespaces del entorno (tsure.io/managed=true + default)
  setStep('namespaces', { status: 'running' });
  try {
    namespaces = await listNamespacesMeta();
    const selectable = getSelectableNamespaces(namespaces);
    const managedCount = selectable.filter((ns) => ns.isManaged).length;
    const hasDefault = selectable.some((ns) => ns.isDefault);

    if (selectable.length === 0) {
      setStep('namespaces', {
        status: 'error',
        detail: 'No se encontró ningún namespace del entorno ni default.',
        hint: 'Crea un namespace con k3access o verifica permisos de lectura.',
      });
      return failResult();
    }

    setStep('namespaces', {
      status: managedCount > 0 ? 'ok' : 'warn',
      detail: `${managedCount} de k3access${hasDefault ? ' + default (excepción)' : ''}: ${selectable.map((n) => n.name).join(', ')}`,
    });
  } catch (err) {
    setStep('namespaces', {
      status: 'error',
      detail: err instanceof Error ? err.message : String(err),
      hint: 'Verifica permisos para listar namespaces en el clúster.',
    });
    return failResult();
  }

  return {
    ok: true,
    steps,
    kubectlVersion,
    context,
    clusterVersion,
    nodes,
    agents,
    namespaces,
    canManageWorkloads,
    canPatchNodes,
    canPatchNamespaces,
  };
}
