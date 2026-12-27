import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  CORE_ENV_PATH,
  createLxcSandboxDriver,
  detectBackend,
  LxcApiError,
  LxcSandboxDriver,
  serializeEnvFile,
  validateSandboxName,
} from "../src/index.ts";
import type { LxcBackendKind } from "../src/index.ts";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

interface MockInstance {
  name: string;
  status: string;
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  profiles: string[];
  source?: Record<string, unknown>;
  files: Map<string, { content: Buffer; mode?: string; uid?: string; gid?: string }>;
}

interface MockOperation {
  id: string;
  status: string;
  status_code: number;
  err?: string;
  metadata?: Record<string, unknown>;
  delayMs?: number;
}

class MockLxcServer {
  readonly dir: string;
  readonly socketPath: string;
  readonly instances = new Map<string, MockInstance>();
  readonly operations = new Map<string, MockOperation>();
  readonly logs = new Map<string, Buffer>();
  readonly requests: RecordedRequest[] = [];
  resourcesEnabled = true;
  failNextPush = false;
  failNextStart = false;
  nextExecBehavior:
    | {
        mode: "ok";
        exitCode: number;
        stdout?: string;
        stderr?: string;
      }
    | { mode: "hang" }
    | { mode: "op-error"; err: string } = { mode: "ok", exitCode: 0, stdout: "", stderr: "" };

  #server: ReturnType<typeof createHttpServer>;

  constructor(label = "incus") {
    this.dir = mkdtempSync(join(tmpdir(), `cloudroom-lxc-${label}-`));
    this.socketPath = join(this.dir, "unix.socket");
    this.#server = createHttpServer((req, res) => {
      void this.#handle(req, res);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.socketPath, () => resolve());
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    rmSync(this.dir, { recursive: true, force: true });
  }

  resetTracking(): void {
    this.requests.length = 0;
    this.failNextPush = false;
    this.failNextStart = false;
    this.resourcesEnabled = true;
    this.nextExecBehavior = { mode: "ok", exitCode: 0, stdout: "", stderr: "" };
  }

