import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setBuilderExecutorForTesting } from '../src/services/builder.js';
import {
  auditOrphans,
  createDeployUnit,
  deleteDeployUnit,
  listDeployUnits,
} from '../src/services/deploys.js';
import { setKubectlExecutorForTesting } from '../src/services/kubectl.js';
import { buildUnitManifests } from '../src/services/manifests.js';
import { enrichNodesWithMetrics } from '../src/services/nodes.js';
import {
  buildZotEndpoint,
  checkRegistriesYamlHasZot,
  installZotClientOnK3sNodes,
  listZotImages,
  loadZotConfig,
  mergeZotIntoRegistriesYaml,
  saveZotConfig,
  setSshExecutorForTesting,
  validateZotInK3sNodes,
} from '../src/services/zot.js';
import type {
  DeployUnitDraft,
  NamespaceMeta,
  NodeAgentInfo,
  ZotConfig,
} from '../src/types/k8s.js';
import {
  parseComposeContent,
  parseContainerfileContent,
} from '../src/utils/composeParser.js';
import { diagnoseDeployFailure } from '../src/utils/diagnostics.js';
import {
  formatBytesShort,
  formatCpuShort,
  parseK8sCpuToMilli,
  parseK8sMemoryToBytes,
  renderUsageBar,
} from '../src/utils/metrics.js';
import { maskEnvValue, parseEnvContent } from '../src/utils/envParser.js';
import {
  DEFAULT_RESOURCES,
  evaluateAgentEligibility,
  extractKployIdFromLabelKey,
  getSelectableNamespaces,
  sanitizeDeployName,
  sanitizeDeployNameLive,
  validateDeployName,
} from '../src/utils/validation.js';

function makeNode(
  name: string,
  opts: Partial<NodeAgentInfo> = {},
): NodeAgentInfo {
  return {
    name,
    roles: ['agent'],
    isControlPlane: false,
    ready: true,
    unschedulable: false,
    status: 'Ready',
    version: 'v1.31.2+k3s1',
    internalIp: '100.64.0.21',
    osImage: 'Ubuntu 24.04',
    labels: { 'kubernetes.io/hostname': name, ...(opts.labels ?? {}) },
    kployUnitIds: opts.kployUnitIds ?? [],
    ...opts,
  };
}

function makeNs(
  name: string,
  opts: Partial<NamespaceMeta> = {},
): NamespaceMeta {
  return {
    name,
    phase: 'Active',
    isSystem: false,
    isDefault: name === 'default',
    isProtected: name === 'default',
    isManaged: false,
    description: '',
    nodeSelector: null,
    nodeSelectorSource: null,
    labels: {},
    toolLabels: [],
    kployIds: [],
    ...opts,
  };
}

test('auto-saneamiento de nombres reemplaza espacios y valida DNS-1123', () => {
  assert.equal(sanitizeDeployNameLive('Mi App_Web 2 '), 'mi-app-web-2-');
  assert.equal(sanitizeDeployName('  Mi App_Web 2!!  '), 'mi-app-web-2');
  assert.equal(sanitizeDeployName('---api...pagos---'), 'api-pagos');

  const ok = validateDeployName('Mi API Pagos');
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, 'mi-api-pagos');

  const empty = validateDeployName('   !!!   ');
  assert.equal(empty.valid, false);
});

test('getSelectableNamespaces incluye SOLO namespaces del entorno (tsure.io/managed=true) y default al final', () => {
  const namespaces: NamespaceMeta[] = [
    makeNs('kube-system', { isSystem: true, isProtected: true }),
    makeNs('cnpg-system', { isSystem: true, isProtected: true }),
    makeNs('default', { isDefault: true, isProtected: true }),
    makeNs('ajeno-externo', { isManaged: false }),
    makeNs('produccion', { isManaged: true }),
    makeNs('apps', { isManaged: true }),
    makeNs('terminando', { isManaged: true, phase: 'Terminating' }),
  ];

  const selectable = getSelectableNamespaces(namespaces);
  assert.deepEqual(
    selectable.map((n) => n.name),
    ['apps', 'produccion', 'default'],
  );
});

test('evaluateAgentEligibility respeta afinidad tsure.io/node-selector de k3access', () => {
  const n1 = makeNode('k3s-agent1');
  const n2 = makeNode('k3s-agent2');
  const n3 = makeNode('k3s-agent3', { ready: false, status: 'NotReady' });
  const ns = makeNs('produccion', {
    isManaged: true,
    nodeSelector: 'kubernetes.io/hostname=k3s-agent2',
  });

  const res = evaluateAgentEligibility([n1, n2, n3], ns);
  assert.equal(res[0]?.eligible, false);
  assert.equal(res[1]?.eligible, true);
  assert.equal(res[2]?.eligible, false);
});

test('extractKployIdFromLabelKey ignora claves reservadas y extrae IDs hex válidos', () => {
  assert.equal(extractKployIdFromLabelKey('tsure.io/kploy-unit'), null);
  assert.equal(extractKployIdFromLabelKey('tsure.io/kploy-id'), null);
  assert.equal(extractKployIdFromLabelKey('tsure.io/kploy-service'), null);
  assert.equal(extractKployIdFromLabelKey('tsure.io/kploy-a3f9c2'), 'a3f9c2');
});

