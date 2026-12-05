#!/usr/bin/env node
import React from 'react';
import { render } from 'ink';
import { App } from './App.js';
import { listDeployUnits } from './services/deploys.js';
import { runPreFlight } from './services/preflight.js';
import { formatBytesShort, formatCpuShort } from './utils/metrics.js';
import { formatVisibilityLabel } from './utils/validation.js';

const ALT_SCREEN_ENTER = '\x1b[?1049h\x1b[H';
const ALT_SCREEN_LEAVE = '\x1b[?1049l';

function printHelp(): void {
  console.log(`kploy — Gestor TUI de deploys (Contenedor / Compose) en k3s (tsure.io/*)

Uso:
  kploy            Abre la interfaz interactiva (TUI)
  kploy --check    Ejecuta la validación pre-flight y resume los deploys gestionados sin abrir TUI
  kploy --help     Muestra esta ayuda
`);
}

async function runCheckMode(): Promise<void> {
  const result = await runPreFlight();
  for (const step of result.steps) {
    const icon =
      step.status === 'ok'
        ? '✓'
        : step.status === 'warn'
          ? '⚠'
          : step.status === 'error'
            ? '✗'
            : '○';
    console.log(
      `${icon} ${step.label}${step.detail ? ` — ${step.detail}` : ''}`,
    );
    if (step.hint) {
      console.log(`  ↳ ${step.hint}`);
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
    return;
  }

  console.log('\nRecursos de agentes en vivo:');
  for (const agent of result.agents) {
    if (agent.metrics) {
      const m = agent.metrics;
      console.log(
        `  - ${agent.name} (${agent.status}): CPU ${m.cpuPercent}% (${formatCpuShort(m.cpuUsedMilli)}/${formatCpuShort(m.cpuCapacityMilli)}) | RAM ${m.memPercent}% (${formatBytesShort(m.memUsedBytes)}/${formatBytesShort(m.memCapacityBytes)})`,
      );
    } else {
      console.log(`  - ${agent.name} (${agent.status}): métricas no disponibles`);
    }
  }

  const units = await listDeployUnits(result.nodes);
  console.log(`\nDeploys gestionados por kploy (tsure.io/kploy=true): ${units.length}`);
  for (const u of units) {
    const kind =
      u.kind === 'compose' ? `compose(${u.servicesCount})` : 'contenedor';
    const agents =
      u.runningAgents.length > 0
        ? u.runningAgents.join(',')
        : u.allowedAgents.join(',') || '-';
    console.log(
      `  - ${u.name} (ns: ${u.namespace}, id: ${u.id}) | ${kind} | ${u.health} | ${u.readyReplicas}/${u.desiredReplicas} | agentes: ${agents} | ${formatVisibilityLabel(u.visibility)} | ${u.imageSummary}`,
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }
  if (args.includes('--check') || args.includes('-c')) {
    await runCheckMode();
    return;
  }

  let restored = false;
  const restoreScreen = () => {
    if (restored) return;
    restored = true;
    if (process.stdout.isTTY) {
      process.stdout.write(ALT_SCREEN_LEAVE);
    }
  };

  if (process.stdout.isTTY) {
    process.stdout.write(ALT_SCREEN_ENTER);
  }

  process.once('SIGINT', () => {
    restoreScreen();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    restoreScreen();
    process.exit(0);
  });
  process.once('exit', restoreScreen);

  try {
    const instance = render(<App />);
    await instance.waitUntilExit();
  } finally {
    restoreScreen();
  }
}

void main().catch((err) => {
  if (process.stdout.isTTY) {
    process.stdout.write(ALT_SCREEN_LEAVE);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
