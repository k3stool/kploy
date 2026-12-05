import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  moveUnitToAgent,
  updateUnitAgentsAndReplicas,
  updateUnitImage,
  updateUnitResources,
  updateUnitVisibility,
} from '../services/deploys.js';
import type {
  DeployUnitInfo,
  NamespaceMeta,
  NodeAgentInfo,
  ProgressUpdate,
  VisibilityMode,
  ZotConfig,
} from '../types/k8s.js';
import {
  evaluateAgentEligibility,
  formatVisibilityLabel,
  RESOURCE_PRESETS,
} from '../utils/validation.js';
import { ImagePickerModal } from './ImagePickerModal.js';
import { ProgressView } from './ProgressView.js';

export interface EditDeployModalProps {
  unit: DeployUnitInfo;
  initialMode: 'agents' | 'move';
  agents: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  zotConfig: ZotConfig | null;
  onDone: (message: string) => void;
  onCancel: () => void;
}

type SectionTab = 'agents' | 'visibility' | 'move' | 'image' | 'resources';

const TABS: Array<{ id: SectionTab; label: string }> = [
  { id: 'agents', label: 'Agentes' },
  { id: 'visibility', label: 'Visibilidad' },
  { id: 'move', label: 'Mover' },
  { id: 'image', label: 'Imagen' },
  { id: 'resources', label: 'Recursos' },
];

const VISIBILITIES: VisibilityMode[] = ['none', 'internal', 'exposed'];

