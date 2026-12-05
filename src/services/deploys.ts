import type {
  ComposeDnsMode,
  DeployHealth,
  DeployPodInfo,
  DeploySubServiceInfo,
  DeployUnitDraft,
  DeployUnitInfo,
  DeployUnitKind,
  NamespaceMeta,
  NodeAgentInfo,
  OrphanAuditReport,
  PortMapping,
  ProgressUpdate,
  ResourceSpec,
  VisibilityMode,
  ZotConfig,
} from '../types/k8s.js';
import {
  diagnoseDeployFailure,
  type DiagnosticPodSnapshot,
} from '../utils/diagnostics.js';
import {
  AGENTS_ANNOTATION,
  buildEnvSecretName,
  buildNodeLabelKey,
  DESCRIPTION_ANNOTATION,
  formatRelativeAge,
  generateDeployId,
  KPLOY_DESIRED_REPLICAS_ANNOTATION,
  KPLOY_DNS_MODE_ANNOTATION,
  KPLOY_ENTRYPOINT_ANNOTATION,
  KPLOY_HAS_PERSISTENCE_ANNOTATION,
  KPLOY_ID_LABEL_KEY,
  KPLOY_KIND_ANNOTATION,
  KPLOY_KIND_LABEL_KEY,
  KPLOY_MANAGED_LABEL_KEY,
  KPLOY_PAUSED_ANNOTATION,
  KPLOY_SERVICE_LABEL_KEY,
  KPLOY_UNIT_LABEL_KEY,
  KPLOY_VISIBILITY_ANNOTATION,
  sanitizeDeployName,
} from '../utils/validation.js';
import {
  buildAndPushComposeService,
  detectContainerRuntime,
  removeLocalImage,
} from './builder.js';
import { runKubectl, runKubectlJson } from './kubectl.js';
import { buildZotEndpoint, deleteZotImageRef } from './zot.js';
import {
  buildEnvSecretManifest,
  buildServiceManifest,
  buildUnitManifests,
  serializeManifestsToJsonList,
} from './manifests.js';
import {
  labelNamespaceForUnit,
  labelNodeForUnit,
  unlabelNamespaceForUnit,
  unlabelNodeForUnit,
} from './nodes.js';

interface K8sDeploymentItem {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    replicas?: number;
    template?: {
      spec?: {
        containers?: Array<{
          name?: string;
          image?: string;
          ports?: Array<{ containerPort?: number; protocol?: string }>;
          volumeMounts?: Array<{ name?: string; mountPath?: string }>;
        }>;
      };
    };
  };
  status?: {
    replicas?: number;
    readyReplicas?: number;
    availableReplicas?: number;
  };
}

interface K8sServiceItem {
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
  };
  spec?: {
    type?: string;
    clusterIP?: string;
    ports?: Array<{
      port?: number;
      targetPort?: number | string;
      nodePort?: number;
      protocol?: string;
    }>;
  };
}

interface K8sPodItem {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
  };
  spec?: {
    nodeName?: string;
  };
  status?: {
    phase?: string;
    podIP?: string;
    containerStatuses?: Array<{
      ready?: boolean;
      restartCount?: number;
      state?: {
        waiting?: { reason?: string; message?: string };
        terminated?: { reason?: string; exitCode?: number };
      };
      lastState?: {
        terminated?: { reason?: string; exitCode?: number };
      };
    }>;
  };
}

interface K8sSecretItem {
  metadata?: {
    name?: string;
    namespace?: string;
    labels?: Record<string, string>;
  };
  type?: string;
  data?: Record<string, string>;
}

/**
 * Lists ONLY deployment units created and managed by kploy (`tsure.io/kploy=true`),
 * grouped cleanly by `tsure.io/kploy-id` so both single containers and multi-service
 * compose stacks appear as 1 clean unit row in the main Dashboard.
 */