test('parseEnvContent parsea .env completo con comillas, export y comentarios', () => {
  const raw = `
# Comentario
export DATABASE_URL="postgres://user:pass@db:5432/app"
API_KEY='secret#notcomment'
PORT=3000 # puerto interno
MULTILINE="linea1\\nlinea2"
BAD LINE
`;
  const parsed = parseEnvContent(raw);
  assert.equal(parsed.vars['DATABASE_URL'], 'postgres://user:pass@db:5432/app');
  assert.equal(parsed.vars['API_KEY'], 'secret#notcomment');
  assert.equal(parsed.vars['PORT'], '3000');
  assert.equal(parsed.vars['MULTILINE'], 'linea1\nlinea2');
  assert.equal(parsed.warnings.length, 1);
  assert.equal(maskEnvValue('supersecret').startsWith('su•'), true);
});

test('parseComposeContent traduce servicios, puertos, env, volúmenes y red interna', () => {
  const yaml = `
services:
  web:
    image: zot.local:5000/web-ui:2.0.0
    ports:
      - "8080:80"
    environment:
      - API_URL=http://mi-stack-api:3000
    depends_on:
      - api
  api:
    image: zot.local:5000/core-api:1.4.0
    ports:
      - "3000"
    environment:
      NODE_ENV: production
  redis:
    image: redis:7.4-alpine
    expose:
      - "6379"
    volumes:
      - redis_data:/data
`;
  const parsed = parseComposeContent(yaml, '/tmp/nonexistent-dir/docker-compose.yml');
  assert.equal(parsed.services.length, 3);
  assert.equal(parsed.entrypointService, 'web');
  assert.equal(parsed.entrypointPort, 8080);

  const web = parsed.services.find((s) => s.name === 'web')!;
  assert.equal(web.ports[0]?.containerPort, 80);
  assert.equal(web.ports[0]?.servicePort, 8080);
  assert.deepEqual(web.dependsOn, ['api']);

  const redis = parsed.services.find((s) => s.name === 'redis')!;
  assert.equal(redis.volumes.length, 1);
  assert.equal(redis.volumes[0]?.mountPath, '/data');
  assert.equal(redis.volumes[0]?.size, '1Gi');
});

test('buildUnitManifests genera Deployment, Service con nombre del deploy y Secret para Contenedor', () => {
  const draft: DeployUnitDraft = {
    name: 'Mi API Pagos',
    namespace: 'produccion',
    kind: 'container',
    visibility: 'internal',
    selectedAgents: ['k3s-agent1', 'k3s-agent2'],
    replicas: 2,
    autoReplicas: true,
    description: '',
    container: {
      image: 'zot.local:5000/pagos:v1.0',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 3000, servicePort: 3000, protocol: 'TCP' }],
      envVars: { DB_PASS: 'super-secreto-123' },
      envSources: ['/tmp/.env'],
      volumes: [],
      command: [],
      args: [],
      resources: { ...DEFAULT_RESOURCES },
    },
    compose: null,
  };

  const built = buildUnitManifests(draft, 'a1b2c3');
  assert.equal(built.unitName, 'mi-api-pagos');
  assert.deepEqual(built.deploymentNames, ['mi-api-pagos']);
  assert.deepEqual(built.serviceNames, ['mi-api-pagos']);
  assert.deepEqual(built.secretNames, ['mi-api-pagos-env']);
  assert.equal(built.pvcNames.length, 0);
  assert.equal(built.redactedValues.includes('super-secreto-123'), true);

  const depSpec = (built.deploymentDocs[0] as { spec: { replicas: number; strategy: { type: string } } }).spec;
  assert.equal(depSpec.replicas, 2);
  assert.equal(depSpec.strategy.type, 'RollingUpdate');
});

test('buildUnitManifests fuerza 1 réplica y estrategia Recreate si hay persistencia local-path', () => {
  const draft: DeployUnitDraft = {
    name: 'mi-worker',
    namespace: 'produccion',
    kind: 'container',
    visibility: 'none',
    selectedAgents: ['k3s-agent1', 'k3s-agent2'],
    replicas: 2,
    autoReplicas: true,
    description: '',
    container: {
      image: 'redis:7.4-alpine',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 6379, servicePort: 6379, protocol: 'TCP' }],
      envVars: {},
      envSources: [],
      volumes: [{ name: 'data', mountPath: '/data', size: '2Gi' }],
      command: [],
      args: [],
      resources: { ...DEFAULT_RESOURCES },
    },
    compose: null,
  };

  const built = buildUnitManifests(draft, 'f00ba1');
  assert.equal(built.serviceDocs.length, 0);
  assert.equal(built.pvcNames.length, 1);
  const depSpec = (built.deploymentDocs[0] as { spec: { replicas: number; strategy: { type: string } } }).spec;
  assert.equal(depSpec.replicas, 1);
  assert.equal(depSpec.strategy.type, 'Recreate');
});

