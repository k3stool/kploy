import type {
  ComposeServiceSpec,
  ConfigFileMountSpec,
  DeployUnitDraft,
  PortMapping,
  ResourceSpec,
  VisibilityMode,
  VolumeMountSpec,
  ZotConfig,
} from '../types/k8s.js';
import {
  AGENTS_ANNOTATION,
  buildEnvSecretName,
  buildInternalServiceName,
  buildNodeLabelKey,
  buildPvcName,
  buildSubDeploymentName,
  DEFAULT_STORAGE_CLASS,
  DESCRIPTION_ANNOTATION,
  KPLOY_DESIRED_REPLICAS_ANNOTATION,
  KPLOY_DNS_MODE_ANNOTATION,
  KPLOY_ENTRYPOINT_ANNOTATION,
  KPLOY_HAS_PERSISTENCE_ANNOTATION,
  KPLOY_ID_ANNOTATION,
  KPLOY_ID_LABEL_KEY,
  KPLOY_KIND_ANNOTATION,
  KPLOY_KIND_LABEL_KEY,
  KPLOY_MANAGED_LABEL_KEY,
  KPLOY_PAUSED_ANNOTATION,
  KPLOY_SERVICE_LABEL_KEY,
  KPLOY_SERVICE_NAME_ANNOTATION,
  KPLOY_UNIT_LABEL_KEY,
  KPLOY_VISIBILITY_ANNOTATION,
  sanitizeDeployName,
} from '../utils/validation.js';
import { buildZotEndpoint } from './zot.js';

export interface BuiltUnitManifests {
  unitId: string;
  unitName: string;
  namespace: string;
  deploymentNames: string[];
  serviceNames: string[];
  secretNames: string[];
  configMapNames: string[];
  pvcNames: string[];
  secretDocs: Record<string, unknown>[];
  configMapDocs: Record<string, unknown>[];
  pvcDocs: Record<string, unknown>[];
  deploymentDocs: Record<string, unknown>[];
  serviceDocs: Record<string, unknown>[];
  redactedValues: string[];
}

function baseLabels(
  unitName: string,
  unitId: string,
  kind: 'container' | 'compose',
  serviceName: string,
): Record<string, string> {
  return {
    [KPLOY_MANAGED_LABEL_KEY]: 'true',
    [KPLOY_UNIT_LABEL_KEY]: unitName,
    [KPLOY_ID_LABEL_KEY]: unitId,
    [KPLOY_KIND_LABEL_KEY]: kind,
    [KPLOY_SERVICE_LABEL_KEY]: serviceName,
  };
}

export function buildEnvSecretManifest(params: {
  secretName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  serviceName: string;
  envVars: Record<string, string>;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: params.secretName,
      namespace: params.namespace,
      labels: baseLabels(
        params.unitName,
        params.unitId,
        params.kind,
        params.serviceName,
      ),
    },
    type: 'Opaque',
    stringData: params.envVars,
  };
}

export function buildRegistryPullSecretManifest(params: {
  secretName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  zotConfig: ZotConfig;
}): Record<string, unknown> {
  const { authority } = buildZotEndpoint(params.zotConfig);
  const auth = Buffer.from(
    `${params.zotConfig.username ?? ''}:${params.zotConfig.password ?? ''}`,
    'utf8',
  ).toString('base64');

  const dockerConfig = JSON.stringify({
    auths: {
      [authority]: {
        username: params.zotConfig.username ?? '',
        password: params.zotConfig.password ?? '',
        auth,
      },
    },
  });

  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: params.secretName,
      namespace: params.namespace,
      labels: baseLabels(params.unitName, params.unitId, params.kind, 'registry'),
    },
    type: 'kubernetes.io/dockerconfigjson',
    data: {
      '.dockerconfigjson': Buffer.from(dockerConfig, 'utf8').toString('base64'),
    },
  };
}

export function buildConfigFilesConfigMapManifest(params: {
  configMapName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  serviceName: string;
  configFiles: ConfigFileMountSpec[];
}): Record<string, unknown> {
  const data: Record<string, string> = {};
  for (const cf of params.configFiles) {
    data[cf.key] = cf.content;
  }
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: params.configMapName,
      namespace: params.namespace,
      labels: baseLabels(
        params.unitName,
        params.unitId,
        params.kind,
        params.serviceName,
      ),
    },
    data,
  };
}

