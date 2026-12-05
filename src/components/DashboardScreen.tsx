import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import {
  listDeployUnits,
  restartUnit,
  setUnitPaused,
} from '../services/deploys.js';
import {
  enrichNodesWithMetrics,
  getWorkerAgents,
  listNamespacesMeta,
  listNodes,
} from '../services/nodes.js';
import { loadZotConfig, testZotServer } from '../services/zot.js';
import type {
  DeployUnitInfo,
  NamespaceMeta,
  NodeAgentInfo,
  PreFlightResult,
  ProgressUpdate,
  ZotConfig,
} from '../types/k8s.js';
import {
  formatBytesShort,
  formatCpuShort,
  renderUsageBar,
  usageColor,
} from '../utils/metrics.js';
import { formatVisibilityLabel } from '../utils/validation.js';
import { AgentsAuditModal } from './AgentsAuditModal.js';
import { CreateDeployModal } from './CreateDeployModal.js';
import { DeleteDeployModal } from './DeleteDeployModal.js';
import { EditDeployModal } from './EditDeployModal.js';
import { EnvModal } from './EnvModal.js';
import { FooterBar, type FooterShortcut } from './FooterBar.js';
import { Header } from './Header.js';
import { InspectDeployModal } from './InspectDeployModal.js';
import { ProgressView } from './ProgressView.js';
import { ZotConfigModal } from './ZotConfigModal.js';

export interface DashboardScreenProps {
  preFlight: PreFlightResult;
}

type ActiveModal =
  | null
  | 'create'
  | 'inspect'
  | 'edit'
  | 'move'
  | 'env'
  | 'zot'
  | 'audit'
  | 'delete'
  | 'progress';

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

function healthColor(health: DeployUnitInfo['health']): string {
  switch (health) {
    case 'Healthy':
      return 'green';
    case 'Paused':
      return 'gray';
    case 'Pending':
      return 'yellow';
    default:
      return 'red';
  }
}

