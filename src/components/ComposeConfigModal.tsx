import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { basename } from 'node:path';
import { buildZotEndpoint } from '../services/zot.js';
import type { ComposeUnitSpec, ZotConfig } from '../types/k8s.js';
import { loadComposeFile } from '../utils/composeParser.js';
import { loadEnvFile, mergeEnvVars } from '../utils/envParser.js';
import {
  buildInternalServiceName,
  RESOURCE_PRESETS,
} from '../utils/validation.js';
import { FilePickerOverlay } from './FilePickerOverlay.js';
import { ImagePickerModal } from './ImagePickerModal.js';

export interface ComposeConfigModalProps {
  unitName: string;
  value: ComposeUnitSpec | null;
  zotConfig: ZotConfig | null;
  onSave: (spec: ComposeUnitSpec | null) => void;
  onCancel: () => void;
}

type SubScreen = null | 'pick-compose' | 'pick-env' | 'pick-image';

export const ComposeConfigModal: React.FC<ComposeConfigModalProps> = ({
  unitName,
  value,
  zotConfig,
  onSave,
  onCancel,
}) => {
  const [compose, setCompose] = useState<ComposeUnitSpec | null>(
    value
      ? {
          ...value,
          services: value.services.map((s) => ({ ...s })),
          globalEnvVars: { ...value.globalEnvVars },
          globalEnvSources: [...value.globalEnvSources],
          warnings: [...value.warnings],
        }
      : null,
  );
  const [cursor, setCursor] = useState(0);
  const [subScreen, setSubScreen] = useState<SubScreen>(null);
  const [editingSvcIndex, setEditingSvcIndex] = useState<number>(0);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const serviceCount = compose?.services.length ?? 0;
  // Rows: 0=Archivo, 1=Entrypoint, 2=Red interna, 3=Env global, 4..4+svc-1=services, last=Guardar
  const totalRows = compose ? 4 + serviceCount + 1 : 2;
  const saveRowIdx = totalRows - 1;

  useInput((input, key) => {
    if (subScreen !== null) return;

    if (key.escape) {
      onSave(compose);
      return;
    }
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(totalRows - 1, c + 1));
      return;
    }

    if (compose && cursor === 1 && (key.leftArrow || key.rightArrow)) {
      const idx = compose.services.findIndex(
        (s) => s.name === compose.entrypointService,
      );
      const delta = key.rightArrow ? 1 : -1;
      const nextIdx =
        ((idx >= 0 ? idx : 0) + delta + compose.services.length) %
        compose.services.length;
      const nextSvc = compose.services[nextIdx]!;
      setCompose({
        ...compose,
        entrypointService: nextSvc.name,
        entrypointPort:
          nextSvc.ports[0]?.servicePort ?? nextSvc.ports[0]?.containerPort ?? 80,
      });
      return;
    }

    if (compose && cursor === 2 && (key.leftArrow || key.rightArrow)) {
      setCompose({
        ...compose,
        dnsMode: compose.dnsMode === 'prefixed' ? 'direct' : 'prefixed',
      });
      return;
    }

    // Cycle CPU/RAM preset on a focused compose service
    if (
      compose &&
      cursor >= 4 &&
      cursor < 4 + serviceCount &&
      input.toLowerCase() === 'r'
    ) {
      const idx = cursor - 4;
      const svc = compose.services[idx];
      if (svc) {
        const curIdx = RESOURCE_PRESETS.findIndex(
          (p) => p.spec.memLimit === svc.resources.memLimit,
        );
        const nextPreset =
          RESOURCE_PRESETS[(curIdx + 1 + RESOURCE_PRESETS.length) % RESOURCE_PRESETS.length]!;
        setCompose((prev) =>
          prev
            ? {
                ...prev,
                services: prev.services.map((s, i) =>
                  i === idx ? { ...s, resources: { ...nextPreset.spec } } : s,
                ),
              }
            : prev,
        );
        setInfoMsg(`Recursos de "${svc.name}": ${nextPreset.label}`);
        setError(null);
      }
      return;
    }

    // Clear PVCs on a focused compose service if user wants to drop dev volumes
    if (
      compose &&
      cursor >= 4 &&
      cursor < 4 + serviceCount &&
      input.toLowerCase() === 'v'
    ) {
      const idx = cursor - 4;
      const svc = compose.services[idx];
      if (svc && svc.volumes.length > 0) {
        setCompose((prev) =>
          prev
            ? {
                ...prev,
                services: prev.services.map((s, i) =>
                  i === idx ? { ...s, volumes: [] } : s,
                ),
              }
            : prev,
        );
        setInfoMsg(`Volúmenes PVC eliminados de "${svc.name}" (ahora stateless).`);
        setError(null);
      }
      return;
    }

    // Toggle between Containerfile build->Zot and existing image on a focused service
    if (
      compose &&
      cursor >= 4 &&
      cursor < 4 + serviceCount &&
      input.toLowerCase() === 'b'
    ) {
      const idx = cursor - 4;
      const svc = compose.services[idx];
      if (svc?.build) {
        if (!svc.build.exists && !svc.useBuild) {
          setError(
            `No se encontró ${svc.build.containerfileName} en ${svc.build.contextDir}.`,
          );
          return;
        }
        const nextUseBuild = !svc.useBuild;
        setCompose((prev) =>
          prev
            ? {
                ...prev,
                services: prev.services.map((s, i) =>
                  i === idx ? { ...s, useBuild: nextUseBuild } : s,
                ),
              }
            : prev,
        );
        setInfoMsg(
          nextUseBuild
            ? `"${svc.name}" construirá desde ${svc.build.containerfileName} y subirá a Zot.`
            : `"${svc.name}" usará imagen existente (pulsa Enter para elegir en Zot/Hub).`,
        );
        setError(null);
      }
      return;
    }

    if (key.return) {
      if (cursor === 0) {
        setSubScreen('pick-compose');
        return;
      }
      if (cursor === saveRowIdx) {
        onSave(compose);
        return;
      }
      if (!compose) return;

      if (cursor === 3) {
        setSubScreen('pick-env');
        return;
      }
      if (cursor >= 4 && cursor < 4 + serviceCount) {
        setEditingSvcIndex(cursor - 4);
        setSubScreen('pick-image');
      }
    }
  });

  if (subScreen === 'pick-compose') {
    return (
      <FilePickerOverlay
        title="Seleccionar archivo docker-compose.yml / compose.yaml"
        mode="compose"
        onSelect={(filePath) => {
          try {
            const parsed = loadComposeFile(filePath, {
              zotAvailable: Boolean(zotConfig),
            });
            setCompose(parsed);
            setInfoMsg(
              `Cargado ${basename(filePath)}: ${parsed.services.length} contenedor(es) detectado(s).`,
            );
            setError(null);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
          setSubScreen(null);
        }}
        onCancel={() => setSubScreen(null)}
      />
    );
  }

  if (subScreen === 'pick-env' && compose) {
    return (
      <FilePickerOverlay
        title="Cargar archivo .env global para el Compose"
        mode="env"
        onSelect={(filePath) => {
          try {
            const loaded = loadEnvFile(filePath);
            setCompose((prev) =>
              prev
                ? {
                    ...prev,
                    globalEnvVars: mergeEnvVars(prev.globalEnvVars, loaded.vars),
                    globalEnvSources: Array.from(
                      new Set([...prev.globalEnvSources, filePath]),
                    ),
                  }
                : prev,
            );
            setInfoMsg(
              `Env global cargado (${basename(filePath)}): ${Object.keys(loaded.vars).length} vars.`,
            );
            setError(null);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
          setSubScreen(null);
        }}
        onCancel={() => setSubScreen(null)}
      />
    );
  }

  if (subScreen === 'pick-image' && compose && compose.services[editingSvcIndex]) {
    const svc = compose.services[editingSvcIndex]!;
    return (
      <ImagePickerModal
        zotConfig={zotConfig}
        currentImage={svc.image}
        onSelect={(res) => {
          setCompose((prev) => {
            if (!prev) return prev;
            const nextServices = prev.services.map((item, idx) => {
              if (idx !== editingSvcIndex) return item;
              const nextPorts =
                item.ports.length === 0 && res.suggestedPorts.length > 0
                  ? res.suggestedPorts.map((p) => ({
                      containerPort: p,
                      servicePort: p,
                      protocol: 'TCP' as const,
                    }))
                  : item.ports;
              return {
                ...item,
                image: res.image,
                useBuild: false,
                ports: nextPorts,
                warnings: item.warnings.filter((w) => !w.includes('image')),
              };
            });
            return { ...prev, services: nextServices };
          });
          setInfoMsg(`Imagen de "${svc.name}" actualizada -> ${res.image}`);
          setSubScreen(null);
        }}
        onCancel={() => setSubScreen(null)}
      />
    );
  }

  const effectiveUnitName = unitName || 'stack';

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Importar y configurar Compose (unidad multi-contenedor)
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}Archivo Compose:{' '}
          <Text color={compose ? 'green' : 'yellow'}>
            {compose
              ? basename(compose.sourceFile)
              : '(sin cargar — Enter para explorar archivos del PC)'}
          </Text>
        </Text>

        {compose ? (
          <>
            <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
              {cursor === 1 ? '▸ ' : '  '}Entrypoint principal:{' '}
              <Text color="green">{compose.entrypointService}</Text>{' '}
              <Text dimColor>(puerto {compose.entrypointPort}) [←→]</Text>
            </Text>

            <Text color={cursor === 2 ? 'cyan' : 'white'} bold={cursor === 2}>
              {cursor === 2 ? '▸ ' : '  '}Red interna DNS:{' '}
              <Text color="cyan">
                {compose.dnsMode === 'prefixed'
                  ? `prefijada (${effectiveUnitName}-<servicio>)`
                  : 'directa (<servicio>)'}
              </Text>{' '}
              <Text dimColor>[←→]</Text>
            </Text>

            <Text color={cursor === 3 ? 'cyan' : 'white'} bold={cursor === 3}>
              {cursor === 3 ? '▸ ' : '  '}Env global (.env):{' '}
              <Text>
                {Object.keys(compose.globalEnvVars).length} variable(s)
              </Text>{' '}
              <Text dimColor>(Enter para añadir .env)</Text>
            </Text>

            <Box flexDirection="column" marginTop={1}>
              <Text bold dimColor>
                Servicios detectados ({compose.services.length}) — Enter: elegir imagen Zot/Hub · (b): alternar Build Containerfile:
              </Text>
              {compose.services.map((svc, idx) => {
                const rowIdx = 4 + idx;
                const active = cursor === rowIdx;
                const dns = buildInternalServiceName(
                  effectiveUnitName,
                  svc.name,
                  compose.dnsMode,
                );
                const portsStr =
                  svc.ports.length > 0
                    ? svc.ports.map((p) => `:${p.containerPort}`).join(',')
                    : '—';
                const volParts: string[] = [];
                if (svc.configFiles.length > 0) {
                  volParts.push(`${svc.configFiles.length} cfg`);
                }
                if (svc.volumes.length > 0) {
                  volParts.push(
                    svc.volumes.map((v) => `${v.size}(${v.mountPath})`).join(','),
                  );
                }
                const volStr = volParts.length > 0 ? volParts.join('+') : '—';
                const shmHint = svc.shmSize ? ` · shm:${svc.shmSize}` : '';
                const ramHint = ` · ram:${svc.resources.memLimit ?? 'libre'}`;
                const envCount = Object.keys(svc.envVars).length;
                const zotHost = zotConfig
                  ? buildZotEndpoint(zotConfig).authority
                  : 'zot';
                const sourceLabel =
                  svc.useBuild && svc.build
                    ? `🔨 ${svc.build.containerfileName} -> ${zotHost}`
                    : svc.image || '(FALTA IMAGEN)';
                const sourceColor =
                  svc.useBuild && svc.build
                    ? zotConfig
                      ? 'yellow'
                      : 'red'
                    : svc.image
                      ? 'green'
                      : 'red';
                return (
                  <Text
                    key={svc.name}
                    color={active ? 'cyan' : 'white'}
                    bold={active}
                    wrap="truncate-end"
                  >
                    {active ? '▸ ' : '  '}
                    {svc.name}
                    {svc.name === compose.entrypointService ? ' ★' : '  '}{' '}
                    <Text color={sourceColor}>{sourceLabel}</Text>{' '}
                    <Text dimColor>
                      dns:{dns} · {portsStr} · env:{envCount} · vol:{volStr}
                      {shmHint}
                      {ramHint}
                    </Text>
                  </Text>
                );
              })}
            </Box>

            {compose.warnings.length > 0 ||
            compose.services.some((s) => s.warnings.length > 0) ? (
              <Box flexDirection="column" marginTop={1}>
                {compose.warnings.slice(0, 2).map((w, i) => (
                  <Text key={`cw-${i}`} color="yellow">
                    ⚠ {w}
                  </Text>
                ))}
                {compose.services
                  .flatMap((s) => s.warnings.map((w) => `${s.name}: ${w}`))
                  .slice(0, 3)
                  .map((w, i) => (
                    <Text key={`sw-${i}`} color="yellow">
                      ⚠ {w}
                    </Text>
                  ))}
              </Box>
            ) : null}
          </>
        ) : null}

        <Box marginTop={1}>
          <Text
            color={cursor === saveRowIdx ? 'green' : 'white'}
            bold={cursor === saveRowIdx}
          >
            {cursor === saveRowIdx ? '▸ ' : '  '}[ ✓ Guardar configuración y volver ]
          </Text>
        </Box>
      </Box>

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
          ↑↓: navegar · ←→: entrypoint/red · Enter: imagen · (b): Build · (r): RAM/CPU · (v): quitar PVCs · Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