export const EditDeployModal: React.FC<EditDeployModalProps> = ({
  unit,
  initialMode,
  agents,
  namespaces,
  zotConfig,
  onDone,
  onCancel,
}) => {
  const nsMeta = useMemo(
    () => namespaces.find((n) => n.name === unit.namespace) ?? null,
    [namespaces, unit.namespace],
  );
  const eligibility = useMemo(
    () => evaluateAgentEligibility(agents, nsMeta),
    [agents, nsMeta],
  );

  const [tab, setTab] = useState<SectionTab>(initialMode);
  const [focusOnTabs, setFocusOnTabs] = useState(false);

  const [selectedAgents, setSelectedAgents] = useState<string[]>([
    ...unit.allowedAgents,
  ]);
  const [agentCursor, setAgentCursor] = useState(0);
  const [visibility, setVisibility] = useState<VisibilityMode>(unit.visibility);
  const [moveCursor, setMoveCursor] = useState(0);
  const [svcCursor, setSvcCursor] = useState(0);
  const [presetCursor, setPresetCursor] = useState(4); // Muy alto (2Gi)
  const [pickingImage, setPickingImage] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionTitle, setActionTitle] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const effectiveReplicas = unit.hasPersistence
    ? 1
    : Math.max(1, selectedAgents.length);

  const moveCandidates = useMemo(
    () => eligibility.filter((e) => e.eligible),
    [eligibility],
  );

  const switchTab = (delta: number) => {
    const idx = TABS.findIndex((t) => t.id === tab);
    const next = (idx + delta + TABS.length) % TABS.length;
    setTab(TABS[next]!.id);
    setLocalError(null);
  };

  const startOp = (title: string, fn: () => Promise<void>) => {
    setActionTitle(title);
    setRunning(true);
    setDone(false);
    setError(null);
    setProgress(null);
    fn()
      .then(() => setDone(true))
      .catch((err) =>
        setError(err instanceof Error ? err.message : String(err)),
      );
  };

  useInput((input, key) => {
    if (pickingImage) return;

    if (running) {
      if ((done || error) && (key.return || key.escape)) {
        if (done) onDone(`${actionTitle} — completado.`);
        else {
          setRunning(false);
          setError(null);
        }
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }

    // Tab / Shift+Tab always cycle tabs cleanly from anywhere
    if (key.tab) {
      switchTab(key.shift ? -1 : 1);
      return;
    }

    // When Tab Bar is focused, ←/→ switches tabs and ↓/Enter enters tab content
    if (focusOnTabs) {
      if (key.leftArrow) {
        switchTab(-1);
        return;
      }
      if (key.rightArrow) {
        switchTab(1);
        return;
      }
      if (key.downArrow || key.return) {
        setFocusOnTabs(false);
      }
      return;
    }

    if (tab === 'agents') {
      if (key.leftArrow) {
        switchTab(-1);
        return;
      }
      if (key.rightArrow) {
        switchTab(1);
        return;
      }
      if (key.upArrow) {
        if (agentCursor === 0) setFocusOnTabs(true);
        else setAgentCursor((c) => c - 1);
        return;
      }
      if (key.downArrow) {
        setAgentCursor((c) => Math.min(eligibility.length, c + 1));
        return;
      }
      if (agentCursor < eligibility.length) {
        const entry = eligibility[agentCursor];
        if (entry && (input === ' ' || key.return)) {
          if (!entry.eligible) return;
          if (unit.hasPersistence) {
            setLocalError(
              'Unidad con persistencia local-path: limitada a 1 agente.',
            );
            return;
          }
          setSelectedAgents((prev) => {
            if (prev.includes(entry.node.name)) {
              if (prev.length <= 1) {
                setLocalError('Debes dejar al menos 1 agente asignado.');
                return prev;
              }
              return prev.filter((a) => a !== entry.node.name);
            }
            return [...prev, entry.node.name];
          });
          setLocalError(null);
        }
      } else if (key.return) {
        if (selectedAgents.length === 0) {
          setLocalError('Selecciona al menos 1 agente.');
          return;
        }
        startOp(`Actualizando agentes y réplicas de "${unit.name}"`, () =>
          updateUnitAgentsAndReplicas(
            unit,
            selectedAgents,
            effectiveReplicas,
            (upd) => setProgress(upd),
          ),
        );
      }
      return;
    }

    if (tab === 'visibility') {
      if (key.upArrow) {
        setFocusOnTabs(true);
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        const idx = VISIBILITIES.indexOf(visibility);
        const delta = key.rightArrow ? 1 : -1;
        setVisibility(
          VISIBILITIES[(idx + delta + VISIBILITIES.length) % VISIBILITIES.length]!,
        );
        return;
      }
      if (key.return) {
        startOp(
          `Cambiando visibilidad de "${unit.name}" -> ${formatVisibilityLabel(visibility)}`,
          () =>
            updateUnitVisibility(unit, visibility, (upd) => setProgress(upd)),
        );
      }
      return;
    }

    if (tab === 'move') {
      if (key.leftArrow) {
        switchTab(-1);
        return;
      }
      if (key.rightArrow) {
        switchTab(1);
        return;
      }
      if (key.upArrow) {
        if (moveCursor === 0) setFocusOnTabs(true);
        else setMoveCursor((c) => c - 1);
        return;
      }
      if (key.downArrow) {
        setMoveCursor((c) =>
          Math.min(Math.max(0, moveCandidates.length - 1), c + 1),
        );
        return;
      }
      if (key.return) {
        const target = moveCandidates[moveCursor];
        if (!target) return;
        startOp(
          `Trasladando "${unit.name}" hacia ${target.node.name}`,
          () => moveUnitToAgent(unit, target.node.name, (upd) => setProgress(upd)),
        );
      }
      return;
    }

    if (tab === 'image') {
      if (key.leftArrow) {
        switchTab(-1);
        return;
      }
      if (key.rightArrow) {
        switchTab(1);
        return;
      }
      if (key.upArrow) {
        if (svcCursor === 0) setFocusOnTabs(true);
        else setSvcCursor((c) => c - 1);
        return;
      }
      if (key.downArrow) {
        setSvcCursor((c) =>
          Math.min(Math.max(0, unit.subServices.length - 1), c + 1),
        );
        return;
      }
      if (key.return && unit.subServices[svcCursor]) {
        setPickingImage(true);
      }
      return;
    }

    if (tab === 'resources') {
      if (key.leftArrow || key.rightArrow) {
        if (unit.subServices.length > 1) {
          const delta = key.rightArrow ? 1 : -1;
          setSvcCursor(
            (c) =>
              (c + delta + unit.subServices.length) % unit.subServices.length,
          );
        } else {
          switchTab(key.rightArrow ? 1 : -1);
        }
        return;
      }
      if (key.upArrow) {
        if (presetCursor === 0) setFocusOnTabs(true);
        else setPresetCursor((c) => c - 1);
        return;
      }
      if (key.downArrow) {
        setPresetCursor((c) => Math.min(RESOURCE_PRESETS.length - 1, c + 1));
        return;
      }
      if (key.return) {
        const targetSub = unit.subServices[svcCursor] ?? unit.subServices[0];
        const preset = RESOURCE_PRESETS[presetCursor];
        if (!targetSub || !preset) return;
        startOp(
          `Actualizando recursos de "${targetSub.serviceName}" -> ${preset.label}`,
          () =>
            updateUnitResources(
              unit,
              targetSub.serviceName,
              preset.spec,
              (upd) => setProgress(upd),
            ),
        );
      }
    }
  });

  if (running) {
    return (
      <ProgressView
        title={actionTitle}
        progress={progress}
        done={done}
        error={error}
      />
    );
  }

  if (pickingImage) {
    const targetSub = unit.subServices[svcCursor] ?? unit.subServices[0];
    return (
      <ImagePickerModal
        zotConfig={zotConfig}
        currentImage={targetSub?.image ?? ''}
        onSelect={(res) => {
          setPickingImage(false);
          if (!targetSub) return;
          startOp(
            `Actualizando imagen de "${targetSub.serviceName}" -> ${res.image}`,
            () =>
              updateUnitImage(
                unit,
                targetSub.serviceName,
                res.image,
                (upd) => setProgress(upd),
              ),
          );
        }}
        onCancel={() => setPickingImage(false)}
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Editar unidad: {unit.name} ({unit.namespace})
      </Text>

      {/* Barra de pestañas visual (sin números) */}
      <Box marginTop={1} gap={1}>
        {TABS.map((item) => {
          const active = tab === item.id;
          const borderColor = active
            ? focusOnTabs
              ? 'yellow'
              : 'cyan'
            : 'gray';
          return (
            <Box
              key={item.id}
              borderStyle={active ? 'round' : 'single'}
              borderColor={borderColor}
              paddingX={1}
            >
              <Text
                bold={active}
                color={
                  active ? (focusOnTabs ? 'yellow' : 'green') : 'gray'
                }
              >
                {active ? '● ' : ''}
                {item.label}
              </Text>
            </Box>
          );
        })}
      </Box>

      {/* Contenido de la pestaña activa */}
      <Box flexDirection="column" marginTop={1}>
        {tab === 'agents' ? (
          <Box flexDirection="column">
            <Text>
              Agentes permitidos ·{' '}
              <Text color="cyan" bold>
                Réplicas: {effectiveReplicas} (automático)
              </Text>
            </Text>
            {eligibility.map((entry, idx) => {
              const focused = !focusOnTabs && idx === agentCursor;
              const checked = selectedAgents.includes(entry.node.name);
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
                >
                  {focused ? '▸ ' : '  '}
                  {checked ? '[x]' : '[ ]'} {entry.node.name} ({entry.node.status}){' '}
                  {!entry.eligible ? `— ${entry.reasons.join(', ')}` : ''}
                </Text>
              );
            })}
            <Box marginTop={1}>
              <Text
                color={
                  !focusOnTabs && agentCursor === eligibility.length
                    ? 'green'
                    : 'white'
                }
                bold={!focusOnTabs && agentCursor === eligibility.length}
              >
                {!focusOnTabs && agentCursor === eligibility.length ? '▸ ' : '  '}
                [ ✓ Aplicar cambios de agentes sin corte ]
              </Text>
            </Box>
          </Box>
        ) : null}

        {tab === 'visibility' ? (
          <Box flexDirection="column">
            <Text>
              Visibilidad del Service principal{' '}
              <Text color="cyan">{unit.name}</Text>:
            </Text>
            <Box marginTop={1}>
              {VISIBILITIES.map((v) => {
                const active = visibility === v;
                return (
                  <Text
                    key={v}
                    color={
                      active ? (focusOnTabs ? 'white' : 'green') : 'gray'
                    }
                    bold={active}
                  >
                    [{active ? '● ' : '○ '}
                    {formatVisibilityLabel(v)}]{'  '}
                  </Text>
                );
              })}
            </Box>
            <Box marginTop={1}>
              <Text dimColor>
                ←→: elegir visibilidad · ↑: volver a pestañas · Enter: aplicar
              </Text>
            </Box>
          </Box>
        ) : null}

        {tab === 'move' ? (
          <Box flexDirection="column">
            {unit.hasPersistence ? (
              <Text color="yellow">
                ⚠ Esta unidad usa persistencia local-path; no se permite traslado automático en caliente.
              </Text>
            ) : (
              <>
                <Text>
                  Selecciona el agente destino (corriendo actualmente en:{' '}
                  <Text color="cyan">{unit.runningAgents.join(', ') || '-'}</Text>
                  ):
                </Text>
                {moveCandidates.map((entry, idx) => {
                  const focused = !focusOnTabs && idx === moveCursor;
                  return (
                    <Text
                      key={entry.node.name}
                      color={focused ? 'cyan' : 'white'}
                      bold={focused}
                    >
                      {focused ? '▸ ' : '  '}
                      {entry.node.name} ({entry.node.internalIp})
                      {unit.runningAgents.includes(entry.node.name)
                        ? ' [actual]'
                        : ''}
                    </Text>
                  );
                })}
              </>
            )}
          </Box>
        ) : null}

        {tab === 'image' ? (
          <Box flexDirection="column">
            <Text>Selecciona el contenedor para cambiar su imagen (Zot / Hub):</Text>
            {unit.subServices.map((sub, idx) => {
              const focused = !focusOnTabs && idx === svcCursor;
              return (
                <Text
                  key={sub.deploymentName}
                  color={focused ? 'cyan' : 'white'}
                  bold={focused}
                >
                  {focused ? '▸ ' : '  '}
                  {sub.serviceName}: <Text color="green">{sub.image}</Text>
                </Text>
              );
            })}
          </Box>
        ) : null}

        {tab === 'resources' ? (
          <Box flexDirection="column">
            <Text>
              Contenedor:{' '}
              <Text color="cyan" bold>
                {(unit.subServices[svcCursor] ?? unit.subServices[0])
                  ?.serviceName ?? '-'}
              </Text>
              {unit.subServices.length > 1 ? (
                <Text dimColor> [←→ cambiar contenedor]</Text>
              ) : null}
            </Text>
            <Box flexDirection="column" marginTop={1}>
              {RESOURCE_PRESETS.map((preset, idx) => {
                const focused = !focusOnTabs && idx === presetCursor;
                return (
                  <Text
                    key={preset.label}
                    color={focused ? 'cyan' : 'white'}
                    bold={focused}
                  >
                    {focused ? '▸ ' : '  '}
                    {preset.label}
                  </Text>
                );
              })}
            </Box>
          </Box>
        ) : null}
      </Box>

      {localError ? (
        <Box marginTop={1}>
          <Text color="red">✗ {localError}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          Tab/Shift+Tab o ←→: cambiar pestaña · ↑↓: navegar · Espacio: marcar · Enter: aplicar · Esc: cancelar
        </Text>
      </Box>
    </Box>
  );
};
