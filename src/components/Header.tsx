import React from 'react';
import { Box, Spacer, Text, useWindowSize } from 'ink';
import type { NodeAgentInfo } from '../types/k8s.js';

export interface HeaderProps {
  context: string;
  clusterVersion: string;
  agents: NodeAgentInfo[];
  unitCount: number;
  zotState?: 'none' | 'checking' | 'ok' | 'error';
  lastSync: Date | null;
  refreshing: boolean;
}

function formatTime(date: Date | null): string {
  if (!date) return '--:--:--';
  return date.toLocaleTimeString('es-ES', { hour12: false });
}

export const Header: React.FC<HeaderProps> = ({
  context,
  clusterVersion,
  agents,
  unitCount,
  zotState = 'none',
  lastSync,
  refreshing,
}) => {
  const { columns } = useWindowSize();
  const wide = (columns || 100) >= 100;
  const readyCount = agents.filter((a) => a.ready && !a.unschedulable).length;
  const allReady = agents.length > 0 && readyCount === agents.length;

  return (
    <Box borderStyle="round" borderColor="cyan" paddingX={1}>
      <Text bold color="cyan">
        kploy
      </Text>
      <Text dimColor> (Deploys k3s)</Text>
      <Text dimColor> │ </Text>
      <Text>
        <Text dimColor>ctx:</Text>
        <Text bold color="green">
          {context}
        </Text>
      </Text>
      {wide ? (
        <>
          <Text dimColor> │ </Text>
          <Text dimColor>{clusterVersion}</Text>
        </>
      ) : null}
      <Text dimColor> │ </Text>
      <Text>
        <Text dimColor>agentes:</Text>
        <Text color={allReady ? 'green' : 'yellow'} bold>
          {readyCount}/{agents.length}
        </Text>
      </Text>
      <Text dimColor> │ </Text>
      <Text>
        <Text dimColor>deploys:</Text>
        <Text bold color="cyan">
          {unitCount}
        </Text>
      </Text>
      {zotState !== 'none' ? (
        <>
          <Text dimColor> │ </Text>
          <Text>
            <Text dimColor>zot:</Text>
            <Text
              bold
              color={
                zotState === 'ok'
                  ? 'green'
                  : zotState === 'checking'
                    ? 'yellow'
                    : 'red'
              }
            >
              {zotState === 'ok' ? '✓' : zotState === 'checking' ? '⟳' : '✗'}
            </Text>
          </Text>
        </>
      ) : null}
      <Spacer />
      <Text color={refreshing ? 'yellow' : 'gray'}>
        {refreshing ? '⟳ sync' : formatTime(lastSync)}
      </Text>
    </Box>
  );
};
