import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  buildZotEndpoint,
  cleanZotHost,
  deleteZotConfig,
  detectDefaultSshDefaults,
  getZotConfigPath,
  K3S_REGISTRIES_PATH,
  saveZotConfig,
  testZotServer,
  validateZotInK3sNodes,
} from '../services/zot.js';
import type {
  NodeAgentInfo,
  ZotConfig,
  ZotNodeValidation,
} from '../types/k8s.js';
import { ZotK3sInstallModal } from './ZotK3sInstallModal.js';

export interface ZotConfigModalProps {
  zotConfig: ZotConfig | null;
  nodes: NodeAgentInfo[];
  onSave: (next: ZotConfig | null) => void;
  onClose: () => void;
}

export const ZotConfigModal: React.FC<ZotConfigModalProps> = ({
  zotConfig: initial,
  nodes,
  onSave,
  onClose,
}) => {
  const sshDefaults = useMemo(() => detectDefaultSshDefaults(), []);

  const [host, setHost] = useState(initial?.host ?? '');
  const [https, setHttps] = useState(Boolean(initial?.https));
  const [portText, setPortText] = useState(
    String(initial?.port ?? (initial?.https ? 443 : 5000)),
  );
  const [useAuth, setUseAuth] = useState(Boolean(initial?.useAuth));
  const [username, setUsername] = useState(initial?.username ?? '');
  const [password, setPassword] = useState(initial?.password ?? '');
  const [insecureSkipVerify, setInsecureSkipVerify] = useState(
    Boolean(initial?.insecureSkipVerify),
  );
  const [sshUser, setSshUser] = useState(initial?.sshUser ?? sshDefaults.user);
  const [sshPort, setSshPort] = useState(initial?.sshPort ?? sshDefaults.port);
  const [sshKeyPath, setSshKeyPath] = useState(
    initial?.sshKeyPath ?? sshDefaults.keyPath,
  );

  const [serverStatus, setServerStatus] = useState<{
    state: 'idle' | 'testing' | 'ok' | 'error';
    text: string;
  }>({ state: 'idle', text: 'Sin comprobar' });
  const [nodeValidations, setNodeValidations] = useState<ZotNodeValidation[]>(
    [],
  );
  const [k3sValidating, setK3sValidating] = useState(false);

  const [installConfig, setInstallConfig] = useState<ZotConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const workerNodes = useMemo(() => {
    const w = nodes.filter((n) => !n.isControlPlane);
    return w.length > 0 ? w : nodes;
  }, [nodes]);

  const buildDraftConfig = (): ZotConfig | null => {
    const cleanHost = cleanZotHost(host);
    const portNum = Number(portText);
    if (!cleanHost) {
      setError('Debes ingresar la IP o URL del servidor Zot.');
      return null;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setError('El puerto debe ser un número entre 1 y 65535.');
      return null;
    }
    if (useAuth && (!username.trim() || !password)) {
      setError('Con Auth activado debes ingresar usuario y contraseña de Zot.');
      return null;
    }
    setError(null);
    return {
      host: cleanHost,
      https,
      port: portNum,
      useAuth,
      username: useAuth ? username.trim() : undefined,
      password: useAuth ? password : undefined,
      insecureSkipVerify: https ? insecureSkipVerify : false,
      sshUser,
      sshPort,
      sshKeyPath,
      configuredNodes: initial?.configuredNodes,
      configuredAuthority: initial?.configuredAuthority,
    };
  };

  // Dynamic linear rows with natural ↑/↓ navigation:
  // 0: IP o URL
  // 1: Protocolo (Sin HTTPS / Con HTTPS)
  // 2: Puerto
  // 3: Auth Zot (Sin contraseña / Usuario y contraseña)
  // If useAuth: 4: Usuario Zot, 5: Contraseña Zot
  // Actions:
  //   testRow:    [ Probar conexión Zot y validar archivo en k3s ]
  //   installRow: [ Auto-instalar / configurar cliente Zot en k3s -> ]
  //   saveRow:    [ ✓ Guardar configuración ]
  const userRow = useAuth ? 4 : -1;
  const passRow = useAuth ? 5 : -1;
  const testRow = useAuth ? 6 : 4;
  const installRow = testRow + 1;
  const saveRow = installRow + 1;
  const clearRow = initial ? saveRow + 1 : -1;
  const lastRow = clearRow >= 0 ? clearRow : saveRow;

  const [cursor, setCursor] = useState(0);
  const didAutoCheckRef = useRef(false);

  // Auto-verify saved Zot session once on open so user sees active session immediately
  useEffect(() => {
    if (didAutoCheckRef.current || !initial || !initial.host) return;
    didAutoCheckRef.current = true;
    let active = true;
    setServerStatus({ state: 'testing', text: 'Verificando sesión guardada...' });
    setK3sValidating(true);

    Promise.all([
      testZotServer(initial),
      validateZotInK3sNodes(workerNodes, initial, {
        user: initial.sshUser || sshDefaults.user,
        port: initial.sshPort || 22,
        keyPath: initial.sshKeyPath,
      }),
    ])
      .then(([zotRes, k3sRes]) => {
        if (!active) return;
        if (zotRes.ok) {
          setServerStatus({
            state: 'ok',
            text: `Sesión activa en ${zotRes.baseUrl} (${zotRes.repoCount} repositorio(s) en catálogo)`,
          });
        } else {
          setServerStatus({
            state: 'error',
            text: `Error en ${zotRes.baseUrl}: ${zotRes.error}`,
          });
        }
        setNodeValidations(k3sRes);
      })
      .finally(() => {
        if (active) setK3sValidating(false);
      });

    return () => {
      active = false;
    };
  }, [initial, workerNodes, sshDefaults.user]);

  const runFullValidation = async () => {
    const cfg = buildDraftConfig();
    if (!cfg) return;

    setServerStatus({ state: 'testing', text: 'Probando /v2/_catalog...' });
    setK3sValidating(true);
    setInfoMsg(null);

    const [zotRes, k3sRes] = await Promise.all([
      testZotServer(cfg),
      validateZotInK3sNodes(workerNodes, cfg, {
        user: cfg.sshUser || sshDefaults.user,
        port: cfg.sshPort || 22,
        keyPath: cfg.sshKeyPath,
      }),
    ]);

    if (zotRes.ok) {
      // Auto-save valid credentials immediately so session persists across restarts
      saveZotConfig(cfg);
      onSave(cfg);
      setServerStatus({
        state: 'ok',
        text: `Conectado a ${zotRes.baseUrl} (${zotRes.repoCount} repositorio(s)) — sesión guardada`,
      });
    } else {
      setServerStatus({
        state: 'error',
        text: `Error en ${zotRes.baseUrl}: ${zotRes.error}`,
      });
    }
    setNodeValidations(k3sRes);
    setK3sValidating(false);
  };

  useInput((input, key) => {
    if (installConfig !== null || k3sValidating) return;

    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow) {
      setCursor((c) => Math.max(0, c - 1));
      setError(null);
      return;
    }
    if (key.downArrow) {
      setCursor((c) => Math.min(lastRow, c + 1));
      setError(null);
      return;
    }

    // Row 0: IP o URL
    if (cursor === 0) {
      if (key.return) {
        setCursor(1);
        return;
      }
      if (key.backspace || key.delete) {
        setHost((h) => h.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setHost((h) => (h + input).replace(/\s+/g, ''));
      }
      return;
    }

    // Row 1: Protocolo / TLS (Sin TLS HTTP -> HTTPS TLS -> HTTPS sin verificar TLS)
    if (cursor === 1) {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        const currentMode = !https ? 0 : insecureSkipVerify ? 2 : 1;
        const delta = key.leftArrow ? -1 : 1;
        const nextMode = (currentMode + delta + 3) % 3;
        if (nextMode === 0) {
          setHttps(false);
          setInsecureSkipVerify(false);
          if (portText === '443') setPortText('5000');
        } else if (nextMode === 1) {
          setHttps(true);
          setInsecureSkipVerify(false);
          if (portText === '5000') setPortText('443');
        } else {
          setHttps(true);
          setInsecureSkipVerify(true);
          if (portText === '5000') setPortText('443');
        }
      } else if (key.return) {
        setCursor(2);
      }
      return;
    }

    // Row 2: Puerto
    if (cursor === 2) {
      if (key.return) {
        setCursor(3);
        return;
      }
      if (key.backspace || key.delete) {
        setPortText((p) => p.slice(0, -1));
        return;
      }
      if (input && /^\d+$/.test(input) && !key.ctrl && !key.meta) {
        setPortText((p) => (p + input).slice(0, 5));
      }
      return;
    }

    // Row 3: Auth Zot toggle
    if (cursor === 3) {
      if (key.leftArrow || key.rightArrow || input === ' ') {
        setUseAuth((a) => !a);
      } else if (key.return) {
        setCursor((c) => c + 1);
      }
      return;
    }

    // Row 4/5: Auth credentials
    if (userRow >= 0 && cursor === userRow) {
      if (key.return) {
        setCursor(passRow);
        return;
      }
      if (key.backspace || key.delete) {
        setUsername((u) => u.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setUsername((u) => u + input);
      }
      return;
    }

    if (passRow >= 0 && cursor === passRow) {
      if (key.return) {
        setCursor(testRow);
        return;
      }
      if (key.backspace || key.delete) {
        setPassword((p) => p.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setPassword((p) => p + input);
      }
      return;
    }

    // Action buttons
    if (key.return) {
      if (cursor === testRow) {
        void runFullValidation();
        return;
      }
      if (cursor === installRow) {
        const cfg = buildDraftConfig();
        if (!cfg) return;
        saveZotConfig(cfg);
        onSave(cfg);
        setInstallConfig(cfg);
        return;
      }
      if (cursor === saveRow) {
        const cfg = buildDraftConfig();
        if (!cfg) return;
        saveZotConfig(cfg);
        onSave(cfg);
        onClose();
        return;
      }
      if (clearRow >= 0 && cursor === clearRow) {
        deleteZotConfig();
        onSave(null);
        onClose();
      }
    }
  });

  if (installConfig !== null) {
    return (
      <ZotK3sInstallModal
        zotConfig={installConfig}
        nodes={nodes}
        initialValidations={nodeValidations}
        onDone={(updatedCfg, updatedValidations, message) => {
          setInsecureSkipVerify(Boolean(updatedCfg.insecureSkipVerify));
          setSshUser(updatedCfg.sshUser ?? sshDefaults.user);
          setSshPort(updatedCfg.sshPort ?? 22);
          setSshKeyPath(updatedCfg.sshKeyPath ?? '');
          setNodeValidations(updatedValidations);
          onSave(updatedCfg);
          setInfoMsg(message);
          setInstallConfig(null);
        }}
        onCancel={() => setInstallConfig(null)}
      />
    );
  }

  const previewEndpoint = host.trim()
    ? buildZotEndpoint({
        host,
        https,
        port: Number(portText) || (https ? 443 : 5000),
        useAuth,
      })
    : null;

  const allConfigured =
    nodeValidations.length > 0 &&
    nodeValidations.every((v) => v.status === 'configured');
  const missingNodes = nodeValidations.filter((v) => v.status !== 'configured');

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        kploy · Configuración de Zot (Registry local prioritario)
      </Text>
      <Text dimColor>Configuración local: {getZotConfigPath()}</Text>

      {/* [1] SERVIDOR ZOT */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [1] SERVIDOR ZOT
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        <Text color={cursor === 0 ? 'cyan' : 'white'} bold={cursor === 0}>
          {cursor === 0 ? '▸ ' : '  '}IP o URL:     {' '}
          <Text color="green">{host || ''}</Text>
          {cursor === 0 ? <Text color="yellow">█</Text> : null}
          {!host ? (
            <Text dimColor> (ej. 100.64.0.50 o zot.mi-red.local)</Text>
          ) : null}
        </Text>

        <Text color={cursor === 1 ? 'cyan' : 'white'} bold={cursor === 1}>
          {cursor === 1 ? '▸ ' : '  '}Conexión/TLS: {' '}
          <Text color={!https ? 'green' : 'gray'} bold={!https}>
            [{!https ? '●' : '○'} Sin TLS (HTTP)]
          </Text>{' '}
          <Text
            color={https && !insecureSkipVerify ? 'green' : 'gray'}
            bold={https && !insecureSkipVerify}
          >
            [{https && !insecureSkipVerify ? '●' : '○'} HTTPS]
          </Text>{' '}
          <Text
            color={https && insecureSkipVerify ? 'yellow' : 'gray'}
            bold={https && insecureSkipVerify}
          >
            [{https && insecureSkipVerify ? '●' : '○'} HTTPS sin TLS]
          </Text>{' '}
          <Text dimColor>[←→]</Text>
        </Text>

        <Text color={cursor === 2 ? 'cyan' : 'white'} bold={cursor === 2}>
          {cursor === 2 ? '▸ ' : '  '}Puerto:       {' '}
          <Text color="green">{portText}</Text>
          {cursor === 2 ? <Text color="yellow">█</Text> : null}
          {previewEndpoint ? (
            <Text dimColor>  → {previewEndpoint.baseUrl}</Text>
          ) : null}
        </Text>

        <Text color={cursor === 3 ? 'cyan' : 'white'} bold={cursor === 3}>
          {cursor === 3 ? '▸ ' : '  '}Auth Zot:     {' '}
          <Text color={!useAuth ? 'green' : 'gray'} bold={!useAuth}>
            [{!useAuth ? '●' : '○'} Sin contraseña]
          </Text>
          {'   '}
          <Text color={useAuth ? 'green' : 'gray'} bold={useAuth}>
            [{useAuth ? '●' : '○'} Usuario y contraseña]
          </Text>{' '}
          <Text dimColor>[←→]</Text>
        </Text>

        {userRow >= 0 ? (
          <Text
            color={cursor === userRow ? 'cyan' : 'white'}
            bold={cursor === userRow}
          >
            {cursor === userRow ? '▸ ' : '  '}Usuario Zot:  {' '}
            <Text color="green">{username}</Text>
            {cursor === userRow ? <Text color="yellow">█</Text> : null}
          </Text>
        ) : null}

        {passRow >= 0 ? (
          <Text
            color={cursor === passRow ? 'cyan' : 'white'}
            bold={cursor === passRow}
          >
            {cursor === passRow ? '▸ ' : '  '}Contraseña:   {' '}
            <Text color="yellow">{'•'.repeat(password.length)}</Text>
            {cursor === passRow ? <Text color="yellow">█</Text> : null}
          </Text>
        ) : null}
      </Box>

      {/* [2] VALIDACIONES */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="white">
          [2] VALIDACIONES (Zot + {K3S_REGISTRIES_PATH} en k3s)
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        <Text>
          <Text dimColor>Servidor Zot:  </Text>
          <Text
            color={
              serverStatus.state === 'ok'
                ? 'green'
                : serverStatus.state === 'error'
                  ? 'red'
                  : serverStatus.state === 'testing'
                    ? 'yellow'
                    : 'gray'
            }
          >
            {serverStatus.state === 'ok'
              ? '✓ '
              : serverStatus.state === 'error'
                ? '✗ '
                : serverStatus.state === 'testing'
                  ? '⟳ '
                  : '○ '}
            {serverStatus.text}
          </Text>
        </Text>

        <Text>
          <Text dimColor>Cliente k3s:   </Text>
          {k3sValidating ? (
            <Text color="yellow">⟳ Comprobando {K3S_REGISTRIES_PATH} en nodos...</Text>
          ) : nodeValidations.length === 0 ? (
            <Text dimColor>○ Sin validar (pulsa Enter en &quot;Probar conexión y validar en k3s&quot;)</Text>
          ) : allConfigured ? (
            <Text color="green" bold>
              ✓ Cliente Zot instalado y configurado en k3s (
              {nodeValidations.map((v) => v.nodeName).join(', ')})
            </Text>
          ) : (
            <Text color="yellow" bold>
              ✗ Falta configurar en:{' '}
              {missingNodes.map((v) => v.nodeName).join(', ')} — abre el menú de auto-configuración abajo
            </Text>
          )}
        </Text>

        {nodeValidations.map((v) => (
          <Text key={v.nodeName} dimColor wrap="truncate-end">
            {'   '}• {v.nodeName} ({v.internalIp}):{' '}
            <Text
              color={
                v.status === 'configured'
                  ? 'green'
                  : v.status === 'missing'
                    ? 'yellow'
                    : 'red'
              }
            >
              {v.status === 'configured' ? '✓' : v.status === 'missing' ? '✗' : '⚠'}{' '}
              {v.detail}
            </Text>
          </Text>
        ))}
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

      {/* Acciones */}
      <Box flexDirection="column" marginTop={1}>
        <Text
          color={cursor === testRow ? 'cyan' : 'white'}
          bold={cursor === testRow}
        >
          {cursor === testRow ? '▸ ' : '  '}[ Probar conexión Zot y validar archivo en k3s ]
        </Text>
        <Text
          color={cursor === installRow ? 'yellow' : 'white'}
          bold={cursor === installRow}
        >
          {cursor === installRow ? '▸ ' : '  '}[ Auto-instalar / configurar cliente Zot en k3s → ]
        </Text>
        <Text
          color={cursor === saveRow ? 'green' : 'white'}
          bold={cursor === saveRow}
        >
          {cursor === saveRow ? '▸ ' : '  '}[ ✓ Guardar configuración de Zot ]
        </Text>
        {clearRow >= 0 ? (
          <Text
            color={cursor === clearRow ? 'red' : 'gray'}
            bold={cursor === clearRow}
          >
            {cursor === clearRow ? '▸ ' : '  '}[ Desactivar Zot (trabajar solo con imágenes públicas / Hub) ]
          </Text>
        ) : null}
        <Text dimColor>
          ↑↓: navegar · ←→: cambiar opción · Enter: ejecutar/guardar · Esc: volver
        </Text>
      </Box>
    </Box>
  );
};