  #sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(body.length),
    });
    res.end(body);
  }

  #sendAsync(res: ServerResponse, op: MockOperation): void {
    this.operations.set(op.id, op);
    this.#sendJson(res, 202, {
      type: "async",
      status: "Operation created",
      status_code: 100,
      operation: `/1.0/operations/${op.id}`,
      metadata: { id: op.id },
    });
  }

  async #readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    const parsed = new URL(rawUrl, "http://localhost");
    const pathname = parsed.pathname;
    const body = await this.#readBody(req);

    this.requests.push({
      method,
      url: rawUrl,
      headers: { ...req.headers },
      body,
    });

    if (method === "GET" && pathname === "/1.0") {
      this.#sendJson(res, 200, {
        type: "sync",
        status: "Success",
        status_code: 200,
        metadata: {
          environment: {
            os_name: "Ubuntu",
            os_version: "24.04",
          },
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/1.0/resources") {
      if (!this.resourcesEnabled) {
        this.#sendJson(res, 404, { type: "error", error: "not found", error_code: 404 });
        return;
      }
      this.#sendJson(res, 200, {
        type: "sync",
        status: "Success",
        status_code: 200,
        metadata: {
          cpu: { total: 12 },
          memory: { used: 4_000_000_000, total: 32_000_000_000 },
        },
      });
      return;
    }

    const opWaitMatch = /^\/1\.0\/operations\/([^/]+)\/wait$/.exec(pathname);
    if (method === "GET" && opWaitMatch) {
      const id = decodeURIComponent(opWaitMatch[1]!);
      const op = this.operations.get(id);
      if (!op) {
        this.#sendJson(res, 404, { type: "error", error: "Operation not found", error_code: 404 });
        return;
      }
      if (op.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, op.delayMs));
      }
      this.#sendJson(res, 200, {
        type: "sync",
        status: "Success",
        status_code: 200,
        metadata: {
          id: op.id,
          status: op.status,
          status_code: op.status_code,
          err: op.err ?? "",
          metadata: op.metadata ?? {},
        },
      });
      return;
    }

    if (method === "GET" && pathname === "/1.0/instances") {
      const list = [...this.instances.values()].map((inst) => ({
        name: inst.name,
        status: inst.status,
        config: inst.config,
        devices: inst.devices,
        profiles: inst.profiles,
      }));
      this.#sendJson(res, 200, {
        type: "sync",
        status: "Success",
        status_code: 200,
        metadata: list,
      });
      return;
    }

    if (method === "POST" && pathname === "/1.0/instances") {
      const payload = JSON.parse(body.toString("utf8")) as {
        name: string;
        config?: Record<string, string>;
        devices?: Record<string, Record<string, string>>;
        profiles?: string[];
        source?: Record<string, unknown>;
      };
      if (this.instances.has(payload.name)) {
        this.#sendJson(res, 409, { type: "error", error: "Instance already exists", error_code: 409 });
        return;
      }
      this.instances.set(payload.name, {
        name: payload.name,
        status: "Stopped",
        config: payload.config ?? {},
        devices: payload.devices ?? {},
        profiles: payload.profiles ?? [],
        source: payload.source,
        files: new Map(),
      });
      this.#sendAsync(res, {
        id: randomUUID(),
        status: "Success",
        status_code: 200,
      });
      return;
    }

    const instStateMatch = /^\/1\.0\/instances\/([^/]+)\/state$/.exec(pathname);
    if (method === "PUT" && instStateMatch) {
      const name = decodeURIComponent(instStateMatch[1]!);
      const inst = this.instances.get(name);
      if (!inst) {
        this.#sendJson(res, 404, { type: "error", error: "Instance not found", error_code: 404 });
        return;
      }
      const payload = JSON.parse(body.toString("utf8")) as { action: string; force?: boolean };
      if (payload.action === "start") {
        if (this.failNextStart) {
          this.failNextStart = false;
          this.#sendAsync(res, {
            id: randomUUID(),
            status: "Failure",
            status_code: 400,
            err: "simulated start failure",
          });
          return;
        }
        inst.status = "Running";
      } else if (payload.action === "stop") {
        if (inst.status === "Stopped") {
          this.#sendJson(res, 400, {
            type: "error",
            error: "The instance is already stopped",
            error_code: 400,
          });
          return;
        }
        inst.status = "Stopped";
      }
      this.#sendAsync(res, {
        id: randomUUID(),
        status: "Success",
        status_code: 200,
      });
      return;
    }

    const instFilesMatch = /^\/1\.0\/instances\/([^/]+)\/files$/.exec(pathname);
    if (instFilesMatch) {
      const name = decodeURIComponent(instFilesMatch[1]!);
      const inst = this.instances.get(name);
      const filePath = parsed.searchParams.get("path") ?? "";
      if (!inst) {
        this.#sendJson(res, 404, { type: "error", error: "Instance not found", error_code: 404 });
        return;
      }
      if (method === "POST") {
        if (this.failNextPush) {
          this.failNextPush = false;
          this.#sendJson(res, 500, { type: "error", error: "disk full", error_code: 500 });
          return;
        }
        const modeHeader = (req.headers["x-incus-mode"] ?? req.headers["x-lxd-mode"]) as
          | string
          | undefined;
        const uidHeader = (req.headers["x-incus-uid"] ?? req.headers["x-lxd-uid"]) as
          | string
          | undefined;
        const gidHeader = (req.headers["x-incus-gid"] ?? req.headers["x-lxd-gid"]) as
          | string
          | undefined;
        inst.files.set(filePath, {
          content: body,
          mode: modeHeader,
          uid: uidHeader,
          gid: gidHeader,
        });
        this.#sendJson(res, 200, { type: "sync", status: "Success", status_code: 200 });
        return;
      }
      if (method === "GET") {
        const entry = inst.files.get(filePath);
        if (!entry) {
          this.#sendJson(res, 404, { type: "error", error: "File not found", error_code: 404 });
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(entry.content.length),
        });
        res.end(entry.content);
        return;
      }
    }

    const instExecMatch = /^\/1\.0\/instances\/([^/]+)\/exec$/.exec(pathname);
    if (method === "POST" && instExecMatch) {
      const name = decodeURIComponent(instExecMatch[1]!);
      if (!this.instances.has(name)) {
        this.#sendJson(res, 404, { type: "error", error: "Instance not found", error_code: 404 });
        return;
      }
      const behavior = this.nextExecBehavior;
      if (behavior.mode === "hang") {
        this.#sendAsync(res, {
          id: randomUUID(),
          status: "Success",
          status_code: 200,
          delayMs: 2_000,
          metadata: { return: 0, output: {} },
        });
        return;
      }
      if (behavior.mode === "op-error") {
        this.#sendAsync(res, {
          id: randomUUID(),
          status: "Failure",
          status_code: 400,
          err: behavior.err,
        });
        return;
      }

      const token = randomUUID().slice(0, 8);
      const output: Record<string, string> = {};
      if (behavior.stdout !== undefined) {
        const p = `/1.0/instances/${name}/logs/exec-output/exec_${token}.stdout`;
        this.logs.set(p, Buffer.from(behavior.stdout, "utf8"));
        output["1"] = p;
      }
      if (behavior.stderr !== undefined) {
        const p = `/1.0/instances/${name}/logs/exec-output/exec_${token}.stderr`;
        this.logs.set(p, Buffer.from(behavior.stderr, "utf8"));
        output["2"] = p;
      }
      this.#sendAsync(res, {
        id: randomUUID(),
        status: "Success",
        status_code: 200,
        metadata: {
          return: behavior.exitCode,
          output,
        },
      });
      return;
    }

    const logMatch = /^\/1\.0\/instances\/([^/]+)\/logs\/exec-output\/([^/]+)$/.exec(pathname);
    if (logMatch) {
      if (method === "GET") {
        const buf = this.logs.get(pathname);
        if (!buf) {
          this.#sendJson(res, 404, { type: "error", error: "Log not found", error_code: 404 });
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(buf.length),
        });
        res.end(buf);
        return;
      }
      if (method === "DELETE") {
        this.logs.delete(pathname);
        this.#sendJson(res, 200, { type: "sync", status: "Success", status_code: 200 });
        return;
      }
    }

    const instMatch = /^\/1\.0\/instances\/([^/]+)$/.exec(pathname);
    if (instMatch) {
      const name = decodeURIComponent(instMatch[1]!);
      const inst = this.instances.get(name);
      if (method === "GET") {
        if (!inst) {
          this.#sendJson(res, 404, { type: "error", error: "Instance not found", error_code: 404 });
          return;
        }
        this.#sendJson(res, 200, {
          type: "sync",
          status: "Success",
          status_code: 200,
          metadata: {
            name: inst.name,
            status: inst.status,
            config: inst.config,
            devices: inst.devices,
            profiles: inst.profiles,
          },
        });
        return;
      }
      if (method === "DELETE") {
        if (!inst) {
          this.#sendJson(res, 404, { type: "error", error: "Instance not found", error_code: 404 });
          return;
        }
        this.instances.delete(name);
        this.#sendAsync(res, {
          id: randomUUID(),
          status: "Success",
          status_code: 200,
        });
        return;
      }
    }

    this.#sendJson(res, 404, { type: "error", error: `Unhandled ${method} ${pathname}`, error_code: 404 });
  }
}

