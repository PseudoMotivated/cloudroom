/**
 * Shared contracts between selfhost/lxc-driver and selfhost/control-plane.
 * Zero external runtime dependencies — runs natively on Node 22.18+ / Node 23+.
 */

export type LxcBackendKind = "incus" | "lxd";

export type SandboxState = "running" | "stopped" | "missing";

export interface SandboxSummary {
  name: string;
  status: SandboxState;
  corePort: number | null;
  gpuAttached: boolean;
}

export interface HostHealth {
  ok: true;
  backend: LxcBackendKind;
  socketPath: string;
  os: string;
  cpuCount: number;
  cpuLoad: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  diskAvailableBytes: number;
  diskTotalBytes: number;
  running: number;
  sandboxes: number;
}

export interface CreateSandboxOptions {
  /** Golden LXC container/template name to clone (e.g. "cloudroom-sandbox"). */
  template: string;
  /** Loopback port on host forwarded to 127.0.0.1:9840 inside the container (20000-29999). */
  corePort: number;
  /** Per-sandbox /etc/cloudroom/core.env key/value pairs. */
  coreEnv: Record<string, string>;
  /** LXC profile(s) to apply (e.g. ["cloudroom-sandbox"]). */
  profiles?: string[];
  /** Optional memory limit (e.g. "8GiB"). */
  memoryLimit?: string;
  /** Optional CPU limit (e.g. "4"). */
  cpuLimit?: string;
  /** Optional process limit (default "8192"). */
  pidsLimit?: string;
  /** Attach host GPU device into container (e.g. RTX 3060 Ti). */
  attachGpu?: boolean;
  /** Optional LXD/Incus storage pool override. */
  storagePool?: string;
  /** Optional labels/user.* config metadata stored on the container. */
  labels?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SandboxDriver {
  readonly backend: LxcBackendKind;
  readonly socketPath: string;
  health(): Promise<HostHealth>;
  list(prefix?: string): Promise<SandboxSummary[]>;
  status(name: string): Promise<SandboxState>;
  getCorePort(name: string): Promise<number | null>;
  create(name: string, options: CreateSandboxOptions): Promise<{ name: string; corePort: number }>;
  start(name: string): Promise<void>;
  stop(name: string, force?: boolean): Promise<void>;
  delete(name: string): Promise<void>;
  exec(name: string, command: string[], options?: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; user?: number }): Promise<ExecResult>;
  pushFile(name: string, remotePath: string, content: Buffer | string, mode?: string, uid?: number, gid?: number): Promise<void>;
  pullFile(name: string, remotePath: string): Promise<Buffer>;
  allocatePort(usedPorts?: Iterable<number>): Promise<number>;
}

export interface SandboxRecord {
  threadId: string;
  sandboxName: string;
  corePort: number;
  coreUrl: string;
  coreToken: string;
  storeId: string;
  sessionId: string | null;
  parentThreadId: string | null;
  environmentId: string | null;
  secrets: string[] | null;
  allowMac: boolean;
  gpuAttached: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LoopRecord {
  id: string;
  projectId: string;
  name: string;
  schedule: Record<string, unknown>;
  payload: Record<string, unknown>;
  paused: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
}

export interface ControlPlaneConfig {
  listenHost: string;
  listenPort: number;
  /** URL reachable by Core inside containers (e.g. "http://10.242.92.1:9860" or bridge gateway). */
  coreCallbackUrl: string;
  /** Public/Tailscale URL of this control plane as seen by gui/apps/server. */
  websiteUrl: string;
  dataDir: string;
  accountId: string;
  accountEmail: string;
  desktopToken: string;
  sandboxTemplate: string;
  sandboxProfiles: string[];
  sandboxMemoryLimit: string;
  sandboxCpuLimit: string;
  sandboxPidsLimit: string;
  attachGpuByDefault: boolean;
  storagePool?: string;
}

export interface ControlPlaneState {
  getSandbox(threadId: string): SandboxRecord | null;
  getSandboxByStore(storeId: string): SandboxRecord | null;
  getSandboxByName(sandboxName: string): SandboxRecord | null;
  listSandboxes(): SandboxRecord[];
  upsertSandbox(record: SandboxRecord): SandboxRecord;
  deleteSandbox(threadId: string): boolean;
  listChildren(parentThreadId: string): SandboxRecord[];
  getEnvVars(): Record<string, string>;
  setEnvVars(vars: Record<string, string>): void;
  getLogins(): Record<string, unknown>;
  setLogin(name: string, value: unknown): void;
  removeLogin(name: string): void;
  listLoops(): LoopRecord[];
  getLoop(id: string): LoopRecord | null;
  upsertLoop(loop: LoopRecord): LoopRecord;
  deleteLoop(id: string): boolean;
  getThreadSession(storeId: string): string | null;
  setThreadSession(storeId: string, sessionId: string): void;
  getSettings(): Record<string, unknown>;
  patchSettings(patch: Record<string, unknown>): Record<string, unknown>;
}