test('listDeployUnits agrupa sub-deployments de Compose en 1 sola unidad limpia de kploy', async () => {
  const nodes = [
    makeNode('k3s-agent1', { kployUnitIds: ['abc123'] }),
    makeNode('k3s-agent2', { kployUnitIds: ['abc123'] }),
  ];

  setKubectlExecutorForTesting(async (args) => {
    const resource = args[1];
    assert.equal(args.includes('tsure.io/kploy=true'), true);
    if (resource === 'deployments') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'mi-stack-web',
                namespace: 'produccion',
                labels: {
                  'tsure.io/kploy': 'true',
                  'tsure.io/kploy-unit': 'mi-stack',
                  'tsure.io/kploy-id': 'abc123',
                  'tsure.io/kploy-kind': 'compose',
                  'tsure.io/kploy-service': 'web',
                },
                annotations: {
                  'tsure.io/kploy-entrypoint': 'web',
                  'tsure.io/kploy-visibility': 'internal',
                },
              },
              spec: {
                replicas: 2,
                template: { spec: { containers: [{ name: 'web', image: 'zot.local/web:1.0' }] } },
              },
              status: { readyReplicas: 2, availableReplicas: 2 },
            },
            {
              metadata: {
                name: 'mi-stack-api',
                namespace: 'produccion',
                labels: {
                  'tsure.io/kploy': 'true',
                  'tsure.io/kploy-unit': 'mi-stack',
                  'tsure.io/kploy-id': 'abc123',
                  'tsure.io/kploy-kind': 'compose',
                  'tsure.io/kploy-service': 'api',
                },
                annotations: {
                  'tsure.io/kploy-entrypoint': 'web',
                  'tsure.io/kploy-visibility': 'internal',
                },
              },
              spec: {
                replicas: 2,
                template: { spec: { containers: [{ name: 'api', image: 'zot.local/api:1.0' }] } },
              },
              status: { readyReplicas: 2, availableReplicas: 2 },
            },
          ],
        }),
      };
    }
    if (resource === 'services') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'mi-stack',
                namespace: 'produccion',
                labels: {
                  'tsure.io/kploy': 'true',
                  'tsure.io/kploy-id': 'abc123',
                  'tsure.io/kploy-role': 'entrypoint',
                  'tsure.io/kploy-service': 'web',
                },
              },
              spec: { type: 'ClusterIP', clusterIP: '10.43.0.10', ports: [{ port: 80 }] },
            },
          ],
        }),
      };
    }
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({ items: [] }) };
  });

  try {
    const units = await listDeployUnits(nodes);
    assert.equal(units.length, 1);
    assert.equal(units[0]?.name, 'mi-stack');
    assert.equal(units[0]?.kind, 'compose');
    assert.equal(units[0]?.servicesCount, 2);
    assert.equal(units[0]?.health, 'Healthy');
    assert.equal(units[0]?.internalUrls[0], 'http://mi-stack:80');
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('createDeployUnit ejecuta rollback automático si falla rollout status', async () => {
  const calls: string[][] = [];
  const nodes = [makeNode('k3s-agent1')];

  setKubectlExecutorForTesting(async (args) => {
    calls.push(args);
    if (args[0] === 'rollout' && args[1] === 'status') {
      throw new Error('deployment exceeded its progress deadline');
    }
    return { exitCode: 0, stderr: '', stdout: '' };
  });

  const draft: DeployUnitDraft = {
    name: 'fallida',
    namespace: 'produccion',
    kind: 'container',
    visibility: 'internal',
    selectedAgents: ['k3s-agent1'],
    replicas: 1,
    autoReplicas: true,
    description: '',
    container: {
      image: 'nginx:1.27-alpine',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 80, servicePort: 80, protocol: 'TCP' }],
      envVars: { SECRET_KEY: 'abc123456' },
      envSources: [],
      volumes: [],
      command: [],
      args: [],
      resources: { ...DEFAULT_RESOURCES },
    },
    compose: null,
  };

  try {
    await assert.rejects(
      () => createDeployUnit(draft, nodes, null),
      /progress deadline/,
    );
    // Verify rollback deleted deployment, service, secret and removed labels
    assert.equal(
      calls.some((c) => c[0] === 'delete' && c[1] === 'deployment'),
      true,
    );
    assert.equal(
      calls.some((c) => c[0] === 'delete' && c[1] === 'service'),
      true,
    );
    assert.equal(
      calls.some((c) => c[0] === 'delete' && c[1] === 'secret'),
      true,
    );
    assert.equal(
      calls.some((c) => c[0] === 'label' && c[1] === 'node' && c[3]?.endsWith('-')),
      true,
    );
    assert.equal(
      calls.some(
        (c) => c[0] === 'label' && c[1] === 'namespace' && c[3]?.endsWith('-'),
      ),
      true,
    );
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('auditOrphans detecta labels huérfanos en nodos y namespaces', () => {
  const nodes = [makeNode('k3s-agent1', { kployUnitIds: ['dead01'] })];
  const namespaces = [makeNs('produccion', { isManaged: true, kployIds: ['dead01'] })];
  const report = auditOrphans(nodes, namespaces, []);
  assert.equal(report.hasIssues, true);
  assert.equal(report.orphanNodeLabels.length, 1);
  assert.equal(report.orphanNamespaceLabels.length, 1);
});

test('buildZotEndpoint construye URL y authority con o sin HTTPS y puerto', () => {
  const httpCustom = buildZotEndpoint({
    host: 'http://100.64.0.50:5000/',
    https: false,
    port: 5000,
    useAuth: false,
  });
  assert.equal(httpCustom.authority, '100.64.0.50:5000');
  assert.equal(httpCustom.baseUrl, 'http://100.64.0.50:5000');

  const httpsDefault = buildZotEndpoint({
    host: 'zot.mi-red.local',
    https: true,
    port: 443,
    useAuth: false,
  });
  assert.equal(httpsDefault.authority, 'zot.mi-red.local');
  assert.equal(httpsDefault.baseUrl, 'https://zot.mi-red.local');
});

test('mergeZotIntoRegistriesYaml y checkRegistriesYamlHasZot preservan otros registries y validan auth/TLS', () => {
  const existing = `
mirrors:
  "docker.io":
    endpoint:
      - "https://mirror.local"
`;
  const cfg: ZotConfig = {
    host: '100.64.0.50',
    https: true,
    port: 5000,
    useAuth: true,
    username: 'k3s-pull',
    password: 'secret-zot-password',
    insecureSkipVerify: true,
  };

  assert.equal(checkRegistriesYamlHasZot(existing, cfg).configured, false);

  const merged = mergeZotIntoRegistriesYaml(existing, cfg);
  assert.equal(merged.includes('mirror.local'), true);
  assert.equal(merged.includes('100.64.0.50:5000'), true);
  assert.equal(merged.includes('https://100.64.0.50:5000'), true);
  assert.equal(merged.includes('insecure_skip_verify: true'), true);
  assert.equal(checkRegistriesYamlHasZot(merged, cfg).configured, true);
});

test('validateZotInK3sNodes e installZotClientOnK3sNodes validan y configuran registries.yaml por SSH', async () => {
  const nodes = [
    makeNode('k3s-agent1', { internalIp: '100.64.0.21' }),
    makeNode('k3s-agent2', { internalIp: '100.64.0.22' }),
  ];
  const cfg: ZotConfig = {
    host: '100.64.0.50',
    https: false,
    port: 5000,
    useAuth: false,
  };
  const validYaml = mergeZotIntoRegistriesYaml('', cfg);
  const sshCalls: Array<{ host: string; cmd: string; stdin?: string }> = [];

  setSshExecutorForTesting(async (host, remoteCmd, opts) => {
    sshCalls.push({ host, cmd: remoteCmd, stdin: opts.stdin });
    if (remoteCmd.includes('__MISSING__')) {
      return {
        exitCode: 0,
        stderr: '',
        stdout: host === '100.64.0.21' ? validYaml : '__MISSING__\n',
      };
    }
    return { exitCode: 0, stderr: '', stdout: '' };
  });

  try {
    const validations = await validateZotInK3sNodes(nodes, cfg, {
      user: 'tsure',
      port: 22,
    });
    assert.equal(validations[0]?.status, 'configured');
    assert.equal(validations[1]?.status, 'missing');

    await installZotClientOnK3sNodes(
      [nodes[1]!],
      cfg,
      { user: 'tsure', port: 22 },
      'my-sudo-pass',
      undefined,
      { skipReadyWait: true },
    );

    const writeCall = sshCalls.find(
      (c) =>
        c.host === '100.64.0.22' && c.cmd.includes('systemctl restart k3s-agent'),
    );
    assert.ok(writeCall);
    assert.equal(writeCall.stdin, 'my-sudo-pass\n');
    // Password must NEVER appear in the remote command string
    assert.equal(writeCall.cmd.includes('my-sudo-pass'), false);
  } finally {
    setSshExecutorForTesting(null);
  }
});

test('parseContainerfileContent extrae EXPOSE, ENV y VOLUME con continuaciones de línea', () => {
  const cf = `
# Imagen base
FROM node:22-alpine
ENV NODE_ENV=production \\
    APP_NAME="mi-api"
ENV PORT 4000
EXPOSE 4000 8443/tcp
VOLUME ["/data", "/cache"]
`;
  const meta = parseContainerfileContent(cf);
  assert.deepEqual(meta.exposePorts, [4000, 8443]);
  assert.equal(meta.envVars['NODE_ENV'], 'production');
  assert.equal(meta.envVars['APP_NAME'], 'mi-api');
  assert.equal(meta.envVars['PORT'], '4000');
  assert.deepEqual(meta.volumes, ['/data', '/cache']);
});

test('parseComposeContent detecta Containerfile automáticamente desde build: y createDeployUnit hace build+push a Zot', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kploy-cf-'));
  try {
    writeFileSync(
      join(tmpDir, 'Containerfile'),
      'FROM alpine:3.20\nENV MODE=k3s\nEXPOSE 8080\n',
      'utf8',
    );
    const composeYaml = `
services:
  backend:
    build:
      context: .
      args:
        VERSION: "1.0.0"
  cache:
    image: redis:7.4-alpine
    ports:
      - "6379"
`;
    const parsed = parseComposeContent(
      composeYaml,
      join(tmpDir, 'compose.yaml'),
    );
    const backend = parsed.services.find((s) => s.name === 'backend')!;
    assert.equal(backend.useBuild, true);
    assert.equal(backend.build?.exists, true);
    assert.equal(backend.build?.containerfileName, 'Containerfile');
    assert.equal(backend.ports[0]?.containerPort, 8080);
    assert.equal(backend.envVars['MODE'], 'k3s');

    const builderCalls: Array<{ bin: string; args: string[]; stdin?: string }> =
      [];
    setBuilderExecutorForTesting(async (binary, args, opts) => {
      builderCalls.push({ bin: binary, args, stdin: opts?.stdin });
      return { exitCode: 0, stdout: 'podman version 5.0', stderr: '' };
    });

    const kubectlCalls: string[][] = [];
    setKubectlExecutorForTesting(async (args) => {
      kubectlCalls.push(args);
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const zotCfg: ZotConfig = {
      host: '100.64.0.50',
      https: false,
      port: 5000,
      useAuth: true,
      username: 'builder',
      password: 'zot-secret-password',
    };

    const draft: DeployUnitDraft = {
      name: 'mi-stack-cf',
      namespace: 'produccion',
      kind: 'compose',
      visibility: 'internal',
      selectedAgents: ['k3s-agent1'],
      replicas: 1,
      autoReplicas: true,
      description: '',
      container: {
        image: '',
        imagePullPolicy: 'IfNotPresent',
        ports: [],
        envVars: {},
        envSources: [],
        volumes: [],
        command: [],
        args: [],
        resources: { ...DEFAULT_RESOURCES },
      },
      compose: parsed,
    };

    await createDeployUnit(draft, [makeNode('k3s-agent1')], zotCfg);

    assert.equal(
      builderCalls.some(
        (c) =>
          c.bin === 'podman' &&
          c.args[0] === 'build' &&
          c.args.includes(join(tmpDir, 'Containerfile')),
      ),
      true,
    );
    const loginCall = builderCalls.find(
      (c) => c.bin === 'podman' && c.args[0] === 'login',
    );
    assert.ok(loginCall);
    assert.equal(loginCall.stdin, 'zot-secret-password\n');
    assert.equal(
      builderCalls.some(
        (c) =>
          c.bin === 'podman' &&
          c.args[0] === 'push' &&
          c.args.includes('--tls-verify=false'),
      ),
      true,
    );
    assert.equal(
      kubectlCalls.some((c) => c[0] === 'apply' && c[1] === '-f'),
      true,
    );
  } finally {
    setBuilderExecutorForTesting(null);
    setKubectlExecutorForTesting(null);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('operación normal sin Zot: imágenes públicas y Compose con build+image despliegan sin requerir Zot', async () => {
  const emptyZot = await listZotImages(null);
  assert.deepEqual(emptyZot.images, []);
  assert.equal(emptyZot.error, null);

  const tmpDir = mkdtempSync(join(tmpdir(), 'kploy-nozot-'));
  try {
    writeFileSync(
      join(tmpDir, 'Containerfile'),
      'FROM nginx:1.27-alpine\nEXPOSE 80\n',
      'utf8',
    );
    const composeYaml = `
services:
  web:
    image: nginx:1.27-alpine
    build: .
    ports:
      - "80:80"
  redis:
    image: redis:7.4-alpine
    ports:
      - "6379"
`;
    const parsed = parseComposeContent(
      composeYaml,
      join(tmpDir, 'compose.yaml'),
      {},
      { zotAvailable: false },
    );
    const web = parsed.services.find((s) => s.name === 'web')!;
    // Falls back to public image automatically when Zot is unavailable
    assert.equal(web.useBuild, false);
    assert.equal(web.image, 'nginx:1.27-alpine');

    let builderInvoked = false;
    setBuilderExecutorForTesting(async () => {
      builderInvoked = true;
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    setKubectlExecutorForTesting(async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
    }));

    const draft: DeployUnitDraft = {
      name: 'public-stack',
      namespace: 'produccion',
      kind: 'compose',
      visibility: 'internal',
      selectedAgents: ['k3s-agent1'],
      replicas: 1,
      autoReplicas: true,
      description: '',
      container: {
        image: '',
        imagePullPolicy: 'IfNotPresent',
        ports: [],
        envVars: {},
        envSources: [],
        volumes: [],
        command: [],
        args: [],
        resources: { ...DEFAULT_RESOURCES },
      },
      compose: parsed,
    };

    const created = await createDeployUnit(
      draft,
      [makeNode('k3s-agent1')],
      null,
    );
    assert.equal(created.unitName, 'public-stack');
    assert.equal(builderInvoked, false);
  } finally {
    setBuilderExecutorForTesting(null);
    setKubectlExecutorForTesting(null);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Compose: archivo local en volumes -> ConfigMap con subPath y carpeta ./ en Containerfile se omite sin crear PVC', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kploy-files-'));
  try {
    writeFileSync(
      join(tmpDir, 'Containerfile'),
      'FROM node:22-alpine\nCOPY . /app\nEXPOSE 3000\n',
      'utf8',
    );
    writeFileSync(
      join(tmpDir, 'nginx.conf'),
      'server { listen 80; location / { return 200 "ok"; } }\n',
      'utf8',
    );

    const composeYaml = `
services:
  nodeapp:
    build: .
    image: zot.local:5000/nodeapp:1.0
    volumes:
      - ./:/app
    ports:
      - "3000"
  proxy:
    image: nginx:1.27-alpine
    ports:
      - "80:80"
    volumes:
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
`;
    const parsed = parseComposeContent(
      composeYaml,
      join(tmpDir, 'compose.yaml'),
    );

    const nodeapp = parsed.services.find((s) => s.name === 'nodeapp')!;
    // ./:/app must be omitted so it does NOT shadow /app built by Containerfile
    assert.equal(nodeapp.volumes.length, 0);
    assert.equal(
      nodeapp.warnings.some((w) => w.includes('omitido')),
      true,
    );

    const proxy = parsed.services.find((s) => s.name === 'proxy')!;
    // ./nginx.conf must become a ConfigMap file mount (stateless!)
    assert.equal(proxy.volumes.length, 0);
    assert.equal(proxy.configFiles.length, 1);
    assert.equal(
      proxy.configFiles[0]?.mountPath,
      '/etc/nginx/conf.d/default.conf',
    );
    assert.equal(proxy.configFiles[0]?.readOnly, true);
    assert.equal(
      proxy.configFiles[0]?.content.includes('return 200 "ok"'),
      true,
    );

    const draft: DeployUnitDraft = {
      name: 'node-proxy',
      namespace: 'produccion',
      kind: 'compose',
      visibility: 'internal',
      selectedAgents: ['k3s-agent1', 'k3s-agent2'],
      replicas: 2,
      autoReplicas: true,
      description: '',
      container: {
        image: '',
        imagePullPolicy: 'IfNotPresent',
        ports: [],
        envVars: {},
        envSources: [],
        volumes: [],
        command: [],
        args: [],
        resources: { ...DEFAULT_RESOURCES },
      },
      compose: parsed,
    };

    const built = buildUnitManifests(draft, 'c0f19e');
    assert.equal(built.pvcDocs.length, 0);
    assert.equal(built.configMapDocs.length, 1);
    assert.equal(built.configMapNames[0], 'node-proxy-proxy-files');

    // Because no PVC was needed, both Deployments stay RollingUpdate with 2 replicas!
    const proxyDep = built.deploymentDocs.find(
      (d) => (d as { metadata: { name: string } }).metadata.name === 'node-proxy-proxy',
    ) as {
      spec: {
        replicas: number;
        strategy: { type: string };
        template: {
          spec: {
            containers: Array<{
              volumeMounts?: Array<{ mountPath: string; subPath?: string }>;
            }>;
          };
        };
      };
    };
    assert.equal(proxyDep.spec.replicas, 2);
    assert.equal(proxyDep.spec.strategy.type, 'RollingUpdate');
    const vm = proxyDep.spec.template.spec.containers[0]?.volumeMounts?.[0];
    assert.equal(vm?.mountPath, '/etc/nginx/conf.d/default.conf');
    assert.equal(vm?.subPath, 'f0-nginx.conf');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createDeployUnit reporta segunda barra deployPercent hasta 100% y captura log de levantamiento', async () => {
  const updates: Array<{
    step: number;
    total: number;
    deployPercent?: number;
    logs?: string[];
  }> = [];

  setKubectlExecutorForTesting(async (args, opts) => {
    if (args[0] === 'rollout' && args[1] === 'status') {
      opts?.onStdout?.('Waiting for deployment "demo-app" rollout to finish...\n');
      return {
        exitCode: 0,
        stdout: 'deployment "demo-app" successfully rolled out\n',
        stderr: '',
      };
    }
    if (args[0] === 'get' && args[1] === 'pods') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'demo-app-7b9d-xyz',
                labels: { 'tsure.io/kploy-service': 'demo-app' },
              },
              spec: { nodeName: 'k3s-agent1' },
              status: { phase: 'Running', containerStatuses: [{ ready: true }] },
            },
          ],
        }),
        stderr: '',
      };
    }
    if (args[0] === 'logs') {
      return {
        exitCode: 0,
        stdout: 'Server listening on http://0.0.0.0:3000\nReady to accept traffic\n',
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  });

  const draft: DeployUnitDraft = {
    name: 'demo-app',
    namespace: 'produccion',
    kind: 'container',
    visibility: 'internal',
    selectedAgents: ['k3s-agent1'],
    replicas: 1,
    autoReplicas: true,
    description: '',
    container: {
      image: 'nginx:1.27-alpine',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 3000, servicePort: 3000, protocol: 'TCP' }],
      envVars: {},
      envSources: [],
      volumes: [],
      command: [],
      args: [],
      resources: { ...DEFAULT_RESOURCES },
    },
    compose: null,
  };

  try {
    await createDeployUnit(draft, [makeNode('k3s-agent1')], null, (upd) => {
      updates.push({
        step: upd.step,
        total: upd.total,
        deployPercent: upd.deployPercent,
        logs: upd.logs,
      });
    });

    const last = updates[updates.length - 1]!;
    assert.equal(last.step, last.total);
    assert.equal(last.deployPercent, 100);
    assert.equal(
      last.logs?.some((l) => l.includes('Server listening on http://0.0.0.0:3000')),
      true,
    );
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('diagnoseDeployFailure detecta errores de Zot/TLS, OOMKilled, CrashLoop, afinidad y conflicto de nombre', () => {
  const zotDiag = diagnoseDeployFailure({
    podSnapshots: [
      {
        name: 'api-1',
        serviceName: 'api',
        nodeName: 'k3s-agent1',
        phase: 'Pending',
        ready: false,
        restarts: 0,
        waitingReason: 'ImagePullBackOff',
        waitingMessage: 'http: server gave HTTP response to HTTPS client',
      },
    ],
  });
  assert.equal(zotDiag[0]?.code, 'ZOT_CLIENT_OR_TLS');

  const oomDiag = diagnoseDeployFailure({
    podSnapshots: [
      {
        name: 'worker-1',
        serviceName: 'worker',
        nodeName: 'k3s-agent2',
        phase: 'Running',
        ready: false,
        restarts: 3,
        terminatedReason: 'OOMKilled',
        terminatedExitCode: 137,
      },
    ],
  });
  assert.equal(oomDiag[0]?.code, 'OOM_KILLED');

  const schedDiag = diagnoseDeployFailure({
    events: [
      "[Warning] FailedScheduling: 0/2 nodes are available: 2 node(s) didn't match Pod's node affinity/selector.",
    ],
  });
  assert.equal(schedDiag[0]?.code, 'AFFINITY_CONFLICT');

  const nameDiag = diagnoseDeployFailure({
    errorMessage: 'services "mi-app" already exists',
  });
  assert.equal(nameDiag[0]?.code, 'NAME_CONFLICT');
});

test('createDeployUnit captura Auto-Diagnóstico de pods/eventos ANTES de ejecutar rollback', async () => {
  const receivedDiagnostics: string[] = [];

  setKubectlExecutorForTesting(async (args) => {
    if (args[0] === 'rollout' && args[1] === 'status') {
      throw new Error('deployment "bad-app" exceeded its progress deadline');
    }
    if (args[0] === 'get' && args[1] === 'pods') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [
            {
              metadata: {
                name: 'bad-app-abc',
                labels: { 'tsure.io/kploy-service': 'bad-app' },
              },
              spec: { nodeName: 'k3s-agent1' },
              status: {
                phase: 'Running',
                containerStatuses: [
                  {
                    ready: false,
                    restartCount: 2,
                    state: { waiting: { reason: 'CrashLoopBackOff' } },
                    lastState: { terminated: { reason: 'Error', exitCode: 1 } },
                  },
                ],
              },
            },
          ],
        }),
        stderr: '',
      };
    }
    if (args[0] === 'logs') {
      return {
        exitCode: 0,
        stdout: 'Error: Missing DATABASE_URL environment variable\n',
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
  });

  const draft: DeployUnitDraft = {
    name: 'bad-app',
    namespace: 'produccion',
    kind: 'container',
    visibility: 'internal',
    selectedAgents: ['k3s-agent1'],
    replicas: 1,
    autoReplicas: true,
    description: '',
    container: {
      image: 'node:22-alpine',
      imagePullPolicy: 'IfNotPresent',
      ports: [{ containerPort: 3000, servicePort: 3000, protocol: 'TCP' }],
      envVars: {},
      envSources: [],
      volumes: [],
      command: [],
      args: [],
      resources: { ...DEFAULT_RESOURCES },
    },
    compose: null,
  };

  try {
    await assert.rejects(
      () =>
        createDeployUnit(draft, [makeNode('k3s-agent1')], null, (upd) => {
          for (const d of upd.diagnostics ?? []) {
            receivedDiagnostics.push(d.code);
          }
        }),
      /progress deadline/,
    );
    assert.equal(receivedDiagnostics.includes('CRASH_LOOP'), true);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('Compose: shm_size ("2gb"), init: true y omisión automática de /app/node_modules + pullSecret Zot sin TLS', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kploy-apirut-'));
  try {
    writeFileSync(
      join(tmpDir, 'Containerfile'),
      'FROM node:22-bookworm\nEXPOSE 3000 6080\n',
      'utf8',
    );
    const composeYaml = `
services:
  api-rut:
    build:
      context: .
      dockerfile: Containerfile
    init: true
    shm_size: "2gb"
    ports:
      - "3000:3000"
      - "6080:6080"
    volumes:
      - .:/app
      - api_rut_node_modules:/app/node_modules
volumes:
  api_rut_node_modules:
`;
    const parsed = parseComposeContent(
      composeYaml,
      join(tmpDir, 'compose.yaml'),
    );
    const svc = parsed.services[0]!;
    assert.equal(svc.shmSize, '2Gi');
    assert.equal(svc.init, true);
    assert.equal(svc.volumes.length, 0);
    assert.equal(
      svc.warnings.some((w) => w.includes('node_modules')),
      true,
    );

    // Switch to existing Zot image without building -> should still auto-attach pullSecret
    const zotCfg: ZotConfig = {
      host: '100.64.0.15',
      https: false,
      port: 5000,
      useAuth: true,
      username: 'admin',
      password: 'zot-http-password',
    };
    const draft: DeployUnitDraft = {
      name: 'api-rut',
      namespace: 'flotip',
      kind: 'compose',
      visibility: 'internal',
      selectedAgents: ['k3s-agent1', 'k3s-agent2'],
      replicas: 2,
      autoReplicas: true,
      description: '',
      container: {
        image: '',
        imagePullPolicy: 'IfNotPresent',
        ports: [],
        envVars: {},
        envSources: [],
        volumes: [],
        command: [],
        args: [],
        resources: { ...DEFAULT_RESOURCES },
      },
      compose: {
        ...parsed,
        services: [{ ...svc, useBuild: false, image: '100.64.0.15:5000/api-rut:latest' }],
      },
    };

    const built = buildUnitManifests(draft, 'd0c412', zotCfg);
    assert.equal(built.pvcDocs.length, 0);
    assert.equal(built.secretNames.includes('api-rut-regcred'), true);

    const dep = built.deploymentDocs[0] as {
      spec: {
        replicas: number;
        template: {
          spec: {
            shareProcessNamespace?: boolean;
            imagePullSecrets?: Array<{ name: string }>;
            volumes?: Array<{ name: string; emptyDir?: { medium?: string; sizeLimit?: string } }>;
            containers: Array<{ volumeMounts?: Array<{ name: string; mountPath: string }> }>;
          };
        };
      };
    };
    assert.equal(dep.spec.replicas, 2);
    assert.equal(dep.spec.template.spec.shareProcessNamespace, true);
    assert.equal(dep.spec.template.spec.imagePullSecrets?.[0]?.name, 'api-rut-regcred');
    const shmVol = dep.spec.template.spec.volumes?.find((v) => v.name === 'dshm');
    assert.equal(shmVol?.emptyDir?.medium, 'Memory');
    assert.equal(shmVol?.emptyDir?.sizeLimit, '2Gi');
    assert.equal(
      dep.spec.template.spec.containers[0]?.volumeMounts?.some(
        (m) => m.name === 'dshm' && m.mountPath === '/dev/shm',
      ),
      true,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('saveZotConfig y loadZotConfig persisten credenciales Zot y nodos configurados entre reinicios', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'kploy-zotcfg-'));
  const prevEnv = process.env['KPLOY_ZOT_CONFIG_PATH'];
  process.env['KPLOY_ZOT_CONFIG_PATH'] = join(tmpDir, 'zot.json');
  try {
    saveZotConfig({
      host: '100.64.0.15',
      https: false,
      port: 5000,
      useAuth: true,
      username: 'admin',
      password: 'my-zot-password',
      sshUser: 'tsure',
      sshPort: 22,
      configuredAuthority: '100.64.0.15:5000',
      configuredNodes: ['k3s-agent1', 'k3s-agent2'],
    });
    const loaded = loadZotConfig();
    assert.ok(loaded);
    assert.equal(loaded.host, '100.64.0.15');
    assert.equal(loaded.useAuth, true);
    assert.equal(loaded.username, 'admin');
    assert.equal(loaded.password, 'my-zot-password');
    assert.deepEqual(loaded.configuredNodes, ['k3s-agent1', 'k3s-agent2']);
    assert.equal(loaded.configuredAuthority, '100.64.0.15:5000');
  } finally {
    if (prevEnv === undefined) delete process.env['KPLOY_ZOT_CONFIG_PATH'];
    else process.env['KPLOY_ZOT_CONFIG_PATH'] = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('métricas de CPU/RAM: parseo Kubernetes y enrichNodesWithMetrics vía kubelet stats/summary', async () => {
  assert.equal(parseK8sCpuToMilli('2'), 2000);
  assert.equal(parseK8sCpuToMilli('500m'), 500);
  assert.equal(parseK8sMemoryToBytes('4009852Ki'), 4009852 * 1024);
  assert.equal(formatCpuShort(2000), '2c');
  assert.equal(formatCpuShort(635), '635m');
  assert.equal(formatBytesShort(1024 ** 3 * 2.5), '2.5Gi');
  assert.equal(renderUsageBar(50, 8), '████░░░░');

  const node = makeNode('k3s-agent1', {
    cpuCapacityMilli: 2000,
    memCapacityBytes: 4 * 1024 ** 3,
  });

  setKubectlExecutorForTesting(async (args) => {
    assert.equal(
      args.includes('/api/v1/nodes/k3s-agent1/proxy/stats/summary'),
      true,
    );
    return {
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        node: {
          cpu: { usageNanoCores: 600_000_000 },
          memory: { workingSetBytes: 1 * 1024 ** 3 },
        },
      }),
    };
  });

  try {
    const [enriched] = await enrichNodesWithMetrics([node]);
    assert.equal(enriched?.metrics?.cpuUsedMilli, 600);
    assert.equal(enriched?.metrics?.cpuPercent, 30);
    assert.equal(enriched?.metrics?.memPercent, 25);
  } finally {
    setKubectlExecutorForTesting(null);
  }
});

test('deleteDeployUnit con deepClean ejecuta limpieza completa en 8 pasos con log y barra de progreso', async () => {
  const kubectlCalls: string[][] = [];
  const progressSteps: number[] = [];
  let lastLogs: string[] = [];

  setKubectlExecutorForTesting(async (args) => {
    kubectlCalls.push(args);
    if (args[0] === 'get') {
      return { exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  });

  const unit = {
    id: '44f0be',
    name: 'rut',
    namespace: 'flotip',
    kind: 'compose' as const,
    visibility: 'exposed' as const,
    health: 'Healthy' as const,
    paused: false,
    desiredReplicas: 1,
    readyReplicas: 1,
    allowedAgents: ['k3s-agent1'],
    runningAgents: ['k3s-agent1'],
    serviceName: 'rut',
    serviceType: 'NodePort' as const,
    clusterIp: '10.43.0.10',
    nodePorts: [30080],
    portsSummary: '3000->30080',
    internalUrls: ['http://rut:3000'],
    nodePortUrls: ['http://100.64.0.17:30080'],
    imageSummary: '1 svcs (api-rut)',
    servicesCount: 1,
    hasPersistence: false,
    envSecretNames: ['rut-api-rut-env'],
    envKeyCount: 4,
    description: '',
    entrypointService: 'api-rut',
    dnsMode: 'prefixed' as const,
    subServices: [
      {
        serviceName: 'api-rut',
        deploymentName: 'rut-api-rut',
        image: 'nginx:1.27-alpine',
        desiredReplicas: 1,
        readyReplicas: 1,
        availableReplicas: 1,
        ports: [],
        internalDns: 'rut-api-rut:3000',
        volumes: [],
        isEntrypoint: true,
        pods: [],
      },
    ],
    createdAt: '5m',
  };

  try {
    await deleteDeployUnit(
      unit,
      (upd) => {
        progressSteps.push(upd.step);
        if (upd.logs) lastLogs = upd.logs;
      },
      {
        deepClean: true,
        zotConfig: null,
        allNodes: [makeNode('k3s-agent1', { kployUnitIds: ['44f0be'] })],
      },
    );

    assert.equal(Math.max(...progressSteps), 8);
    assert.equal(
      kubectlCalls.some(
        (c) => c[0] === 'delete' && c[1] === 'deployments' && c.includes('--wait=true'),
      ),
      true,
    );
    assert.equal(
      kubectlCalls.some((c) => c[0] === 'delete' && c[1] === 'replicasets'),
      true,
    );
    assert.equal(
      kubectlCalls.some((c) => c[0] === 'delete' && c[1] === 'configmaps'),
      true,
    );
    assert.equal(
      lastLogs.some((l) => l.includes('0 recursos residuales')),
      true,
    );
  } finally {
    setKubectlExecutorForTesting(null);
  }
});