describe("detectBackend & validation helpers", () => {
  it("respects CLOUDROOM_LXC_SOCKET and CLOUDROOM_LXC_BACKEND env overrides", () => {
    const prevSocket = process.env.CLOUDROOM_LXC_SOCKET;
    const prevBackend = process.env.CLOUDROOM_LXC_BACKEND;
    try {
      process.env.CLOUDROOM_LXC_SOCKET = "/tmp/custom-incus.sock";
      delete process.env.CLOUDROOM_LXC_BACKEND;
      assert.deepEqual(detectBackend(), {
        backend: "incus",
        socketPath: "/tmp/custom-incus.sock",
      });

      process.env.CLOUDROOM_LXC_SOCKET = "/tmp/my-daemon.sock";
      assert.deepEqual(detectBackend(), {
        backend: "lxd",
        socketPath: "/tmp/my-daemon.sock",
      });

      process.env.CLOUDROOM_LXC_BACKEND = "incus";
      assert.deepEqual(detectBackend(), {
        backend: "incus",
        socketPath: "/tmp/my-daemon.sock",
      });

      process.env.CLOUDROOM_LXC_BACKEND = "docker";
      assert.throws(() => detectBackend(), /CLOUDROOM_LXC_BACKEND/);
    } finally {
      if (prevSocket === undefined) delete process.env.CLOUDROOM_LXC_SOCKET;
      else process.env.CLOUDROOM_LXC_SOCKET = prevSocket;
      if (prevBackend === undefined) delete process.env.CLOUDROOM_LXC_BACKEND;
      else process.env.CLOUDROOM_LXC_BACKEND = prevBackend;
    }
  });

  it("validates sandbox names strictly", () => {
    assert.equal(validateSandboxName("room-abc123"), "room-abc123");
    assert.equal(validateSandboxName(`room-${"a".repeat(57)}`), `room-${"a".repeat(57)}`);
    assert.throws(() => validateSandboxName("room-"));
    assert.throws(() => validateSandboxName(`room-${"a".repeat(58)}`));
    assert.throws(() => validateSandboxName("room-Bad"));
    assert.throws(() => validateSandboxName("room-bad_name"));
    assert.throws(() => validateSandboxName("other-abc"));
    assert.throws(() => validateSandboxName("room-a/../b"));
  });

  it("serializes core.env safely and rejects injection", () => {
    const out = serializeEnvFile({
      SIMPLE: "abc_123-./:@+=,",
      WITH_SPACE: "hello world",
      SPECIAL: 'a"b$c\\d`e',
      EMPTY: "",
    });
    assert.equal(
      out,
      'SIMPLE=abc_123-./:@+=,\nWITH_SPACE="hello world"\nSPECIAL="a\\"b\\$c\\\\d\\`e"\nEMPTY=""\n',
    );
    assert.throws(() => serializeEnvFile({ BAD: "line1\nline2" }), /newlines/);
    assert.throws(() => serializeEnvFile({ BAD: "line1\rline2" }), /newlines/);
    assert.throws(() => serializeEnvFile({ BAD: "a\0b" }), /null/);
    assert.throws(() => serializeEnvFile({ "1BAD": "x" }), /Invalid environment variable name/);
  });
});

