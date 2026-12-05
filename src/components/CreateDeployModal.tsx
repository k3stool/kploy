import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { createDeployUnit } from '../services/deploys.js';
import { buildZotEndpoint } from '../services/zot.js';
import type {
  ComposeUnitSpec,
  ContainerUnitSpec,
  DeployUnitDraft,
  DeployUnitKind,
  NamespaceMeta,
  NodeAgentInfo,
  ProgressUpdate,
  VisibilityMode,
  ZotConfig,
} from '../types/k8s.js';
import { composeHasPersistence } from '../utils/composeParser.js';
import {
  formatBytesShort,
  usageColor,
} from '../utils/metrics.js';
import {
  buildInternalServiceName,
  DEFAULT_RESOURCES,
  evaluateAgentEligibility,
  formatVisibilityLabel,
  getSelectableNamespaces,
  sanitizeDeployName,
  sanitizeDeployNameLive,
  validateDeployName,
  validateImageRef,
} from '../utils/validation.js';
import { ComposeConfigModal } from './ComposeConfigModal.js';
import { ContainerConfigModal } from './ContainerConfigModal.js';
import { ProgressView } from './ProgressView.js';

export interface CreateDeployModalProps {
  agents: NodeAgentInfo[];
  allNodes: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  zotConfig: ZotConfig | null;
  onDone: (message: string) => void;
  onCancel: () => void;
}

const VISIBILITIES: VisibilityMode[] = ['none', 'internal', 'exposed'];

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