export function buildPvcManifest(params: {
  pvcName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  serviceName: string;
  volume: VolumeMountSpec;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: params.pvcName,
      namespace: params.namespace,
      labels: baseLabels(
        params.unitName,
        params.unitId,
        params.kind,
        params.serviceName,
      ),
    },
    spec: {
      accessModes: ['ReadWriteOnce'],
      storageClassName: params.volume.storageClass || DEFAULT_STORAGE_CLASS,
      resources: {
        requests: {
          storage: params.volume.size,
        },
      },
    },
  };
}

export function buildServiceManifest(params: {
  serviceName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  targetServiceLabel: string;
  serviceType: 'ClusterIP' | 'NodePort';
  ports: PortMapping[];
  isMainService: boolean;
}): Record<string, unknown> {
  const effectivePorts: PortMapping[] =
    params.ports.length > 0
      ? params.ports
      : [{ containerPort: 80, servicePort: 80, protocol: 'TCP' }];

  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: params.serviceName,
      namespace: params.namespace,
      labels: {
        ...baseLabels(
          params.unitName,
          params.unitId,
          params.kind,
          params.targetServiceLabel,
        ),
        'tsure.io/kploy-role': params.isMainService ? 'entrypoint' : 'internal',
      },
    },
    spec: {
      type: params.serviceType,
      selector: {
        [KPLOY_ID_LABEL_KEY]: params.unitId,
        [KPLOY_SERVICE_LABEL_KEY]: params.targetServiceLabel,
      },
      ports: effectivePorts.map((p, idx) => ({
        name: p.name || `p-${p.servicePort}-${idx}`,
        protocol: p.protocol,
        port: p.servicePort,
        targetPort: p.containerPort,
      })),
    },
  };
}

interface BuildDeploymentParams {
  deploymentName: string;
  namespace: string;
  unitName: string;
  unitId: string;
  kind: 'container' | 'compose';
  serviceName: string;
  image: string;
  imagePullPolicy: 'IfNotPresent' | 'Always';
  replicas: number;
  selectedAgents: string[];
  visibility: VisibilityMode;
  entrypointService: string;
  dnsMode: 'prefixed' | 'direct';
  hasUnitPersistence: boolean;
  description: string;
  ports: PortMapping[];
  volumes: VolumeMountSpec[];
  configFiles?: ConfigFileMountSpec[];
  configMapName?: string;
  shmSize?: string;
  init?: boolean;
  command: string[];
  args: string[];
  resources: ResourceSpec;
  envSecretName?: string;
  pullSecretName?: string;
  healthCheckPath?: string;
}

