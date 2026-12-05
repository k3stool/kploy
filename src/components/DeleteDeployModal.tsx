import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { deleteDeployUnit } from '../services/deploys.js';
import type {
  DeployUnitInfo,
  NodeAgentInfo,
  ProgressUpdate,
  ZotConfig,
} from '../types/k8s.js';
import { ProgressView } from './ProgressView.js';

export interface DeleteDeployModalProps {
  unit: DeployUnitInfo;
  zotConfig: ZotConfig | null;
  allNodes: NodeAgentInfo[];
  onDone: (message: string) => void;
  onCancel: () => void;
}

export const DeleteDeployModal: React.FC<DeleteDeployModalProps> = ({
  unit,
  zotConfig,
  allNodes,
  onDone,
  onCancel,
}) => {
  const [deepClean, setDeepClean] = useState(false);
  const [cursor, setCursor] = useState<0 | 1>(1); // 0 = Modo limpieza, 1 = Escribir nombre
  const [confirmText, setConfirmText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [done, setDone] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useInput((input, key) => {
    if (deleting) {
      if ((done || deleteError) && (key.return || key.escape)) {
        if (done) {
          onDone(
            deepClean
              ? `Limpieza completa de "${unit.name}" finalizada.`
              : `Unidad "${unit.name}" eliminada correctamente.`,
          );
        } else {
          onCancel();
        }
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }

    if (key.upArrow) {
      setCursor(0);
      setError(null);
      return;
    }
    if (key.downArrow || key.tab) {
      setCursor((c) => (c === 0 ? 1 : 0));
      setError(null);
      return;
    }

    if (cursor === 0) {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setDeepClean((v) => !v);
        return;
      }
      if (key.return) {
        setCursor(1);
      }
      return;
    }

    // Cursor === 1: escribir nombre exacto para confirmar
    if (key.return) {
      if (confirmText.trim() !== unit.name) {
        setError(`Escribe exactamente "${unit.name}" para confirmar.`);
        return;
      }
      setDeleting(true);
      setDone(false);
      setDeleteError(null);
      deleteDeployUnit(unit, (upd) => setProgress(upd), {
        deepClean,
        zotConfig,
        allNodes,
      })
        .then(() => setDone(true))
        .catch((err) =>
          setDeleteError(err instanceof Error ? err.message : String(err)),
        );
      return;
    }
    if (key.backspace || key.delete) {
      setConfirmText((s) => s.slice(0, -1));
      setError(null);
      return;
    }
    if (input && !key.ctrl && !key.meta) {
      setConfirmText((s) => s + input);
      setError(null);
    }
  });

  if (deleting) {
    return (
      <ProgressView
        title={
          deepClean
            ? `Limpieza completa de "${unit.name}" (${unit.namespace})`
            : `Eliminando unidad "${unit.name}" (${unit.namespace})`
        }
        progress={progress}
        done={done}
        error={deleteError}
        primaryLabel={deepClean ? 'Limpieza:   ' : 'Eliminando: '}
        logTitle="Log de limpieza:"
        summary={
          done
            ? deepClean
              ? `Unidad "${unit.name}" eliminada por completo (k3s, labels, imágenes de Zot y caché local).`
              : `Unidad "${unit.name}" eliminada de ${unit.namespace}.`
            : null
        }
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="red"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="red">
        Eliminar unidad de deploy: {unit.name}
      </Text>

      {/* Selector de modo: Estándar vs Limpieza completa */}
      <Box marginTop={1} flexDirection="column">
        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}Modo:{' '}
          <Text color={!deepClean ? 'yellow' : 'gray'} bold={!deepClean}>
            [{!deepClean ? '●' : '○'} Estándar (solo k3s)]
          </Text>
          {'   '}
          <Text color={deepClean ? 'red' : 'gray'} bold={deepClean}>
            [{deepClean ? '●' : '○'} Limpieza completa (k3s + Zot + caché local)]
          </Text>{' '}
          <Text dimColor>[←→]</Text>
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text>Se eliminarán permanentemente los siguientes recursos:</Text>
        <Text dimColor>
          • {unit.servicesCount} Deployment(s):{' '}
          {unit.subServices.map((s) => s.deploymentName).join(', ')}
        </Text>
        <Text dimColor>
          • Services (principal e internos), ConfigMaps y {unit.envSecretNames.length} Secret(s) .env
        </Text>
        {unit.hasPersistence ? (
          <Text color="yellow" bold>
            • ⚠ Volúmenes persistentes (PVCs local-path) y sus datos en disco
          </Text>
        ) : null}
        <Text dimColor>
          • Label tsure.io/kploy-{unit.id} en nodos ({unit.allowedAgents.join(', ') || '-'}) y en namespace {unit.namespace}
        </Text>
        {deepClean ? (
          <>
            <Text color="yellow">
              • ReplicaSets/Pods residuales con espera (--wait) y verificación final 0 recursos
            </Text>
            <Text color="yellow">
              • Imágenes propias de esta unidad en Zot + caché local podman/docker (imágenes públicas intactas)
            </Text>
          </>
        ) : null}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
          {cursor === 1 ? '▸ ' : '  '}Escribe <Text bold color="red">{unit.name}</Text> para confirmar:{' '}
          <Text bold color="cyan">{confirmText}</Text>
          {cursor === 1 ? <Text color="yellow">█</Text> : null}
        </Text>
      </Box>

      {error ? (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓: cambiar entre Modo y Confirmación · ←→/Espacio: alternar limpieza completa · Enter: ejecutar · Esc: cancelar
        </Text>
      </Box>
    </Box>
  );
};
