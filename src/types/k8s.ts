export type PreFlightStatus = 'pending' | 'running' | 'ok' | 'warn' | 'error';

export interface PreFlightStep {
  id: string;
  label: string;
  status: PreFlightStatus;
  detail?: string;
  hint?: string;
}

export interface NodeResourceMetrics {
  cpuUsedMilli: number;
  cpuCapacityMilli: number;
  cpuPercent: number;
  memUsedBytes: number;
  memCapacityBytes: number;
  memPercent: number;
}

export interface NodeAgentInfo {
  name: string;
  roles: string[];
  isControlPlane: boolean;
  ready: boolean;
  unschedulable: boolean;
  status: string;
  version: string;
  internalIp: string;
  osImage: string;
  labels: Record<string, string>;
  kployUnitIds: string[];
  cpuCapacityMilli?: number;
  memCapacityBytes?: number;
  metrics?: NodeResourceMetrics;
}

export interface NamespaceMeta {
  name: string;
  phase: string;
  isSystem: boolean;
  isDefault: boolean;
  isProtected: boolean;
  isManaged: boolean;
  description: string;
  nodeSelector: string | null;
  nodeSelectorSource: 'k8s' | 'tsure' | 'k8s+tsure' | null;
  labels: Record<string, string>;
  toolLabels: string[];
  kployIds: string[];
}

export interface AgentEligibility {
  node: NodeAgentInfo;
  eligible: boolean;
  reasons: string[];
}

export interface PreFlightResult {
  ok: boolean;
  steps: PreFlightStep[];
  kubectlVersion: string;
  context: string;
  clusterVersion: string;
  nodes: NodeAgentInfo[];
  agents: NodeAgentInfo[];
  namespaces: NamespaceMeta[];
  canManageWorkloads: boolean;
  canPatchNodes: boolean;
  canPatchNamespaces: boolean;
}

export interface DiagnosticItem {
  code: string;
  severity: 'error' | 'warn';
  title: string;
  cause: string;
  suggestion: string;
}

export interface ProgressUpdate {
  step: number;
  total: number;
  label: string;
  detail?: string;
  deployPercent?: number;
  deployLabel?: string;
  logs?: string[];
  diagnostics?: DiagnosticItem[];
}

export type VisibilityMode = 'none' | 'internal' | 'exposed';
export type DeployUnitKind = 'container' | 'compose';
export type ComposeDnsMode = 'prefixed' | 'direct';
export type DeployHealth = 'Healthy' | 'Degraded' | 'Pending' | 'Paused';

export interface PortMapping {
  containerPort: number;
  servicePort: number;
  protocol: 'TCP' | 'UDP';
  name?: string;
}

export interface VolumeMountSpec {
  name: string;
  mountPath: string;
  size: string;
  storageClass?: string;
}

export interface ConfigFileMountSpec {
  key: string;
  fileName: string;
  sourcePath: string;
  mountPath: string;
  content: string;
  readOnly?: boolean;
}

export interface ResourceSpec {
  cpuRequest: string;
  memRequest: string;
  cpuLimit?: string;
  memLimit?: string;
}

export interface ContainerUnitSpec {
  image: string;
  imagePullPolicy: 'IfNotPresent' | 'Always';
  ports: PortMapping[];
  envVars: Record<string, string>;
  envSources: string[];
  volumes: VolumeMountSpec[];
  configFiles?: ConfigFileMountSpec[];
  command: string[];
  args: string[];
  resources: ResourceSpec;
  healthCheckPath?: string;
}

export interface ComposeBuildSpec {
  contextDir: string;
  containerfilePath: string;
  containerfileName: string;
  exists: boolean;
  args: Record<string, string>;
  target?: string;
  detectedExposePorts: number[];
  detectedVolumes: string[];
}