export function buildDeploymentManifest(
  params: BuildDeploymentParams,
): Record<string, unknown> {
  const nodeLabelKey = buildNodeLabelKey(params.unitId);
  const labels = baseLabels(
    params.unitName,
    params.unitId,
    params.kind,
    params.serviceName,
  );
  const hasOwnPvc = params.volumes.length > 0;

  const resourceLimits: Record<string, string> = {};
  if (params.resources.cpuLimit) resourceLimits['cpu'] = params.resources.cpuLimit;
  if (params.resources.memLimit) resourceLimits['memory'] = params.resources.memLimit;

  const containerSpec: Record<string, unknown> = {
    name: sanitizeDeployName(params.serviceName) || 'app',
    image: params.image,
    imagePullPolicy: params.imagePullPolicy,
    resources: {
      requests: {
        cpu: params.resources.cpuRequest,
        memory: params.resources.memRequest,
      },
      ...(Object.keys(resourceLimits).length > 0
        ? { limits: resourceLimits }
        : {}),
    },
  };

  if (params.ports.length > 0) {
    containerSpec['ports'] = params.ports.map((p) => ({
      containerPort: p.containerPort,
      protocol: p.protocol,
    }));
  }

  if (params.command.length > 0) {
    containerSpec['command'] = params.command;
  }
  if (params.args.length > 0) {
    containerSpec['args'] = params.args;
  }

  if (params.envSecretName) {
    containerSpec['envFrom'] = [
      {
        secretRef: {
          name: params.envSecretName,
        },
      },
    ];
  }

  const volumeMounts: Array<{
    name: string;
    mountPath: string;
    subPath?: string;
    readOnly?: boolean;
  }> = [];
  const podVolumes: Array<Record<string, unknown>> = [];

  for (const vol of params.volumes) {
    const pvcName = buildPvcName(params.deploymentName, vol.name);
    const volRefName = sanitizeDeployName(vol.name) || 'data';
    volumeMounts.push({ name: volRefName, mountPath: vol.mountPath });
    podVolumes.push({
      name: volRefName,
      persistentVolumeClaim: { claimName: pvcName },
    });
  }

  if (
    params.configMapName &&
    params.configFiles &&
    params.configFiles.length > 0
  ) {
    const cmVolName = 'kploy-config-files';
    podVolumes.push({
      name: cmVolName,
      configMap: { name: params.configMapName },
    });
    for (const cf of params.configFiles) {
      volumeMounts.push({
        name: cmVolName,
        mountPath: cf.mountPath,
        subPath: cf.key,
        readOnly: cf.readOnly ?? true,
      });
    }
  }

  if (params.shmSize) {
    podVolumes.push({
      name: 'dshm',
      emptyDir: {
        medium: 'Memory',
        sizeLimit: params.shmSize,
      },
    });
    volumeMounts.push({
      name: 'dshm',
      mountPath: '/dev/shm',
    });
  }

  if (volumeMounts.length > 0) {
    containerSpec['volumeMounts'] = volumeMounts;
  }

  const firstPort = params.ports[0]?.containerPort;
  if (params.healthCheckPath && firstPort) {
    containerSpec['readinessProbe'] = {
      httpGet: { path: params.healthCheckPath, port: firstPort },
      initialDelaySeconds: 3,
      periodSeconds: 5,
    };
    containerSpec['livenessProbe'] = {
      httpGet: { path: params.healthCheckPath, port: firstPort },
      initialDelaySeconds: 15,
      periodSeconds: 15,
    };
  }

  const podSpec: Record<string, unknown> = {
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                {
                  key: nodeLabelKey,
                  operator: 'Exists',
                },
              ],
            },
          ],
        },
      },
    },
    topologySpreadConstraints: [
      {
        maxSkew: 1,
        topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'ScheduleAnyway',
        labelSelector: {
          matchLabels: {
            [KPLOY_ID_LABEL_KEY]: params.unitId,
            [KPLOY_SERVICE_LABEL_KEY]: params.serviceName,
          },
        },
      },
    ],
    tolerations: [
      {
        key: 'node.kubernetes.io/unreachable',
        operator: 'Exists',
        effect: 'NoExecute',
        tolerationSeconds: 30,
      },
      {
        key: 'node.kubernetes.io/not-ready',
        operator: 'Exists',
        effect: 'NoExecute',
        tolerationSeconds: 30,
      },
    ],
    containers: [containerSpec],
  };

  if (podVolumes.length > 0) {
    podSpec['volumes'] = podVolumes;
  }
  if (params.init) {
    podSpec['shareProcessNamespace'] = true;
  }
  if (params.pullSecretName) {
    podSpec['imagePullSecrets'] = [{ name: params.pullSecretName }];
  }

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: params.deploymentName,
      namespace: params.namespace,
      labels,
      annotations: {
        [KPLOY_ID_ANNOTATION]: params.unitId,
        [KPLOY_KIND_ANNOTATION]: params.kind,
        [KPLOY_VISIBILITY_ANNOTATION]: params.visibility,
        [KPLOY_PAUSED_ANNOTATION]: 'false',
        [KPLOY_DESIRED_REPLICAS_ANNOTATION]: String(params.replicas),
        [KPLOY_ENTRYPOINT_ANNOTATION]: params.entrypointService,
        [KPLOY_DNS_MODE_ANNOTATION]: params.dnsMode,
        [KPLOY_HAS_PERSISTENCE_ANNOTATION]: params.hasUnitPersistence
          ? 'true'
          : 'false',
        [KPLOY_SERVICE_NAME_ANNOTATION]: params.serviceName,
        [AGENTS_ANNOTATION]: params.selectedAgents.join(','),
        [DESCRIPTION_ANNOTATION]: params.description,
      },
    },
    spec: {
      replicas: params.replicas,
      strategy: hasOwnPvc
        ? { type: 'Recreate' }
        : {
            type: 'RollingUpdate',
            rollingUpdate: {
              maxSurge: 1,
              maxUnavailable: 0,
            },
          },
      selector: {
        matchLabels: {
          [KPLOY_ID_LABEL_KEY]: params.unitId,
          [KPLOY_SERVICE_LABEL_KEY]: params.serviceName,
        },
      },
      template: {
        metadata: {
          labels,
        },
        spec: podSpec,
      },
    },
  };
}

