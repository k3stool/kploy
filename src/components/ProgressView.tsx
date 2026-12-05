import React from 'react';
import { Box, Text } from 'ink';
import type { ProgressUpdate } from '../types/k8s.js';

export interface ProgressViewProps {
  title: string;
  progress: ProgressUpdate | null;
  done: boolean;
  error: string | null;
  summary?: string | null;
  showDeployBar?: boolean;
  primaryLabel?: string;
  logTitle?: string;
}

function renderBar(ratio: number, width = 36): { bar: string; pct: number } {
  const clamped = Math.min(1, Math.max(0, ratio));
  const filled = Math.round(clamped * width);
  const bar = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
  return { bar, pct: Math.round(clamped * 100) };
}

export const ProgressView: React.FC<ProgressViewProps> = ({
  title,
  progress,
  done,
  error,
  summary,
  showDeployBar = false,
  primaryLabel = 'Preparación:',
  logTitle = 'Log de levantamiento:',
}) => {
  const prepRatio = done
    ? 1
    : progress && progress.total > 0
      ? progress.step / progress.total
      : 0.08;
  const prep = renderBar(prepRatio);

  const hasSecondBar =
    showDeployBar || typeof progress?.deployPercent === 'number';
  const deployRatio = done
    ? 1
    : typeof progress?.deployPercent === 'number'
      ? progress.deployPercent / 100
      : 0;
  const deploy = renderBar(deployRatio);

  const logs = progress?.logs ?? [];
  const visibleLogs = logs.slice(-12);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={error ? 'red' : done ? 'green' : 'cyan'}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color={error ? 'red' : done ? 'green' : 'cyan'}>
        {title}
      </Text>

      {/* Barra 1: Preparación / Manifiestos / Progreso */}
      <Box marginTop={1} flexDirection="column">
        <Text>
          <Text dimColor>{primaryLabel} </Text>
          <Text color={error ? 'red' : done || prep.pct === 100 ? 'green' : 'cyan'}>
            [{prep.bar}] {prep.pct}%
          </Text>
        </Text>
        {progress ? (
          <Text dimColor>
            Paso {progress.step}/{progress.total}: {progress.label}
          </Text>
        ) : (
          <Text dimColor>Preparando operación...</Text>
        )}
        {progress?.detail ? <Text dimColor>{progress.detail}</Text> : null}
      </Box>

      {/* Barra 2: Estimación de levantamiento / deploy en k3s */}
      {hasSecondBar ? (
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text dimColor>Deploy k3s:  </Text>
            <Text color={error ? 'red' : done ? 'green' : 'yellow'}>
              [{deploy.bar}] {deploy.pct}%
            </Text>
          </Text>
          <Text dimColor>
            {done
              ? 'Todos los contenedores en estado Ready.'
              : progress?.deployLabel || 'Esperando aplicación de manifiestos...'}
          </Text>
        </Box>
      ) : null}

      {/* Log de levantamiento (en vivo y al llegar al 100%) */}
      {visibleLogs.length > 0 ? (
        <Box
          marginTop={1}
          flexDirection="column"
          borderStyle="single"
          borderColor={done ? 'green' : 'gray'}
          paddingX={1}
        >
          <Text bold color={done ? 'green' : 'cyan'}>
            {logTitle}
          </Text>
          {visibleLogs.map((line, i) => (
            <Text
              key={`plog-${i}`}
              color={
                line.startsWith('✓')
                  ? 'green'
                  : line.startsWith('✗') || line.startsWith('⚠')
                    ? 'yellow'
                    : 'white'
              }
              dimColor={
                !line.startsWith('✓') &&
                !line.startsWith('✗') &&
                !line.startsWith('⚠')
              }
              wrap="wrap"
            >
              {line}
            </Text>
          ))}
        </Box>
      ) : null}

      {done && !error ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="green">
            ✓ Operación completada correctamente.
          </Text>
          {summary ? <Text color="white">{summary}</Text> : null}
          <Text dimColor>Pulsa Enter o Esc para continuar.</Text>
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="red">
            ✗ Error: {error}
          </Text>
          {progress?.diagnostics && progress.diagnostics.length > 0 ? (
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
              {progress.diagnostics.map((d) => (
                <Box key={d.code} flexDirection="column" marginTop={0}>
                  <Text
                    bold
                    color={d.severity === 'error' ? 'red' : 'yellow'}
                  >
                    • {d.title}
                  </Text>
                  <Text dimColor>  Causa: {d.cause}</Text>
                  <Text color="green">  ↳ Solución: {d.suggestion}</Text>
                </Box>
              ))}
            </Box>
          ) : null}
          <Text dimColor>Pulsa Enter o Esc para volver.</Text>
        </Box>
      ) : null}
    </Box>
  );
};
