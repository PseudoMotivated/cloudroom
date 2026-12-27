import { statfs } from "node:fs/promises";
import { createServer } from "node:net";
import { cpus, freemem, loadavg, platform, release, totalmem } from "node:os";
import type {
  CreateSandboxOptions,
  ExecResult,
  HostHealth,
  LxcBackendKind,
  SandboxDriver,
  SandboxState,
  SandboxSummary,
} from "../../shared/types.ts";
import { isNotFoundError, LxcApiError, LxcClient, LxcTimeoutError } from "./client.ts";

export const SANDBOX_NAME_RE = /^room-[a-z0-9-]{1,57}$/;
export const PORT_RANGE = { first: 20_000, last: 29_999 } as const;
export const CORE_PORT_INTERNAL = 9840;
export const CORE_ENV_PATH = "/etc/cloudroom/core.env";

const CORE_ENV_MODE = "0640";
const DEFAULT_PIDS_LIMIT = "8192";
const START_TIMEOUT_SECONDS = 30;
const STOP_TIMEOUT_SECONDS = 30;
const EXEC_DEFAULT_TIMEOUT_MS = 30_000;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_ENV_VALUE_RE = /^[A-Za-z0-9_./:@+=,-]+$/;
const PROXY_LISTEN_RE = /^tcp:127\.0\.0\.1:(\d+)$/;

interface LxcServerInfo {
  environment?: {
    os_name?: string;
    os_version?: string;
    kernel?: string;
  };
}

interface LxcResources {
  cpu?: { total?: number };
  memory?: { used?: number; total?: number };
  storage?: {
    disks?: Array<{ size?: number }>;
  };
}

interface LxcInstance {
  name: string;
  status?: string;
  status_code?: number;
  config?: Record<string, string>;
  expanded_config?: Record<string, string>;
  devices?: Record<string, Record<string, string>>;
  expanded_devices?: Record<string, Record<string, string>>;
}

interface LxcExecMetadata {
  return?: number;
  output?: Record<string, string>;
}

export interface LxcSandboxDriverOptions {
  socketPath?: string;
  backend?: LxcBackendKind;
  client?: LxcClient;
  dataDir?: string;
  defaultTimeoutMs?: number;
}

export function validateSandboxName(name: string): string {
  if (!SANDBOX_NAME_RE.test(name)) {
    throw new Error(`Invalid sandbox name "${name}": must match ${SANDBOX_NAME_RE.source}`);
  }
  return name;
}

function validateRemotePath(remotePath: string): string {
  if (!remotePath.startsWith("/") || remotePath.includes("\0")) {
    throw new Error(`Invalid remote path "${remotePath}": must be an absolute path without null bytes.`);
  }
  return remotePath;
}

/**
 * Serialize key/value pairs for `/etc/cloudroom/core.env`.
 * Rejects invalid variable names and any value containing CR, LF, or NUL.
 */