export async function listDeployUnits(
  nodes: NodeAgentInfo[],
): Promise<DeployUnitInfo[]> {
  const selector = `${KPLOY_MANAGED_LABEL_KEY}=true`;
  const [depRes, svcRes, podRes, secRes] = await Promise.all([
    runKubectlJson<{ items?: K8sDeploymentItem[] }>(
      ['get', 'deployments', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<{ items?: K8sServiceItem[] }>(
      ['get', 'services', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<{ items?: K8sPodItem[] }>(
      ['get', 'pods', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
    runKubectlJson<{ items?: K8sSecretItem[] }>(
      ['get', 'secrets', '--all-namespaces', '-l', selector, '-o', 'json'],
      { timeoutMs: 12_000 },
    ),
  ]);

  const deployments = depRes.items ?? [];
  const services = svcRes.items ?? [];
  const pods = podRes.items ?? [];
  const secrets = secRes.items ?? [];

  // Group deployments by unitId
  const groups = new Map<string, K8sDeploymentItem[]>();
  for (const dep of deployments) {
    const labels = dep.metadata?.labels ?? {};
    const unitId = labels[KPLOY_ID_LABEL_KEY];
    if (!unitId) continue;
    const arr = groups.get(unitId) ?? [];
    arr.push(dep);
    groups.set(unitId, arr);
  }

  const nodeIpByName = new Map<string, string>();
  for (const n of nodes) {
    nodeIpByName.set(n.name, n.internalIp);
  }
  const fallbackNodeIp =
    nodes.find((n) => !n.isControlPlane && n.ready && n.internalIp !== '-')
      ?.internalIp ??
    nodes.find((n) => n.internalIp !== '-')?.internalIp ??
    null;

  const units: DeployUnitInfo[] = [];

  for (const [unitId, unitDeps] of groups.entries()) {
    unitDeps.sort((a, b) =>
      (a.metadata?.name ?? '').localeCompare(b.metadata?.name ?? ''),
    );
    const primaryDep = unitDeps[0]!;
    const labels = primaryDep.metadata?.labels ?? {};
    const ann = primaryDep.metadata?.annotations ?? {};

    const unitName =
      labels[KPLOY_UNIT_LABEL_KEY] ?? primaryDep.metadata?.name ?? unitId;
    const namespace = primaryDep.metadata?.namespace ?? 'default';
    const kind: DeployUnitKind =
      labels[KPLOY_KIND_LABEL_KEY] === 'compose' ||
      ann[KPLOY_KIND_ANNOTATION] === 'compose'
        ? 'compose'
        : 'container';
    const entrypointService = ann[KPLOY_ENTRYPOINT_ANNOTATION] || unitName;
    const dnsMode: ComposeDnsMode =
      ann[KPLOY_DNS_MODE_ANNOTATION] === 'direct' ? 'direct' : 'prefixed';
    const description = ann[DESCRIPTION_ANNOTATION] ?? '';
    const hasPersistence = ann[KPLOY_HAS_PERSISTENCE_ANNOTATION] === 'true';

    // Allowed agents from live node labels (source of truth)
    const allowedAgents = nodes
      .filter((n) => n.kployUnitIds.includes(unitId))
      .map((n) => n.name)
      .sort();

    // Unit services
    const unitServices = services.filter(
      (s) =>
        s.metadata?.namespace === namespace &&
        s.metadata?.labels?.[KPLOY_ID_LABEL_KEY] === unitId,
    );
    const mainSvc =
      unitServices.find(
        (s) =>
          s.metadata?.labels?.['tsure.io/kploy-role'] === 'entrypoint' ||
          s.metadata?.name === unitName,
      ) ?? null;

    let serviceType: 'None' | 'ClusterIP' | 'NodePort' = 'None';
    let visibility: VisibilityMode = 'none';
    if (mainSvc) {
      if (mainSvc.spec?.type === 'NodePort') {
        serviceType = 'NodePort';
        visibility = 'exposed';
      } else {
        serviceType = 'ClusterIP';
        visibility = 'internal';
      }
    } else if (
      ann[KPLOY_VISIBILITY_ANNOTATION] === 'internal' ||
      ann[KPLOY_VISIBILITY_ANNOTATION] === 'exposed'
    ) {
      visibility = 'none';
    }

    // Unit pods
    const unitPods = pods.filter(
      (p) =>
        p.metadata?.namespace === namespace &&
        p.metadata?.labels?.[KPLOY_ID_LABEL_KEY] === unitId,
    );

    // Unit env secrets
    const unitEnvSecrets = secrets.filter(
      (s) =>
        s.metadata?.namespace === namespace &&
        s.metadata?.labels?.[KPLOY_ID_LABEL_KEY] === unitId &&
        s.type !== 'kubernetes.io/dockerconfigjson',
    );
    const envSecretNames = unitEnvSecrets
      .map((s) => s.metadata?.name ?? '')
      .filter(Boolean);
    const envKeyCount = unitEnvSecrets.reduce(
      (acc, s) => acc + Object.keys(s.data ?? {}).length,
      0,
    );

    const runningAgentSet = new Set<string>();
    const subServices: DeploySubServiceInfo[] = unitDeps.map((dep) => {
      const depName = dep.metadata?.name ?? '';
      const svcLabel = dep.metadata?.labels?.[KPLOY_SERVICE_LABEL_KEY] ?? depName;
      const container = dep.spec?.template?.spec?.containers?.[0];
      const image = container?.image ?? '-';
      const ports: PortMapping[] = (container?.ports ?? [])
        .filter((p) => typeof p.containerPort === 'number')
        .map((p) => ({
          containerPort: p.containerPort!,
          servicePort: p.containerPort!,
          protocol: p.protocol === 'UDP' ? 'UDP' : 'TCP',
        }));
      const volumes = (container?.volumeMounts ?? [])
        .map((vm) => vm.mountPath ?? '')
        .filter(Boolean);

      const svcPods: DeployPodInfo[] = unitPods
        .filter(
          (p) =>
            p.metadata?.labels?.[KPLOY_SERVICE_LABEL_KEY] === svcLabel,
        )
        .map((p) => {
          const cs = p.status?.containerStatuses?.[0];
          const nodeName = p.spec?.nodeName ?? null;
          if (nodeName) runningAgentSet.add(nodeName);
          const waitingReason = cs?.state?.waiting?.reason;
          const termReason = cs?.state?.terminated?.reason;
          const lastTerm = cs?.lastState?.terminated;
          return {
            name: p.metadata?.name ?? '-',
            serviceName: svcLabel,
            nodeName,
            phase: p.status?.phase ?? 'Unknown',
            ready: Boolean(cs?.ready),
            restarts: cs?.restartCount ?? 0,
            ip: p.status?.podIP ?? '-',
            reason: waitingReason || termReason,
            lastTerminatedReason: lastTerm?.reason,
            lastTerminatedExitCode: lastTerm?.exitCode,
            age: formatRelativeAge(p.metadata?.creationTimestamp),
          };
        });

      const matchedInternalSvc = unitServices.find(
        (s) =>
          s.metadata?.labels?.[KPLOY_SERVICE_LABEL_KEY] === svcLabel &&
          s.metadata?.labels?.['tsure.io/kploy-role'] !== 'entrypoint',
      );
      const internalSvcName =
        matchedInternalSvc?.metadata?.name ??
        (svcLabel === entrypointService ? mainSvc?.metadata?.name : null) ??
        null;
      const firstSvcPort =
        matchedInternalSvc?.spec?.ports?.[0]?.port ?? ports[0]?.servicePort;
      const internalDns =
        internalSvcName && firstSvcPort
          ? `${internalSvcName}:${firstSvcPort}`
          : internalSvcName;

      return {
        serviceName: svcLabel,
        deploymentName: depName,
        image,
        desiredReplicas: dep.spec?.replicas ?? 0,
        readyReplicas: dep.status?.readyReplicas ?? 0,
        availableReplicas: dep.status?.availableReplicas ?? 0,
        ports,
        internalDns,
        volumes,
        isEntrypoint: svcLabel === entrypointService,
        pods: svcPods,
      };
    });

    const totalDesired = subServices.reduce((s, d) => s + d.desiredReplicas, 0);
    const totalReady = subServices.reduce((s, d) => s + d.readyReplicas, 0);
    const paused =
      ann[KPLOY_PAUSED_ANNOTATION] === 'true' || totalDesired === 0;

    let health: DeployHealth;
    if (paused) {
      health = 'Paused';
    } else if (totalReady >= totalDesired && totalDesired > 0) {
      health = 'Healthy';
    } else if (
      subServices.some((s) =>
        s.pods.some((p) => p.phase === 'Pending' || Boolean(p.reason)),
      ) &&
      totalReady === 0
    ) {
      health = 'Pending';
    } else {
      health = 'Degraded';
    }

    const runningAgents = Array.from(runningAgentSet).sort();
    const targetNodeIp =
      (runningAgents[0] ? nodeIpByName.get(runningAgents[0]) : null) ??
      (allowedAgents[0] ? nodeIpByName.get(allowedAgents[0]) : null) ??
      fallbackNodeIp;

    const svcPorts = mainSvc?.spec?.ports ?? [];
    const nodePorts = svcPorts
      .map((p) => p.nodePort)
      .filter((np): np is number => typeof np === 'number');
    const portsSummary =
      svcPorts.length > 0
        ? svcPorts
            .map((p) =>
              p.nodePort ? `${p.port}->${p.nodePort}` : `${p.port ?? '-'}`,
            )
            .join(',')
        : subServices
            .flatMap((s) => s.ports.map((p) => String(p.containerPort)))
            .slice(0, 3)
            .join(',') || '-';

    const internalUrls = mainSvc
      ? svcPorts.map((p) => `http://${mainSvc.metadata?.name}:${p.port}`)
      : [];
    const nodePortUrls =
      mainSvc && targetNodeIp
        ? svcPorts
            .filter((p) => typeof p.nodePort === 'number')
            .map((p) =>
              svcPorts.length > 1
                ? `${p.port}->http://${targetNodeIp}:${p.nodePort}`
                : `http://${targetNodeIp}:${p.nodePort}`,
            )
        : [];

    const imageSummary =
      kind === 'container'
        ? (subServices[0]?.image ?? '-')
        : `${subServices.length} svcs (${subServices.map((s) => s.serviceName).slice(0, 3).join(', ')}${subServices.length > 3 ? '…' : ''})`;

    const desiredUnitReplicas =
      kind === 'container'
        ? (subServices[0]?.desiredReplicas ?? 0)
        : Math.max(...subServices.map((s) => s.desiredReplicas), 0);

    units.push({
      id: unitId,
      name: unitName,
      namespace,
      kind,
      visibility,
      health,
      paused,
      desiredReplicas: desiredUnitReplicas,
      readyReplicas:
        kind === 'container'
          ? (subServices[0]?.readyReplicas ?? 0)
          : Math.min(...subServices.map((s) => s.readyReplicas)),
      allowedAgents,
      runningAgents,
      serviceName: mainSvc?.metadata?.name ?? null,
      serviceType,
      clusterIp: mainSvc?.spec?.clusterIP ?? null,
      nodePorts,
      portsSummary,
      internalUrls,
      nodePortUrls,
      imageSummary,
      servicesCount: subServices.length,
      hasPersistence:
        hasPersistence || subServices.some((s) => s.volumes.length > 0),
      envSecretNames,
      envKeyCount,
      description,
      entrypointService,
      dnsMode,
      subServices,
      createdAt: formatRelativeAge(primaryDep.metadata?.creationTimestamp),
    });
  }

  units.sort((a, b) => {
    const nsCmp = a.namespace.localeCompare(b.namespace);
    return nsCmp !== 0 ? nsCmp : a.name.localeCompare(b.name);
  });

  return units;
}

export async function createDeployUnit(
  draft: DeployUnitDraft,
  nodes: NodeAgentInfo[],
  zotConfig: ZotConfig | null,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<{ unitId: string; unitName: string }> {
  const unitName = sanitizeDeployName(draft.name);
  const existingIds = nodes.flatMap((n) => n.kployUnitIds);
  const unitId = generateDeployId(existingIds);

  // If Compose has services configured to build from Containerfile -> build & push to Zot first
  let resolvedDraft: DeployUnitDraft = { ...draft, name: unitName };
  const buildServices =
    draft.kind === 'compose' && draft.compose
      ? draft.compose.services.filter((s) => s.useBuild && s.build)
      : [];
  const extraBuildSteps = buildServices.length;
  // Bar 1 covers preparation steps (build + labels + secrets/configmaps + pvcs + services + deployments)
  const prepTotalSteps = 5 + extraBuildSteps;
  const startupLogs: string[] = [];

  const pushLog = (line: string) => {
    const clean = line.trim();
    if (!clean) return;
    if (startupLogs[startupLogs.length - 1] === clean) return;
    startupLogs.push(clean);
    if (startupLogs.length > 40) startupLogs.shift();
  };

  const emitProgress = (
    step: number,
    label: string,
    opts?: {
      detail?: string;
      deployPercent?: number;
      deployLabel?: string;
      diagnostics?: ReturnType<typeof diagnoseDeployFailure>;
    },
  ) => {
    onProgress?.({
      step: Math.min(step, prepTotalSteps),
      total: prepTotalSteps,
      label,
      detail: opts?.detail,
      deployPercent: opts?.deployPercent,
      deployLabel: opts?.deployLabel,
      logs: [...startupLogs],
      diagnostics: opts?.diagnostics,
    });
  };

  if (buildServices.length > 0 && draft.compose) {
    if (!zotConfig) {
      throw new Error(
        'Hay servicios con Containerfile para construir, pero no hay servidor Zot configurado. Configura Zot con (g) primero.',
      );
    }
    const runtime = await detectContainerRuntime();
    if (!runtime) {
      throw new Error(
        'No se encontró "podman" ni "docker" en el PATH local para construir los Containerfile.',
      );
    }

    const updatedServices = [...draft.compose.services];
    let buildIdx = 0;
    for (let i = 0; i < updatedServices.length; i += 1) {
      const svc = updatedServices[i]!;
      if (!svc.useBuild || !svc.build) continue;
      buildIdx += 1;
      pushLog(
        `Construyendo "${svc.name}" (${svc.build.containerfileName}) con ${runtime}...`,
      );
      emitProgress(
        buildIdx,
        `Construyendo "${svc.name}" (${svc.build.containerfileName}) con ${runtime} y subiendo a Zot...`,
        { deployPercent: 0, deployLabel: 'Esperando imagen en Zot...' },
      );
      const pushedRef = await buildAndPushComposeService({
        runtime,
        unitName,
        service: svc,
        zotConfig,
      });
      pushLog(`✓ Imagen subida a Zot: ${pushedRef}`);
      updatedServices[i] = { ...svc, image: pushedRef };
    }

    resolvedDraft = {
      ...resolvedDraft,
      useZotPullAuth: Boolean(zotConfig.useAuth),
      compose: {
        ...draft.compose,
        services: updatedServices,
      },
    };
  }

  // Auto-detect if any container/compose image targets the configured Zot registry
  const zotAuthority = zotConfig ? buildZotEndpoint(zotConfig).authority : null;
  const usesZotImage = Boolean(
    zotAuthority &&
      (resolvedDraft.useZotPullAuth ||
        (resolvedDraft.kind === 'container' &&
          resolvedDraft.container.image.trim().startsWith(`${zotAuthority}/`)) ||
        (resolvedDraft.kind === 'compose' &&
          resolvedDraft.compose?.services.some((s) =>
            s.image.trim().startsWith(`${zotAuthority}/`),
          ))),
  );
  const authZot = usesZotImage && zotConfig?.useAuth ? zotConfig : null;

  const built = buildUnitManifests(resolvedDraft, unitId, authZot);
  const k8sStepOffset = extraBuildSteps;
  const labeledNodes: string[] = [];
  let labeledNamespace = false;
  let appliedSecrets = false;
  let appliedConfigMaps = false;
  let appliedPvcs = false;
  let appliedDeployments = false;
  let appliedServices = false;

  const rollback = async () => {
    if (appliedServices) {
      for (const name of built.serviceNames) {
        await runKubectl(
          ['delete', 'service', name, '-n', built.namespace, '--ignore-not-found'],
          { timeoutMs: 12_000 },
        ).catch(() => {});
      }
    }
    if (appliedDeployments) {
      for (const name of built.deploymentNames) {
        await runKubectl(
          ['delete', 'deployment', name, '-n', built.namespace, '--ignore-not-found'],
          { timeoutMs: 15_000 },
        ).catch(() => {});
      }
    }
    if (appliedPvcs) {
      for (const name of built.pvcNames) {
        await runKubectl(
          ['delete', 'pvc', name, '-n', built.namespace, '--ignore-not-found'],
          { timeoutMs: 12_000 },
        ).catch(() => {});
      }
    }
    if (appliedSecrets) {
      for (const name of built.secretNames) {
        await runKubectl(
          ['delete', 'secret', name, '-n', built.namespace, '--ignore-not-found'],
          { timeoutMs: 12_000 },
        ).catch(() => {});
      }
    }
    if (appliedConfigMaps) {
      for (const name of built.configMapNames) {
        await runKubectl(
          ['delete', 'configmap', name, '-n', built.namespace, '--ignore-not-found'],
          { timeoutMs: 12_000 },
        ).catch(() => {});
      }
    }
    for (const nodeName of labeledNodes) {
      await unlabelNodeForUnit(nodeName, unitId).catch(() => {});
    }
    if (labeledNamespace) {
      await unlabelNamespaceForUnit(built.namespace, unitId).catch(() => {});
    }
  };

  try {
    // 1. Etiquetar nodos y namespace
    emitProgress(
      k8sStepOffset + 1,
      `Etiquetando agentes (${draft.selectedAgents.join(', ')}) con tsure.io/kploy-${unitId}`,
      { deployPercent: 0, deployLabel: 'Preparando afinidad de nodos...' },
    );
    for (const nodeName of draft.selectedAgents) {
      await labelNodeForUnit(nodeName, unitId);
      labeledNodes.push(nodeName);
    }
    await labelNamespaceForUnit(built.namespace, unitId);
    labeledNamespace = true;
    pushLog(
      `✓ Afinidad aplicada en ${draft.selectedAgents.join(', ')} (tsure.io/kploy-${unitId})`,
    );

    // 2. Aplicar Secrets (.env / registry) y ConfigMaps (archivos montados) por stdin
    emitProgress(
      k8sStepOffset + 2,
      built.secretDocs.length > 0 || built.configMapDocs.length > 0
        ? `Aplicando ${built.secretDocs.length} Secret(s) y ${built.configMapDocs.length} ConfigMap(s) de archivos`
        : 'Sin secretos .env ni archivos de configuración que aplicar',
      { deployPercent: 5, deployLabel: 'Aplicando configuración...' },
    );
    if (built.secretDocs.length > 0) {
      await runKubectl(['apply', '-f', '-'], {
        stdin: serializeManifestsToJsonList(built.secretDocs),
        redact: built.redactedValues,
        timeoutMs: 15_000,
      });
      appliedSecrets = true;
      pushLog(`✓ ${built.secretDocs.length} Secret(s) aplicados por stdin`);
    }
    if (built.configMapDocs.length > 0) {
      await runKubectl(['apply', '-f', '-'], {
        stdin: serializeManifestsToJsonList(built.configMapDocs),
        timeoutMs: 15_000,
      });
      appliedConfigMaps = true;
      pushLog(`✓ ${built.configMapDocs.length} ConfigMap(s) de archivos creados`);
    }

    // 3. Aplicar PVCs si hay persistencia
    emitProgress(
      k8sStepOffset + 3,
      built.pvcDocs.length > 0
        ? `Creando ${built.pvcDocs.length} volumen(es) persistente(s) local-path`
        : 'Despliegue stateless (sin PVCs)',
      { deployPercent: 10, deployLabel: 'Preparando almacenamiento...' },
    );
    if (built.pvcDocs.length > 0) {
      await runKubectl(['apply', '-f', '-'], {
        stdin: serializeManifestsToJsonList(built.pvcDocs),
        timeoutMs: 15_000,
      });
      appliedPvcs = true;
      pushLog(`✓ ${built.pvcDocs.length} PVC(s) local-path creados`);
    }

    // 4. Aplicar Services
    emitProgress(
      k8sStepOffset + 4,
      built.serviceDocs.length > 0
        ? `Creando ${built.serviceDocs.length} Service(s): ${built.serviceNames.join(', ')}`
        : 'Visibilidad Ninguno (sin Services externos)',
      { deployPercent: 15, deployLabel: 'Creando red y Services...' },
    );
    if (built.serviceDocs.length > 0) {
      await runKubectl(['apply', '-f', '-'], {
        stdin: serializeManifestsToJsonList(built.serviceDocs),
        timeoutMs: 15_000,
      });
      appliedServices = true;
      pushLog(`✓ Service(s) listos: ${built.serviceNames.join(', ')}`);
    }

    // 5. Aplicar Deployments -> Barra 1 llega al 100%, arranca Barra 2 estimando rollout en vivo
    emitProgress(
      k8sStepOffset + 5,
      `Manifiestos aplicados (${built.deploymentDocs.length} Deployment(s) en ${built.namespace})`,
      { deployPercent: 20, deployLabel: 'Programando pods en agentes k3s...' },
    );
    await runKubectl(['apply', '-f', '-'], {
      stdin: serializeManifestsToJsonList(built.deploymentDocs),
      timeoutMs: 20_000,
    });
    appliedDeployments = true;
    pushLog(`✓ Deployment(s) aplicados: ${built.deploymentNames.join(', ')}`);

    // Barra 2: Estimación en vivo del rollout + captura de log de levantamiento
    let currentDeployPercent = 25;
    let currentDeployLabel = 'Esperando programación y arranque de pods...';
    const seenPodStates = new Set<string>();

    const pollPodEstimate = async () => {
      try {
        const podList = await runKubectlJson<{ items?: K8sPodItem[] }>(
          [
            'get',
            'pods',
            '-n',
            built.namespace,
            '-l',
            `${KPLOY_ID_LABEL_KEY}=${unitId}`,
            '-o',
            'json',
          ],
          { timeoutMs: 4_000 },
        );
        const items = podList.items ?? [];
        if (items.length === 0) return;

        let readyCount = 0;
        let runningCount = 0;
        let scheduledCount = 0;
        for (const p of items) {
          const pName = p.metadata?.name ?? 'pod';
          const node = p.spec?.nodeName;
          const cs = p.status?.containerStatuses?.[0];
          const phase = p.status?.phase ?? 'Pending';
          const waitReason = cs?.state?.waiting?.reason;

          if (node) scheduledCount += 1;
          if (phase === 'Running') runningCount += 1;
          if (cs?.ready) readyCount += 1;

          const stateKey = `${pName}:${node ?? ''}:${waitReason ?? phase}:${Boolean(cs?.ready)}`;
          if (!seenPodStates.has(stateKey)) {
            seenPodStates.add(stateKey);
            if (cs?.ready) {
              pushLog(`✓ ${pName} Ready en ${node ?? 'agente'}`);
            } else if (waitReason) {
              pushLog(`• ${pName} @ ${node ?? 'pendiente'}: ${waitReason}`);
            } else if (node) {
              pushLog(`• ${pName} asignado a ${node} (${phase})`);
            }
          }
        }

        const total = Math.max(1, items.length);
        const estimated = Math.min(
          95,
          Math.round(
            25 +
              (scheduledCount / total) * 20 +
              (runningCount / total) * 25 +
              (readyCount / total) * 25,
          ),
        );
        currentDeployPercent = Math.max(currentDeployPercent, estimated);
        currentDeployLabel = `Pods listos: ${readyCount}/${total} · Running: ${runningCount}/${total}`;
        emitProgress(
          prepTotalSteps,
          `Manifiestos aplicados (${built.deploymentDocs.length} Deployment(s) en ${built.namespace})`,
          {
            deployPercent: currentDeployPercent,
            deployLabel: currentDeployLabel,
          },
        );
      } catch {
        // ignore transient polling errors (or mocked kubectl in tests)
      }
    };

    const poller = setInterval(() => {
      void pollPodEstimate();
    }, 1_500);

    try {
      const depCount = built.deploymentNames.length;
      for (let i = 0; i < depCount; i += 1) {
        const depName = built.deploymentNames[i]!;
        await runKubectl(
          [
            'rollout',
            'status',
            `deployment/${depName}`,
            '-n',
            built.namespace,
            '--timeout=90s',
          ],
          {
            timeoutMs: 95_000,
            onStdout: (chunk) => {
              for (const line of chunk.split('\n')) {
                const t = line.trim();
                if (!t) continue;
                pushLog(t);
                currentDeployPercent = Math.min(95, Math.max(currentDeployPercent, 35));
                currentDeployLabel = t;
                emitProgress(
                  prepTotalSteps,
                  `Manifiestos aplicados (${built.deploymentDocs.length} Deployment(s) en ${built.namespace})`,
                  {
                    deployPercent: currentDeployPercent,
                    deployLabel: currentDeployLabel,
                  },
                );
              }
            },
          },
        );
        const doneFraction = Math.round(35 + ((i + 1) / depCount) * 60);
        currentDeployPercent = Math.max(currentDeployPercent, doneFraction);
        pushLog(`✓ Deployment "${depName}" levantado correctamente`);
      }
    } finally {
      clearInterval(poller);
    }

    // Al llegar al 100%, recoger el log real de levantamiento de los contenedores recién creados
    emitProgress(
      prepTotalSteps,
      'Creación de unidad completada',
      {
        deployPercent: 98,
        deployLabel: 'Obteniendo log de levantamiento de los contenedores...',
      },
    );
    try {
      const podList = await runKubectlJson<{ items?: K8sPodItem[] }>(
        [
          'get',
          'pods',
          '-n',
          built.namespace,
          '-l',
          `${KPLOY_ID_LABEL_KEY}=${unitId}`,
          '-o',
          'json',
        ],
        { timeoutMs: 8_000 },
      );
      const seenSvc = new Set<string>();
      for (const p of podList.items ?? []) {
        const pName = p.metadata?.name;
        const svcName =
          p.metadata?.labels?.[KPLOY_SERVICE_LABEL_KEY] ?? pName ?? 'app';
        if (!pName || seenSvc.has(svcName)) continue;
        seenSvc.add(svcName);
        try {
          const logRes = await runKubectl(
            ['logs', pName, '-n', built.namespace, '--tail=6'],
            { timeoutMs: 6_000 },
          );
          const lines = logRes.stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
          if (lines.length > 0) {
            pushLog(`--- logs [${svcName}] (${p.spec?.nodeName ?? 'agente'}) ---`);
            for (const l of lines) {
              pushLog(`[${svcName}] ${l}`);
            }
          }
        } catch {
          // ignore if container hasn't printed logs yet
        }
      }
    } catch {
      // ignore in mocked environments
    }

    emitProgress(prepTotalSteps, 'Creación de unidad completada', {
      deployPercent: 100,
      deployLabel: 'Deploy activo y pods en estado Ready.',
    });

    return { unitId, unitName };
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    pushLog(`✗ Error: ${errMessage}`);

    // Capture live pods, events and failing container logs BEFORE rollback deletes them
    const podSnapshots: DiagnosticPodSnapshot[] = [];
    const failEvents: string[] = [];
    const failLogs: string[] = [];

    if (appliedDeployments) {
      try {
        const podList = await runKubectlJson<{ items?: K8sPodItem[] }>(
          [
            'get',
            'pods',
            '-n',
            built.namespace,
            '-l',
            `${KPLOY_ID_LABEL_KEY}=${unitId}`,
            '-o',
            'json',
          ],
          { timeoutMs: 5_000 },
        );
        for (const p of podList.items ?? []) {
          const cs = p.status?.containerStatuses?.[0];
          const term = cs?.state?.terminated ?? cs?.lastState?.terminated;
          const snap: DiagnosticPodSnapshot = {
            name: p.metadata?.name ?? 'pod',
            serviceName:
              p.metadata?.labels?.[KPLOY_SERVICE_LABEL_KEY] ?? 'app',
            nodeName: p.spec?.nodeName ?? null,
            phase: p.status?.phase ?? 'Unknown',
            ready: Boolean(cs?.ready),
            restarts: cs?.restartCount ?? 0,
            waitingReason: cs?.state?.waiting?.reason,
            waitingMessage: cs?.state?.waiting?.message,
            terminatedReason: term?.reason,
            terminatedExitCode: term?.exitCode,
          };
          podSnapshots.push(snap);
          if (snap.waitingReason) {
            pushLog(
              `⚠ ${snap.name}: ${snap.waitingReason}${snap.waitingMessage ? ` — ${snap.waitingMessage.slice(0, 220)}` : ''}`,
            );
          } else if (snap.terminatedReason) {
            pushLog(
              `⚠ ${snap.name}: ${snap.terminatedReason} (exit ${snap.terminatedExitCode ?? '?'})`,
            );
          }

          // Try to grab last lines from failing container
          if (p.metadata?.name && failLogs.length < 10) {
            try {
              const lRes = await runKubectl(
                ['logs', p.metadata.name, '-n', built.namespace, '--tail=5'],
                { timeoutMs: 4_000 },
              );
              for (const line of lRes.stdout
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)) {
                failLogs.push(line);
                pushLog(`[${snap.serviceName}] ${line}`);
              }
            } catch {
              // ignore if container never started
            }
          }
        }
      } catch {
        // ignore if cluster unreachable or mocked
      }

      try {
        const evRes = await runKubectlJson<{
          items?: Array<{
            involvedObject?: { name?: string };
            type?: string;
            reason?: string;
            message?: string;
          }>;
        }>(
          [
            'get',
            'events',
            '-n',
            built.namespace,
            '--sort-by=.lastTimestamp',
            '-o',
            'json',
          ],
          { timeoutMs: 5_000 },
        );
        for (const ev of (evRes.items ?? []).slice(-12)) {
          const obj = ev.involvedObject?.name ?? '';
          const matchesUnit = built.deploymentNames.some(
            (d) => obj === d || obj.startsWith(`${d}-`),
          );
          if (!matchesUnit) continue;
          const line = `[${ev.type ?? 'Normal'}] ${ev.reason ?? '-'}: ${ev.message ?? ''}`;
          failEvents.push(line);
          if (ev.type === 'Warning') {
            pushLog(`⚠ ${ev.reason}: ${(ev.message ?? '').slice(0, 260)}`);
          }
        }
      } catch {
        // ignore
      }
    }

    const diagnostics = diagnoseDeployFailure({
      errorMessage: errMessage,
      podSnapshots,
      events: failEvents,
      logs: [...startupLogs, ...failLogs],
      hasHealthCheck:
        draft.kind === 'container' && Boolean(draft.container.healthCheckPath),
    });

    emitProgress(
      prepTotalSteps,
      'Error en despliegue — ejecutando rollback automático...',
      {
        detail: errMessage,
        deployPercent: 0,
        deployLabel: 'Rollback en progreso...',
        diagnostics,
      },
    );
    await rollback();
    pushLog('✓ Rollback completado (recursos y labels limpiados)');
    emitProgress(
      prepTotalSteps,
      'Despliegue revertido tras error',
      {
        detail: errMessage,
        deployPercent: 0,
        deployLabel: 'Rollback completado.',
        diagnostics,
      },
    );
    throw err;
  }
}

export async function updateUnitAgentsAndReplicas(
  unit: DeployUnitInfo,
  newAgents: string[],
  newReplicas: number,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  if (newAgents.length === 0) {
    throw new Error('Debes mantener al menos 1 agente asignado.');
  }
  const safeReplicas = unit.hasPersistence ? 1 : Math.max(1, newReplicas);
  const toAdd = newAgents.filter((a) => !unit.allowedAgents.includes(a));
  const toRemove = unit.allowedAgents.filter((a) => !newAgents.includes(a));
  const needsEvacuation = unit.runningAgents.some((a) => toRemove.includes(a));

  const totalSteps = 4;

  // 1. Add labels on new agents FIRST (zero-downtime safety)
  onProgress?.({
    step: 1,
    total: totalSteps,
    label:
      toAdd.length > 0
        ? `Etiquetando nuevos agentes: ${toAdd.join(', ')}`
        : 'Agentes permitidos sin altas nuevas',
  });
  for (const agent of toAdd) {
    await labelNodeForUnit(agent, unit.id);
  }

  // 2. Adjust replicas & annotations on all unit deployments
  onProgress?.({
    step: 2,
    total: totalSteps,
    label: `Ajustando réplicas (${safeReplicas}) y metadatos de unidad`,
  });
  for (const sub of unit.subServices) {
    const depReplicas = sub.volumes.length > 0 ? 1 : safeReplicas;
    await runKubectl(
      [
        'annotate',
        'deployment',
        sub.deploymentName,
        '-n',
        unit.namespace,
        `${AGENTS_ANNOTATION}=${newAgents.join(',')}`,
        `${KPLOY_DESIRED_REPLICAS_ANNOTATION}=${depReplicas}`,
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    );
    if (!unit.paused && depReplicas !== sub.desiredReplicas) {
      await runKubectl(
        [
          'scale',
          `deployment/${sub.deploymentName}`,
          '-n',
          unit.namespace,
          `--replicas=${depReplicas}`,
        ],
        { timeoutMs: 12_000 },
      );
    }
  }

  // 3. Remove labels from discarded agents after preparing target agents, then evacuate if needed
  onProgress?.({
    step: 3,
    total: totalSteps,
    label:
      toRemove.length > 0
        ? `Retirando labels de agentes descartados: ${toRemove.join(', ')}`
        : 'Sin agentes por retirar',
  });
  for (const agent of toRemove) {
    await unlabelNodeForUnit(agent, unit.id);
  }

  if (needsEvacuation && !unit.paused) {
    onProgress?.({
      step: 4,
      total: totalSteps,
      label: 'Evacuando pods hacia los agentes activos (rollout restart)...',
    });
    for (const sub of unit.subServices) {
      await runKubectl(
        ['rollout', 'restart', `deployment/${sub.deploymentName}`, '-n', unit.namespace],
        { timeoutMs: 15_000 },
      );
      await runKubectl(
        [
          'rollout',
          'status',
          `deployment/${sub.deploymentName}`,
          '-n',
          unit.namespace,
          '--timeout=90s',
        ],
        { timeoutMs: 95_000 },
      );
    }
  } else {
    onProgress?.({
      step: 4,
      total: totalSteps,
      label: 'Esperando estabilización de réplicas...',
    });
    if (!unit.paused) {
      for (const sub of unit.subServices) {
        await runKubectl(
          [
            'rollout',
            'status',
            `deployment/${sub.deploymentName}`,
            '-n',
            unit.namespace,
            '--timeout=90s',
          ],
          { timeoutMs: 95_000 },
        );
      }
    }
  }
}

export async function moveUnitToAgent(
  unit: DeployUnitInfo,
  targetAgent: string,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  if (unit.hasPersistence) {
    throw new Error(
      'Esta unidad tiene volúmenes persistentes local-path atados al nodo actual. Para evitar pérdida de datos, no se permite traslado automático en caliente.',
    );
  }

  const originalAllowed = [...unit.allowedAgents];
  const tempRemoved = originalAllowed.filter((a) => a !== targetAgent);
  const totalSteps = 4;

  try {
    onProgress?.({
      step: 1,
      total: totalSteps,
      label: `Asegurando label en agente destino ${targetAgent}`,
    });
    if (!originalAllowed.includes(targetAgent)) {
      await labelNodeForUnit(targetAgent, unit.id);
    }

    onProgress?.({
      step: 2,
      total: totalSteps,
      label: `Restringiendo temporalmente scheduling hacia ${targetAgent}`,
    });
    for (const a of tempRemoved) {
      await unlabelNodeForUnit(a, unit.id);
    }

    onProgress?.({
      step: 3,
      total: totalSteps,
      label: `Trasladando pods hacia ${targetAgent} sin corte...`,
    });
    for (const sub of unit.subServices) {
      await runKubectl(
        ['rollout', 'restart', `deployment/${sub.deploymentName}`, '-n', unit.namespace],
        { timeoutMs: 15_000 },
      );
      await runKubectl(
        [
          'rollout',
          'status',
          `deployment/${sub.deploymentName}`,
          '-n',
          unit.namespace,
          '--timeout=90s',
        ],
        { timeoutMs: 95_000 },
      );
    }

    onProgress?.({
      step: 4,
      total: totalSteps,
      label: 'Restaurando conjunto de agentes permitidos',
    });
    for (const a of tempRemoved) {
      await labelNodeForUnit(a, unit.id);
    }
  } catch (err) {
    // Restore original labels on failure
    for (const a of tempRemoved) {
      await labelNodeForUnit(a, unit.id).catch(() => {});
    }
    throw err;
  }
}

export async function updateUnitVisibility(
  unit: DeployUnitInfo,
  visibility: VisibilityMode,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const totalSteps = 2;

  onProgress?.({
    step: 1,
    total: totalSteps,
    label: `Actualizando visibilidad del Service "${unit.name}" -> ${visibility}`,
  });

  if (visibility === 'none') {
    await runKubectl(
      ['delete', 'service', unit.name, '-n', unit.namespace, '--ignore-not-found'],
      { timeoutMs: 12_000 },
    );
  } else {
    const entrySub =
      unit.subServices.find((s) => s.isEntrypoint) ?? unit.subServices[0];
    const ports: PortMapping[] =
      entrySub && entrySub.ports.length > 0
        ? entrySub.ports
        : [{ containerPort: 80, servicePort: 80, protocol: 'TCP' }];

    // If changing between NodePort and ClusterIP cleanly, recreate main service
    if (
      unit.serviceName &&
      ((unit.serviceType === 'NodePort' && visibility === 'internal') ||
        (unit.serviceType === 'ClusterIP' && visibility === 'exposed'))
    ) {
      await runKubectl(
        ['delete', 'service', unit.name, '-n', unit.namespace, '--ignore-not-found'],
        { timeoutMs: 12_000 },
      );
    }

    const svcDoc = buildServiceManifest({
      serviceName: unit.name,
      namespace: unit.namespace,
      unitName: unit.name,
      unitId: unit.id,
      kind: unit.kind,
      targetServiceLabel: entrySub?.serviceName ?? unit.name,
      serviceType: visibility === 'exposed' ? 'NodePort' : 'ClusterIP',
      ports,
      isMainService: true,
    });
    await runKubectl(['apply', '-f', '-'], {
      stdin: JSON.stringify(svcDoc),
      timeoutMs: 15_000,
    });
  }

  onProgress?.({
    step: 2,
    total: totalSteps,
    label: 'Actualizando anotación de visibilidad en Deployments',
  });
  for (const sub of unit.subServices) {
    await runKubectl(
      [
        'annotate',
        'deployment',
        sub.deploymentName,
        '-n',
        unit.namespace,
        `${KPLOY_VISIBILITY_ANNOTATION}=${visibility}`,
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    );
  }
}

export async function updateUnitResources(
  unit: DeployUnitInfo,
  serviceName: string,
  resources: ResourceSpec,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const sub =
    unit.subServices.find((s) => s.serviceName === serviceName) ??
    unit.subServices[0];
  if (!sub) {
    throw new Error('No se encontró el contenedor a actualizar.');
  }
  const containerName = sanitizeDeployName(sub.serviceName) || 'app';

  onProgress?.({
    step: 1,
    total: 2,
    label: `Actualizando recursos de ${sub.deploymentName} (RAM límite: ${resources.memLimit ?? 'sin límite'})`,
  });

  const limitsPatch =
    resources.cpuLimit || resources.memLimit
      ? {
          ...(resources.cpuLimit ? { cpu: resources.cpuLimit } : { cpu: null }),
          ...(resources.memLimit ? { memory: resources.memLimit } : { memory: null }),
        }
      : null;

  const patch = JSON.stringify({
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: containerName,
              resources: {
                requests: {
                  cpu: resources.cpuRequest,
                  memory: resources.memRequest,
                },
                limits: limitsPatch,
              },
            },
          ],
        },
      },
    },
  });

  await runKubectl(
    ['patch', 'deployment', sub.deploymentName, '-n', unit.namespace, '--patch', patch],
    { timeoutMs: 15_000 },
  );

  onProgress?.({
    step: 2,
    total: 2,
    label: 'Esperando rollout con nuevos recursos...',
  });
  if (!unit.paused) {
    await runKubectl(
      [
        'rollout',
        'status',
        `deployment/${sub.deploymentName}`,
        '-n',
        unit.namespace,
        '--timeout=90s',
      ],
      { timeoutMs: 95_000 },
    );
  }
}

export async function updateUnitImage(
  unit: DeployUnitInfo,
  serviceName: string,
  newImage: string,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const sub =
    unit.subServices.find((s) => s.serviceName === serviceName) ??
    unit.subServices[0];
  if (!sub) {
    throw new Error('No se encontró el contenedor a actualizar.');
  }
  const containerName = sanitizeDeployName(sub.serviceName) || 'app';

  onProgress?.({
    step: 1,
    total: 2,
    label: `Actualizando imagen de ${sub.deploymentName} -> ${newImage}`,
  });
  await runKubectl(
    [
      'set',
      'image',
      `deployment/${sub.deploymentName}`,
      `${containerName}=${newImage.trim()}`,
      '-n',
      unit.namespace,
    ],
    { timeoutMs: 15_000 },
  );

  onProgress?.({
    step: 2,
    total: 2,
    label: 'Esperando rollout de la nueva imagen...',
  });
  if (!unit.paused) {
    await runKubectl(
      [
        'rollout',
        'status',
        `deployment/${sub.deploymentName}`,
        '-n',
        unit.namespace,
        '--timeout=90s',
      ],
      { timeoutMs: 95_000 },
    );
  }
}

export async function getUnitEnvVars(
  unit: DeployUnitInfo,
  serviceName: string,
): Promise<Record<string, string>> {
  const sub =
    unit.subServices.find((s) => s.serviceName === serviceName) ??
    unit.subServices[0];
  if (!sub) return {};
  const secretName = buildEnvSecretName(sub.deploymentName);
  try {
    const secret = await runKubectlJson<{ data?: Record<string, string> }>(
      ['get', 'secret', secretName, '-n', unit.namespace, '-o', 'json'],
      { timeoutMs: 10_000 },
    );
    const decoded: Record<string, string> = {};
    for (const [k, b64] of Object.entries(secret.data ?? {})) {
      decoded[k] = Buffer.from(b64, 'base64').toString('utf8');
    }
    return decoded;
  } catch {
    return {};
  }
}

export async function updateUnitEnvVars(
  unit: DeployUnitInfo,
  serviceName: string,
  envVars: Record<string, string>,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const sub =
    unit.subServices.find((s) => s.serviceName === serviceName) ??
    unit.subServices[0];
  if (!sub) throw new Error('Contenedor no encontrado.');

  const secretName = buildEnvSecretName(sub.deploymentName);
  const redacted = Object.values(envVars).filter((v) => v.length >= 4);

  onProgress?.({
    step: 1,
    total: 3,
    label: `Guardando Secret "${secretName}" por stdin (${Object.keys(envVars).length} vars)`,
  });

  const secretDoc = buildEnvSecretManifest({
    secretName,
    namespace: unit.namespace,
    unitName: unit.name,
    unitId: unit.id,
    kind: unit.kind,
    serviceName: sub.serviceName,
    envVars,
  });

  await runKubectl(['apply', '-f', '-'], {
    stdin: JSON.stringify(secretDoc),
    redact: redacted,
    timeoutMs: 15_000,
  });

  // Ensure envFrom is attached to the deployment container
  onProgress?.({
    step: 2,
    total: 3,
    label: `Vinculando Secret "${secretName}" y reiniciando ${sub.deploymentName}`,
  });
  const containerName = sanitizeDeployName(sub.serviceName) || 'app';
  const patch = JSON.stringify({
    spec: {
      template: {
        spec: {
          containers: [
            {
              name: containerName,
              envFrom: [{ secretRef: { name: secretName } }],
            },
          ],
        },
      },
    },
  });
  await runKubectl(
    ['patch', 'deployment', sub.deploymentName, '-n', unit.namespace, '--patch', patch],
    { timeoutMs: 15_000 },
  );

  await runKubectl(
    ['rollout', 'restart', `deployment/${sub.deploymentName}`, '-n', unit.namespace],
    { timeoutMs: 15_000 },
  );

  onProgress?.({
    step: 3,
    total: 3,
    label: 'Esperando rollout con nuevas variables...',
  });
  if (!unit.paused) {
    await runKubectl(
      [
        'rollout',
        'status',
        `deployment/${sub.deploymentName}`,
        '-n',
        unit.namespace,
        '--timeout=90s',
      ],
      { timeoutMs: 95_000 },
    );
  }
}

export async function setUnitPaused(
  unit: DeployUnitInfo,
  paused: boolean,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const total = unit.subServices.length + 1;
  let step = 0;

  for (const sub of unit.subServices) {
    step += 1;
    let targetReplicas = 0;
    if (!paused) {
      // Read saved desired replicas from annotation, defaulting to allowed agents count (1 if persistent)
      try {
        const dep = await runKubectlJson<K8sDeploymentItem>(
          ['get', 'deployment', sub.deploymentName, '-n', unit.namespace, '-o', 'json'],
          { timeoutMs: 10_000 },
        );
        const saved = Number(
          dep.metadata?.annotations?.[KPLOY_DESIRED_REPLICAS_ANNOTATION],
        );
        targetReplicas =
          sub.volumes.length > 0
            ? 1
            : Number.isInteger(saved) && saved >= 1
              ? saved
              : Math.max(1, unit.allowedAgents.length);
      } catch {
        targetReplicas = Math.max(1, unit.allowedAgents.length);
      }
    }

    onProgress?.({
      step,
      total,
      label: `${paused ? 'Pausando' : 'Reanudando'} ${sub.deploymentName} (réplicas=${targetReplicas})`,
    });

    await runKubectl(
      [
        'annotate',
        'deployment',
        sub.deploymentName,
        '-n',
        unit.namespace,
        `${KPLOY_PAUSED_ANNOTATION}=${paused ? 'true' : 'false'}`,
        ...(paused
          ? [`${KPLOY_DESIRED_REPLICAS_ANNOTATION}=${Math.max(1, sub.desiredReplicas)}`]
          : []),
        '--overwrite',
      ],
      { timeoutMs: 12_000 },
    );
    await runKubectl(
      [
        'scale',
        `deployment/${sub.deploymentName}`,
        '-n',
        unit.namespace,
        `--replicas=${targetReplicas}`,
      ],
      { timeoutMs: 12_000 },
    );
  }

  onProgress?.({
    step: total,
    total,
    label: paused
      ? 'Unidad pausada (conservando Services, Secrets y PVCs).'
      : 'Esperando pods en estado Ready...',
  });

  if (!paused) {
    for (const sub of unit.subServices) {
      await runKubectl(
        [
          'rollout',
          'status',
          `deployment/${sub.deploymentName}`,
          '-n',
          unit.namespace,
          '--timeout=90s',
        ],
        { timeoutMs: 95_000 },
      );
    }
  }
}

export async function restartUnit(
  unit: DeployUnitInfo,
  onProgress?: (upd: ProgressUpdate) => void,
): Promise<void> {
  const total = unit.subServices.length * 2;
  let step = 0;

  for (const sub of unit.subServices) {
    step += 1;
    onProgress?.({
      step,
      total,
      label: `Reiniciando ${sub.deploymentName}...`,
    });
    await runKubectl(
      ['rollout', 'restart', `deployment/${sub.deploymentName}`, '-n', unit.namespace],
      { timeoutMs: 15_000 },
    );
    step += 1;
    onProgress?.({
      step,
      total,
      label: `Esperando rollout de ${sub.deploymentName}...`,
    });
    await runKubectl(
      [
        'rollout',
        'status',
        `deployment/${sub.deploymentName}`,
        '-n',
        unit.namespace,
        '--timeout=90s',
      ],
      { timeoutMs: 95_000 },
    );
  }
}

export async function getUnitLogs(
  unit: DeployUnitInfo,
  serviceName?: string,
  tailLines = 25,
): Promise<string[]> {
  const targetSub = serviceName
    ? unit.subServices.find((s) => s.serviceName === serviceName)
    : unit.subServices[0];
  const pod = targetSub?.pods[0];
  if (!pod) return ['(Sin pods activos para mostrar logs)'];

  try {
    const res = await runKubectl(
      ['logs', pod.name, '-n', unit.namespace, `--tail=${tailLines}`],
      { timeoutMs: 10_000 },
    );
    const lines = res.stdout.trim().split('\n').filter(Boolean);
    return lines.length > 0 ? lines : ['(Sin salida de logs reciente)'];
  } catch (err) {
    return [`Error leyendo logs: ${err instanceof Error ? err.message : String(err)}`];
  }
}

export async function getUnitEvents(unit: DeployUnitInfo): Promise<string[]> {
  try {
    const res = await runKubectl(
      [
        'get',
        'events',
        '-n',
        unit.namespace,
        '--sort-by=.lastTimestamp',
        '-o',
        'json',
      ],
      { timeoutMs: 10_000 },
    );
    const parsed = JSON.parse(res.stdout) as {
      items?: Array<{
        involvedObject?: { name?: string };
        type?: string;
        reason?: string;
        message?: string;
      }>;
    };
    const depPrefixes = unit.subServices.map((s) => s.deploymentName);
    const relevant = (parsed.items ?? [])
      .filter((ev) => {
        const objName = ev.involvedObject?.name ?? '';
        return depPrefixes.some(
          (prefix) => objName === prefix || objName.startsWith(`${prefix}-`),
        );
      })
      .slice(-8)
      .map(
        (ev) =>
          `[${ev.type ?? 'Normal'}] ${ev.reason ?? '-'}: ${ev.message ?? ''}`,
      );
    return relevant.length > 0 ? relevant : ['(Sin eventos recientes)'];
  } catch {
    return ['(No se pudieron consultar eventos)'];
  }
}

export function auditOrphans(
  nodes: NodeAgentInfo[],
  namespaces: NamespaceMeta[],
  units: DeployUnitInfo[],
): OrphanAuditReport {
  const activeUnitIds = new Set(units.map((u) => u.id));
  const nodeNames = new Set(nodes.map((n) => n.name));

  const orphanNodeLabels = nodes.flatMap((n) =>
    n.kployUnitIds
      .filter((id) => !activeUnitIds.has(id))
      .map((unitId) => ({
        nodeName: n.name,
        labelKey: buildNodeLabelKey(unitId),
        unitId,
      })),
  );

  const orphanNamespaceLabels = namespaces.flatMap((ns) =>
    ns.kployIds
      .filter((id) => !activeUnitIds.has(id))
      .map((unitId) => ({
        namespace: ns.name,
        labelKey: buildNodeLabelKey(unitId),
        unitId,
      })),
  );

  const missingAgentUnits = units
    .map((u) => ({
      unitName: u.name,
      namespace: u.namespace,
      unitId: u.id,
      missingAgents: u.allowedAgents.filter((a) => !nodeNames.has(a)),
    }))
    .filter((entry) => entry.missingAgents.length > 0);

  return {
    orphanNodeLabels,
    orphanNamespaceLabels,
    missingAgentUnits,
    hasIssues:
      orphanNodeLabels.length > 0 ||
      orphanNamespaceLabels.length > 0 ||
      missingAgentUnits.length > 0,
  };
}

export async function cleanupOrphans(report: OrphanAuditReport): Promise<number> {
  let cleaned = 0;
  for (const item of report.orphanNodeLabels) {
    await unlabelNodeForUnit(item.nodeName, item.unitId);
    cleaned += 1;
  }
  for (const item of report.orphanNamespaceLabels) {
    await unlabelNamespaceForUnit(item.namespace, item.unitId);
    cleaned += 1;
  }
  return cleaned;
}

export interface DeleteDeployOptions {
  deepClean?: boolean;
  zotConfig?: ZotConfig | null;
  allNodes?: NodeAgentInfo[];
}

export async function deleteDeployUnit(
  unit: DeployUnitInfo,
  onProgress?: (upd: ProgressUpdate) => void,
  options?: DeleteDeployOptions,
): Promise<void> {
  const deepClean = Boolean(options?.deepClean);
  const zotConfig = options?.zotConfig ?? null;
  const allNodes = options?.allNodes ?? [];
  const selector = `${KPLOY_ID_LABEL_KEY}=${unit.id}`;
  const totalSteps = deepClean ? 8 : 5;
  const logs: string[] = [];

  const emit = (step: number, label: string, logLine?: string) => {
    if (logLine) logs.push(logLine);
    onProgress?.({
      step,
      total: totalSteps,
      label,
      logs: [...logs],
    });
  };

  // 1. Deployments (en limpieza completa espera terminación real de pods)
  emit(
    1,
    deepClean
      ? `Eliminando Deployments de "${unit.name}" y esperando cierre de pods...`
      : `Eliminando Deployments de "${unit.name}"`,
  );
  await runKubectl(
    [
      'delete',
      'deployments',
      '-n',
      unit.namespace,
      '-l',
      selector,
      '--ignore-not-found',
      ...(deepClean ? ['--wait=true', '--timeout=60s'] : []),
    ],
    { timeoutMs: deepClean ? 65_000 : 25_000 },
  );
  emit(
    1,
    `Deployments de "${unit.name}" eliminados`,
    `✓ ${unit.servicesCount} Deployment(s) eliminados`,
  );

  // 2. Services
  emit(2, 'Eliminando Services de la unidad');
  await runKubectl(
    ['delete', 'services', '-n', unit.namespace, '-l', selector, '--ignore-not-found'],
    { timeoutMs: 15_000 },
  );
  emit(2, 'Services eliminados', '✓ Services (principal e internos) eliminados');

  // 3. Secrets, ConfigMaps y PVCs
  emit(3, 'Eliminando Secrets (.env / registry), ConfigMaps y PVCs de la unidad');
  await runKubectl(
    ['delete', 'secrets', '-n', unit.namespace, '-l', selector, '--ignore-not-found'],
    { timeoutMs: 15_000 },
  );
  await runKubectl(
    ['delete', 'configmaps', '-n', unit.namespace, '-l', selector, '--ignore-not-found'],
    { timeoutMs: 15_000 },
  );
  await runKubectl(
    ['delete', 'pvc', '-n', unit.namespace, '-l', selector, '--ignore-not-found'],
    { timeoutMs: 25_000 },
  );
  emit(
    3,
    'Configuración y volúmenes eliminados',
    '✓ Secrets, ConfigMaps y PVCs limpiados',
  );

  if (deepClean) {
    // 4. ReplicaSets y Pods residuales
    emit(4, 'Limpiando ReplicaSets y Pods residuales de la unidad...');
    await runKubectl(
      ['delete', 'replicasets', '-n', unit.namespace, '-l', selector, '--ignore-not-found'],
      { timeoutMs: 15_000 },
    ).catch(() => {});
    await runKubectl(
      ['delete', 'pods', '-n', unit.namespace, '-l', selector, '--ignore-not-found', '--grace-period=5'],
      { timeoutMs: 20_000 },
    ).catch(() => {});
    emit(4, 'Recursos residuales eliminados', '✓ ReplicaSets y Pods residuales limpiados');
  }

  // Node labels (in deepClean check ALL nodes in cluster, not just allowedAgents)
  const nodesToUnlabel = deepClean
    ? Array.from(
        new Set([
          ...unit.allowedAgents,
          ...allNodes
            .filter((n) => n.kployUnitIds.includes(unit.id))
            .map((n) => n.name),
        ]),
      )
    : unit.allowedAgents;

  const nodeLabelStep = deepClean ? 5 : 4;
  emit(
    nodeLabelStep,
    `Limpiando label tsure.io/kploy-${unit.id} en nodos`,
  );
  for (const agent of nodesToUnlabel) {
    await unlabelNodeForUnit(agent, unit.id).catch(() => {});
  }
  emit(
    nodeLabelStep,
    'Labels de nodos retirados',
    `✓ Label tsure.io/kploy-${unit.id} retirado en ${nodesToUnlabel.join(', ') || 'nodos'}`,
  );

  // Namespace label
  const nsLabelStep = deepClean ? 6 : 5;
  emit(
    nsLabelStep,
    `Limpiando label de uso en namespace ${unit.namespace}`,
  );
  await unlabelNamespaceForUnit(unit.namespace, unit.id).catch(() => {});
  emit(
    nsLabelStep,
    'Label del namespace retirado',
    `✓ Namespace "${unit.namespace}" liberado para k3access`,
  );

  if (!deepClean) {
    return;
  }

  // 7. Limpiar imágenes de la unidad en Zot y caché local (solo si pertenecen a tu Zot)
  emit(7, 'Limpiando imágenes de la unidad en Zot y caché local...');
  const uniqueImages = Array.from(
    new Set(unit.subServices.map((s) => s.image).filter(Boolean)),
  );
  const zotAuthority = zotConfig ? buildZotEndpoint(zotConfig).authority : null;
  let cleanedImages = 0;

  for (const img of uniqueImages) {
    if (zotConfig && zotAuthority && img.startsWith(`${zotAuthority}/`)) {
      const zotRes = await deleteZotImageRef(zotConfig, img);
      if (zotRes.deleted) {
        cleanedImages += 1;
        emit(7, 'Limpiando imágenes en Zot...', `✓ ${zotRes.detail}`);
      } else {
        emit(7, 'Limpiando imágenes en Zot...', `• Zot (${img}): ${zotRes.detail}`);
      }
      const localRes = await removeLocalImage(img);
      if (localRes.removed) {
        emit(
          7,
          'Limpiando caché local...',
          `✓ Imagen local eliminada de ${localRes.runtime}: ${img}`,
        );
      }
    }
  }
  if (cleanedImages === 0) {
    emit(
      7,
      'Revisión de imágenes completada',
      '• Sin imágenes propias en Zot que eliminar (imágenes públicas intactas)',
    );
  }

  // 8. Verificación final de limpieza completa en Kubernetes
  emit(8, 'Verificando que no queden recursos residuales en k3s...');
  try {
    const checkPods = await runKubectlJson<{ items?: unknown[] }>(
      ['get', 'pods,deployments,services,secrets,configmaps,pvc', '-n', unit.namespace, '-l', selector, '-o', 'json'],
      { timeoutMs: 10_000 },
    );
    const remaining = checkPods.items?.length ?? 0;
    emit(
      8,
      'Limpieza completa finalizada',
      remaining === 0
        ? '✓ Verificación final: 0 recursos residuales en el clúster'
        : `⚠ Quedan ${remaining} recurso(s) terminando en segundo plano`,
    );
  } catch {
    emit(8, 'Limpieza completa finalizada', '✓ Limpieza completa ejecutada');
  }
}