export function buildUnitManifests(
  draft: DeployUnitDraft,
  unitId: string,
  zotConfig?: ZotConfig | null,
): BuiltUnitManifests {
  const unitName = sanitizeDeployName(draft.name);
  const namespace = draft.namespace;
  const secretDocs: Record<string, unknown>[] = [];
  const configMapDocs: Record<string, unknown>[] = [];
  const pvcDocs: Record<string, unknown>[] = [];
  const deploymentDocs: Record<string, unknown>[] = [];
  const serviceDocs: Record<string, unknown>[] = [];
  const deploymentNames: string[] = [];
  const serviceNames: string[] = [];
  const secretNames: string[] = [];
  const configMapNames: string[] = [];
  const pvcNames: string[] = [];
  const redactedValues: string[] = [];

  let pullSecretName: string | undefined;
  if (
    zotConfig &&
    zotConfig.useAuth &&
    zotConfig.username &&
    zotConfig.password
  ) {
    pullSecretName = `${unitName.slice(0, 50)}-regcred`;
    secretDocs.push(
      buildRegistryPullSecretManifest({
        secretName: pullSecretName,
        namespace,
        unitName,
        unitId,
        kind: draft.kind,
        zotConfig,
      }),
    );
    secretNames.push(pullSecretName);
    redactedValues.push(zotConfig.password);
  }

  if (draft.kind === 'container') {
    const c = draft.container;
    const deploymentName = buildSubDeploymentName(unitName, unitName, false);
    const hasPersistence = c.volumes.length > 0;
    const effectiveReplicas = hasPersistence ? 1 : Math.max(1, draft.replicas);

    let envSecretName: string | undefined;
    if (Object.keys(c.envVars).length > 0) {
      envSecretName = buildEnvSecretName(deploymentName);
      secretDocs.push(
        buildEnvSecretManifest({
          secretName: envSecretName,
          namespace,
          unitName,
          unitId,
          kind: 'container',
          serviceName: unitName,
          envVars: c.envVars,
        }),
      );
      secretNames.push(envSecretName);
      for (const v of Object.values(c.envVars)) {
        if (v.length >= 4) redactedValues.push(v);
      }
    }

    for (const vol of c.volumes) {
      const pvcName = buildPvcName(deploymentName, vol.name);
      pvcDocs.push(
        buildPvcManifest({
          pvcName,
          namespace,
          unitName,
          unitId,
          kind: 'container',
          serviceName: unitName,
          volume: vol,
        }),
      );
      pvcNames.push(pvcName);
    }

    deploymentDocs.push(
      buildDeploymentManifest({
        deploymentName,
        namespace,
        unitName,
        unitId,
        kind: 'container',
        serviceName: unitName,
        image: c.image.trim(),
        imagePullPolicy: c.imagePullPolicy,
        replicas: effectiveReplicas,
        selectedAgents: draft.selectedAgents,
        visibility: draft.visibility,
        entrypointService: unitName,
        dnsMode: 'prefixed',
        hasUnitPersistence: hasPersistence,
        description: draft.description,
        ports: c.ports,
        volumes: c.volumes,
        command: c.command,
        args: c.args,
        resources: c.resources,
        envSecretName,
        pullSecretName,
        healthCheckPath: c.healthCheckPath,
      }),
    );
    deploymentNames.push(deploymentName);

    if (draft.visibility !== 'none') {
      serviceDocs.push(
        buildServiceManifest({
          serviceName: unitName,
          namespace,
          unitName,
          unitId,
          kind: 'container',
          targetServiceLabel: unitName,
          serviceType:
            draft.visibility === 'exposed' ? 'NodePort' : 'ClusterIP',
          ports: c.ports,
          isMainService: true,
        }),
      );
      serviceNames.push(unitName);
    }
  } else {
    const compose = draft.compose;
    if (!compose || compose.services.length === 0) {
      throw new Error('No hay servicios Compose cargados para desplegar.');
    }

    const hasUnitPersistence = compose.services.some(
      (s) => s.volumes.length > 0,
    );
    const createdServiceNames = new Set<string>();

    for (const svc of compose.services) {
      const deploymentName = buildSubDeploymentName(unitName, svc.name, true);
      const svcReplicas =
        svc.volumes.length > 0 || hasUnitPersistence
          ? 1
          : Math.max(1, draft.replicas);

      const combinedEnv: Record<string, string> = {
        ...compose.globalEnvVars,
        ...svc.envVars,
      };
      let envSecretName: string | undefined;
      if (Object.keys(combinedEnv).length > 0) {
        envSecretName = buildEnvSecretName(deploymentName);
        secretDocs.push(
          buildEnvSecretManifest({
            secretName: envSecretName,
            namespace,
            unitName,
            unitId,
            kind: 'compose',
            serviceName: svc.name,
            envVars: combinedEnv,
          }),
        );
        secretNames.push(envSecretName);
        for (const v of Object.values(combinedEnv)) {
          if (v.length >= 4) redactedValues.push(v);
        }
      }

      let configMapName: string | undefined;
      if (svc.configFiles.length > 0) {
        configMapName = `${sanitizeDeployName(deploymentName).slice(0, 56)}-files`;
        configMapDocs.push(
          buildConfigFilesConfigMapManifest({
            configMapName,
            namespace,
            unitName,
            unitId,
            kind: 'compose',
            serviceName: svc.name,
            configFiles: svc.configFiles,
          }),
        );
        configMapNames.push(configMapName);
      }

      for (const vol of svc.volumes) {
        const pvcName = buildPvcName(deploymentName, vol.name);
        pvcDocs.push(
          buildPvcManifest({
            pvcName,
            namespace,
            unitName,
            unitId,
            kind: 'compose',
            serviceName: svc.name,
            volume: vol,
          }),
        );
        pvcNames.push(pvcName);
      }

      deploymentDocs.push(
        buildDeploymentManifest({
          deploymentName,
          namespace,
          unitName,
          unitId,
          kind: 'compose',
          serviceName: svc.name,
          image: svc.image.trim(),
          imagePullPolicy: 'IfNotPresent',
          replicas: svcReplicas,
          selectedAgents: draft.selectedAgents,
          visibility: draft.visibility,
          entrypointService: compose.entrypointService,
          dnsMode: compose.dnsMode,
          hasUnitPersistence,
          description: draft.description,
          ports: svc.ports,
          volumes: svc.volumes,
          configFiles: svc.configFiles,
          configMapName,
          shmSize: svc.shmSize,
          init: svc.init,
          command: svc.command,
          args: svc.args,
          resources: svc.resources,
          envSecretName,
          pullSecretName,
        }),
      );
      deploymentNames.push(deploymentName);

      // Internal ClusterIP service so all compose containers can talk via DNS
      const internalSvcName = buildInternalServiceName(
        unitName,
        svc.name,
        compose.dnsMode,
      );
      if (
        svc.ports.length > 0 &&
        internalSvcName !== unitName &&
        !createdServiceNames.has(internalSvcName)
      ) {
        serviceDocs.push(
          buildServiceManifest({
            serviceName: internalSvcName,
            namespace,
            unitName,
            unitId,
            kind: 'compose',
            targetServiceLabel: svc.name,
            serviceType: 'ClusterIP',
            ports: svc.ports,
            isMainService: false,
          }),
        );
        serviceNames.push(internalSvcName);
        createdServiceNames.add(internalSvcName);
      }
    }

    // Main unit entrypoint Service using the exact deploy unit name
    if (draft.visibility !== 'none') {
      const entrySvc: ComposeServiceSpec =
        compose.services.find((s) => s.name === compose.entrypointService) ??
        compose.services[0]!;
      const entryPorts: PortMapping[] =
        entrySvc.ports.length > 0
          ? entrySvc.ports
          : [
              {
                containerPort: compose.entrypointPort || 80,
                servicePort: compose.entrypointPort || 80,
                protocol: 'TCP',
              },
            ];
      if (!createdServiceNames.has(unitName)) {
        serviceDocs.push(
          buildServiceManifest({
            serviceName: unitName,
            namespace,
            unitName,
            unitId,
            kind: 'compose',
            targetServiceLabel: entrySvc.name,
            serviceType:
              draft.visibility === 'exposed' ? 'NodePort' : 'ClusterIP',
            ports: entryPorts,
            isMainService: true,
          }),
        );
        serviceNames.push(unitName);
        createdServiceNames.add(unitName);
      }
    }
  }

  return {
    unitId,
    unitName,
    namespace,
    deploymentNames,
    serviceNames,
    secretNames,
    configMapNames,
    pvcNames,
    secretDocs,
    configMapDocs,
    pvcDocs,
    deploymentDocs,
    serviceDocs,
    redactedValues,
  };
}

export function serializeManifestsToJsonList(
  docs: Record<string, unknown>[],
): string {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'List',
    items: docs,
  });
}
