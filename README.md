<div align="center">

<img src="images/logo.jpeg" alt="Logo de kploy" width="220" />

# `kploy` — Gestor TUI de Deploys (`Contenedor` / `Compose`) para k3s (`tsure.io/*`)

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Ink](https://img.shields.io/badge/TUI-React%2019%20%2B%20Ink%208-61DAFB?logo=react&logoColor=black)
![Kubernetes](https://img.shields.io/badge/Kubernetes-k3s%20%2F%20kubectl-326CE5?logo=kubernetes&logoColor=white)

</div>

Herramienta interactiva de terminal (**TUI**) para desplegar y administrar aplicaciones en **k3s** bajo el concepto de **unidad de despliegue** (tanto un **Contenedor** único como un stack **Compose** multi-contenedor con soporte para **`Containerfile`**), con medidores en vivo de **CPU y RAM** sin `metrics-server`, integración nativa con un servidor **Zot** local (y funcionamiento completo sin Zot para imágenes públicas) y total compatibilidad con el ecosistema **`tsure.io/*`** (**`k3access`**, **`klared`**, **`kpg`**, **`k3g`** y **`tacl`**).

Depende únicamente de `kubectl` en tu equipo local (sin operadores, sin CRDs y con consumo mínimo de recursos en el clúster).

![Dashboard principal de kploy](images/dashboard.png)

---

## Propósito

Desplegar aplicaciones en un clúster **k3s** minimalista suele obligar a escribir manualmente `Deployments`, `Services`, `Secrets`, `ConfigMaps`, `PVCs`, reglas de afinidad por nodo y configuraciones de registry privado.

**`kploy`** centraliza ese flujo en una sola interfaz de terminal para que puedas:
- Tratar cada aplicación o stack **Compose** como **una sola unidad limpia** (sin ensuciar la lista principal con sub-deployments, pods ni cargas ajenas del clúster).
- Conectar tu registry **Zot** (con soporte `Sin TLS / HTTP`, `HTTPS` y `HTTPS autofirmado`) y auto-configurar `/etc/rancher/k3s/registries.yaml` en los agentes de k3s cuando haga falta.
- Traducir archivos `.env`, `compose.yaml` y `Containerfile` locales a recursos nativos de Kubernetes listos para convivir con `k3access` y exponerse con `klared`.

---

## Características principales

- **Dashboard limpio por unidad (`tsure.io/kploy=true`):** muestra únicamente los deploys creados con `kploy`, agrupados por `tsure.io/kploy-id`. Un Compose de múltiples servicios aparece como una sola fila con su estado agregado (`Healthy`, `Degraded`, `Pending`, `Paused`).
- **Medidores de CPU y RAM en vivo sin `metrics-server`:** consulta directamente el endpoint nativo del kubelet (`/api/v1/nodes/<nodo>/proxy/stats/summary`) y muestra barras en tiempo real en el Dashboard, en la lista de agentes al crear un deploy, en `(l) Agentes/Audit` y en `--check`.
- **Creación guiada (`n`) con navegación natural `↑`/`↓`:**
  - **Auto-saneamiento del nombre:** convierte espacios y `_` en `-` (DNS-1123) y crea automáticamente el `Service` principal con ese nombre exacto (descubrible al instante desde `klared`).
  - **Namespaces estrictos del entorno:** detecta únicamente los namespaces gestionados por `k3access` (`tsure.io/managed=true`) y `default` como única excepción al final.
  - **Visibilidad por unidad:** `Ninguno` (sin Service externo), `Interno` (`ClusterIP`) o `Expuesto` (`NodePort` con mapeo explícito `puerto->URL`).
  - **Selector 1×2 `[ Contenedor | Compose ]`:**
    - **Contenedor único:** selector de imagen con **Zot primero** + búsqueda en Docker Hub o referencia manual (con lectura de `ExposedPorts` OCI), puertos, carga de archivos `.env` traducidos a `Secret` por `stdin`, persistencia opcional `local-path`, presets de CPU/RAM (hasta `2Gi` o `Sin límite`) y healthcheck HTTP opcional.
    - **Compose multi-contenedor:** carga `compose.yaml` / `docker-compose.yml`, detecta automáticamente **`Containerfile`** (y `Dockerfile`) desde `build:`, construye con `podman`/`docker` y sube a Zot (o permite alternar a imagen existente con `b` / `Enter`). Soporta red interna DNS, archivos locales montados en `volumes:` convertidos a **`ConfigMap` con `subPath`**, `shm_size` traducido a `/dev/shm` en memoria (`emptyDir`), `init: true`, y omisión segura de carpetas de desarrollo (`./:/app`, `*/node_modules`) en servicios con `Containerfile`.
  - **Agentes en lista con réplicas automáticas:** marcar 1 agente mantiene `1` réplica; marcar 2 agentes sube automáticamente a `2` réplicas repartidas por nodo (limitando a 1 agente / `Recreate` si la unidad tiene PVC `local-path`).
  - **Vista previa en vivo (solo lectura):** resumen de todos los contenedores, `Service`, red interna y contrato `tsure.io/*` antes de desplegar.
- **Doble barra de progreso, log de levantamiento y Auto-Diagnóstico:** muestra barra de `Preparación`, barra de estimación `Deploy k3s`, logs en vivo y salida real de arranque al `100%`. Si algo falla, captura pods, códigos de salida, eventos y logs **antes del rollback automático** y presenta un recuadro `🩺 Auto-Diagnóstico` con causa raíz y solución sugerida (`ImagePullBackOff`/Zot, `OOMKilled`, `CrashLoopBackOff`, afinidad, recursos, `tacl`/red, etc.).
- **Panel dedicado de Zot (`g`) + Auto-configuración en k3s:** guarda la sesión en `~/.config/kploy/zot.json` (`0600`), muestra `zot:✓` en el encabezado al iniciar, valida `/etc/rancher/k3s/registries.yaml` en los nodos y ofrece un menú aparte por SSH (con llave o contraseña + `sudo` solo en RAM) para respaldar, fusionar `registries.yaml` y reiniciar `k3s-agent`. Si no usas Zot, `kploy` funciona sin bloqueos con imágenes públicas y Docker Hub.
- **Edición por pestañas (`e`) y limpieza completa (`x`):** pestañas visuales (`Agentes`, `Visibilidad`, `Mover`, `Imagen`, `Recursos`) y eliminación con modo `Estándar (solo k3s)` o `Limpieza completa` (8 pasos con barra y log limpiando k3s, labels, manifests de Zot y caché local).

---

## Recorrido visual

### 1. Dashboard principal y medidores de CPU/RAM en vivo
Muestra el estado de los agentes (`CPU` y `RAM` en tiempo real), el indicador de sesión `zot:✓` en el encabezado y la tabla limpia con solo las unidades gestionadas por `kploy`.

![Dashboard principal de kploy](images/dashboard.png)

### 2. Añadir nuevo deploy (`n`)
Navegación continua con `↑`/`↓` por Identidad y Visibilidad, switch 1×2 `Contenedor` / `Compose`, lista de Agentes con CPU/RAM y réplicas automáticas, y la Vista Previa de solo lectura de toda la unidad.

![Pantalla de creación de deploy](images/create-deploy.png)

### 3. Progreso de despliegue, log de levantamiento y Auto-Diagnóstico
Doble barra de carga (`Preparación` + estimación `Deploy k3s`) junto con el log de levantamiento en tiempo real. Si ocurre un error, ejecuta rollback automático y muestra el diagnóstico detallado.

![Progreso y log de levantamiento](images/deploy-progress.png)

### 4. Inspección detallada (`Enter` / `i`)
Presenta las URLs internas para `klared`, las URLs `NodePort` etiquetadas por puerto (`3000->http://...`), pods, nodos, logs recientes, eventos y Auto-Diagnóstico en vivo si la unidad está degradada o con `OOMKilled`.

![Inspección detallada de una unidad](images/inspect-deploy.png)

### 5. Edición por pestañas (`e`)
Permite cambiar `Agentes`, `Visibilidad`, `Mover` entre nodos sin corte, actualizar `Imagen` o ajustar `Recursos` (`CPU`/`RAM`) sin recrear el deploy.

![Panel de edición por pestañas](images/edit-tabs.png)

### 6. Configuración de Zot y cliente k3s (`g`)
Configura IP/URL, modo TLS (`Sin TLS (HTTP)` / `HTTPS` / `HTTPS sin TLS`), puerto y autenticación, valida el catálogo y verifica `/etc/rancher/k3s/registries.yaml` con acceso al instalador automático en nodos k3s.

![Panel de configuración de Zot](images/zot-config.png)

### 7. Eliminación y limpieza completa (`x`)
Permite elegir entre eliminación estándar o limpieza completa (con barra de carga y log en vivo retirando recursos de k3s, labels, manifests en Zot y caché local).

![Modal de eliminación y limpieza completa](images/delete-clean.png)

---

## Contrato de labels y anotaciones (`tsure.io/*`)

Regla de oro del ecosistema: **cada herramienta es dueña exclusiva de sus labels y nunca sobrescribe los de otra.**

| Recurso | Label / Annotation | Propósito |
| :--- | :--- | :--- |
| `Deployment`, `Pod`, `Service`, `Secret`, `ConfigMap`, `PVC` | `tsure.io/kploy: "true"`, `tsure.io/kploy-unit`, `tsure.io/kploy-id`, `tsure.io/kploy-service`, `tsure.io/kploy-kind` | Identifica y agrupa todos los recursos pertenecientes a una unidad de `kploy`. Nunca toca workloads ajenos. |
| `Node` (agentes asignados) | `tsure.io/kploy-<id>: "true"` | Fuente de verdad de la afinidad de agentes (`nodeAffinity`). |
| `Namespace` (gestionado por `k3access`) | `tsure.io/kploy-<id>: "true"` | Protege el namespace en `k3access` mientras exista el deploy (no se aplica en `default`). |
| `Namespace` (solo lectura) | `tsure.io/node-selector`, `scheduler.alpha.kubernetes.io/node-selector` | Afinidad definida en `k3access`; `kploy` la lee para habilitar solo agentes compatibles. |

---

## Requisitos previos

- **`kubectl`** instalado en el `PATH` del equipo local.
- Archivo `~/.kube/config` (o variable `KUBECONFIG`) apuntando a tu clúster **k3s** con permisos sobre workloads, `Services`, `Secrets`, `ConfigMaps`, `PVCs` y `patch` en `Nodes` y `Namespaces`.
- **Node.js v20+** (solo si ejecutas desde código fuente o compilas ejecutables).
- *(Opcional)* **`podman`** o **`docker`** en el equipo local si deseas construir archivos `Containerfile` desde un Compose y subirlos automáticamente a Zot.
- *(Opcional)* **`ssh`** en el equipo local si deseas usar la validación/auto-configuración de `/etc/rancher/k3s/registries.yaml` en los nodos.

---

## Instalación y uso

### Instalación rápida (binario autocontenido, sin Node.js)

Los instaladores detectan automáticamente la última release en GitHub, verifican **SHA-256** (`SHA256SUMS.txt`) y actualizan si se vuelven a ejecutar.

**Linux (x64):**

```bash
curl -fsSL https://raw.githubusercontent.com/k3stool/kploy/main/scripts/install.sh | bash
```

**Windows (x64 — PowerShell):**

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/k3stool/kploy/main/scripts/install.ps1 -o "$env:TEMP\kploy-install.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\kploy-install.ps1"
```

Una vez instalado:

```bash
# Validación Pre-Flight + métricas en vivo de agentes + resumen de deploys
kploy --check

# Abrir la TUI interactiva
kploy
```

### Desde código fuente (Node.js v20+)

```bash
# 1. Instalar dependencias
npm install

# 2. Validación rápida Pre-Flight y métricas sin abrir la TUI
npm run dev -- --check

# 3. Ejecutar en desarrollo
npm run dev

# 4. Compilar TypeScript y ejecutar versión compilada
npm run build
npm start
```

### Pruebas y empaquetado standalone (SEA)

```bash
# Chequeo estricto de tipos TypeScript
npm run typecheck

# Suite de pruebas unitarias (validación, namespaces, .env, Compose, Containerfile, Zot, métricas, diagnóstico y limpieza)
npm test

# Generar ejecutables autocontenidos en build/ (kploy-linux-x64, kploy-win-x64.exe y SHA256SUMS.txt)
npm run build:sea:linux
npm run build:sea:win
npm run build:sea
```

---

## Atajos de teclado

### Dashboard principal

| Tecla | Acción |
| :---: | :--- |
| `↑` / `↓` (`j`/`k`) | Seleccionar una unidad de deploy |
| `n` | Añadir nuevo deploy (`Contenedor` o `Compose`) |
| `Enter` / `i` | Inspeccionar contenedores, pods, URLs internas (`klared`), `NodePort`, logs y Auto-Diagnóstico |
| `e` | Abrir editor por pestañas (`Agentes`, `Visibilidad`, `Mover`, `Imagen`, `Recursos`) |
| `m` | Abrir directamente la pestaña de traslado entre agentes sin corte |
| `v` | Ver, importar o editar variables `.env` (aplicadas como `Secret` por `stdin` + rollout) |
| `p` | Pausar / Reanudar unidad (escala a `0` conservando configuración, `Secrets` y `PVCs`) |
| `r` | Reiniciar / Redeploy de la unidad |
| `g` | Configurar servidor Zot y validar/auto-configurar cliente Zot en k3s |
| `l` | Ver agentes k3s con CPU/RAM, labels `tsure.io/kploy-*` y auditoría de huérfanos |
| `x` | Eliminar unidad (`Estándar` o `Limpieza completa` con barra y log) |
| `u` | Refrescar manualmente (además del refresco automático cada 5 s) |
| `Q` / `Esc` | Salir y restaurar la terminal |

---

## Estructura del proyecto

```text
kploy/
├── images/                          # Logo y capturas referenciadas en este README
├── scripts/
│   ├── build-sea.mjs                # Empaquetado binario standalone (esbuild + node --build-sea)
│   ├── install.sh                   # Instalador/actualizador Linux x64 con verificación SHA-256
│   └── install.ps1                  # Instalador/actualizador Windows x64 con verificación SHA-256
├── src/
│   ├── index.tsx                    # Pantalla alterna + --check + --help + render(<App />)
│   ├── App.tsx                      # Flujo PreFlight -> Dashboard
│   ├── types/k8s.ts                 # Tipos de unidades, Compose, Containerfile, Zot y métricas
│   ├── utils/
│   │   ├── validation.ts            # Auto-saneamiento DNS-1123, contrato tsure.io/* y presets CPU/RAM
│   │   ├── envParser.ts             # Parser de archivos .env
│   │   ├── composeParser.ts         # Parser de Compose, Containerfile, ConfigMap subPath y shm_size
│   │   ├── metrics.ts               # Parseo y barras de CPU/RAM del kubelet
│   │   └── diagnostics.ts           # Motor de Auto-Diagnóstico de errores
│   ├── services/
│   │   ├── kubectl.ts               # Wrapper spawn('kubectl', args, { shell: false })
│   │   ├── clipboard.ts             # Copia multiplataforma al portapapeles
│   │   ├── nodes.ts                 # Nodos, métricas kubelet, namespaces y labels tsure.io/kploy-*
│   │   ├── preflight.ts             # Validación Pre-Flight y RBAC
│   │   ├── zot.ts                   # Cliente Zot HTTP/HTTPS/sin TLS, registros k3s y SSH/sudo
│   │   ├── builder.ts               # Build/push de Containerfile con podman/docker y limpieza local
│   │   ├── manifests.ts             # Generador de Deployments, Services, Secrets, ConfigMaps y PVCs
│   │   └── deploys.ts               # Ciclo de vida completo, rollback, diagnóstico y limpieza profunda
│   └── components/                  # Dashboard, modales de creación, edición por pestañas, Zot, inspección y progreso
└── tests/
    └── kploy.test.ts                # Suite de pruebas unitarias (25 tests con node:test)
```
