import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { copyToClipboard } from '../services/clipboard.js';
import { getUnitEvents, getUnitLogs } from '../services/deploys.js';
import type { DeployUnitInfo } from '../types/k8s.js';
import { diagnoseLiveUnit } from '../utils/diagnostics.js';
import { formatVisibilityLabel } from '../utils/validation.js';

export interface InspectDeployModalProps {
  unit: DeployUnitInfo;
  onClose: () => void;
}

export const InspectDeployModal: React.FC<InspectDeployModalProps> = ({
  unit,
  onClose,
}) => {
  const [svcIndex, setSvcIndex] = useState(0);
  const [logs, setLogs] = useState<string[]>(['Cargando logs...']);
  const [events, setEvents] = useState<string[]>(['Cargando eventos...']);
  const [copiedMsg, setCopiedMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const selectedSub = unit.subServices[svcIndex] ?? unit.subServices[0];

  const liveDiagnostics = useMemo(
    () => diagnoseLiveUnit(unit, events, logs),
    [unit, events, logs],
  );

  const loadDetails = useCallback(async () => {
    setLoading(true);
    const [l, e] = await Promise.all([
      getUnitLogs(unit, selectedSub?.serviceName, 12),
      getUnitEvents(unit),
    ]);
    setLogs(l);
    setEvents(e);
    setLoading(false);
  }, [unit, selectedSub?.serviceName]);

  useEffect(() => {
    void loadDetails();
  }, [loadDetails]);

  useInput((input, key) => {
    if (key.escape || input.toLowerCase() === 'q') {
      onClose();
      return;
    }
    if (
      unit.subServices.length > 1 &&
      (key.leftArrow || key.rightArrow)
    ) {
      const delta = key.rightArrow ? 1 : -1;
      setSvcIndex(
        (i) =>
          (i + delta + unit.subServices.length) % unit.subServices.length,
      );
      return;
    }
    const lower = input.toLowerCase();
    if (lower === 'r') {
      void loadDetails();
      return;
    }
    if (lower === 'c') {
      const urlToCopy =
        unit.internalUrls[0] ??
        unit.nodePortUrls[0] ??
        (selectedSub?.internalDns ? `http://${selectedSub.internalDns}` : '');
      if (!urlToCopy) {
        setCopiedMsg('Esta unidad no tiene Service/URL para copiar.');
        return;
      }
      void copyToClipboard(urlToCopy).then((ok) => {
        setCopiedMsg(
          ok
            ? `URL copiada al portapapeles: ${urlToCopy}`
            : `URL sugerida: ${urlToCopy} (portapapeles no disponible)`,
        );
      });
    }
  });

  const healthColor =
    unit.health === 'Healthy'
      ? 'green'
      : unit.health === 'Paused'
        ? 'gray'
        : unit.health === 'Pending'
          ? 'yellow'
          : 'red';

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Inspección de unidad: {unit.name} ({unit.kind === 'compose' ? `Compose · ${unit.servicesCount} svcs` : 'Contenedor'})
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text>
          <Text dimColor>Namespace: </Text>
          <Text bold>{unit.namespace}</Text>
          <Text dimColor>  │  ID: </Text>
          <Text color="cyan">{unit.id}</Text>
          <Text dimColor>  │  Estado: </Text>
          <Text color={healthColor} bold>
            {unit.health}
          </Text>
          <Text dimColor>  │  Visibilidad: </Text>
          <Text color="green">{formatVisibilityLabel(unit.visibility)}</Text>
        </Text>
        <Text>
          <Text dimColor>Agentes permitidos: </Text>
          <Text>{unit.allowedAgents.join(', ') || '-'}</Text>
          <Text dimColor>  │  Corriendo en: </Text>
          <Text color="cyan">{unit.runningAgents.join(', ') || '-'}</Text>
        </Text>
        {unit.internalUrls.length > 0 ? (
          <Text>
            <Text dimColor>URL interna (klared): </Text>
            <Text color="green">{unit.internalUrls.join('  |  ')}</Text>
          </Text>
        ) : null}
        {unit.nodePortUrls.length > 0 ? (
          <Text>
            <Text dimColor>URL Expuesta (NodePort): </Text>
            <Text color="yellow">{unit.nodePortUrls.join('  |  ')}</Text>
          </Text>
        ) : null}
      </Box>

      {/* Sub-services & Pods */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold>
          Contenedores de la unidad{' '}
          {unit.subServices.length > 1 ? '(←→ cambiar contenedor para ver sus logs)' : ''}
        </Text>
        {unit.subServices.map((sub, idx) => {
          const active = idx === svcIndex;
          return (
            <Box key={sub.deploymentName} flexDirection="column">
              <Text color={active ? 'cyan' : 'white'} bold={active} wrap="truncate-end">
                {active ? '▸ ' : '  '}
                {sub.serviceName}
                {sub.isEntrypoint && unit.kind === 'compose' ? ' ★' : ''}{' '}
                <Text dimColor>[{sub.readyReplicas}/{sub.desiredReplicas}]</Text>{' '}
                <Text color="green">{sub.image}</Text>
                {sub.internalDns ? (
                  <Text dimColor> · dns: {sub.internalDns}</Text>
                ) : null}
              </Text>
              {sub.pods.map((pod) => (
                <Text key={pod.name} dimColor wrap="truncate-end">
                  {'    '}• {pod.name} @ {pod.nodeName ?? 'sin-nodo'} │{' '}
                  <Text color={pod.ready ? 'green' : 'yellow'}>
                    {pod.ready ? 'Ready' : pod.reason || pod.phase}
                  </Text>{' '}
                  │ restarts:{pod.restarts} │ ip:{pod.ip} │ {pod.age}
                </Text>
              ))}
            </Box>
          );
        })}
      </Box>

      {/* Recent Logs */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold dimColor>
          Logs recientes ({selectedSub?.serviceName ?? '-'}{' '}
          {loading ? '⟳' : ''}):
        </Text>
        {logs.slice(-8).map((line, i) => (
          <Text key={`log-${i}`} dimColor wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>

      {/* Recent Events */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold dimColor>
          Eventos recientes:
        </Text>
        {events.slice(-4).map((ev, i) => (
          <Text
            key={`ev-${i}`}
            color={ev.startsWith('[Warning]') ? 'yellow' : 'gray'}
            wrap="truncate-end"
          >
            {ev}
          </Text>
        ))}
      </Box>

      {/* Auto-Diagnóstico automático si la unidad está Degraded o Pending */}
      {liveDiagnostics.length > 0 ? (
        <Box
          marginTop={1}
          flexDirection="column"
          borderStyle="single"
          borderColor="yellow"
          paddingX={1}
        >
          <Text bold color="yellow">
            🩺 Auto-Diagnóstico:
          </Text>
          {liveDiagnostics.slice(0, 2).map((d) => (
            <Box key={d.code} flexDirection="column">
              <Text bold color={d.severity === 'error' ? 'red' : 'yellow'}>
                • {d.title}
              </Text>
              <Text dimColor>  Causa: {d.cause}</Text>
              <Text color="green">  ↳ Solución: {d.suggestion}</Text>
            </Box>
          ))}
        </Box>
      ) : null}

      {copiedMsg ? (
        <Box marginTop={1}>
          <Text color="green">✓ {copiedMsg}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          {unit.subServices.length > 1 ? '←→: cambiar contenedor · ' : ''}
          (c): copiar URL interna · (r): recargar logs · Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
