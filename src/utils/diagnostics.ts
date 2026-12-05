import type { DeployUnitInfo, DiagnosticItem } from '../types/k8s.js';

export interface DiagnosticPodSnapshot {
  name: string;
  serviceName: string;
  nodeName: string | null;
  phase: string;
  ready: boolean;
  restarts: number;
  waitingReason?: string;
  waitingMessage?: string;
  terminatedReason?: string;
  terminatedExitCode?: number;
}

export interface DiagnosticInput {
  errorMessage?: string;
  podSnapshots?: DiagnosticPodSnapshot[];
  events?: string[];
  logs?: string[];
  hasHealthCheck?: boolean;
}

function addUnique(list: DiagnosticItem[], item: DiagnosticItem): void {
  if (list.some((existing) => existing.code === item.code)) return;
  list.push(item);
}

/**
 * Pure auto-diagnostics analyzer for k3s deployments, Zot registry pulls,
 * Containerfile builds, scheduling conflicts, OOMKills and crashes.
 */
export function diagnoseDeployFailure(input: DiagnosticInput): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const pods = input.podSnapshots ?? [];
  const events = input.events ?? [];
  const logs = input.logs ?? [];
  const errText = input.errorMessage ?? '';

  const combinedText = [
    errText,
    ...events,
    ...logs,
    ...pods.flatMap((p) => [
      p.waitingReason ?? '',
      p.waitingMessage ?? '',
      p.terminatedReason ?? '',
    ]),
  ].join('\n');
  const lower = combinedText.toLowerCase();

  // 1. ImagePullBackOff / ErrImagePull
  const hasPullErr =
    pods.some(
      (p) =>
        p.waitingReason === 'ImagePullBackOff' ||
        p.waitingReason === 'ErrImagePull',
    ) ||
    lower.includes('imagepullbackoff') ||
    lower.includes('errimagepull') ||
    lower.includes('failed to pull image');

  if (hasPullErr) {
    if (
      lower.includes('http response to https client') ||
      lower.includes('x509:') ||
      lower.includes('tls')
    ) {
      addUnique(diagnostics, {
        code: 'ZOT_CLIENT_OR_TLS',
        severity: 'error',
        title: 'k3s rechazó HTTP/TLS al conectar con el registry (Zot)',
        cause:
          'El agente k3s intentó conectar por HTTPS o rechazó el certificado porque falta /etc/rancher/k3s/registries.yaml (o no se reinició k3s-agent).',
        suggestion:
          'Abre (g) Config Zot -> "Auto-instalar / configurar cliente Zot en k3s" para aplicar /etc/rancher/k3s/registries.yaml y reiniciar k3s-agent.',
      });
    } else if (
      lower.includes('i/o timeout') ||
      lower.includes('connection refused') ||
      lower.includes('no route to host') ||
      lower.includes('no such host')
    ) {
      addUnique(diagnostics, {
        code: 'ZOT_NETWORK_OR_ACL',
        severity: 'error',
        title: 'El agente k3s no alcanza el servidor Zot por red',
        cause:
          'El nodo agente recibió timeout o conexión rechazada al intentar llegar al puerto de Zot (posible regla faltante en tacl/Headscale, firewall o Zot escuchando solo en localhost).',
        suggestion:
          'Verifica en tacl que los agentes k3s tengan acceso TCP al puerto de Zot, que Zot escuche en 0.0.0.0 y que registries.yaml esté configurado en (g) Config Zot.',
      });
    } else if (
      lower.includes('unauthorized') ||
      lower.includes('401') ||
      lower.includes('authentication required')
    ) {
      addUnique(diagnostics, {
        code: 'REGISTRY_AUTH',
        severity: 'error',
        title: 'Falta autenticación en el registry de imágenes',
        cause:
          'El registry devolvió 401 Unauthorized al intentar hacer pull de la imagen.',
        suggestion:
          'Activa "Usuario y contraseña" en (g) Config Zot y vuelve a aplicar el cliente Zot en los nodos k3s.',
      });
    } else {
      addUnique(diagnostics, {
        code: 'IMAGE_NOT_FOUND',
        severity: 'error',
        title: 'Imagen o tag no encontrado (ErrImagePull)',
        cause:
          'El nombre de la imagen o el tag no existe en el registry, o el repositorio es privado.',
        suggestion:
          'Verifica el nombre:tag exacto en (e) Editar -> Imagen/Tag o confirma que la imagen fue subida a Zot.',
      });
    }
  }

  // 2. OOMKilled (Exit code 137)
  const hasOom =
    pods.some(
      (p) =>
        p.terminatedReason === 'OOMKilled' || p.terminatedExitCode === 137,
    ) || lower.includes('oomkilled');

  if (hasOom) {
    addUnique(diagnostics, {
      code: 'OOM_KILLED',
      severity: 'error',
      title: 'Contenedor detenido por falta de RAM (OOMKilled / exit 137)',
      cause:
        'La aplicación superó el límite de memoria configurado en el Deployment.',
      suggestion:
        'Aumenta el preset de Recursos a "Medio" (512Mi) o "Alto" (1Gi) en la configuración del contenedor.',
    });
  }

  // 3. Exec format error (architecture mismatch)
  if (lower.includes('exec format error')) {
    addUnique(diagnostics, {
      code: 'ARCH_MISMATCH',
      severity: 'error',
      title: 'Arquitectura incompatible (exec format error)',
      cause:
        'La imagen fue compilada para otra arquitectura CPU distinta a la de tus nodos k3s (ej. arm64 en nodo amd64).',
      suggestion:
        'Usa una imagen compatible con linux/amd64 o reconstruye especificando la arquitectura de tus nodos.',
    });
  }

  // 4. CreateContainerConfigError / Secret or ConfigMap missing
  const hasConfigErr =
    pods.some((p) => p.waitingReason === 'CreateContainerConfigError') ||
    lower.includes('createcontainerconfigerror');
  if (hasConfigErr) {
    addUnique(diagnostics, {
      code: 'CONTAINER_CONFIG_ERR',
      severity: 'error',
      title: 'Error de configuración de contenedor (Secret/ConfigMap)',
      cause:
        'Falta un Secret, clave de entorno o ConfigMap referenciado por el contenedor.',
      suggestion:
        'Revisa las variables .env en (v) o verifica los archivos montados en el compose.',
    });
  }

  // 5. SubPath / Volume mount conflict
  if (
    lower.includes('not a directory') ||
    lower.includes('is a directory') ||
    lower.includes('mounting') && lower.includes('failed')
  ) {
    addUnique(diagnostics, {
      code: 'VOLUME_MOUNT_CONFLICT',
      severity: 'error',
      title: 'Conflicto al montar archivo o volumen',
      cause:
        'Una ruta en volumes: intenta montar un archivo sobre una carpeta existente (o viceversa).',
      suggestion:
        'Revisa las rutas destino en volumes: de tu compose.yaml.',
    });
  }

  // 6. CrashLoopBackOff (generic app crash when not OOM)
  const crashingPod = pods.find(
    (p) =>
      p.waitingReason === 'CrashLoopBackOff' ||
      (p.terminatedExitCode !== undefined &&
        p.terminatedExitCode !== 0 &&
        p.terminatedExitCode !== 137),
  );
  if (
    (crashingPod || lower.includes('crashloopbackoff')) &&
    !hasOom &&
    !lower.includes('exec format error')
  ) {
    const codeStr =
      crashingPod?.terminatedExitCode !== undefined
        ? ` (exit code ${crashingPod.terminatedExitCode})`
        : '';
    addUnique(diagnostics, {
      code: 'CRASH_LOOP',
      severity: 'error',
      title: `La aplicación se cerró al arrancar${codeStr}`,
      cause:
        'El proceso principal dentro del contenedor terminó con error (frecuente por variables .env faltantes, puerto ocupado o dependencia inaccesible).',
      suggestion:
        'Revisa el Log de levantamiento arriba y verifica las variables en (v) .env o la red interna del Compose.',
    });
  }

  // 7. Scheduling / Affinity / Resources / PVC Pending
  if (
    lower.includes("didn't match pod's node affinity") ||
    lower.includes('node(s) didn')
  ) {
    addUnique(diagnostics, {
      code: 'AFFINITY_CONFLICT',
      severity: 'error',
      title: 'Ningún agente cumple las reglas de afinidad',
      cause:
        'Hay un conflicto entre los agentes elegidos y la afinidad tsure.io/node-selector del namespace (k3access) o el nodo no está Ready.',
      suggestion:
        'Verifica los agentes Ready y la afinidad del namespace en k3access, o edita los agentes con (e).',
    });
  }

  if (
    lower.includes('insufficient cpu') ||
    lower.includes('insufficient memory')
  ) {
    addUnique(diagnostics, {
      code: 'INSUFFICIENT_RESOURCES',
      severity: 'error',
      title: 'Recursos insuficientes en los agentes k3s',
      cause:
        'Los nodos seleccionados no tienen suficiente CPU o memoria disponible para programar el pod.',
      suggestion:
        'Elige el preset de recursos "Mínimo", añade otro agente o pausa deploys inactivos con (p).',
    });
  }

  if (lower.includes('unbound immediate persistentvolumeclaims')) {
    addUnique(diagnostics, {
      code: 'PVC_UNBOUND',
      severity: 'error',
      title: 'Volumen persistente (PVC) no vinculado',
      cause:
        'El PVC local-path no pudo aprovisionarse o quedó bloqueado en otro nodo.',
      suggestion:
        'Asegúrate de que el StorageClass local-path esté activo y que la unidad con persistencia use 1 solo agente.',
    });
  }

  // 8. Resource name collision in namespace
  if (lower.includes('already exists') || lower.includes('alreadyexists')) {
    addUnique(diagnostics, {
      code: 'NAME_CONFLICT',
      severity: 'error',
      title: 'Conflicto de nombre en el namespace',
      cause:
        'Ya existe un Service, Deployment o Secret con el mismo nombre en ese namespace (posiblemente de otra herramienta).',
      suggestion:
        'Elige un nombre distinto para el deploy o usa otro namespace gestionado por k3access.',
    });
  }

  // 9. Containerfile build / push error
  if (
    lower.includes('fallo al construir') ||
    lower.includes('error subiendo') ||
    lower.includes('no se encontró "podman" ni "docker"')
  ) {
    addUnique(diagnostics, {
      code: 'CONTAINERFILE_BUILD_PUSH',
      severity: 'error',
      title: 'Error construyendo Containerfile o subiendo imagen a Zot',
      cause:
        'El build local con podman/docker falló o el servidor Zot rechazó el push.',
      suggestion:
        'Revisa la sintaxis/archivos de tu Containerfile y comprueba conexión en (g) Config Zot (o sustituye por una imagen existente con Enter en Compose).',
    });
  }

  // 10. Rollout timeout / ReadinessProbe failure
  if (
    (lower.includes('progress deadline') ||
      lower.includes('timed out waiting') ||
      lower.includes('tiempo agotado')) &&
    diagnostics.length === 0
  ) {
    addUnique(diagnostics, {
      code: 'ROLLOUT_TIMEOUT',
      severity: 'warn',
      title: input.hasHealthCheck
        ? 'Tiempo agotado: la app no pasó el healthcheck HTTP'
        : 'Tiempo agotado esperando a que los pods pasen a Ready',
      cause: input.hasHealthCheck
        ? 'El contenedor tardó demasiado o la ruta del healthcheck HTTP no respondió 200 OK en el puerto configurado.'
        : 'La descarga de la imagen tardó más de 90s o el contenedor nunca quedó Ready.',
      suggestion: input.hasHealthCheck
        ? 'Verifica que la app escuche en 0.0.0.0 y en el puerto configurado, o desactiva el healthcheck HTTP para depurar.'
        : 'Revisa los eventos de Kubernetes arriba, conectividad a Internet/Zot y estado de los agentes.',
    });
  }

  // 11. Generic fallback when an unexpected error occurred
  if (diagnostics.length === 0 && errText.trim()) {
    addUnique(diagnostics, {
      code: 'GENERIC_ERROR',
      severity: 'warn',
      title: 'Error durante la operación en Kubernetes',
      cause: errText.trim().slice(0, 140),
      suggestion:
        'Revisa el log de levantamiento y ejecuta "kploy --check" si sospechas pérdida de conexión con k3s.',
    });
  }

  return diagnostics;
}

