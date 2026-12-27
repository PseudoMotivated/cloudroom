import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type {
  ControlPlaneConfig,
  CreateSandboxOptions,
  ExecResult,
  HostHealth,
  SandboxDriver,
  SandboxState,
  SandboxSummary,
} from "../../shared/types.ts";
import { createDesktopRouter } from "../src/desktop/routes.ts";
import { createFileState, createMemoryState } from "../src/state.ts";

class FakeSandboxDriver implements SandboxDriver {
  readonly backend = "incus" as const;
  readonly socketPath = "/tmp/fake-incus.sock";
  readonly containers = new Map<
    string,
    { status: SandboxState; corePort: number; options: CreateSandboxOptions }
  >();
  nextPort = 20001;
  createCalls = 0;
  startCalls = 0;
  stopCalls = 0;
  deleteCalls = 0;

  async health(): Promise<HostHealth> {
    const summaries = [...this.containers.values()];
    return {
      ok: true,
      backend: this.backend,
      socketPath: this.socketPath,
      os: "Ubuntu 24.04",
      cpuCount: 8,
      cpuLoad: 0.42,
      memoryUsedBytes: 4 * 1024 ** 3,
      memoryTotalBytes: 32 * 1024 ** 3,
      diskAvailableBytes: 200 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
      running: summaries.filter((c) => c.status === "running").length,
      sandboxes: summaries.length,
    };
  }

  async list(prefix?: string): Promise<SandboxSummary[]> {
    const out: SandboxSummary[] = [];
    for (const [name, c] of this.containers.entries()) {
      if (prefix && !name.startsWith(prefix)) continue;
      out.push({
        name,
        status: c.status,
        corePort: c.corePort,
        gpuAttached: Boolean(c.options.attachGpu),
      });
    }
    return out;
  }

  async status(name: string): Promise<SandboxState> {
    return this.containers.get(name)?.status ?? "missing";
  }

  async getCorePort(name: string): Promise<number | null> {
    return this.containers.get(name)?.corePort ?? null;
  }

  async create(name: string, options: CreateSandboxOptions): Promise<{ name: string; corePort: number }> {
    this.createCalls += 1;
    this.containers.set(name, { status: "stopped", corePort: options.corePort, options });
    return { name, corePort: options.corePort };
  }

  async start(name: string): Promise<void> {
    this.startCalls += 1;
    const c = this.containers.get(name);
    if (!c) throw new Error(`Missing container: ${name}`);
    c.status = "running";
  }

  async stop(name: string): Promise<void> {
    this.stopCalls += 1;
    const c = this.containers.get(name);
    if (!c) throw new Error(`Missing container: ${name}`);
    c.status = "stopped";
  }

  async delete(name: string): Promise<void> {
    this.deleteCalls += 1;
    this.containers.delete(name);
  }

