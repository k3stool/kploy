import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { auditOrphans, cleanupOrphans } from '../services/deploys.js';
import type {
  DeployUnitInfo,
  NamespaceMeta,
  NodeAgentInfo,
} from '../types/k8s.js';
import {
  formatBytesShort,
  formatCpuShort,
  renderUsageBar,
  usageColor,
} from '../utils/metrics.js';

export interface AgentsAuditModalProps {
  nodes: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  units: DeployUnitInfo[];
  onCleaned: (message: string) => void;
  onClose: () => void;
}

export const AgentsAuditModal: React.FC<AgentsAuditModalProps> = ({
  nodes,
  namespaces,
  units,
  onCleaned,
  onClose,
}) => {
  const report = useMemo(
    () => auditOrphans(nodes, namespaces, units),
    [nodes, namespaces, units],
  );
  const [confirmMode, setConfirmMode] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasCleanableOrphans =
    report.orphanNodeLabels.length > 0 ||
    report.orphanNamespaceLabels.length > 0;

  useInput((input, key) => {
    if (cleaning) return;

    if (confirmMode) {
      if (key.escape) {
        setConfirmMode(false);
        setConfirmText('');
        setError(null);
        return;
      }
      if (key.return) {
        if (confirmText.trim() !== 'LIMPIAR') {
          setError('Escribe exactamente LIMPIAR para confirmar.');
          return;
        }
        setCleaning(true);
        cleanupOrphans(report)
          .then((count) => {
            onCleaned(`Auditoría: se limpiaron ${count} label(s) huérfano(s).`);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
            setCleaning(false);
          });
        return;
      }
      if (key.backspace || key.delete) {
        setConfirmText((s) => s.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setConfirmText((s) => s + input);
      }
      return;
    }

    if (key.escape || input.toLowerCase() === 'q') {
      onClose();
      return;
    }
    if (input.toLowerCase() === 'c' && hasCleanableOrphans) {
      setConfirmMode(true);
      setConfirmText('');
      setError(null);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Agentes k3s, labels tsure.io/kploy-* y auditoría de huérfanos
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Nodos del clúster:</Text>
        {nodes.map((node) => {
          const m = node.metrics;
          return (
            <Box key={node.name} flexDirection="column">
              <Text wrap="truncate-end">
                <Text color={node.ready ? 'green' : 'red'}>
                  {node.ready ? '●' : '○'}
                </Text>{' '}
                <Text bold>{node.name}</Text>{' '}
                <Text dimColor>
                  ({node.roles.join(',')} · {node.internalIp})
                </Text>{' '}
                — kploy IDs:{' '}
                <Text color="cyan">
                  {node.kployUnitIds.length > 0
                    ? node.kployUnitIds.join(', ')
                    : 'ninguno'}
                </Text>
              </Text>
              {m ? (
                <Text>
                  {'   '}
                  <Text dimColor>CPU </Text>
                  <Text color={usageColor(m.cpuPercent)}>
                    [{renderUsageBar(m.cpuPercent, 10)}] {m.cpuPercent}%
                  </Text>
                  <Text dimColor>
                    {' '}
                    ({formatCpuShort(m.cpuUsedMilli)}/
                    {formatCpuShort(m.cpuCapacityMilli)})   RAM{' '}
                  </Text>
                  <Text color={usageColor(m.memPercent)}>
                    [{renderUsageBar(m.memPercent, 10)}] {m.memPercent}%
                  </Text>
                  <Text dimColor>
                    {' '}
                    ({formatBytesShort(m.memUsedBytes)}/
                    {formatBytesShort(m.memCapacityBytes)})
                  </Text>
                </Text>
              ) : null}
            </Box>
          );
        })}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Auditoría de huérfanos:</Text>
        {!report.hasIssues ? (
          <Text color="green">
            ✓ Sin labels huérfanos ni unidades con agentes desaparecidos.
          </Text>
        ) : (
          <>
            {report.orphanNodeLabels.map((o) => (
              <Text key={`n-${o.nodeName}-${o.labelKey}`} color="yellow">
                ⚠ Nodo {o.nodeName}: label huérfano {o.labelKey}
              </Text>
            ))}
            {report.orphanNamespaceLabels.map((o) => (
              <Text key={`ns-${o.namespace}-${o.labelKey}`} color="yellow">
                ⚠ Namespace {o.namespace}: label huérfano {o.labelKey}
              </Text>
            ))}
            {report.missingAgentUnits.map((m) => (
              <Text key={`m-${m.unitId}`} color="red">
                ✗ Unidad {m.namespace}/{m.unitName} apunta a agente(s) inexistente(s):{' '}
                {m.missingAgents.join(', ')}
              </Text>
            ))}
          </>
        )}
      </Box>

      {confirmMode ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color="yellow" bold>
            Escribe LIMPIAR para retirar los labels huérfanos de kploy:
          </Text>
          <Text>
            Confirmación:{' '}
            <Text color="cyan" bold>
              {confirmText}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
        </Box>
      ) : null}

      {cleaning ? (
        <Box marginTop={1}>
          <Text color="yellow">⟳ Limpiando labels huérfanos...</Text>
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          {hasCleanableOrphans ? '(c): limpiar huérfanos · ' : ''}Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