export function serializeEnvFile(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name: "${key}"`);
    }
    if (value.includes("\n") || value.includes("\r") || value.includes("\0")) {
      throw new Error(`Environment variable "${key}" must not contain newlines or null bytes.`);
    }
    if (value.length > 0 && SAFE_ENV_VALUE_RE.test(value)) {
      lines.push(`${key}=${value}`);
    } else {
      const escaped = value
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("$", "\\$")
        .replaceAll("`", "\\`");
      lines.push(`${key}="${escaped}"`);
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function mapState(status: string | undefined): SandboxState {
  if (typeof status === "string" && status.toLowerCase() === "running") {
    return "running";
  }
  return "stopped";
}

function extractCorePort(instance: LxcInstance): number | null {
  const raw =
    instance.config?.["user.cloudroom.port"] ??
    instance.expanded_config?.["user.cloudroom.port"];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
      return parsed;
    }
  }

  const listen =
    instance.devices?.["core-api"]?.listen ??
    instance.expanded_devices?.["core-api"]?.listen;
  if (typeof listen === "string") {
    const match = PROXY_LISTEN_RE.exec(listen);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
        return parsed;
      }
    }
  }

  return null;
}

function isCloudroomSandbox(instance: LxcInstance): boolean {
  const flag =
    instance.config?.["user.cloudroom.sandbox"] ??
    instance.expanded_config?.["user.cloudroom.sandbox"];
  return flag === "true";
}

function hasGpuDevice(instance: LxcInstance): boolean {
  const device = instance.devices?.gpu ?? instance.expanded_devices?.gpu;
  return device?.type === "gpu";
}

function resolveExecLogPath(sandboxName: string, rawPath: string): string | null {
  const basePrefix = `/1.0/instances/${encodeURIComponent(sandboxName)}/logs/exec-output/`;
  const rawPrefix = `/1.0/instances/${sandboxName}/logs/exec-output/`;
  const normalized = rawPath.startsWith("/") ? rawPath : `${basePrefix}${encodeURIComponent(rawPath)}`;
  if (!normalized.startsWith(basePrefix) && !normalized.startsWith(rawPrefix)) {
    return null;
  }
  return normalized;
}

function canBindLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * Zero-dependency Incus/LXD Unix-socket sandbox driver implementing `SandboxDriver`.
 */
export class LxcSandboxDriver implements SandboxDriver {
  readonly backend: LxcBackendKind;
  readonly socketPath: string;
  readonly client: LxcClient;
  readonly #dataDir: string;

  constructor(options: LxcSandboxDriverOptions = {}) {
    this.client =
      options.client ??
      new LxcClient({
        socketPath: options.socketPath,
        backend: options.backend,
        defaultTimeoutMs: options.defaultTimeoutMs,
      });
    this.backend = this.client.backend;
    this.socketPath = this.client.socketPath;
    this.#dataDir = options.dataDir ?? process.env.DATA_DIR ?? "/";
  }

  async health(): Promise<HostHealth> {
    const serverInfo = await this.client.sync<LxcServerInfo>("GET", "/1.0");
    const [resources, sandboxes] = await Promise.all([
      this.client.sync<LxcResources>("GET", "/1.0/resources").catch(() => null),
      this.list(),
    ]);

    const osName =
      [serverInfo?.environment?.os_name, serverInfo?.environment?.os_version]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join(" ") || `${platform()} ${release()}`;

    const cpuCount =
      typeof resources?.cpu?.total === "number" && resources.cpu.total > 0
        ? resources.cpu.total
        : cpus().length;
    const cpuLoad = Math.round((loadavg()[0] ?? 0) * 1000) / 1000;

    const fallbackTotalMem = totalmem();
    const fallbackUsedMem = Math.max(0, fallbackTotalMem - freemem());
    const memoryTotalBytes =
      typeof resources?.memory?.total === "number" && resources.memory.total > 0
        ? resources.memory.total
        : fallbackTotalMem;
    const memoryUsedBytes =
      typeof resources?.memory?.used === "number" && resources.memory.used >= 0
        ? resources.memory.used
        : fallbackUsedMem;

    let diskAvailableBytes = 0;
    let diskTotalBytes = 0;
    try {
      const disk = await statfs(this.#dataDir);
      diskAvailableBytes = disk.bavail * disk.bsize;
      diskTotalBytes = disk.blocks * disk.bsize;
    } catch {
      diskAvailableBytes = 0;
      diskTotalBytes = 0;
    }

    const running = sandboxes.filter((s) => s.status === "running").length;

    return {
      ok: true,
      backend: this.backend,
      socketPath: this.socketPath,
      os: osName,
      cpuCount,
      cpuLoad,
      memoryUsedBytes,
      memoryTotalBytes,
      diskAvailableBytes,
      diskTotalBytes,
      running,
      sandboxes: sandboxes.length,
    };
  }

  async list(prefix?: string): Promise<SandboxSummary[]> {
    const instances = (await this.client.sync<LxcInstance[]>("GET", "/1.0/instances?recursion=1")) ?? [];
    return instances
      .filter((inst) => isCloudroomSandbox(inst))
      .filter((inst) => (prefix ? inst.name.startsWith(prefix) : true))
      .map((inst) => ({
        name: inst.name,
        status: mapState(inst.status),
        corePort: extractCorePort(inst),
        gpuAttached: hasGpuDevice(inst),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async #inspect(name: string): Promise<LxcInstance | null> {
    validateSandboxName(name);
    try {
      return await this.client.sync<LxcInstance>(
        "GET",
        `/1.0/instances/${encodeURIComponent(name)}`,
      );
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  async status(name: string): Promise<SandboxState> {
    const instance = await this.#inspect(name);
    if (!instance) return "missing";
    return mapState(instance.status);
  }

  async getCorePort(name: string): Promise<number | null> {
    const instance = await this.#inspect(name);
    if (!instance) return null;
    return extractCorePort(instance);
  }

  async create(name: string, options: CreateSandboxOptions): Promise<{ name: string; corePort: number }> {
    validateSandboxName(name);
    if (!options.template || !options.template.trim()) {
      throw new Error("Sandbox template name is required.");
    }
    if (!Number.isInteger(options.corePort) || options.corePort < 1 || options.corePort > 65_535) {
      throw new Error(`Invalid corePort: ${options.corePort}`);
    }

    // Validate and serialize core.env before creating the container so failures leave no orphan.
    const serializedEnv = serializeEnvFile(options.coreEnv);

    const config: Record<string, string> = {};
    if (options.labels) {
      for (const [rawKey, value] of Object.entries(options.labels)) {
        const key = rawKey.startsWith("user.cloudroom.") ? rawKey : `user.cloudroom.${rawKey}`;
        config[key] = value;
      }
    }

    // Apply safety and identity settings last so labels cannot override them.
    config["security.privileged"] = "false";
    config["security.nesting"] = "true";
    config["limits.processes"] = options.pidsLimit ?? DEFAULT_PIDS_LIMIT;
    if (options.memoryLimit) config["limits.memory"] = options.memoryLimit;
    if (options.cpuLimit) config["limits.cpu"] = options.cpuLimit;
    config["user.cloudroom.sandbox"] = "true";
    config["user.cloudroom.port"] = String(options.corePort);

    const devices: Record<string, Record<string, string>> = {
      "core-api": {
        type: "proxy",
        listen: `tcp:127.0.0.1:${options.corePort}`,
        connect: `tcp:127.0.0.1:${CORE_PORT_INTERNAL}`,
      },
    };
    if (options.attachGpu) {
      devices.gpu = { type: "gpu" };
    }
    if (options.storagePool) {
      devices.root = {
        path: "/",
        type: "disk",
        pool: options.storagePool,
      };
    }

    const body: Record<string, unknown> = {
      name,
      type: "container",
      source: {
        type: "copy",
        source: options.template,
        instance_only: true,
      },
      config,
      devices,
    };
    if (options.profiles && options.profiles.length > 0) {
      body.profiles = options.profiles;
    }

    await this.client.asyncOperation("POST", "/1.0/instances", { body });

    try {
      await this.pushFile(name, CORE_ENV_PATH, serializedEnv, CORE_ENV_MODE, 0, 0);
      await this.start(name);
    } catch (error) {
      await this.delete(name).catch(() => {});
      throw error;
    }

    return { name, corePort: options.corePort };
  }

  async start(name: string): Promise<void> {
    validateSandboxName(name);
    await this.client.asyncOperation("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      body: { action: "start", timeout: START_TIMEOUT_SECONDS },
    });
  }

  async stop(name: string, force = false): Promise<void> {
    validateSandboxName(name);
    try {
      await this.client.asyncOperation("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
        body: { action: "stop", timeout: STOP_TIMEOUT_SECONDS, force },
      });
    } catch (error) {
      if (isNotFoundError(error)) return;
      if (error instanceof LxcApiError && /already stopped/i.test(error.message)) return;
      throw error;
    }
  }

  async delete(name: string): Promise<void> {
    const current = await this.status(name);
    if (current === "missing") return;
    if (current === "running") {
      await this.stop(name, true);
    }
    try {
      await this.client.asyncOperation("DELETE", `/1.0/instances/${encodeURIComponent(name)}`);
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw error;
    }
  }

  async exec(
    name: string,
    command: string[],
    options: { env?: Record<string, string>; cwd?: string; timeoutMs?: number; user?: number } = {},
  ): Promise<ExecResult> {
    validateSandboxName(name);
    if (command.length === 0) {
      throw new Error("exec command must not be empty.");
    }

    const timeoutMs = options.timeoutMs ?? EXEC_DEFAULT_TIMEOUT_MS;
    const body: Record<string, unknown> = {
      command,
      "record-output": true,
      "wait-for-websocket": false,
    };
    if (options.env) body.environment = options.env;
    if (options.cwd) body.cwd = options.cwd;
    if (options.user !== undefined) body.user = options.user;

    let op;
    try {
      op = await this.client.asyncOperation<LxcExecMetadata>(
        "POST",
        `/1.0/instances/${encodeURIComponent(name)}/exec`,
        { body, waitTimeoutMs: timeoutMs },
      );
    } catch (error) {
      if (error instanceof LxcTimeoutError) {
        return { exitCode: null, stdout: "", stderr: "", timedOut: true };
      }
      throw error;
    }

    const exitCode = typeof op.metadata?.return === "number" ? op.metadata.return : null;
    const stdoutRef = op.metadata?.output?.["1"];
    const stderrRef = op.metadata?.output?.["2"];
    const stdoutPath = stdoutRef ? resolveExecLogPath(name, stdoutRef) : null;
    const stderrPath = stderrRef ? resolveExecLogPath(name, stderrRef) : null;

    let stdout = "";
    let stderr = "";
    try {
      const [outText, errText] = await Promise.all([
        stdoutPath ? this.#readAndIgnoreMissing(stdoutPath) : Promise.resolve(""),
        stderrPath ? this.#readAndIgnoreMissing(stderrPath) : Promise.resolve(""),
      ]);
      stdout = outText;
      stderr = errText;
    } finally {
      const deletions: Promise<unknown>[] = [];
      if (stdoutPath) deletions.push(this.client.request("DELETE", stdoutPath).catch(() => {}));
      if (stderrPath) deletions.push(this.client.request("DELETE", stderrPath).catch(() => {}));
      if (deletions.length > 0) await Promise.all(deletions);
    }

    return { exitCode, stdout, stderr, timedOut: false };
  }

  async #readAndIgnoreMissing(logPath: string): Promise<string> {
    const res = await this.client.request("GET", logPath);
    if (res.status === 404) return "";
    await this.client.ensureRawOk(res, `Read exec output ${logPath}`);
    return res.body.toString("utf8");
  }

  async pushFile(
    name: string,
    remotePath: string,
    content: Buffer | string,
    mode = "0640",
    uid = 0,
    gid = 0,
  ): Promise<void> {
    validateSandboxName(name);
    validateRemotePath(remotePath);
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const headers = this.client.fileHeaders(mode, uid, gid, "file");
    const res = await this.client.request(
      "POST",
      `/1.0/instances/${encodeURIComponent(name)}/files?path=${encodeURIComponent(remotePath)}`,
      { body: buf, raw: true, headers },
    );
    await this.client.ensureRawOk(res, `Push file ${remotePath}`);
  }

  async pullFile(name: string, remotePath: string): Promise<Buffer> {
    validateSandboxName(name);
    validateRemotePath(remotePath);
    const res = await this.client.request(
      "GET",
      `/1.0/instances/${encodeURIComponent(name)}/files?path=${encodeURIComponent(remotePath)}`,
    );
    await this.client.ensureRawOk(res, `Pull file ${remotePath}`);
    return res.body;
  }

  async allocatePort(usedPorts?: Iterable<number>): Promise<number> {
    const used = new Set<number>();
    if (usedPorts) {
      for (const port of usedPorts) {
        if (Number.isInteger(port)) used.add(port);
      }
    }

    const existing = await this.list();
    for (const sandbox of existing) {
      if (sandbox.corePort !== null) used.add(sandbox.corePort);
    }

    for (let port = PORT_RANGE.first; port <= PORT_RANGE.last; port += 1) {
      if (used.has(port)) continue;
      if (await canBindLoopbackPort(port)) return port;
    }

    throw new Error(`No free sandbox ports available in ${PORT_RANGE.first}-${PORT_RANGE.last}.`);
  }
}

export function createLxcSandboxDriver(options?: LxcSandboxDriverOptions): LxcSandboxDriver {
  return new LxcSandboxDriver(options);
}
