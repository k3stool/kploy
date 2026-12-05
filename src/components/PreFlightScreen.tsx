import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { runPreFlight } from '../services/preflight.js';
import type { PreFlightResult, PreFlightStep } from '../types/k8s.js';

export interface PreFlightScreenProps {
  onSuccess: (result: PreFlightResult) => void;
}

function stepIcon(status: PreFlightStep['status']): { char: string; color: string } {
  switch (status) {
    case 'ok':
      return { char: '✓', color: 'green' };
    case 'warn':
      return { char: '⚠', color: 'yellow' };
    case 'error':
      return { char: '✗', color: 'red' };
    case 'running':
      return { char: '⟳', color: 'cyan' };
    default:
      return { char: '○', color: 'gray' };
  }
}

export const PreFlightScreen: React.FC<PreFlightScreenProps> = ({
  onSuccess,
}) => {
  const { exit } = useApp();
  const [steps, setSteps] = useState<PreFlightStep[]>([]);
  const [failed, setFailed] = useState(false);
  const [running, setRunning] = useState(true);

  const execute = useCallback(async () => {
    setRunning(true);
    setFailed(false);
    const result = await runPreFlight((updated) => setSteps(updated));
    setSteps(result.steps);
    setRunning(false);
    if (result.ok) {
      onSuccess(result);
    } else {
      setFailed(true);
    }
  }, [onSuccess]);

  useEffect(() => {
    void execute();
  }, [execute]);

  useInput((input, key) => {
    if (running) return;
    if (key.escape || input.toLowerCase() === 'q') {
      exit();
      return;
    }
    if (failed && (input.toLowerCase() === 'r' || key.return)) {
      void execute();
    }
  });

  return (
    <Box flexDirection="column" padding={1}>
      <Box borderStyle="round" borderColor="cyan" paddingX={2} paddingY={1} flexDirection="column">
        <Text bold color="cyan">
          kploy — Validación inicial (Pre-Flight)
        </Text>
        <Text dimColor>
          Comprobando kubectl, agentes k3s, permisos RBAC y namespaces del entorno (tsure.io/*)...
        </Text>

        <Box flexDirection="column" marginTop={1}>
          {steps.map((step) => {
            const icon = stepIcon(step.status);
            return (
              <Box key={step.id} flexDirection="column" marginBottom={0}>
                <Text>
                  <Text color={icon.color} bold>
                    {icon.char}{' '}
                  </Text>
                  <Text bold={step.status === 'running'}>{step.label}</Text>
                  {step.detail ? <Text dimColor> — {step.detail}</Text> : null}
                </Text>
                {step.hint ? (
                  <Text color="yellow">   ↳ {step.hint}</Text>
                ) : null}
              </Box>
            );
          })}
        </Box>

        {failed ? (
          <Box marginTop={1}>
            <Text color="red" bold>
              Pre-Flight detenido.{' '}
            </Text>
            <Text dimColor>Pulsa (r)/Enter para reintentar o (q)/Esc para salir.</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
};