export const DashboardScreen: React.FC<DashboardScreenProps> = ({
  preFlight,
}) => {
  const { exit } = useApp();
  const { columns } = useWindowSize();
  const wide = (columns || 100) >= 110;

  const [nodes, setNodes] = useState<NodeAgentInfo[]>(preFlight.nodes);
  const [namespaces, setNamespaces] = useState<NamespaceMeta[]>(
    preFlight.namespaces,
  );
  const [units, setUnits] = useState<DeployUnitInfo[]>([]);
  const [zotConfig, setZotConfig] = useState<ZotConfig | null>(() =>
    loadZotConfig(),
  );
  const [zotState, setZotState] = useState<'none' | 'checking' | 'ok' | 'error'>(
    () => (loadZotConfig() ? 'checking' : 'none'),
  );
  const [cursor, setCursor] = useState(0);
  const [refreshing, setRefreshing] = useState(true);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [modal, setModal] = useState<ActiveModal>(null);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  // Quick operation progress (pause/resume/restart)
  const [opTitle, setOpTitle] = useState('');
  const [opProgress, setOpProgress] = useState<ProgressUpdate | null>(null);
  const [opDone, setOpDone] = useState(false);
  const [opError, setOpError] = useState<string | null>(null);

  const refreshData = useCallback(async () => {
    setRefreshing(true);
    try {
      const [baseNodes, freshNamespaces] = await Promise.all([
        listNodes(),
        listNamespacesMeta(),
      ]);
      const [freshNodes, freshUnits] = await Promise.all([
        enrichNodesWithMetrics(baseNodes),
        listDeployUnits(baseNodes),
      ]);
      setNodes(freshNodes);
      setNamespaces(freshNamespaces);
      setUnits(freshUnits);
      setCursor((c) =>
        freshUnits.length === 0 ? 0 : Math.min(c, freshUnits.length - 1),
      );
      setLastSync(new Date());
    } catch (err) {
      setStatusMessage({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  // Auto-verify saved Zot session in background on startup and whenever config changes
  useEffect(() => {
    if (!zotConfig) {
      setZotState('none');
      return;
    }
    let active = true;
    setZotState('checking');
    testZotServer(zotConfig).then((res) => {
      if (!active) return;
      setZotState(res.ok ? 'ok' : 'error');
    });
    return () => {
      active = false;
    };
  }, [zotConfig]);

  useEffect(() => {
    if (modal !== null) return;
    const timer = setInterval(() => {
      void refreshData();
    }, 5_000);
    return () => clearInterval(timer);
  }, [modal, refreshData]);

  const selectedUnit = units[cursor] ?? null;
  const workerAgents = getWorkerAgents(nodes);
  const schedulableAgents = workerAgents.length > 0 ? workerAgents : nodes;

  const triggerOp = (title: string, fn: () => Promise<void>) => {
    setOpTitle(title);
    setOpProgress(null);
    setOpDone(false);
    setOpError(null);
    setModal('progress');
    fn()
      .then(() => setOpDone(true))
      .catch((err) =>
        setOpError(err instanceof Error ? err.message : String(err)),
      );
  };

  useInput((input, key) => {
    if (modal === 'progress') {
      if ((opDone || opError) && (key.return || key.escape)) {
        const msg = opDone ? `${opTitle} — completado.` : null;
        setModal(null);
        if (msg) setStatusMessage({ type: 'success', text: msg });
        void refreshData();
      }
      return;
    }

    if (modal !== null) return;

    if (key.escape || input === 'q' || input === 'Q') {
      exit();
      return;
    }

    if (key.upArrow || input === 'k') {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow || input === 'j') {
      setCursor((c) => Math.min(Math.max(0, units.length - 1), c + 1));
      return;
    }

    const lower = input.toLowerCase();
    if (lower === 'u') {
      setStatusMessage({ type: 'info', text: 'Refrescando deploys...' });
      void refreshData();
      return;
    }
    if (lower === 'n') {
      setStatusMessage(null);
      setModal('create');
      return;
    }
    if (lower === 'g') {
      setStatusMessage(null);
      setModal('zot');
      return;
    }
    if (lower === 'l') {
      setStatusMessage(null);
      setModal('audit');
      return;
    }

    if (!selectedUnit) return;

    if (key.return || lower === 'i') {
      setStatusMessage(null);
      setModal('inspect');
      return;
    }
    if (lower === 'e') {
      setStatusMessage(null);
      setModal('edit');
      return;
    }
    if (lower === 'm') {
      setStatusMessage(null);
      setModal('move');
      return;
    }
    if (lower === 'v') {
      setStatusMessage(null);
      setModal('env');
      return;
    }
    if (lower === 'p') {
      setStatusMessage(null);
      const nextPaused = !selectedUnit.paused;
      triggerOp(
        `${nextPaused ? 'Pausando' : 'Reanudando'} "${selectedUnit.name}"`,
        () =>
          setUnitPaused(selectedUnit, nextPaused, (upd) => setOpProgress(upd)),
      );
      return;
    }
    if (lower === 'r') {
      setStatusMessage(null);
      triggerOp(`Reiniciando "${selectedUnit.name}"`, () =>
        restartUnit(selectedUnit, (upd) => setOpProgress(upd)),
      );
      return;
    }
    if (lower === 'x') {
      setStatusMessage(null);
      setModal('delete');
    }
  });

  const shortcuts: FooterShortcut[] = [
    { key: 'n', label: 'Añadir', color: 'green' },
    { key: 'Enter', label: 'Inspeccionar', disabled: !selectedUnit },
    { key: 'e', label: 'Editar', disabled: !selectedUnit },
    { key: 'm', label: 'Mover', disabled: !selectedUnit },
    { key: 'v', label: '.env', disabled: !selectedUnit },
    {
      key: 'p',
      label: selectedUnit?.paused ? 'Reanudar' : 'Pausar',
      disabled: !selectedUnit,
    },
    { key: 'r', label: 'Reiniciar', disabled: !selectedUnit },
    { key: 'g', label: 'Config Zot', color: 'yellow' },
    { key: 'l', label: 'Agentes/Audit' },
    { key: 'x', label: 'Eliminar', color: 'red', disabled: !selectedUnit },
    { key: 'u', label: 'Refrescar' },
    { key: 'Q', label: 'Salir', color: 'gray' },
  ];

  const handleModalDone = (message: string) => {
    setModal(null);
    setStatusMessage({ type: 'success', text: message });
    void refreshData();
  };

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header
        context={preFlight.context}
        clusterVersion={preFlight.clusterVersion}
        agents={schedulableAgents}
        unitCount={units.length}
        zotState={zotState}
        lastSync={lastSync}
        refreshing={refreshing}
      />

      {modal === 'progress' ? (
        <Box marginTop={1}>
          <ProgressView
            title={opTitle}
            progress={opProgress}
            done={opDone}
            error={opError}
          />
        </Box>
      ) : modal === 'create' ? (
        <Box marginTop={1}>
          <CreateDeployModal
            agents={schedulableAgents}
            allNodes={nodes}
            namespaces={namespaces}
            zotConfig={zotConfig}
            onDone={handleModalDone}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'inspect' && selectedUnit ? (
        <Box marginTop={1}>
          <InspectDeployModal
            unit={selectedUnit}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : (modal === 'edit' || modal === 'move') && selectedUnit ? (
        <Box marginTop={1}>
          <EditDeployModal
            unit={selectedUnit}
            initialMode={modal === 'move' ? 'move' : 'agents'}
            agents={schedulableAgents}
            namespaces={namespaces}
            zotConfig={zotConfig}
            onDone={handleModalDone}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'env' && selectedUnit ? (
        <Box marginTop={1}>
          <EnvModal
            unit={selectedUnit}
            onDone={handleModalDone}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : modal === 'zot' ? (
        <Box marginTop={1}>
          <ZotConfigModal
            zotConfig={zotConfig}
            nodes={nodes}
            onSave={(next) => {
              setZotConfig(next);
              setStatusMessage({
                type: 'success',
                text: next
                  ? `Configuración de Zot guardada (${next.https ? 'https' : 'http'}://${next.host}:${next.port}).`
                  : 'Zot desactivado. kploy continúa operando normalmente con imágenes públicas / Hub.',
              });
            }}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'audit' ? (
        <Box marginTop={1}>
          <AgentsAuditModal
            nodes={nodes}
            namespaces={namespaces}
            units={units}
            onCleaned={handleModalDone}
            onClose={() => setModal(null)}
          />
        </Box>
      ) : modal === 'delete' && selectedUnit ? (
        <Box marginTop={1}>
          <DeleteDeployModal
            unit={selectedUnit}
            zotConfig={zotConfig}
            allNodes={nodes}
            onDone={handleModalDone}
            onCancel={() => setModal(null)}
          />
        </Box>
      ) : (
        /* Dashboard principal: medidores de CPU/RAM de agentes + tabla de deploys de kploy */
        <Box flexDirection="column" marginTop={1}>
          {/* Medidores en vivo de CPU y RAM de los agentes */}
          {schedulableAgents.length > 0 ? (
            <Box
              flexDirection="column"
              borderStyle="single"
              borderColor="gray"
              paddingX={1}
              marginBottom={0}
            >
              {schedulableAgents.map((agent) => {
                const m = agent.metrics;
                return (
                  <Text key={`meter-${agent.name}`} wrap="truncate-end">
                    <Text color={agent.ready ? 'green' : 'red'}>
                      {agent.ready ? '●' : '○'}{' '}
                    </Text>
                    <Text bold>{pad(agent.name, 13)}</Text>
                    {m ? (
                      <>
                        <Text dimColor>CPU </Text>
                        <Text color={usageColor(m.cpuPercent)}>
                          [{renderUsageBar(m.cpuPercent, 8)}]{' '}
                          {String(m.cpuPercent).padStart(3, ' ')}%
                        </Text>
                        <Text dimColor>
                          {' '}
                          ({formatCpuShort(m.cpuUsedMilli)}/
                          {formatCpuShort(m.cpuCapacityMilli)})
                        </Text>
                        <Text dimColor>{'   '}RAM </Text>
                        <Text color={usageColor(m.memPercent)}>
                          [{renderUsageBar(m.memPercent, 8)}]{' '}
                          {String(m.memPercent).padStart(3, ' ')}%
                        </Text>
                        <Text dimColor>
                          {' '}
                          ({formatBytesShort(m.memUsedBytes)}/
                          {formatBytesShort(m.memCapacityBytes)})
                        </Text>
                      </>
                    ) : (
                      <Text dimColor>
                        {agent.ready
                          ? 'métricas CPU/RAM no disponibles'
                          : agent.status}
                      </Text>
                    )}
                  </Text>
                );
              })}
            </Box>
          ) : null}

          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="gray"
            paddingX={1}
            paddingY={0}
          >
            <Text bold dimColor>
              {'  '}
              {pad('DEPLOY', 18)} {pad('NAMESPACE', 12)} {pad('TIPO', 12)}{' '}
              {pad('ESTADO', 10)} {pad('RÉP', 5)} {pad('AGENTES', 20)}{' '}
              {pad('VISIBILIDAD', 11)}
              {wide ? ' IMAGEN / SERVICIOS' : ''}
            </Text>
            <Text dimColor>{'─'.repeat(wide ? 112 : 90)}</Text>

            {units.length === 0 ? (
              <Box paddingY={1} flexDirection="column">
                <Text dimColor>
                  No hay deploys creados con kploy todavía (solo se muestran unidades tsure.io/kploy=true).
                </Text>
                <Text>
                  Pulsa <Text bold color="green">(n)</Text> para añadir tu primer deploy o{' '}
                  <Text bold color="yellow">(g)</Text> para configurar tu registry local (Zot).
                </Text>
              </Box>
            ) : (
              units.map((u, idx) => {
                const active = idx === cursor;
                const tipoStr =
                  u.kind === 'compose'
                    ? `compose(${u.servicesCount})`
                    : 'contenedor';
                const agentsDisplay =
                  u.runningAgents.length > 0
                    ? u.runningAgents.join(',')
                    : u.allowedAgents.length > 0
                      ? `(${u.allowedAgents.join(',')})`
                      : '-';
                const repStr = `${u.readyReplicas}/${u.desiredReplicas}`;

                return (
                  <Text
                    key={u.id}
                    color={active ? 'cyan' : 'white'}
                    bold={active}
                    wrap="truncate-end"
                  >
                    {active ? '▸ ' : '  '}
                    {pad(u.name, 18)} {pad(u.namespace, 12)} {pad(tipoStr, 12)}{' '}
                    <Text color={healthColor(u.health)}>
                      {pad(u.health, 10)}
                    </Text>{' '}
                    {pad(repStr, 5)} {pad(agentsDisplay, 20)}{' '}
                    <Text
                      color={
                        u.visibility === 'exposed'
                          ? 'yellow'
                          : u.visibility === 'internal'
                            ? 'green'
                            : 'gray'
                      }
                    >
                      {pad(formatVisibilityLabel(u.visibility), 11)}
                    </Text>
                    {wide ? <Text dimColor> {u.imageSummary}</Text> : null}
                  </Text>
                );
              })
            )}
          </Box>

          {/* Tira de detalle rápido del deploy seleccionado */}
          {selectedUnit ? (
            <Box
              borderStyle="single"
              borderColor="gray"
              paddingX={1}
              flexDirection="column"
            >
              <Text wrap="truncate-end">
                <Text bold color="cyan">
                  {selectedUnit.name}
                </Text>
                <Text dimColor> · id:{selectedUnit.id} · </Text>
                <Text dimColor>Service: </Text>
                <Text color="green">
                  {selectedUnit.internalUrls[0] ??
                    selectedUnit.nodePortUrls[0] ??
                    'Ninguno'}
                </Text>
                {selectedUnit.nodePortUrls[0] && selectedUnit.internalUrls[0] ? (
                  <>
                    <Text dimColor> · NodePort: </Text>
                    <Text color="yellow">{selectedUnit.nodePortUrls[0]}</Text>
                  </>
                ) : null}
                <Text dimColor>
                  {' '}
                  · env:{selectedUnit.envKeyCount} vars ·{' '}
                  {selectedUnit.hasPersistence ? 'PVC local-path' : 'stateless'}
                </Text>
              </Text>
            </Box>
          ) : null}

          <FooterBar shortcuts={shortcuts} statusMessage={statusMessage} />
        </Box>
      )}
    </Box>
  );
};