  async exec(): Promise<ExecResult> {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async pushFile(): Promise<void> {}

  async pullFile(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async allocatePort(usedPorts?: Iterable<number>): Promise<number> {
    const used = new Set(usedPorts ?? []);
    while (used.has(this.nextPort)) this.nextPort += 1;
    return this.nextPort++;
  }
}

function makeConfig(dataDir: string): ControlPlaneConfig {
  return {
    listenHost: "127.0.0.1",
    listenPort: 0,
    coreCallbackUrl: "http://10.242.92.1:9860",
    websiteUrl: "http://127.0.0.1:9860",
    dataDir,
    accountId: "11111111-2222-4333-8444-555555555555",
    accountEmail: "owner@selfhost.local",
    desktopToken: "a".repeat(64),
    sandboxTemplate: "cloudroom-sandbox",
    sandboxProfiles: ["cloudroom-sandbox"],
    sandboxMemoryLimit: "8GiB",
    sandboxCpuLimit: "4",
    sandboxPidsLimit: "8192",
    attachGpuByDefault: false,
  };
}

describe("file-backed ControlPlaneState", () => {
  it("persists atomically to state.json with mode 0600 and reloads cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "cr-state-test-"));
    try {
      const state = createFileState(dir);
      const rec = state.upsertSandbox({
        threadId: "thr_alpha",
        sandboxName: "cr-thr-alpha",
        corePort: 20001,
        coreUrl: "http://127.0.0.1:20001",
        coreToken: "b".repeat(64),
        storeId: "st_alpha",
        sessionId: "cr_sess_1",
        parentThreadId: null,
        environmentId: null,
        secrets: ["OPENAI_API_KEY"],
        allowMac: true,
        gpuAttached: false,
        createdAt: 1000,
        updatedAt: 2000,
      });
      state.setEnvVars({ OPENAI_API_KEY: "sk-test-12345678" });
      state.setLogin("claude", "oauth-val");
      state.setThreadSession("st_alpha", "cr_sess_1");
      state.patchSettings({ threadAccessLevel: "read" });
      state.upsertLoop({
        id: "loop1",
        projectId: "proj1",
        name: "Daily check",
        schedule: { cron: "0 9 * * *", timezone: "UTC" },
        payload: { thread_id: "thr_alpha", prompt: "check" },
        paused: false,
        createdAt: 1000,
        updatedAt: 2000,
        lastRunAt: null,
      });

      const stateFile = join(dir, "state.json");
      assert.equal(existsSync(stateFile), true);
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);

      const reloaded = createFileState(dir);
      assert.deepEqual(reloaded.getSandbox("thr_alpha"), rec);
      assert.equal(reloaded.getSandboxByStore("st_alpha")?.threadId, "thr_alpha");
      assert.equal(reloaded.getSandboxByName("cr-thr-alpha")?.threadId, "thr_alpha");
      assert.deepEqual(reloaded.getEnvVars(), { OPENAI_API_KEY: "sk-test-12345678" });
      assert.equal(reloaded.getLogins().claude, "oauth-val");
      assert.equal(reloaded.getThreadSession("st_alpha"), "cr_sess_1");
      assert.equal(reloaded.getSettings().threadAccessLevel, "read");
      assert.equal(reloaded.getLoop("loop1")?.name, "Daily check");

      reloaded.removeLogin("claude");
      assert.equal(reloaded.getLogins().claude, undefined);
      assert.equal(reloaded.deleteLoop("loop1"), true);
      assert.equal(reloaded.deleteSandbox("thr_alpha"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("desktop HTTP router", () => {
  let baseUrl = "";
  let server: ReturnType<typeof createServer>;
  let driver: FakeSandboxDriver;
  let config: ControlPlaneConfig;
  let basicAuth: string;

  async function req(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    auth: string | null = basicAuth,
  ): Promise<{ status: number; json: Record<string, unknown> | unknown[] }> {
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = auth;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as Record<string, unknown> | unknown[];
    return { status: res.status, json };
  }

  before(async () => {
    driver = new FakeSandboxDriver();
    config = makeConfig("/tmp/unused-memory");
    basicAuth = `Basic ${Buffer.from(`${config.accountId}:${config.desktopToken}`).toString("base64")}`;
    const router = createDesktopRouter({ config, state: createMemoryState(), driver });
    server = createServer(async (incoming, outgoing) => {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      const handled = await router(incoming, outgoing, url);
      if (!handled) {
        outgoing.writeHead(404, { "Content-Type": "application/json" });
        outgoing.end(JSON.stringify({ unhandled: true }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("serves handoff without auth, enforces Basic/Bearer auth on protected routes", async () => {
    const getHandoff = await req("GET", "/api/desktop/handoff", undefined, null);
    assert.equal(getHandoff.status, 200);
    assert.deepEqual(getHandoff.json, {
      account: { id: config.accountId, email: config.accountEmail },
      sandboxes: { token: config.desktopToken },
    });

    const postHandoff = await req("POST", "/api/desktop/handoff", {}, null);
    assert.equal(postHandoff.status, 200);
    assert.deepEqual(postHandoff.json, getHandoff.json);

    const noAuth = await req("POST", "/api/desktop/sandboxes", { action: "mode" }, null);
    assert.equal(noAuth.status, 401);
    assert.equal((noAuth.json as Record<string, unknown>).code, "desktop_signed_out");

    const badAuth = await req("POST", "/api/desktop/sandboxes", { action: "mode" }, "Basic " + Buffer.from("wrong:token").toString("base64"));
    assert.equal(badAuth.status, 401);

    const bearerOk = await req("POST", "/api/desktop/sandboxes", { action: "mode" }, `Bearer ${config.desktopToken}`);
    assert.equal(bearerOk.status, 200);
    assert.equal((bearerOk.json as Record<string, unknown>).plan, "self-hosted");

    const signOut = await req("POST", "/api/desktop/sign-out", {});
    assert.equal(signOut.status, 200);
    const connect = await req("POST", "/api/desktop/connect", {});
    assert.equal(connect.status, 200);
    assert.equal((connect.json as Record<string, unknown>).connected, true);
  });

  it("wakes, reuses, resumes, tracks children/secrets, stops, and deletes sandboxes", async () => {
    // Save an env var first so coreEnv picks it up.
    await req("POST", "/api/desktop/environment", {
      action: "set",
      variables: { ANTHROPIC_API_KEY: "sk-ant-1234567890" },
    });

    const wake1 = await req("POST", "/api/desktop/sandboxes", {
      action: "wake",
      thread: "thr_parent",
      session: "cr_parent_1",
    });
    assert.equal(wake1.status, 200);
    const body1 = wake1.json as Record<string, unknown>;
    assert.equal(body1.thread, "thr_parent");
    assert.equal(body1.state, "awake");
    assert.equal(body1.vps, true);
    assert.equal(body1.origin, body1.coreUrl);
    assert.match(String(body1.origin), /^http:\/\/127\.0\.0\.1:2000\d$/);
    assert.match(String(body1.token), /^[a-f0-9]{64}$/);
    assert.equal((body1.startup as Record<string, unknown>).source, "template");
    assert.equal(driver.createCalls, 1);
    assert.equal(driver.startCalls, 1);

    // Check coreEnv passed to driver.
    const created = driver.containers.get("cr-thr-parent");
    assert.ok(created);
    assert.equal(created.options.coreEnv.CLOUDROOM_LISTEN, "127.0.0.1:9840");
    assert.equal(created.options.coreEnv.CLOUDROOM_API_URL, config.coreCallbackUrl);
    assert.equal(created.options.coreEnv.CLOUDROOM_TOKEN, body1.token);
    assert.ok(created.options.coreEnv.CLOUDROOM_STORE?.startsWith("st_"));
    assert.equal(created.options.coreEnv.ANTHROPIC_API_KEY, "sk-ant-1234567890");

    // Second wake reuses running container.
    const wake2 = await req("POST", "/api/desktop/sandboxes", { action: "wake", thread: "thr_parent" });
    assert.equal(wake2.status, 200);
    assert.equal(((wake2.json as Record<string, unknown>).startup as Record<string, unknown>).source, "reuse");
    assert.equal(driver.createCalls, 1);

    // Awake list includes it.
    const awake = await req("POST", "/api/desktop/sandboxes", { action: "awake" });
    assert.equal(awake.status, 200);
    const list = (awake.json as Record<string, unknown>).sandboxes as Record<string, unknown>[];
    assert.equal(list.length, 1);
    assert.equal(list[0]?.thread, "thr_parent");

    // Child sandbox with restricted secrets & parent link.
    await req("POST", "/api/desktop/sandboxes", {
      action: "wake",
      thread: "thr_child",
      parent: "thr_parent",
      secrets: ["ONLY_THIS"],
      allow_mac: false,
    });
    const secretsBefore = await req("POST", "/api/desktop/sandboxes", { action: "secrets", thread: "thr_child", v: 2 });
    assert.equal(secretsBefore.status, 200);
    assert.equal((secretsBefore.json as Record<string, unknown>).found, true);
    assert.deepEqual((secretsBefore.json as Record<string, unknown>).secrets, ["ONLY_THIS"]);
    assert.equal((secretsBefore.json as Record<string, unknown>).allow_mac, false);
    assert.equal((secretsBefore.json as Record<string, unknown>).unlockable, true);

    await req("POST", "/api/desktop/sandboxes", { action: "unlock_access", thread: "thr_child" });
    const secretsAfter = await req("POST", "/api/desktop/sandboxes", { action: "secrets", thread: "thr_child", v: 2 });
    assert.equal((secretsAfter.json as Record<string, unknown>).secrets, null);
    assert.equal((secretsAfter.json as Record<string, unknown>).allow_mac, true);

    const children = await req("POST", "/api/desktop/sandboxes", { action: "children", thread: "thr_parent" });
    assert.equal(((children.json as Record<string, unknown>).children as unknown[]).length, 1);

    // Stop & resume.
    const stopped = await req("POST", "/api/desktop/sandboxes", { action: "stop", thread: "thr_parent" });
    assert.equal((stopped.json as Record<string, unknown>).state, "asleep");
    const lookupStopped = await req("POST", "/api/desktop/sandboxes", { action: "lookup", thread: "thr_parent" });
    assert.equal((lookupStopped.json as Record<string, unknown>).state, "asleep");

    const resumed = await req("POST", "/api/desktop/sandboxes", { action: "wake", thread: "thr_parent" });
    assert.equal(((resumed.json as Record<string, unknown>).startup as Record<string, unknown>).source, "resume");

    // Threads feed matches threadPageSchema basics.
    const threads = await req("POST", "/api/desktop/sandboxes", { action: "threads" });
    assert.equal(threads.status, 200);
    assert.equal(((threads.json as Record<string, unknown>).threads as unknown[]).length, 2);

    // Delete both.
    const delParent = await req("POST", "/api/desktop/sandboxes", { action: "delete", thread: "thr_parent" });
    assert.equal((delParent.json as Record<string, unknown>).state, "deleted");
    await req("POST", "/api/desktop/sandboxes", { action: "delete", thread: "thr_child" });
    const awakeAfter = await req("POST", "/api/desktop/sandboxes", { action: "awake" });
    assert.equal(((awakeAfter.json as Record<string, unknown>).sandboxes as unknown[]).length, 0);
  });

  it("reports VPS health, logins, unlimited usage, environment, thread-access, and auto-delete", async () => {
    const vps = await req("POST", "/api/desktop/vps", { action: "status" });
    assert.equal(vps.status, 200);
    const vpsBody = vps.json as Record<string, unknown>;
    assert.equal(vpsBody.connected, true);
    assert.equal(vpsBody.useForCloud, true);
    assert.equal(vpsBody.fallback, false);
    assert.equal(vpsBody.busy, null);
    assert.equal(vpsBody.state, "online");
    assert.equal((vpsBody.health as Record<string, unknown>).os, "Ubuntu 24.04");

    const vpsSettings = await req("POST", "/api/desktop/vps", { action: "settings", fallback: true });
    assert.equal((vpsSettings.json as Record<string, unknown>).fallback, true);

    await req("POST", "/api/desktop/logins", { name: "codex", value: "{\"token\":\"abc\"}" });
    const loginStatus = await req("POST", "/api/desktop/logins", { action: "status" });
    assert.equal((loginStatus.json as Record<string, unknown>).codex, true);
    assert.equal((loginStatus.json as Record<string, unknown>).claude, false);
    assert.equal((loginStatus.json as Record<string, unknown>).a0lite, false);
    const gotLogin = await req("POST", "/api/desktop/logins", { action: "get", name: "codex" });
    assert.equal((gotLogin.json as Record<string, unknown>).value, "{\"token\":\"abc\"}");
    await req("POST", "/api/desktop/logins", { action: "remove", name: "codex" });
    const loginStatusAfter = await req("POST", "/api/desktop/logins", { action: "status" });
    assert.equal((loginStatusAfter.json as Record<string, unknown>).codex, false);

    const usage = await req("POST", "/api/desktop/usage", {});
    assert.equal(usage.status, 200);
    const usageBody = usage.json as Record<string, unknown>;
    assert.equal(usageBody.plan, "self-hosted");
    assert.equal(usageBody.credits, 999999);
    assert.equal(usageBody.credits_limit, 999999);
    assert.equal(usageBody.threads_left, 999999);
    assert.equal(usageBody.threads_hour_left, 999999);

    const envRes = await req("POST", "/api/desktop/environment", { action: "get" });
    assert.equal(envRes.status, 200);
    const vars = (envRes.json as Record<string, unknown>).variables as { name: string; hint: string }[];
    assert.equal(vars[0]?.name, "ANTHROPIC_API_KEY");
    assert.equal(vars[0]?.hint, "…7890");

    const ta = await req("POST", "/api/desktop/thread-access", { action: "get" });
    assert.equal((ta.json as Record<string, unknown>).level, "full");
    const taLower = await req("POST", "/api/desktop/thread-access", { action: "lower", level: "read" });
    assert.equal((taLower.json as Record<string, unknown>).level, "read");
    const taNoRaise = await req("POST", "/api/desktop/thread-access", { action: "lower", level: "full" });
    assert.equal((taNoRaise.json as Record<string, unknown>).level, "read");

    const adSet = await req("POST", "/api/desktop/auto-delete", { action: "set", days: 90 });
    assert.equal((adSet.json as Record<string, unknown>).days, 90);
    const adDel = await req("POST", "/api/desktop/auto-delete", { action: "deleted" });
    assert.deepEqual(adDel.json, { threads: [] });
  });

  it("supports automations CRUD, SaaS stubs, loop templates, and passes through non-desktop paths", async () => {
    const created = await req("POST", "/api/desktop/automations", {
      action: "create",
      name: "Nightly audit",
      project: "proj_1",
      thread: "thr_1",
      prompt: "run tests",
      cron: "0 3 * * *",
      timezone: "CET",
    });
    assert.equal(created.status, 200);
    const loop = (created.json as Record<string, unknown>).automation as Record<string, unknown>;
    const id = String(loop.id);
    assert.equal(loop.name, "Nightly audit");
    assert.equal(loop.enabled, true);

    const listed = await req("POST", "/api/desktop/automations", { action: "list" });
    assert.equal(((listed.json as Record<string, unknown>).automations as unknown[]).length, 1);

    const updated = await req("POST", "/api/desktop/automations", {
      action: "update",
      id,
      enabled: false,
      name: "Paused audit",
    });
    assert.equal(((updated.json as Record<string, unknown>).automation as Record<string, unknown>).enabled, false);
    assert.equal(((updated.json as Record<string, unknown>).automation as Record<string, unknown>).name, "Paused audit");

    const ran = await req("POST", "/api/desktop/automations", { action: "run", id });
    assert.equal(((ran.json as Record<string, unknown>).automation as Record<string, unknown>).runs, 1);

    const deleted = await req("POST", "/api/desktop/automations", { action: "delete", id });
    assert.equal((deleted.json as Record<string, unknown>).deleted, true);

    for (const stub of ["popups", "leaderboard", "referrals", "wrapped", "gpu", "org", "snippets", "connectors", "config"]) {
      const res = await req("POST", `/api/desktop/${stub}`, {});
      assert.equal(res.status, 200, `stub ${stub} status`);
      assert.deepEqual(res.json, {}, `stub ${stub} body`);
    }

    const templates = await req("GET", "/loops/templates.json", undefined, null);
    assert.equal(templates.status, 200);
    assert.deepEqual(templates.json, []);

    const passthrough = await req("GET", "/api/core/health", undefined, null);
    assert.equal(passthrough.status, 404);
    assert.deepEqual(passthrough.json, { unhandled: true });
  });
});
