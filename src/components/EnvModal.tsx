import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { basename } from 'node:path';
import { getUnitEnvVars, updateUnitEnvVars } from '../services/deploys.js';
import type { DeployUnitInfo, ProgressUpdate } from '../types/k8s.js';
import {
  isValidEnvKey,
  loadEnvFile,
  maskEnvValue,
  mergeEnvVars,
} from '../utils/envParser.js';
import { FilePickerOverlay } from './FilePickerOverlay.js';
import { ProgressView } from './ProgressView.js';

export interface EnvModalProps {
  unit: DeployUnitInfo;
  onDone: (message: string) => void;
  onCancel: () => void;
}

export const EnvModal: React.FC<EnvModalProps> = ({
  unit,
  onDone,
  onCancel,
}) => {
  const [svcIndex, setSvcIndex] = useState(0);
  const selectedSub = unit.subServices[svcIndex] ?? unit.subServices[0];

  const [envVars, setEnvVars] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [reveal, setReveal] = useState(false);

  const [pickingFile, setPickingFile] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addInput, setAddInput] = useState('');
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [done, setDone] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setDirty(false);
    getUnitEnvVars(unit, selectedSub?.serviceName ?? unit.name)
      .then((vars) => {
        if (active) {
          setEnvVars(vars);
          setCursor(0);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [unit, selectedSub?.serviceName]);

  const entries = Object.entries(envVars).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  useInput((input, key) => {
    if (pickingFile) return;

    if (applying) {
      if ((done || applyError) && (key.return || key.escape)) {
        if (done) {
          onDone(`Variables .env actualizadas en "${unit.name}".`);
        } else {
          setApplying(false);
          setApplyError(null);
        }
      }
      return;
    }

    if (adding) {
      if (key.escape) {
        setAdding(false);
        setAddInput('');
        setError(null);
        return;
      }
      if (key.return) {
        const eq = addInput.indexOf('=');
        if (eq <= 0) {
          setError('Usa formato CLAVE=VALOR.');
          return;
        }
        const k = addInput.slice(0, eq).trim();
        const v = addInput.slice(eq + 1);
        if (!isValidEnvKey(k)) {
          setError(`Clave "${k}" no es válida.`);
          return;
        }
        setEnvVars((prev) => ({ ...prev, [k]: v }));
        setDirty(true);
        setAdding(false);
        setAddInput('');
        setError(null);
        return;
      }
      if (key.backspace || key.delete) {
        setAddInput((s) => s.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setAddInput((s) => s + input);
      }
      return;
    }

    if (key.escape) {
      onCancel();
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
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(Math.max(0, entries.length - 1), c + 1));
      return;
    }

    const lower = input.toLowerCase();
    if (lower === 'f') {
      setPickingFile(true);
      return;
    }
    if (lower === 'a') {
      setAdding(true);
      setAddInput('');
      setError(null);
      return;
    }
    if (lower === 'v') {
      setReveal((r) => !r);
      return;
    }
    if (lower === 'd' && entries[cursor]) {
      const keyToDel = entries[cursor]![0];
      setEnvVars((prev) => {
        const next = { ...prev };
        delete next[keyToDel];
        return next;
      });
      setDirty(true);
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.return && dirty) {
      setApplying(true);
      setDone(false);
      setApplyError(null);
      setProgress(null);
      updateUnitEnvVars(
        unit,
        selectedSub?.serviceName ?? unit.name,
        envVars,
        (upd) => setProgress(upd),
      )
        .then(() => setDone(true))
        .catch((err) =>
          setApplyError(err instanceof Error ? err.message : String(err)),
        );
    }
  });

  if (applying) {
    return (
      <ProgressView
        title={`Aplicando Secret .env en "${unit.name}" (${selectedSub?.serviceName ?? '-'})`}
        progress={progress}
        done={done}
        error={applyError}
      />
    );
  }

  if (pickingFile) {
    return (
      <FilePickerOverlay
        title="Importar archivo .env (se fusionará y aplicará como Secret por stdin)"
        mode="env"
        onSelect={(filePath) => {
          try {
            const loaded = loadEnvFile(filePath);
            setEnvVars((prev) => mergeEnvVars(prev, loaded.vars));
            setDirty(true);
            setInfoMsg(
              `Importado ${basename(filePath)} (${Object.keys(loaded.vars).length} vars). Pulsa Enter para aplicar.`,
            );
            setError(null);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
          setPickingFile(false);
        }}
        onCancel={() => setPickingFile(false)}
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
        Variables .env → Secret · {unit.name}{' '}
        {unit.subServices.length > 1
          ? `[${selectedSub?.serviceName} ←→]`
          : ''}
        {dirty ? <Text color="yellow"> (* cambios pendientes)</Text> : null}
      </Text>

      {adding ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            Añadir/editar (CLAVE=VALOR):{' '}
            <Text color="cyan" bold>
              {addInput || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
          <Text dimColor>Enter para guardar en borrador · Esc para cancelar</Text>
        </Box>
      ) : loading ? (
        <Box marginTop={1}>
          <Text color="yellow">⟳ Leyendo Secret de Kubernetes...</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {entries.length === 0 ? (
            <Text dimColor>
              Sin variables configuradas. Pulsa (f) para cargar un archivo .env o (a) para añadir.
            </Text>
          ) : (
            entries.slice(0, 14).map(([k, v], idx) => (
              <Text
                key={k}
                color={idx === cursor ? 'cyan' : 'white'}
                bold={idx === cursor}
                wrap="truncate-end"
              >
                {idx === cursor ? '▸ ' : '  '}
                {k} ={' '}
                <Text dimColor={!reveal}>
                  {reveal ? v : maskEnvValue(v)}
                </Text>
              </Text>
            ))
          )}
          {entries.length > 14 ? (
            <Text dimColor>... y {entries.length - 14} variable(s) más</Text>
          ) : null}
        </Box>
      )}

      {infoMsg ? (
        <Box marginTop={1}>
          <Text color="green">✓ {infoMsg}</Text>
        </Box>
      ) : null}
      {error ? (
        <Box marginTop={1}>
          <Text color="red">✗ {error}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          (f): cargar .env · (a): añadir · (d): eliminar · (v): mostrar/ocultar · Enter: aplicar y reiniciar · Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