export const CreateDeployModal: React.FC<CreateDeployModalProps> = ({
  agents,
  allNodes,
  namespaces,
  zotConfig,
  onDone,
  onCancel,
}) => {
  // Strictly environment namespaces (tsure.io/managed=true) + default as sole exception
  const selectableNamespaces = useMemo(
    () => getSelectableNamespaces(namespaces),
    [namespaces],
  );

  const [rawName, setRawName] = useState('');
  const [nsIndex, setNsIndex] = useState(0);
  const [visibility, setVisibility] = useState<VisibilityMode>('internal');
  const [kind, setKind] = useState<DeployUnitKind>('container');
  const [useZotPullAuth, setUseZotPullAuth] = useState<boolean>(false);

  const [containerSpec, setContainerSpec] = useState<ContainerUnitSpec>({
    image: '',
    imagePullPolicy: 'IfNotPresent',
    ports: [{ containerPort: 80, servicePort: 80, protocol: 'TCP' }],
    envVars: {},
    envSources: [],
    volumes: [],
    command: [],
    args: [],
    resources: { ...DEFAULT_RESOURCES },
  });
  const [composeSpec, setComposeSpec] = useState<ComposeUnitSpec | null>(null);

  const selectedNamespace = selectableNamespaces[nsIndex] ?? null;
  const eligibilityList = useMemo(
    () => evaluateAgentEligibility(agents, selectedNamespace),
    [agents, selectedNamespace],
  );

  const eligibleAgentNames = useMemo(
    () => eligibilityList.filter((e) => e.eligible).map((e) => e.node.name),
    [eligibilityList],
  );

  const hasPersistence =
    kind === 'container'
      ? containerSpec.volumes.length > 0
      : composeHasPersistence(composeSpec);

  const [selectedAgents, setSelectedAgents] = useState<string[]>(() =>
    eligibleAgentNames.length > 0 ? [eligibleAgentNames[0]!] : [],
  );

  // Filter selected agents when namespace compatibility changes or persistence forces 1 agent
  const effectiveSelectedAgents = useMemo(() => {
    const valid = selectedAgents.filter((name) =>
      eligibleAgentNames.includes(name),
    );
    const list =
      valid.length > 0
        ? valid
        : eligibleAgentNames.length > 0
          ? [eligibleAgentNames[0]!]
          : [];
    return hasPersistence ? list.slice(0, 1) : list;
  }, [selectedAgents, eligibleAgentNames, hasPersistence]);

  // Automatic replicas coupled to selected agents: 1 agent -> 1 replica, 2 agents -> 2 replicas
  const effectiveReplicas = hasPersistence
    ? 1
    : Math.max(1, effectiveSelectedAgents.length);

  // Natural linear navigation with ↑/↓ across all interactive rows:
  // 0: Nombre
  // 1: Namespace
  // 2: Visibilidad
  // 3: Tipo unidad ([ Contenedor | Compose ])
  // 4 .. 4 + agents.length - 1: Agentes (lista)
  // 4 + agents.length: [ Desplegar unidad ]
  const firstAgentRow = 4;
  const deployButtonRow = firstAgentRow + eligibilityList.length;
  const [cursor, setCursor] = useState(0);

  const [subModal, setSubModal] = useState<null | 'container' | 'compose'>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Deployment progress state
  const [deploying, setDeploying] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [deployDone, setDeployDone] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deploySummary, setDeploySummary] = useState<string | null>(null);

  const sanitizedName = sanitizeDeployName(rawName);

  const toggleAgent = (agentName: string, eligible: boolean) => {
    if (!eligible) return;
    setValidationError(null);
    if (hasPersistence) {
      setSelectedAgents([agentName]);
      return;
    }
    setSelectedAgents((prev) => {
      const current = prev.filter((a) => eligibleAgentNames.includes(a));
      if (current.includes(agentName)) {
        if (current.length <= 1) {
          setValidationError('Debes mantener al menos 1 agente seleccionado.');
          return current;
        }
        return current.filter((a) => a !== agentName);
      }
      return [...current, agentName];
    });
  };

  const launchDeploy = () => {
    const nameCheck = validateDeployName(rawName);
    if (!nameCheck.valid) {
      setValidationError(nameCheck.error ?? 'Nombre de deploy inválido.');
      setCursor(0);
      return;
    }
    if (!selectedNamespace) {
      setValidationError('No hay ningún namespace del entorno disponible.');
      return;
    }
    if (effectiveSelectedAgents.length === 0) {
      setValidationError('Selecciona al menos un agente Ready compatible.');
      return;
    }

    if (kind === 'container') {
      const imgCheck = validateImageRef(containerSpec.image);
      if (!imgCheck.valid) {
        setValidationError(
          imgCheck.error ??
            'Configura primero la imagen pulsando Enter sobre Contenedor.',
        );
        setCursor(3);
        return;
      }
    } else {
      if (!composeSpec || composeSpec.services.length === 0) {
        setValidationError(
          'Carga un archivo Compose pulsando Enter sobre Compose.',
        );
        setCursor(3);
        return;
      }
      const invalidBuild = composeSpec.services.find(
        (s) => s.useBuild && (!s.build || !s.build.exists),
      );
      if (invalidBuild) {
        setValidationError(
          `El servicio "${invalidBuild.name}" no tiene un ${invalidBuild.build?.containerfileName ?? 'Containerfile'} válido en disco.`,
        );
        setCursor(3);
        return;
      }
      const needsZotBuild = composeSpec.services.some(
        (s) => s.useBuild && s.build,
      );
      if (needsZotBuild && !zotConfig) {
        setValidationError(
          'El Compose tiene Containerfile para construir y subir a Zot: configura Zot primero con (g) o reemplaza por imagen en Compose.',
        );
        setCursor(3);
        return;
      }
      const missingImg = composeSpec.services.find(
        (s) => !s.useBuild && !s.image.trim(),
      );
      if (missingImg) {
        setValidationError(
          `El servicio "${missingImg.name}" no tiene imagen asignada. Entra a Compose para elegirla.`,
        );
        setCursor(3);
        return;
      }
    }

    const draft: DeployUnitDraft = {
      name: nameCheck.normalized,
      namespace: selectedNamespace.name,
      kind,
      visibility,
      selectedAgents: effectiveSelectedAgents,
      replicas: effectiveReplicas,
      autoReplicas: true,
      container: containerSpec,
      compose: composeSpec,
      description: '',
      useZotPullAuth,
    };

    setValidationError(null);
    setDeploying(true);
    setDeployDone(false);
    setDeployError(null);
    setProgress(null);

    createDeployUnit(draft, allNodes, zotConfig, (upd) => setProgress(upd))
      .then(({ unitId, unitName }) => {
        const svcHint =
          visibility === 'none'
            ? 'Sin Service externo (Ninguno)'
            : `Service "${unitName}" (${visibility === 'exposed' ? 'NodePort' : 'ClusterIP'})`;
        setDeploySummary(
          `Unidad "${unitName}" (${unitId}) activa en ${selectedNamespace.name} · ${effectiveReplicas} réplica(s) · ${svcHint}`,
        );
        setDeployDone(true);
      })
      .catch((err) => {
        setDeployError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (subModal !== null) return;

    if (deploying) {
      if ((deployDone || deployError) && (key.return || key.escape)) {
        if (deployDone) {
          onDone(`Deploy "${sanitizedName}" desplegado correctamente.`);
        } else {
          setDeploying(false);
          setDeployError(null);
        }
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }

    // Natural ↑/↓ navigation across all sections
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      setValidationError(null);
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(deployButtonRow, c + 1));
      setValidationError(null);
      return;
    }

    // Row 0: Nombre (auto-sanitizes spaces -> "-")
    if (cursor === 0) {
      if (key.backspace || key.delete) {
        setRawName((prev) => prev.slice(0, -1));
        setValidationError(null);
        return;
      }
      if (key.return) {
        setCursor(1);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setRawName((prev) => sanitizeDeployNameLive(prev + input));
        setValidationError(null);
      }
      return;
    }

    // Row 1: Namespace (←/→)
    if (cursor === 1) {
      if (key.leftArrow || key.rightArrow) {
        if (selectableNamespaces.length > 0) {
          const delta = key.rightArrow ? 1 : -1;
          setNsIndex(
            (i) =>
              (i + delta + selectableNamespaces.length) %
              selectableNamespaces.length,
          );
        }
      } else if (key.return) {
        setCursor(2);
      }
      return;
    }

    // Row 2: Visibilidad (←/→)
    if (cursor === 2) {
      if (key.leftArrow || key.rightArrow) {
        const idx = VISIBILITIES.indexOf(visibility);
        const delta = key.rightArrow ? 1 : -1;
        setVisibility(
          VISIBILITIES[(idx + delta + VISIBILITIES.length) % VISIBILITIES.length]!,
        );
      } else if (key.return) {
        setCursor(3);
      }
      return;
    }

    // Row 3: Tipo unidad 1x2 switch ([ Contenedor | Compose ])
    if (cursor === 3) {
      if (key.leftArrow) {
        setKind('container');
        return;
      }
      if (key.rightArrow) {
        setKind('compose');
        return;
      }
      if (key.return) {
        setSubModal(kind);
      }
      return;
    }

    // Rows 4..: Agentes en modo lista
    if (cursor >= firstAgentRow && cursor < deployButtonRow) {
      const entry = eligibilityList[cursor - firstAgentRow];
      if (!entry) return;
      if (input === ' ' || key.return) {
        toggleAgent(entry.node.name, entry.eligible);
      }
      return;
    }

    // Final row: Botón Desplegar
    if (cursor === deployButtonRow && key.return) {
      launchDeploy();
    }
  });

  if (deploying) {
    return (
      <ProgressView
        title={`Desplegando unidad "${sanitizedName || 'nueva'}" (${kind === 'compose' ? 'Compose' : 'Contenedor'})`}
        progress={progress}
        done={deployDone}
        error={deployError}
        summary={deploySummary}
        showDeployBar
      />
    );
  }

  if (subModal === 'container') {
    return (
      <ContainerConfigModal
        value={containerSpec}
        useZotPullAuth={useZotPullAuth}
        zotConfig={zotConfig}
        onSave={(nextSpec, nextUseZotPullAuth) => {
          setContainerSpec(nextSpec);
          setUseZotPullAuth(nextUseZotPullAuth);
          setSubModal(null);
        }}
        onCancel={() => setSubModal(null)}
      />
    );
  }

  if (subModal === 'compose') {
    return (
      <ComposeConfigModal
        unitName={sanitizedName}
        value={composeSpec}
        zotConfig={zotConfig}
        onSave={(nextCompose) => {
          setComposeSpec(nextCompose);
          setSubModal(null);
        }}
        onCancel={() => setSubModal(null)}
      />
    );
  }

  // Build read-only preview rows for Section [3]
  const previewName = sanitizedName || '<nombre>';
  const previewRows: Array<{
    name: string;
    image: string;
    ports: string;
    env: string;
    persistence: string;
    isEntry: boolean;
  }> =
    kind === 'container'
      ? [
          {
            name: previewName,
            image: containerSpec.image || '(pendiente — Enter en Contenedor)',
            ports:
              containerSpec.ports.length > 0
                ? containerSpec.ports.map((p) => String(p.containerPort)).join(',')
                : '—',
            env: `${Object.keys(containerSpec.envVars).length} vars`,
            persistence:
              containerSpec.volumes.length > 0
                ? containerSpec.volumes
                    .map((v) => `${v.size}->${v.mountPath}`)
                    .join(', ')
                : '— (stateless)',
            isEntry: true,
          },
        ]
      : composeSpec
        ? composeSpec.services.map((svc) => {
            const pParts: string[] = [];
            if (svc.configFiles.length > 0) {
              pParts.push(`${svc.configFiles.length} archivo(s) ConfigMap`);
            }
            if (svc.volumes.length > 0) {
              pParts.push(
                svc.volumes.map((v) => `${v.size}->${v.mountPath}`).join(', '),
              );
            }
            return {
              name: svc.name,
              image:
                svc.useBuild && svc.build
                  ? `🔨 ${svc.build.containerfileName} -> ${zotConfig ? buildZotEndpoint(zotConfig).authority : 'Zot (sin config)'}`
                  : svc.image || '(FALTA IMAGEN)',
              ports:
                svc.ports.length > 0
                  ? svc.ports.map((p) => String(p.containerPort)).join(',')
                  : '—',
              env: `${Object.keys({ ...composeSpec.globalEnvVars, ...svc.envVars }).length} vars`,
              persistence: pParts.length > 0 ? pParts.join(' · ') : '—',
              isEntry: svc.name === composeSpec.entrypointService,
            };
          })
        : [];

  const mainPort =
    kind === 'container'
      ? (containerSpec.ports[0]?.servicePort ?? 80)
      : (composeSpec?.entrypointPort ?? 80);

  const servicePreview =
    visibility === 'none'
      ? 'Ninguno (sin Service externo)'
      : visibility === 'internal'
        ? `${previewName} (ClusterIP · http://${previewName}:${mainPort})`
        : `${previewName} (NodePort · http://<ip-nodo>:30xxx + http://${previewName}:${mainPort})`;

  const internalNetPreview =
    kind === 'compose' && composeSpec && composeSpec.services.length > 1
      ? composeSpec.services
          .map((s) => {
            const dns = buildInternalServiceName(
              previewName,
              s.name,
              composeSpec.dnsMode,
            );
            const p = s.ports[0]?.servicePort ?? s.ports[0]?.containerPort;
            return p ? `${dns}:${p}` : dns;
          })
          .join('  │  ')
      : null;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        kploy · Nuevo deploy (unidad)
      </Text>

      {/* [1] IDENTIDAD Y VISIBILIDAD */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [1] IDENTIDAD Y VISIBILIDAD
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        {/* Row 0: Nombre */}
        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}Nombre:      {' '}
          <Text color="green">{rawName || ''}</Text>
          {cursor === 0 ? <Text color="yellow">█</Text> : null}
          {!rawName ? (
            <Text dimColor> (sin espacios: se convierten en &quot;-&quot;)</Text>
          ) : (
            <Text dimColor>  → Service: {sanitizedName || '-'}</Text>
          )}
        </Text>

        {/* Row 1: Namespace */}
        <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
          {cursor === 1 ? '▸ ' : '  '}Namespace:   {' '}
          <Text color="green">
            {selectedNamespace ? selectedNamespace.name : '(ninguno)'}
          </Text>
          <Text dimColor>
            {' '}
            [←→] (
            {selectedNamespace?.isManaged
              ? 'k3access'
              : selectedNamespace?.isDefault
                ? 'excepción default'
                : '-'}
            {selectedNamespace?.nodeSelector
              ? ` · afinidad: ${selectedNamespace.nodeSelector}`
              : ''}
            )
          </Text>
        </Text>

        {/* Row 2: Visibilidad */}
        <Box>
          <Text color={cursor === 2 ? 'cyan' : 'white'} bold={cursor === 2}>
            {cursor === 2 ? '▸ ' : '  '}Visibilidad: {' '}
          </Text>
          {VISIBILITIES.map((v) => {
            const active = visibility === v;
            const label =
              v === 'none'
                ? 'Ninguno'
                : v === 'internal'
                  ? 'Interno (ClusterIP)'
                  : 'Expuesto (NodePort)';
            return (
              <Text
                key={v}
                color={active ? 'green' : 'gray'}
                bold={active}
              >
                [{active ? '● ' : '○ '}
                {label}]{'  '}
              </Text>
            );
          })}
        </Box>

        {/* Row 3: Switch 1x2 Contenedor / Compose */}
        <Box marginTop={0} flexDirection="column">
          <Box>
            <Text color={cursor === 3 ? 'cyan' : 'white'} bold={cursor === 3}>
              {cursor === 3 ? '▸ ' : '  '}Tipo unidad: {' '}
            </Text>
            <Text
              color={kind === 'container' ? 'green' : 'gray'}
              bold={kind === 'container'}
            >
              ┌─────────────────┬─────────────────┐
            </Text>
          </Box>
          <Box>
            <Text>                </Text>
            <Text color={kind === 'container' ? 'green' : 'gray'}>│ </Text>
            <Text
              color={kind === 'container' ? 'green' : 'gray'}
              bold={kind === 'container'}
            >
              {kind === 'container' ? '● Contenedor   ' : '○ Contenedor   '}
            </Text>
            <Text color="gray"> │ </Text>
            <Text
              color={kind === 'compose' ? 'green' : 'gray'}
              bold={kind === 'compose'}
            >
              {kind === 'compose' ? '● Compose      ' : '○ Compose      '}
            </Text>
            <Text color={kind === 'compose' ? 'green' : 'gray'}> │</Text>
            <Text dimColor>  (←→ elegir · Enter configurar)</Text>
          </Box>
          <Box>
            <Text>                </Text>
            <Text dimColor>└─────────────────┴─────────────────┘</Text>
          </Box>
        </Box>
      </Box>

      {/* [2] AGENTES DE DESPLIEGUE (modo lista) */}
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text bold color="white">
            [2] AGENTES DE DESPLIEGUE
          </Text>
          <Text dimColor>{'  ·  '}</Text>
          <Text bold color="cyan">
            Réplicas: {effectiveReplicas} (automático)
          </Text>
        </Box>
        <Text dimColor>{'─'.repeat(78)}</Text>

        {eligibilityList.map((entry, idx) => {
          const rowIdx = firstAgentRow + idx;
          const focused = cursor === rowIdx;
          const checked = effectiveSelectedAgents.includes(entry.node.name);
          const statusColor = entry.node.ready ? 'green' : 'red';
          const m = entry.node.metrics;
          return (
            <Text
              key={entry.node.name}
              color={
                focused
                  ? 'cyan'
                  : !entry.eligible
                    ? 'gray'
                    : checked
                      ? 'green'
                      : 'white'
              }
              bold={focused}
              wrap="truncate-end"
            >
              {focused ? '▸ ' : '  '}
              {checked ? '[x]' : '[ ]'}{' '}
              {pad(entry.node.name, 14)}{' '}
              <Text color={statusColor}>
                {entry.node.ready ? '● Ready  ' : '○ NotRdy '}
              </Text>
              {m ? (
                <>
                  <Text dimColor>CPU:</Text>
                  <Text color={usageColor(m.cpuPercent)}>
                    {String(m.cpuPercent).padStart(2, ' ')}%
                  </Text>
                  <Text dimColor> RAM:</Text>
                  <Text color={usageColor(m.memPercent)}>
                    {formatBytesShort(m.memUsedBytes)}/
                    {formatBytesShort(m.memCapacityBytes)} ({m.memPercent}%)
                  </Text>{' '}
                </>
              ) : (
                <Text dimColor>{pad(entry.node.internalIp, 15)} </Text>
              )}
              <Text color={entry.eligible ? 'green' : 'yellow'}>
                {entry.eligible ? 'compatible' : entry.reasons.join(', ')}
              </Text>
            </Text>
          );
        })}

        {hasPersistence ? (
          <Text color="yellow">
            ⚠ Persistencia local-path activa: limitado a 1 agente / 1 réplica para evitar bloqueo RWO.
          </Text>
        ) : null}
      </Box>

      {/* [3] VISTA PREVIA DE LA UNIDAD (solo lectura) */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [3] VISTA PREVIA DE LA UNIDAD (solo lectura) ·{' '}
          {previewRows.length} contenedor(es)
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>
        <Text>
          <Text dimColor>Service principal: </Text>
          <Text color="cyan">{servicePreview}</Text>
        </Text>
        <Text>
          <Text dimColor>Contrato tsure.io: </Text>
          <Text>
            tsure.io/kploy-&lt;id&gt;=true · Protección en k3access:{' '}
            <Text color={selectedNamespace?.isManaged ? 'green' : 'yellow'}>
              {selectedNamespace?.isManaged ? 'Sí' : 'No (excepción default)'}
            </Text>
          </Text>
        </Text>
        {internalNetPreview ? (
          <Text wrap="truncate-end">
            <Text dimColor>Red interna DNS:   </Text>
            <Text color="blue">{internalNetPreview}</Text>
          </Text>
        ) : null}

        <Box flexDirection="column" marginTop={0}>
          <Text bold dimColor>
            {pad('CONTENEDOR', 16)} {pad('IMAGEN', 28)} {pad('PUERTOS', 9)}{' '}
            {pad('ENV', 8)} PERSISTENCIA
          </Text>
          {previewRows.length === 0 ? (
            <Text color="yellow">
              (Aún no has cargado un Compose — selecciona Compose arriba y pulsa Enter)
            </Text>
          ) : (
            previewRows.slice(0, 5).map((row) => (
              <Text key={row.name} wrap="truncate-end">
                <Text color={row.isEntry ? 'green' : 'white'}>
                  {pad(`${row.name}${row.isEntry && kind === 'compose' ? ' ★' : ''}`, 16)}
                </Text>{' '}
                <Text color={row.image.startsWith('(') ? 'yellow' : 'cyan'}>
                  {pad(row.image, 28)}
                </Text>{' '}
                {pad(row.ports, 9)} {pad(row.env, 8)}{' '}
                <Text dimColor={row.persistence.startsWith('—')}>
                  {row.persistence}
                </Text>
              </Text>
            ))
          )}
          {previewRows.length > 5 ? (
            <Text dimColor>... y {previewRows.length - 5} contenedor(es) más</Text>
          ) : null}
        </Box>
      </Box>

      {validationError ? (
        <Box marginTop={1}>
          <Text color="red" bold>
            ✗ {validationError}
          </Text>
        </Box>
      ) : null}

      {/* Botón desplegar */}
      <Box marginTop={1} flexDirection="column">
        <Text
          color={cursor === deployButtonRow ? 'green' : 'white'}
          bold={cursor === deployButtonRow}
        >
          {cursor === deployButtonRow ? '▸ ' : '  '}[ ✓ Desplegar unidad ({formatVisibilityLabel(visibility)} · {effectiveReplicas} réplica(s)) ]
        </Text>
        <Text dimColor>
          ↑↓: recorrer secciones · ←→: cambiar opción · Espacio: marcar agente · Enter: abrir/desplegar · Esc: cancelar
        </Text>
      </Box>
    </Box>
  );
};