/**
 * Live auto-diagnostics for an already deployed unit shown in InspectDeployModal.
 */
export function diagnoseLiveUnit(
  unit: DeployUnitInfo,
  events: string[] = [],
  logs: string[] = [],
): DiagnosticItem[] {
  const hasRecentOomOrRestart = unit.subServices.some((sub) =>
    sub.pods.some(
      (p) =>
        p.lastTerminatedReason === 'OOMKilled' ||
        p.lastTerminatedExitCode === 137 ||
        (p.restarts > 0 && Boolean(p.lastTerminatedReason)),
    ),
  );

  if (
    (unit.health === 'Healthy' || unit.health === 'Paused') &&
    !hasRecentOomOrRestart
  ) {
    return [];
  }

  const podSnapshots: DiagnosticPodSnapshot[] = unit.subServices.flatMap((sub) =>
    sub.pods.map((p) => ({
      name: p.name,
      serviceName: sub.serviceName,
      nodeName: p.nodeName,
      phase: p.phase,
      ready: p.ready,
      restarts: p.restarts,
      waitingReason: p.reason,
      terminatedReason: p.lastTerminatedReason,
      terminatedExitCode: p.lastTerminatedExitCode,
    })),
  );

  const items = diagnoseDeployFailure({
    podSnapshots,
    events,
    logs,
  });

  if (items.length === 0 && unit.health === 'Pending') {
    items.push({
      code: 'UNIT_PENDING',
      severity: 'warn',
      title: 'Unidad en estado Pending',
      cause:
        'Uno o más pods aún no están programados o siguen descargando su imagen.',
      suggestion:
        'Revisa los eventos recientes abajo o pulsa (r) para recargar el estado.',
    });
  }

  return items;
}
