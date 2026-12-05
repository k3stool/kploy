import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { basename } from 'node:path';
import type {
  ContainerUnitSpec,
  PortMapping,
  ResourceSpec,
  VolumeMountSpec,
  ZotConfig,
} from '../types/k8s.js';
import { loadEnvFile, maskEnvValue, mergeEnvVars, isValidEnvKey } from '../utils/envParser.js';
import {
  DEFAULT_STORAGE_CLASS,
  RESOURCE_PRESETS,
  sanitizeDeployName,
  validatePortNumber,
  validateStorageSize,
} from '../utils/validation.js';
import { FilePickerOverlay } from './FilePickerOverlay.js';
import { ImagePickerModal } from './ImagePickerModal.js';

export interface ContainerConfigModalProps {
  value: ContainerUnitSpec;
  useZotPullAuth?: boolean;
  zotConfig: ZotConfig | null;
  onSave: (spec: ContainerUnitSpec, useZotPullAuth: boolean) => void;
  onCancel: () => void;
}

type SubScreen =
  | null
  | 'image'
  | 'ports'
  | 'env'
  | 'env-file'
  | 'volumes'
  | 'health';

export const ContainerConfigModal: React.FC<ContainerConfigModalProps> = ({
  value,
  useZotPullAuth: initialUseZotPullAuth,
  zotConfig,
  onSave,
  onCancel,
}) => {
  const [spec, setSpec] = useState<ContainerUnitSpec>({
    ...value,
    ports: [...value.ports],
    envVars: { ...value.envVars },
    envSources: [...value.envSources],
    volumes: [...value.volumes],
    command: [...value.command],
    args: [...value.args],
    resources: { ...value.resources },
  });
  const [useZotPullAuth, setUseZotPullAuth] = useState<boolean>(
    Boolean(initialUseZotPullAuth),
  );
  const [cursor, setCursor] = useState(0);
  const [subScreen, setSubScreen] = useState<SubScreen>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Port editor state
  const [portInput, setPortInput] = useState('');
  // Env editor state
  const [envCursor, setEnvCursor] = useState(0);
  const [envAdding, setEnvAdding] = useState(false);
  const [envInput, setEnvInput] = useState('');
  // Volume editor state
  const [volPathInput, setVolPathInput] = useState('/data');
  const [volSizeInput, setVolSizeInput] = useState('1Gi');
  const [volField, setVolField] = useState<'path' | 'size'>('path');
  // Healthcheck editor state
  const [healthInput, setHealthInput] = useState(spec.healthCheckPath ?? '');

  const presetIndex = Math.max(
    0,
    RESOURCE_PRESETS.findIndex(
      (p) =>
        p.spec.cpuRequest === spec.resources.cpuRequest &&
        p.spec.memLimit === spec.resources.memLimit,
    ),
  );

  const MENU_ROWS = 7;

  useInput((input, key) => {
    if (subScreen === 'image' || subScreen === 'env-file') {
      return;
    }

    // Sub-editor: Ports
    if (subScreen === 'ports') {
      if (key.escape) {
        setSubScreen(null);
        setError(null);
        return;
      }
      if (key.return) {
        const trimmed = portInput.trim();
        if (!trimmed) {
          setSubScreen(null);
          return;
        }
        const [pPart, protoRaw] = trimmed.split('/');
        const protocol = protoRaw?.toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
        const parts = (pPart ?? '').split(':');
        const servicePort = Number(parts[0]);
        const containerPort = parts.length > 1 ? Number(parts[1]) : servicePort;
        if (!validatePortNumber(containerPort) || !validatePortNumber(servicePort)) {
          setError('Puerto inválido. Usa formato "3000" o "80:3000" (1-65535).');
          return;
        }
        const next: PortMapping = { containerPort, servicePort, protocol };
        setSpec((prev) => ({
          ...prev,
          ports: [
            ...prev.ports.filter(
              (p) =>
                !(
                  p.containerPort === containerPort && p.protocol === protocol
                ),
            ),
            next,
          ],
        }));
        setPortInput('');
        setError(null);
        return;
      }
      if (input.toLowerCase() === 'd' && portInput === '' && spec.ports.length > 0) {
        setSpec((prev) => ({ ...prev, ports: prev.ports.slice(0, -1) }));
        return;
      }
      if (key.backspace || key.delete) {
        setPortInput((p) => p.slice(0, -1));
        setError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setPortInput((p) => p + input);
        setError(null);
      }
      return;
    }

    // Sub-editor: Env vars & .env
    if (subScreen === 'env') {
      const envEntries = Object.entries(spec.envVars).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      if (envAdding) {
        if (key.escape) {
          setEnvAdding(false);
          setEnvInput('');
          setError(null);
          return;
        }
        if (key.return) {
          const eq = envInput.indexOf('=');
          if (eq <= 0) {
            setError('Usa formato CLAVE=VALOR.');
            return;
          }
          const k = envInput.slice(0, eq).trim();
          const v = envInput.slice(eq + 1);
          if (!isValidEnvKey(k)) {
            setError(`Clave inválida "${k}".`);
            return;
          }
          setSpec((prev) => ({
            ...prev,
            envVars: { ...prev.envVars, [k]: v },
          }));
          setEnvAdding(false);
          setEnvInput('');
          setError(null);
          return;
        }
        if (key.backspace || key.delete) {
          setEnvInput((s) => s.slice(0, -1));
          return;
        }
        if (input && !key.ctrl && !key.meta) {
          setEnvInput((s) => s + input);
        }
        return;
      }

      if (key.escape) {
        setSubScreen(null);
        setError(null);
        return;
      }
      if (key.upArrow) {
        setEnvCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow) {
        setEnvCursor((c) => Math.min(Math.max(0, envEntries.length - 1), c + 1));
        return;
      }
      const lower = input.toLowerCase();
      if (lower === 'f') {
        setSubScreen('env-file');
        return;
      }
      if (lower === 'a') {
        setEnvAdding(true);
        setEnvInput('');
        setError(null);
        return;
      }
      if (lower === 'd' && envEntries[envCursor]) {
        const keyToDel = envEntries[envCursor]![0];
        setSpec((prev) => {
          const next = { ...prev.envVars };
          delete next[keyToDel];
          return { ...prev, envVars: next };
        });
        setEnvCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (lower === 'c') {
        setSpec((prev) => ({ ...prev, envVars: {}, envSources: [] }));
        setEnvCursor(0);
      }
      return;
    }

    // Sub-editor: Volumes (Persistence)
    if (subScreen === 'volumes') {
      if (key.escape) {
        setSubScreen(null);
        setError(null);
        return;
      }
      if (key.upArrow || key.downArrow || key.tab) {
        setVolField((f) => (f === 'path' ? 'size' : 'path'));
        return;
      }
      if (key.return) {
        const cleanPath = volPathInput.trim();
        const sizeCheck = validateStorageSize(volSizeInput);
        if (!cleanPath.startsWith('/')) {
          setError('La ruta de montaje debe empezar por "/" (ej: /data).');
          return;
        }
        if (!sizeCheck.valid) {
          setError(sizeCheck.error ?? 'Tamaño inválido.');
          return;
        }
        const volName =
          sanitizeDeployName(cleanPath.replace(/\//g, '-')) ||
          `vol-${spec.volumes.length + 1}`;
        const nextVol: VolumeMountSpec = {
          name: volName,
          mountPath: cleanPath,
          size: volSizeInput.trim(),
          storageClass: DEFAULT_STORAGE_CLASS,
        };
        setSpec((prev) => ({
          ...prev,
          volumes: [
            ...prev.volumes.filter((v) => v.mountPath !== cleanPath),
            nextVol,
          ],
        }));
        setError(null);
        setInfoMsg(`Volumen añadido: ${nextVol.size} -> ${nextVol.mountPath}`);
        setSubScreen(null);
        return;
      }
      if (input.toLowerCase() === 'x' && key.ctrl && spec.volumes.length > 0) {
        setSpec((prev) => ({ ...prev, volumes: prev.volumes.slice(0, -1) }));
        return;
      }
      if (key.backspace || key.delete) {
        if (volField === 'path') setVolPathInput((s) => s.slice(0, -1));
        else setVolSizeInput((s) => s.slice(0, -1));
        setError(null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        if (volField === 'path') setVolPathInput((s) => s + input);
        else setVolSizeInput((s) => s + input);
        setError(null);
      }
      return;
    }

    // Sub-editor: Healthcheck
    if (subScreen === 'health') {
      if (key.escape) {
        setSubScreen(null);
        return;
      }
      if (key.return) {
        const trimmed = healthInput.trim();
        setSpec((prev) => ({
          ...prev,
          healthCheckPath: trimmed || undefined,
        }));
        setSubScreen(null);
        return;
      }
      if (key.backspace || key.delete) {
        setHealthInput((s) => s.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setHealthInput((s) => s + input);
      }
      return;
    }

    // Main Container Config navigation
    if (key.escape) {
      onSave(spec, useZotPullAuth);
      return;
    }
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(MENU_ROWS - 1, c + 1));
      return;
    }

    if (cursor === 4 && (key.leftArrow || key.rightArrow)) {
      const delta = key.rightArrow ? 1 : -1;
      const nextIdx =
        (presetIndex + delta + RESOURCE_PRESETS.length) % RESOURCE_PRESETS.length;
      setSpec((prev) => ({
        ...prev,
        resources: { ...RESOURCE_PRESETS[nextIdx]!.spec },
      }));
      return;
    }

    if (cursor === 3 && input.toLowerCase() === 'd' && spec.volumes.length > 0) {
      setSpec((prev) => ({ ...prev, volumes: prev.volumes.slice(0, -1) }));
      return;
    }

    if (key.return) {
      if (cursor === 0) setSubScreen('image');
      else if (cursor === 1) {
        setPortInput('');
        setSubScreen('ports');
      } else if (cursor === 2) {
        setSubScreen('env');
      } else if (cursor === 3) {
        setVolField('path');
        setSubScreen('volumes');
      } else if (cursor === 4) {
        const nextIdx = (presetIndex + 1) % RESOURCE_PRESETS.length;
        setSpec((prev) => ({
          ...prev,
          resources: { ...RESOURCE_PRESETS[nextIdx]!.spec },
        }));
      } else if (cursor === 5) {
        setHealthInput(spec.healthCheckPath ?? '');
        setSubScreen('health');
      } else if (cursor === 6) {
        onSave(spec, useZotPullAuth);
      }
    }
  });

  if (subScreen === 'image') {
    return (
      <ImagePickerModal
        zotConfig={zotConfig}
        currentImage={spec.image}
        onSelect={(res) => {
          setSpec((prev) => {
            const nextPorts =
              prev.ports.length === 0 && res.suggestedPorts.length > 0
                ? res.suggestedPorts.map((p) => ({
                    containerPort: p,
                    servicePort: p,
                    protocol: 'TCP' as const,
                  }))
                : prev.ports;
            return { ...prev, image: res.image, ports: nextPorts };
          });
          setUseZotPullAuth(res.fromZot);
          if (res.suggestedPorts.length > 0) {
            setInfoMsg(
              `Imagen seleccionada (${res.image}) · Puertos OCI detectados: ${res.suggestedPorts.join(', ')}`,
            );
          } else {
            setInfoMsg(`Imagen seleccionada: ${res.image}`);
          }
          setSubScreen(null);
        }}
        onCancel={() => setSubScreen(null)}
      />
    );
  }

  if (subScreen === 'env-file') {
    return (
      <FilePickerOverlay
        title="Cargar archivo .env (se traducirá a Secret en Kubernetes)"
        mode="env"
        onSelect={(filePath) => {
          try {
            const loaded = loadEnvFile(filePath);
            setSpec((prev) => ({
              ...prev,
              envVars: mergeEnvVars(prev.envVars, loaded.vars),
              envSources: Array.from(new Set([...prev.envSources, filePath])),
            }));
            setInfoMsg(
              `Cargado ${basename(filePath)}: ${Object.keys(loaded.vars).length} variable(s) traducidas a reglas Secret.`,
            );
            setError(null);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
          setSubScreen('env');
        }}
        onCancel={() => setSubScreen('env')}
      />
    );
  }

  if (subScreen === 'ports') {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
        <Text bold color="yellow">
          Configurar puertos del contenedor
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Text>
            Puertos actuales:{' '}
            <Text color="cyan">
              {spec.ports.length > 0
                ? spec.ports
                    .map((p) =>
                      p.servicePort === p.containerPort
                        ? `${p.containerPort}/${p.protocol}`
                        : `${p.servicePort}->${p.containerPort}/${p.protocol}`,
                    )
                    .join(', ')
                : '(ninguno)'}
            </Text>
          </Text>
          <Text>
            Añadir puerto (ej. 3000 o 80:3000):{' '}
            <Text color="cyan" bold>
              {portInput || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
          {error ? <Text color="red">✗ {error}</Text> : null}
          <Text dimColor>
            Enter: añadir (o volver si está vacío) · (d): quitar último · Esc: volver
          </Text>
        </Box>
      </Box>
    );
  }

  if (subScreen === 'env') {
    const entries = Object.entries(spec.envVars).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
        <Text bold color="yellow">
          Variables de entorno (.env → Secret de Kubernetes por stdin)
        </Text>
        {spec.envSources.length > 0 ? (
          <Text dimColor>
            Archivos cargados: {spec.envSources.map((s) => basename(s)).join(', ')}
          </Text>
        ) : null}

        {envAdding ? (
          <Box marginTop={1} flexDirection="column">
            <Text>
              Nueva variable (CLAVE=VALOR):{' '}
              <Text color="cyan" bold>
                {envInput || ' '}
              </Text>
              <Text color="yellow">█</Text>
            </Text>
            <Text dimColor>Enter para guardar · Esc para cancelar</Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            {entries.length === 0 ? (
              <Text dimColor>Sin variables. Pulsa (f) para cargar un archivo .env o (a) para añadir manualmente.</Text>
            ) : (
              entries.slice(0, 12).map(([k, v], idx) => (
                <Text key={k} color={idx === envCursor ? 'cyan' : 'white'} bold={idx === envCursor}>
                  {idx === envCursor ? '▸ ' : '  '}
                  {k} = <Text dimColor>{maskEnvValue(v)}</Text>
                </Text>
              ))
            )}
            {entries.length > 12 ? (
              <Text dimColor>... y {entries.length - 12} variable(s) más</Text>
            ) : null}
          </Box>
        )}

        {error ? <Text color="red">✗ {error}</Text> : null}
        <Box marginTop={1}>
          <Text dimColor>
            (f): cargar archivo .env · (a): añadir manual · (d): eliminar · (c): limpiar todo · Esc: volver
          </Text>
        </Box>
      </Box>
    );
  }

  if (subScreen === 'volumes') {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
        <Text bold color="yellow">
          Añadir volumen persistente (PVC local-path)
        </Text>
        <Text dimColor>
          Nota: con persistencia local-path, kploy restringirá la unidad a 1 agente / 1 réplica.
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Text color={volField === 'path' ? 'cyan' : 'white'}>
            {volField === 'path' ? '▸ ' : '  '}Ruta en contenedor:{' '}
            <Text bold>{volPathInput || ' '}</Text>
            {volField === 'path' ? <Text color="yellow">█</Text> : null}
          </Text>
          <Text color={volField === 'size' ? 'cyan' : 'white'}>
            {volField === 'size' ? '▸ ' : '  '}Tamaño (ej. 1Gi, 5Gi):{' '}
            <Text bold>{volSizeInput || ' '}</Text>
            {volField === 'size' ? <Text color="yellow">█</Text> : null}
          </Text>
        </Box>
        {error ? <Text color="red">✗ {error}</Text> : null}
        <Box marginTop={1}>
          <Text dimColor>↑↓: cambiar campo · Enter: guardar volumen · Esc: cancelar</Text>
        </Box>
      </Box>
    );
  }

  if (subScreen === 'health') {
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={2} paddingY={1}>
        <Text bold color="yellow">
          Healthcheck HTTP opcional (readiness/liveness probe)
        </Text>
        <Box marginTop={1}>
          <Text>
            Ruta HTTP (ej. /health o vacío para desactivar):{' '}
            <Text color="cyan" bold>
              {healthInput || ' '}
            </Text>
            <Text color="yellow">█</Text>
          </Text>
        </Box>
        <Text dimColor>Enter para guardar · Esc para cancelar</Text>
      </Box>
    );
  }

  const envCount = Object.keys(spec.envVars).length;
  const portsText =
    spec.ports.length > 0
      ? spec.ports
          .map((p) =>
            p.servicePort === p.containerPort
              ? `${p.containerPort}/${p.protocol}`
              : `${p.servicePort}->${p.containerPort}/${p.protocol}`,
          )
          .join(', ')
      : '(sin puertos definidos)';
  const volumesText =
    spec.volumes.length > 0
      ? spec.volumes.map((v) => `${v.size} -> ${v.mountPath}`).join(', ')
      : 'Desactivada (stateless)';

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Configurar Contenedor único
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}Imagen:{' '}
          <Text color={spec.image ? 'green' : 'yellow'}>
            {spec.image || '(sin seleccionar — Enter para abrir Zot / Hub)'}
          </Text>
        </Text>

        <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
          {cursor === 1 ? '▸ ' : '  '}Puertos: <Text>{portsText}</Text>
        </Text>

        <Text color={cursor === 2 ? 'cyan' : 'white'} bold={cursor === 2}>
          {cursor === 2 ? '▸ ' : '  '}Variables (.env):{' '}
          <Text color={envCount > 0 ? 'green' : 'gray'}>
            {envCount > 0
              ? `${envCount} variable(s) (${spec.envSources.length > 0 ? spec.envSources.map((s) => basename(s)).join(', ') : 'manual'})`
              : '0 variables (Enter para cargar .env)'}
          </Text>
        </Text>

        <Text color={cursor === 3 ? 'cyan' : 'white'} bold={cursor === 3}>
          {cursor === 3 ? '▸ ' : '  '}Persistencia:{' '}
          <Text color={spec.volumes.length > 0 ? 'yellow' : 'gray'}>
            {volumesText}
          </Text>
          {spec.volumes.length > 0 ? <Text dimColor> (d: quitar último)</Text> : null}
        </Text>

        <Text color={cursor === 4 ? 'cyan' : 'white'} bold={cursor === 4}>
          {cursor === 4 ? '▸ ' : '  '}Recursos:{' '}
          <Text>{RESOURCE_PRESETS[presetIndex]?.label ?? 'Personalizado'}</Text>
          <Text dimColor> [←→]</Text>
        </Text>

        <Text color={cursor === 5 ? 'cyan' : 'white'} bold={cursor === 5}>
          {cursor === 5 ? '▸ ' : '  '}Healthcheck HTTP:{' '}
          <Text dimColor={!spec.healthCheckPath}>
            {spec.healthCheckPath || 'Desactivado (Enter para configurar)'}
          </Text>
        </Text>

        <Box marginTop={1}>
          <Text
            color={cursor === 6 ? 'green' : 'white'}
            bold={cursor === 6}
          >
            {cursor === 6 ? '▸ ' : '  '}[ ✓ Guardar configuración y volver ]
          </Text>
        </Box>
      </Box>

      {infoMsg ? (
        <Box marginTop={1}>
          <Text color="green">✓ {infoMsg}</Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓: navegar · Enter: configurar campo · ←→: ajustar recursos · Esc: guardar y volver
        </Text>
      </Box>
    </Box>
  );
};