describe("LxcSandboxDriver (incus backend)", () => {
  const server = new MockLxcServer("incus");
  let driver: LxcSandboxDriver;

  before(async () => {
    await server.start();
    driver = createLxcSandboxDriver({
      backend: "incus" as LxcBackendKind,
      socketPath: server.socketPath,
      dataDir: server.dir,
    });
  });

  after(async () => {
    await server.close();
  });

  it("reports host health from /1.0, /1.0/resources, and sandbox list", async () => {
    server.resetTracking();
    server.instances.clear();
    server.instances.set("room-running", {
      name: "room-running",
      status: "Running",
      config: { "user.cloudroom.sandbox": "true", "user.cloudroom.port": "20000" },
      devices: { gpu: { type: "gpu" } },
      profiles: ["default"],
      files: new Map(),
    });
    server.instances.set("room-stopped", {
      name: "room-stopped",
      status: "Stopped",
      config: { "user.cloudroom.sandbox": "true", "user.cloudroom.port": "20001" },
      devices: {},
      profiles: ["default"],
      files: new Map(),
    });
    server.instances.set("unrelated", {
      name: "unrelated",
      status: "Running",
      config: {},
      devices: {},
      profiles: ["default"],
      files: new Map(),
    });

    const health = await driver.health();
    assert.equal(health.ok, true);
    assert.equal(health.backend, "incus");
    assert.equal(health.socketPath, server.socketPath);
    assert.equal(health.os, "Ubuntu 24.04");
    assert.equal(health.cpuCount, 12);
    assert.equal(health.memoryUsedBytes, 4_000_000_000);
    assert.equal(health.memoryTotalBytes, 32_000_000_000);
    assert.ok(health.diskTotalBytes > 0);
    assert.equal(health.running, 1);
    assert.equal(health.sandboxes, 2);

    // Fallback when /1.0/resources returns 404.
    server.resourcesEnabled = false;
    const fallbackHealth = await driver.health();
    assert.equal(fallbackHealth.ok, true);
    assert.ok(fallbackHealth.cpuCount >= 1);
    assert.ok(fallbackHealth.memoryTotalBytes > 0);
  });

  it("creates, configures, writes core.env with X-Incus-* headers, and starts a sandbox", async () => {
    server.resetTracking();
    server.instances.clear();

    const created = await driver.create("room-thread-1", {
      template: "cloudroom-sandbox",
      corePort: 20042,
      coreEnv: {
        CLOUDROOM_TOKEN: "tok_secret",
        CLOUDROOM_LABEL: "my sandbox",
      },
      profiles: ["cloudroom-sandbox"],
      memoryLimit: "8GiB",
      cpuLimit: "4",
      attachGpu: true,
      storagePool: "default",
      labels: {
        thread: "thr_123",
        "user.cloudroom.custom": "yes",
        "security.privileged": "true",
        "user.cloudroom.port": "9999",
      },
    });

    assert.deepEqual(created, { name: "room-thread-1", corePort: 20042 });

    const inst = server.instances.get("room-thread-1");
    assert.ok(inst);
    assert.equal(inst.status, "Running");
    assert.deepEqual(inst.source, {
      type: "copy",
      source: "cloudroom-sandbox",
      instance_only: true,
    });
    assert.deepEqual(inst.profiles, ["cloudroom-sandbox"]);
    assert.equal(inst.config["security.privileged"], "false");
    assert.equal(inst.config["security.nesting"], "true");
    assert.equal(inst.config["limits.processes"], "8192");
    assert.equal(inst.config["limits.memory"], "8GiB");
    assert.equal(inst.config["limits.cpu"], "4");
    assert.equal(inst.config["user.cloudroom.sandbox"], "true");
    assert.equal(inst.config["user.cloudroom.port"], "20042");
    assert.equal(inst.config["user.cloudroom.thread"], "thr_123");
    assert.equal(inst.config["user.cloudroom.custom"], "yes");
    // Conflicting label got prefixed, never overwrote security.privileged.
    assert.equal(inst.config["user.cloudroom.security.privileged"], "true");

    assert.deepEqual(inst.devices["core-api"], {
      type: "proxy",
      listen: "tcp:127.0.0.1:20042",
      connect: "tcp:127.0.0.1:9840",
    });
    assert.deepEqual(inst.devices.gpu, { type: "gpu" });
    assert.deepEqual(inst.devices.root, { path: "/", type: "disk", pool: "default" });

    const envFile = inst.files.get(CORE_ENV_PATH);
    assert.ok(envFile);
    assert.equal(envFile.mode, "0640");
    assert.equal(envFile.uid, "0");
    assert.equal(envFile.gid, "0");
    assert.equal(
      envFile.content.toString("utf8"),
      'CLOUDROOM_TOKEN=tok_secret\nCLOUDROOM_LABEL="my sandbox"\n',
    );

    const pushReq = server.requests.find(
      (r) => r.method === "POST" && r.url.includes("/files?path="),
    );
    assert.ok(pushReq);
    assert.equal(pushReq.headers["x-incus-mode"], "0640");
    assert.equal(pushReq.headers["x-incus-write"], "overwrite");
    assert.equal(pushReq.headers["x-lxd-mode"], undefined);

    assert.equal(await driver.status("room-thread-1"), "running");
    assert.equal(await driver.status("room-missing"), "missing");
    assert.equal(await driver.getCorePort("room-thread-1"), 20042);
    assert.equal(await driver.getCorePort("room-missing"), null);

    const listed = await driver.list("room-thread");
    assert.deepEqual(listed, [
      { name: "room-thread-1", status: "running", corePort: 20042, gpuAttached: true },
    ]);
  });

  it("rejects invalid coreEnv before calling POST /1.0/instances", async () => {
    server.resetTracking();
    await assert.rejects(
      () =>
        driver.create("room-bad-env", {
          template: "cloudroom-sandbox",
          corePort: 20050,
          coreEnv: { FOO: "bar\nBAZ=1" },
        }),
      /newlines/,
    );
    assert.equal(
      server.requests.filter((r) => r.method === "POST" && r.url === "/1.0/instances").length,
      0,
    );
  });

  it("rolls back created container if pushFile or start fails", async () => {
    server.resetTracking();
    server.failNextPush = true;
    await assert.rejects(
      () =>
        driver.create("room-push-fail", {
          template: "cloudroom-sandbox",
          corePort: 20060,
          coreEnv: { A: "1" },
        }),
      /disk full/,
    );
    assert.equal(server.instances.has("room-push-fail"), false);

    server.resetTracking();
    server.failNextStart = true;
    await assert.rejects(
      () =>
        driver.create("room-start-fail", {
          template: "cloudroom-sandbox",
          corePort: 20061,
          coreEnv: { A: "1" },
        }),
      /simulated start failure/,
    );
    assert.equal(server.instances.has("room-start-fail"), false);
  });

  it("handles stop (including already stopped) and idempotent delete", async () => {
    server.resetTracking();
    server.instances.clear();
    await driver.create("room-life", {
      template: "cloudroom-sandbox",
      corePort: 20070,
      coreEnv: {},
    });

    await driver.stop("room-life");
    assert.equal(await driver.status("room-life"), "stopped");

    // Second stop when already stopped should not throw.
    await driver.stop("room-life");

    await driver.start("room-life");
    assert.equal(await driver.status("room-life"), "running");

    // Delete stops running instance first and removes it.
    await driver.delete("room-life");
    assert.equal(await driver.status("room-life"), "missing");

    // Deleting missing instance is a no-op.
    await driver.delete("room-life");
  });

  it("exec captures stdout/stderr, preserves exit code, and deletes log artifacts", async () => {
    server.resetTracking();
    server.instances.clear();
    server.logs.clear();
    await driver.create("room-exec", {
      template: "cloudroom-sandbox",
      corePort: 20080,
      coreEnv: {},
    });

    server.nextExecBehavior = {
      mode: "ok",
      exitCode: 42,
      stdout: "hello stdout\n",
      stderr: "hello stderr\n",
    };

    const result = await driver.exec("room-exec", ["bash", "-lc", "echo hi"], {
      env: { FOO: "bar" },
      cwd: "/workspace",
      user: 1000,
    });
    assert.deepEqual(result, {
      exitCode: 42,
      stdout: "hello stdout\n",
      stderr: "hello stderr\n",
      timedOut: false,
    });
    assert.equal(server.logs.size, 0);

    const execReq = server.requests.find((r) => r.method === "POST" && r.url.endsWith("/exec"));
    assert.ok(execReq);
    assert.deepEqual(JSON.parse(execReq.body.toString("utf8")), {
      command: ["bash", "-lc", "echo hi"],
      "record-output": true,
      "wait-for-websocket": false,
      environment: { FOO: "bar" },
      cwd: "/workspace",
      user: 1000,
    });

    // Timeout case.
    server.nextExecBehavior = { mode: "hang" };
    const timedOut = await driver.exec("room-exec", ["sleep", "10"], { timeoutMs: 120 });
    assert.deepEqual(timedOut, {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    });

    // Operation failure case.
    server.nextExecBehavior = { mode: "op-error", err: "command failed to spawn" };
    await assert.rejects(() => driver.exec("room-exec", ["nope"]), LxcApiError);
  });

  it("round-trips binary files via pushFile/pullFile and validates paths", async () => {
    server.resetTracking();
    const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x41]);
    await driver.pushFile("room-exec", "/tmp/bin.dat", binary, "0600", 1000, 1000);
    const pulled = await driver.pullFile("room-exec", "/tmp/bin.dat");
    assert.deepEqual(pulled, binary);

    await assert.rejects(
      () => driver.pullFile("room-exec", "/tmp/does-not-exist"),
      (err: unknown) => err instanceof LxcApiError && err.statusCode === 404,
    );
    await assert.rejects(() => driver.pushFile("room-exec", "relative/path", "x"), /absolute path/);
  });

  it("allocates lowest unused port and skips existing sandboxes, usedPorts, and busy TCP ports", async () => {
    server.resetTracking();
    server.instances.clear();
    server.instances.set("room-p1", {
      name: "room-p1",
      status: "Running",
      config: { "user.cloudroom.sandbox": "true", "user.cloudroom.port": "20000" },
      devices: {},
      profiles: [],
      files: new Map(),
    });
    server.instances.set("room-p2", {
      name: "room-p2",
      status: "Stopped",
      config: { "user.cloudroom.sandbox": "true" },
      devices: { "core-api": { type: "proxy", listen: "tcp:127.0.0.1:20002", connect: "tcp:127.0.0.1:9840" } },
      profiles: [],
      files: new Map(),
    });

    const blocker = createTcpServer();
    await new Promise<void>((resolve) => blocker.listen({ host: "127.0.0.1", port: 20003 }, resolve));
    try {
      const allocated = await driver.allocatePort([20001]);
      assert.equal(allocated, 20004);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("LxcSandboxDriver (lxd backend headers)", () => {
  const server = new MockLxcServer("lxd");
  let driver: LxcSandboxDriver;

  before(async () => {
    await server.start();
    driver = createLxcSandboxDriver({
      backend: "lxd" as LxcBackendKind,
      socketPath: server.socketPath,
      dataDir: server.dir,
    });
  });

  after(async () => {
    await server.close();
  });

  it("sends X-LXD-* headers instead of X-Incus-* headers", async () => {
    await driver.create("room-lxd-1", {
      template: "cloudroom-sandbox",
      corePort: 20100,
      coreEnv: { KEY: "value" },
    });

    const pushReq = server.requests.find(
      (r) => r.method === "POST" && r.url.includes("/files?path="),
    );
    assert.ok(pushReq);
    assert.equal(pushReq.headers["x-lxd-mode"], "0640");
    assert.equal(pushReq.headers["x-lxd-uid"], "0");
    assert.equal(pushReq.headers["x-lxd-gid"], "0");
    assert.equal(pushReq.headers["x-lxd-write"], "overwrite");
    assert.equal(pushReq.headers["x-incus-mode"], undefined);
  });
});