export interface ComposeServiceSpec {
  name: string;
  image: string;
  build?: ComposeBuildSpec;
  useBuild: boolean;
  ports: PortMapping[];
  envVars: Record<string, string>;
  envSources: string[];
  volumes: VolumeMountSpec[];
  configFiles: ConfigFileMountSpec[];
  command: string[];
  args: string[];
  dependsOn: string[];
  shmSize?: string;
  init?: boolean;
  resources: ResourceSpec;
  warnings: string[];
}

export interface ComposeUnitSpec {
  sourceFile: string;
  services: ComposeServiceSpec[];
  entrypointService: string;
  entrypointPort: number;
  dnsMode: ComposeDnsMode;
  globalEnvVars: Record<string, string>;
  globalEnvSources: string[];
  warnings: string[];
}

export interface DeployUnitDraft {
  name: string;
  namespace: string;
  kind: DeployUnitKind;
  visibility: VisibilityMode;
  selectedAgents: string[];
  replicas: number;
  autoReplicas: boolean;
  container: ContainerUnitSpec;
  compose: ComposeUnitSpec | null;
  description: string;
  useZotPullAuth?: boolean;
}

export interface DeployPodInfo {
  name: string;
  serviceName: string;
  nodeName: string | null;
  phase: string;
  ready: boolean;
  restarts: number;
  ip: string;
  reason?: string;
  lastTerminatedReason?: string;
  lastTerminatedExitCode?: number;
  age: string;
}

export interface DeploySubServiceInfo {
  serviceName: string;
  deploymentName: string;
  image: string;
  desiredReplicas: number;
  readyReplicas: number;
  availableReplicas: number;
  ports: PortMapping[];
  internalDns: string | null;
  volumes: string[];
  isEntrypoint: boolean;
  pods: DeployPodInfo[];
}

export interface DeployUnitInfo {
  id: string;
  name: string;
  namespace: string;
  kind: DeployUnitKind;
  visibility: VisibilityMode;
  health: DeployHealth;
  paused: boolean;
  desiredReplicas: number;
  readyReplicas: number;
  allowedAgents: string[];
  runningAgents: string[];
  serviceName: string | null;
  serviceType: 'None' | 'ClusterIP' | 'NodePort';
  clusterIp: string | null;
  nodePorts: number[];
  portsSummary: string;
  internalUrls: string[];
  nodePortUrls: string[];
  imageSummary: string;
  servicesCount: number;
  hasPersistence: boolean;
  envSecretNames: string[];
  envKeyCount: number;
  description: string;
  entrypointService: string;
  dnsMode: ComposeDnsMode;
  subServices: DeploySubServiceInfo[];
  createdAt: string;
}

export interface ZotConfig {
  host: string;
  https: boolean;
  port: number;
  useAuth: boolean;
  username?: string;
  password?: string;
  insecureSkipVerify?: boolean;
  sshUser?: string;
  sshPort?: number;
  sshKeyPath?: string;
  configuredNodes?: string[];
  configuredAuthority?: string;
}

export interface ZotNodeValidation {
  nodeName: string;
  internalIp: string;
  isControlPlane: boolean;
  status: 'configured' | 'missing' | 'ssh-error' | 'unchecked';
  detail: string;
}

export interface RegistryImageEntry {
  registryName: string;
  registryHost: string;
  repository: string;
  tags: string[];
  selectedTag: string;
  fullRef: string;
  source: 'local' | 'hub';
  description?: string;
  stars?: number;
}

export interface OrphanNodeLabel {
  nodeName: string;
  labelKey: string;
  unitId: string;
}

export interface OrphanNamespaceLabel {
  namespace: string;
  labelKey: string;
  unitId: string;
}

export interface MissingAgentUnit {
  unitName: string;
  namespace: string;
  unitId: string;
  missingAgents: string[];
}

export interface OrphanAuditReport {
  orphanNodeLabels: OrphanNodeLabel[];
  orphanNamespaceLabels: OrphanNamespaceLabel[];
  missingAgentUnits: MissingAgentUnit[];
  hasIssues: boolean;
}
