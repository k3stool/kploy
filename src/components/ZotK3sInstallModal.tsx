import React, { useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  buildZotEndpoint,
  detectDefaultSshDefaults,
  installZotClientOnK3sNodes,
  isReadableFile,
  K3S_REGISTRIES_PATH,
  saveZotConfig,
  validateZotInK3sNodes,
} from '../services/zot.js';
import type {
  NodeAgentInfo,
  ProgressUpdate,
  ZotConfig,
  ZotNodeValidation,
} from '../types/k8s.js';
import { ProgressView } from './ProgressView.js';

export interface ZotK3sInstallModalProps {
  zotConfig: ZotConfig;
  nodes: NodeAgentInfo[];
  initialValidations: ZotNodeValidation[];
  onDone: (
    updatedConfig: ZotConfig,
    updatedValidations: ZotNodeValidation[],
    message: string,
  ) => void;
  onCancel: () => void;
}

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

export const ZotK3sInstallModal: React.FC<ZotK3sInstallModalProps> = ({
  zotConfig,
  nodes,
  initialValidations,
  onDone,
  onCancel,
}) => {
  const sshDefaults = useMemo(() => detectDefaultSshDefaults(), []);

  const [sshUser, setSshUser] = useState(zotConfig.sshUser || sshDefaults.user);
  const [sshPortText, setSshPortText] = useState(
    String(zotConfig.sshPort || sshDefaults.port || 22),
  );
  const [sshKeyPath, setSshKeyPath] = useState(() => {
    const candidate = zotConfig.sshKeyPath ?? sshDefaults.keyPath ?? '';
    return candidate && isReadableFile(candidate) ? candidate : '';
  });
  // Sudo password lives ONLY in RAM during this modal, never written to disk
  const [sudoPassword, setSudoPassword] = useState('');
  const [insecureSkipVerify, setInsecureSkipVerify] = useState(
    Boolean(zotConfig.insecureSkipVerify),
  );

  const [validations, setValidations] =
    useState<ZotNodeValidation[]>(initialValidations);

  // Pre-select worker agents (excluding control-plane by default, user can still toggle any node)
  const [selectedNodeNames, setSelectedNodeNames] = useState<string[]>(() => {
    const workers = nodes.filter((n) => !n.isControlPlane);
    return (workers.length > 0 ? workers : nodes).map((n) => n.name);
  });

  const [validating, setValidating] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [installDone, setInstallDone] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const effectiveConfig: ZotConfig = useMemo(
    () => ({
      ...zotConfig,
      insecureSkipVerify: zotConfig.https ? insecureSkipVerify : false,
      sshUser: sshUser.trim() || sshDefaults.user,
      sshPort: Number(sshPortText) || 22,
      sshKeyPath: sshKeyPath.trim() || undefined,
    }),
    [zotConfig, insecureSkipVerify, sshUser, sshPortText, sshKeyPath, sshDefaults.user],
  );

  const { authority, baseUrl } = buildZotEndpoint(effectiveConfig);

  // Linear ↑/↓ rows:
  // 0: Usuario SSH
  // 1: Puerto SSH
  // 2: Llave SSH
  // 3: Contraseña sudo (RAM)
  // 4 (only if https): TLS autofirmado
  // next..: nodes list
  // last-1: [ Re-validar registries.yaml ]
  // last:   [ ✓ Instalar y configurar cliente Zot en k3s ]
  const tlsRow = zotConfig.https ? 4 : -1;
  const firstNodeRow = zotConfig.https ? 5 : 4;
  const revalidateRow = firstNodeRow + nodes.length;
  const installRow = revalidateRow + 1;

  const [cursor, setCursor] = useState(3); // Start focused on sudo password for fast flow

  const runValidation = async () => {
    setValidating(true);
    setLocalError(null);
    setInfoMsg('Validando /etc/rancher/k3s/registries.yaml en los nodos vía SSH...');
    try {
      const res = await validateZotInK3sNodes(
        nodes,
        effectiveConfig,
        {
          user: effectiveConfig.sshUser || sshDefaults.user,
          port: effectiveConfig.sshPort || 22,
          keyPath: effectiveConfig.sshKeyPath,
        },
        sudoPassword || undefined,
      );
      setValidations(res);
      const okCount = res.filter((v) => v.status === 'configured').length;
      setInfoMsg(
        `Validación completada: ${okCount}/${res.length} nodo(s) con cliente Zot configurado.`,
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
      setInfoMsg(null);
    } finally {
      setValidating(false);
    }
  };

  const launchInstall = () => {
    const portNum = Number(sshPortText);
    if (!sshUser.trim()) {
      setLocalError('El usuario SSH es obligatorio.');
      setCursor(0);
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setLocalError('El puerto SSH debe ser un número entre 1 y 65535.');
      setCursor(1);
      return;
    }
    const targetNodes = nodes.filter((n) => selectedNodeNames.includes(n.name));
    if (targetNodes.length === 0) {
      setLocalError('Selecciona al menos un nodo k3s para configurar.');
      return;
    }

    // Save non-sensitive SSH defaults (never sudo password)
    saveZotConfig(effectiveConfig);

    setLocalError(null);
    setInstalling(true);
    setInstallDone(false);
    setInstallError(null);
    setProgress(null);

    installZotClientOnK3sNodes(
      targetNodes,
      effectiveConfig,
      {
        user: effectiveConfig.sshUser || sshDefaults.user,
        port: portNum,
        keyPath: effectiveConfig.sshKeyPath,
      },
      sudoPassword,
      (upd) => setProgress(upd),
    )
      .then(async () => {
        const mergedNodes = Array.from(
          new Set([
            ...(effectiveConfig.configuredAuthority === authority
              ? (effectiveConfig.configuredNodes ?? [])
              : []),
            ...selectedNodeNames,
          ]),
        ).sort();
        const persistedCfg: ZotConfig = {
          ...effectiveConfig,
          configuredAuthority: authority,
          configuredNodes: mergedNodes,
        };
        saveZotConfig(persistedCfg);

        const refreshed = await validateZotInK3sNodes(
          nodes,
          persistedCfg,
          {
            user: persistedCfg.sshUser || sshDefaults.user,
            port: portNum,
            keyPath: persistedCfg.sshKeyPath,
          },
          sudoPassword || undefined,
        );
        setValidations(refreshed);
        setInstallDone(true);
      })
      .catch((err) => {
        setInstallError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (validating) return;

    if (installing) {
      if ((installDone || installError) && (key.return || key.escape)) {
        if (installDone) {
          const mergedNodes = Array.from(
            new Set([
              ...(effectiveConfig.configuredAuthority === authority
                ? (effectiveConfig.configuredNodes ?? [])
                : []),
              ...selectedNodeNames,
            ]),
          ).sort();
          onDone(
            {
              ...effectiveConfig,
              configuredAuthority: authority,
              configuredNodes: mergedNodes,
            },
            validations,
            `Cliente Zot (${authority}) configurado en ${selectedNodeNames.join(', ')}.`,
          );
        } else {
          setInstalling(false);
          setInstallError(null);
        }
      }
      return;
    }

    if (key.escape) {
      onCancel();
      return;
    }

    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      setLocalError(null);
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(installRow, c + 1));
      setLocalError(null);
      return;
    }

    // Text rows: 0=sshUser, 1=sshPort, 2=sshKeyPath, 3=sudoPassword
    if (cursor >= 0 && cursor <= 3) {
      if (key.return) {
        setCursor((c) => Math.min(installRow, c + 1));
        return;
      }
      if (key.backspace || key.delete) {
        if (cursor === 0) setSshUser((s) => s.slice(0, -1));
        else if (cursor === 1) setSshPortText((s) => s.slice(0, -1));
        else if (cursor === 2) setSshKeyPath((s) => s.slice(0, -1));
        else if (cursor === 3) setSudoPassword((s) => s.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        if (cursor === 0) setSshUser((s) => s + input);
        else if (cursor === 1 && /^\d+$/.test(input))
          setSshPortText((s) => (s + input).slice(0, 5));
        else if (cursor === 2) setSshKeyPath((s) => s + input);
        else if (cursor === 3) setSudoPassword((s) => s + input);
      }
      return;
    }

    // TLS row (only when HTTPS)
    if (tlsRow >= 0 && cursor === tlsRow) {
      if (key.leftArrow || key.rightArrow || input === ' ' || key.return) {
        setInsecureSkipVerify((v) => !v);
      }
      return;
    }

    // Node checklist rows
    if (cursor >= firstNodeRow && cursor < revalidateRow) {
      const node = nodes[cursor - firstNodeRow];
      if (!node) return;
      if (input === ' ' || key.return) {
        setSelectedNodeNames((prev) =>
          prev.includes(node.name)
            ? prev.filter((n) => n !== node.name)
            : [...prev, node.name],
        );
      }
      return;
    }

    if (cursor === revalidateRow && key.return) {
      void runValidation();
      return;
    }

    if (cursor === installRow && key.return) {
      launchInstall();
    }
  });

  if (installing) {
    return (
      <ProgressView
        title={`Auto-configurando cliente Zot (${authority}) en k3s`}
        progress={progress}
        done={installDone}
        error={installError}
        summary={
          installDone
            ? `${K3S_REGISTRIES_PATH} actualizado y verificado en: ${selectedNodeNames.join(', ')}`
            : null
        }
      />
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="yellow">
        Auto-instalación y configuración del cliente Zot para k3s
      </Text>
      <Text dimColor>
        Destino Zot: <Text color="cyan">{baseUrl}</Text> · mirror:{' '}
        <Text color="green">{authority}</Text> · archivo: {K3S_REGISTRIES_PATH}
      </Text>

      {/* [1] ACCESO SSH + SUDO EN RAM */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [1] ACCESO A LOS NODOS K3S (SSH + sudo solo en RAM)
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}Usuario SSH:      {' '}
          <Text color="green">{sshUser}</Text>
          {cursor === 0 ? <Text color="yellow">█</Text> : null}
        </Text>

        <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
          {cursor === 1 ? '▸ ' : '  '}Puerto SSH:       {' '}
          <Text color="green">{sshPortText}</Text>
          {cursor === 1 ? <Text color="yellow">█</Text> : null}
        </Text>

        <Text color={cursor === 2 ? 'cyan' : 'white'} bold={cursor === 2}>
          {cursor === 2 ? '▸ ' : '  '}Llave SSH:        {' '}
          <Text color="green">
            {sshKeyPath || '(sin llave — usará contraseña SSH)'}
          </Text>
          {cursor === 2 ? <Text color="yellow">█</Text> : null}
        </Text>

        <Text color={cursor === 3 ? 'cyan' : 'white'} bold={cursor === 3}>
          {cursor === 3 ? '▸ ' : '  '}Clave SSH / sudo: {' '}
          <Text color="yellow">
            {sudoPassword ? '•'.repeat(sudoPassword.length) : '(vacío si llave + sudo sin clave)'}
          </Text>
          {cursor === 3 ? <Text color="yellow">█</Text> : null}
          <Text dimColor> (solo RAM, nunca se guarda)</Text>
        </Text>

        {tlsRow >= 0 ? (
          <Text
            color={cursor === tlsRow ? 'cyan' : 'white'}
            bold={cursor === tlsRow}
          >
            {cursor === tlsRow ? '▸ ' : '  '}Certificado TLS:  {' '}
            <Text color={!insecureSkipVerify ? 'green' : 'gray'}>
              [{!insecureSkipVerify ? '●' : '○'} Normal]
            </Text>{' '}
            <Text color={insecureSkipVerify ? 'yellow' : 'gray'}>
              [{insecureSkipVerify ? '●' : '○'} Omitir verificación (autofirmado)]
            </Text>
          </Text>
        ) : null}
      </Box>

      {/* [2] NODOS K3S */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [2] NODOS DONDE INSTALAR / CONFIGURAR EL CLIENTE ZOT
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        {nodes.map((node, idx) => {
          const rowIdx = firstNodeRow + idx;
          const focused = cursor === rowIdx;
          const checked = selectedNodeNames.includes(node.name);
          const val = validations.find((v) => v.nodeName === node.name);
          const statusColor =
            val?.status === 'configured'
              ? 'green'
              : val?.status === 'missing'
                ? 'yellow'
                : val?.status === 'ssh-error'
                  ? 'red'
                  : 'gray';
          const statusText = val
            ? val.status === 'configured'
              ? '✓ ya configurado'
              : val.status === 'missing'
                ? `✗ ${val.detail}`
                : `⚠ ${val.detail}`
            : 'sin validar';

          return (
            <Text
              key={node.name}
              color={focused ? 'cyan' : checked ? 'green' : 'white'}
              bold={focused}
              wrap="truncate-end"
            >
              {focused ? '▸ ' : '  '}
              {checked ? '[x]' : '[ ]'} {pad(node.name, 14)}{' '}
              <Text dimColor>{pad(node.internalIp, 15)}</Text>{' '}
              <Text color={statusColor}>{statusText}</Text>
            </Text>
          );
        })}

        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>
            Pasos automáticos por nodo: 1) Respalda registries.yaml  2) Fusiona mirror Zot sin borrar otros  3) Reinicia k3s-agent y valida Ready
          </Text>
        </Box>
      </Box>

      {infoMsg ? (
        <Box marginTop={1}>
          <Text color={validating ? 'yellow' : 'green'}>
            {validating ? '⟳ ' : '✓ '}
            {infoMsg}
          </Text>
        </Box>
      ) : null}
      {localError ? (
        <Box marginTop={1}>
          <Text color="red">✗ {localError}</Text>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        <Text
          color={cursor === revalidateRow ? 'cyan' : 'white'}
          bold={cursor === revalidateRow}
        >
          {cursor === revalidateRow ? '▸ ' : '  '}[ Re-validar {K3S_REGISTRIES_PATH} en los nodos ]
        </Text>
        <Text
          color={cursor === installRow ? 'green' : 'white'}
          bold={cursor === installRow}
        >
          {cursor === installRow ? '▸ ' : '  '}[ ✓ Instalar y configurar cliente Zot en {selectedNodeNames.length} nodo(s) ]
        </Text>
        <Text dimColor>
          ↑↓: navegar · ←→/Espacio: cambiar/marcar · Enter: ejecutar · Esc: volver a Zot
        </Text>
      </Box>
    </Box>
  );
};
