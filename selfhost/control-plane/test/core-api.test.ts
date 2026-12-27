import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import type {
  ControlPlaneState,
  LoopRecord,
  SandboxDriver,
  SandboxRecord,
  SandboxState,
} from "../../shared/types.ts";
import { loadConfig } from "../src/config.ts";
import { createCoreApiRouter } from "../src/core-api/routes.ts";

function makeMemoryState(): ControlPlaneState {
  const sandboxes = new Map<string, SandboxRecord>();
  const loops = new Map<string, LoopRecord>();
  const threadSessions = new Map<string, string>();
  let envVars: Record<string, string> = {};
  const logins: Record<string, unknown> = {};
  let settings: Record<string, unknown> = {};

  return {
    getSandbox: (threadId) => sandboxes.get(threadId) ?? null,
    getSandboxByStore: (storeId) =>
      [...sandboxes.values()].find((s) => s.storeId === storeId) ?? null,
    getSandboxByName: (sandboxName) =>
      [...sandboxes.values()].find((s) => s.sandboxName === sandboxName) ?? null,
    listSandboxes: () => [...sandboxes.values()],
    upsertSandbox: (record) => {
      sandboxes.set(record.threadId, record);
      return record;
    },
    deleteSandbox: (threadId) => sandboxes.delete(threadId),
    listChildren: (parentThreadId) =>
      [...sandboxes.values()].filter((s) => s.parentThreadId === parentThreadId),
    getEnvVars: () => ({ ...envVars }),
    setEnvVars: (vars) => {
      envVars = { ...vars };
    },
    getLogins: () => ({ ...logins }),
    setLogin: (name, value) => {
      logins[name] = value;
    },
    removeLogin: (name) => {
      delete logins[name];
    },
    listLoops: () => [...loops.values()],
    getLoop: (id) => loops.get(id) ?? null,
    upsertLoop: (loop) => {
      loops.set(loop.id, loop);
      return loop;
    },
    deleteLoop: (id) => loops.delete(id),
    getThreadSession: (storeId) => threadSessions.get(storeId) ?? null,
    setThreadSession: (storeId, sessionId) => {
      threadSessions.set(storeId, sessionId);
    },
    getSettings: () => ({ ...settings }),
    patchSettings: (patch) => {
      settings = { ...settings, ...patch };
      return { ...settings };
    },
  };
}

function makeSandbox(overrides: Partial<SandboxRecord> = {}): SandboxRecord {
  const now = Date.now();
  return {
    threadId: "thr_parent1",
    sandboxName: "cr-parent1",
    corePort: 20001,
    coreUrl: "http://127.0.0.1:20001",
    coreToken: "tok_parent_secret_1234567890",
    storeId: "store_parent1",
    sessionId: "cr_sess_p1",
    parentThreadId: null,
    environmentId: null,
    secrets: null,
    allowMac: false,
    gpuAttached: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const cleanupPaths: string[] = [];
const cleanupServers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cloudroom-core-api-test-"));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const s = cleanupServers.pop()!;
    await closeServer(s);
  }
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop()!;
    rmSync(p, { recursive: true, force: true });
  }
});

async function startControlPlane(
  state: ControlPlaneState,
  driver: Pick<SandboxDriver, "status" | "start">,
  dataDir: string,
): Promise<string> {
  const router = createCoreApiRouter({
    state,
    driver,
    dataDir,
    wakeRetryCount: 2,
    wakeRetryDelayMs: 10,
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const handled = await router(req, res, url);
    if (!handled) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found." }));
    }
  });
  cleanupServers.push(server);
  return listen(server);
}

function makeFakeDriver(states: Map<string, SandboxState>): {
  driver: Pick<SandboxDriver, "status" | "start">;
  started: string[];
} {
  const started: string[] = [];
  return {
    started,
    driver: {
      async status(name) {
        return states.get(name) ?? "missing";
      },
      async start(name) {
        started.push(name);
        states.set(name, "running");
      },
    },
  };
}

function authHeaders(sandbox: SandboxRecord): Record<string, string> {
  return {
    authorization: `Bearer ${sandbox.coreToken}`,
    "x-cloudroom-store": sandbox.storeId,
    "content-type": "application/json",
  };
}

describe("config.ts", () => {
  it("auto-generates persistent accountId and 64-char desktopToken with mode 0600", () => {
    const dataDir = makeTempDir();
    const cfg1 = loadConfig({ CLOUDROOM_CONTROL_PLANE_DATA_DIR: dataDir });
    const cfg2 = loadConfig({ CLOUDROOM_CONTROL_PLANE_DATA_DIR: dataDir });

    assert.equal(cfg1.listenHost, "127.0.0.1");
    assert.equal(cfg1.listenPort, 9860);
    assert.equal(cfg1.coreCallbackUrl, "http://10.244.0.1:9860/api/core");
    assert.equal(cfg1.sandboxTemplate, "cloudroom-sandbox");
    assert.deepEqual(cfg1.sandboxProfiles, ["cloudroom-sandbox"]);
    assert.equal(cfg1.sandboxMemoryLimit, "8GiB");
    assert.equal(cfg1.sandboxCpuLimit, "4");
    assert.equal(cfg1.sandboxPidsLimit, "8192");
    assert.equal(cfg1.attachGpuByDefault, false);
    assert.match(cfg1.accountId, /^[0-9a-f-]{36}$/);
    assert.match(cfg1.desktopToken, /^[0-9a-f]{64}$/);
    assert.equal(cfg1.accountId, cfg2.accountId);
    assert.equal(cfg1.desktopToken, cfg2.desktopToken);

    const mode = statSync(join(dataDir, "control-plane.json")).mode & 0o777;
    assert.equal(mode, 0o600);
  });
});

describe("core-api router", () => {
  it("rejects missing, wrong token, or wrong store with 401", async () => {
    const dataDir = makeTempDir();
    const state = makeMemoryState();
    const sandbox = makeSandbox();
    state.upsertSandbox(sandbox);
    const { driver } = makeFakeDriver(new Map());
    const base = await startControlPlane(state, driver, dataDir);

    const r1 = await fetch(`${base}/api/core/records?session=cr_s1`);
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${base}/api/core/records?session=cr_s1`, {
      headers: {
        authorization: "Bearer wrong_token",
        "x-cloudroom-store": sandbox.storeId,
      },
    });
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${base}/api/core/records?session=cr_s1`, {
      headers: {
        authorization: `Bearer ${sandbox.coreToken}`,
        "x-cloudroom-store": "wrong_store",
      },
    });
    assert.equal(r3.status, 401);
  });

  it("handles chunk uploads, If-None-Match: * 412, deduplicated gzip replay, and pagination", async () => {
    const dataDir = makeTempDir();
    const state = makeMemoryState();
    const sandbox = makeSandbox();
    state.upsertSandbox(sandbox);
    const { driver } = makeFakeDriver(new Map());
    const base = await startControlPlane(state, driver, dataDir);

    // Ask for upload links for two overlapping chunks.
    const linksRes = await fetch(`${base}/api/core/uploads`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({
        chunks: [
          { session: "cr_s1", first: 1, last: 3 },
          { session: "cr_s1", first: 3, last: 4 },
        ],
      }),
    });
    assert.equal(linksRes.status, 200);
    const linksJson = (await linksRes.json()) as { uploads: Array<{ url: string }> };
    assert.equal(linksJson.uploads.length, 2);

    const chunk1 = gzipSync(
      [
        JSON.stringify({ sequence: 1, session_id: "cr_s1", kind: "a", data: { v: 1 } }),
        JSON.stringify({ sequence: 2, session_id: "cr_s1", kind: "b", data: { v: 2 } }),
        JSON.stringify({ sequence: 3, session_id: "cr_s1", kind: "c", data: { v: 3 } }),
      ].join("\n") + "\n",
    );
    const chunk2 = gzipSync(
      [
        JSON.stringify({ sequence: 3, session_id: "cr_s1", kind: "c_dup", data: { v: 99 } }),
        JSON.stringify({ sequence: 4, session_id: "cr_s1", kind: "d", data: { v: 4 } }),
      ].join("\n") + "\n",
    );

    const put1 = await fetch(linksJson.uploads[0].url, {
      method: "PUT",
      headers: { "content-type": "application/gzip", "if-none-match": "*" },
      body: chunk1,
    });
    assert.equal(put1.status, 200);

    // Re-upload with If-None-Match: * must return 412.
    const put1Dup = await fetch(linksJson.uploads[0].url, {
      method: "PUT",
      headers: { "content-type": "application/gzip", "if-none-match": "*" },
      body: chunk1,
    });
    assert.equal(put1Dup.status, 412);

    const put2 = await fetch(linksJson.uploads[1].url, {
      method: "PUT",
      headers: { "content-type": "application/gzip", "if-none-match": "*" },
      body: chunk2,
    });
    assert.equal(put2.status, 200);

    // Paginate after=0, limit=2 -> sequences 1, 2, more=true.
    const page1Res = await fetch(`${base}/api/core/records?session=cr_s1&after=0&limit=2`, {
      headers: authHeaders(sandbox),
    });
    assert.equal(page1Res.status, 200);
    const page1 = (await page1Res.json()) as {
      records: Array<{ sequence: number; kind: string }>;
      more: boolean;
    };
    assert.equal(page1.more, true);
    assert.deepEqual(
      page1.records.map((r) => r.sequence),
      [1, 2],
    );

    // Paginate after=2, limit=5 -> sequences 3 (original kept), 4, more=false.
    const page2Res = await fetch(`${base}/api/core/records?session=cr_s1&after=2&limit=5`, {
      headers: authHeaders(sandbox),
    });
    assert.equal(page2Res.status, 200);
    const page2 = (await page2Res.json()) as {
      records: Array<{ sequence: number; kind: string }>;
      more: boolean;
    };
    assert.equal(page2.more, false);
    assert.deepEqual(
      page2.records.map((r) => [r.sequence, r.kind]),
      [
        [3, "c"],
        [4, "d"],
      ],
    );

    // Reject path traversal on /files/.
    const traversal = await fetch(`${base}/files/${sandbox.storeId}/..%2Fevil/00000000000000000001-00000000000000000001.jsonl.gz`, {
      method: "PUT",
      body: chunk1,
    });
    assert.equal(traversal.status, 400);
  });

  it("handles /api/core/thread continue switches, idempotent retry, and 409 conflict", async () => {
    const dataDir = makeTempDir();
    const state = makeMemoryState();
    const sandbox = makeSandbox();
    state.upsertSandbox(sandbox);
    state.setThreadSession(sandbox.storeId, "cr_s1");
    const { driver } = makeFakeDriver(new Map());
    const base = await startControlPlane(state, driver, dataDir);

    // Wrong current session -> 409.
    const mismatch = await fetch(`${base}/api/core/thread`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ request_id: "r1", session: "cr_wrong", title: "Nope" }),
    });
    assert.equal(mismatch.status, 409);

    // Valid continue switch cr_s1 -> cr_s2.
    const sw = await fetch(`${base}/api/core/thread`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({
        request_id: "continue_s2",
        session: "cr_s1",
        wake: "w1",
        continue: { session: "cr_s2", harness: "codex", model: "gpt-5" },
      }),
    });
    assert.equal(sw.status, 200);
    assert.deepEqual(await sw.json(), { applied: true });
    assert.equal(state.getThreadSession(sandbox.storeId), "cr_s2");

    // Idempotent retry of the same continue switch -> still 200.
    const swRetry = await fetch(`${base}/api/core/thread`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({
        request_id: "continue_s2",
        session: "cr_s1",
        wake: "w1",
        continue: { session: "cr_s2", harness: "codex", model: "gpt-5" },
      }),
    });
    assert.equal(swRetry.status, 200);

    // Non-continue update on old session cr_s1 -> 409.
    const stale = await fetch(`${base}/api/core/thread`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ request_id: "r2", session: "cr_s1", title: "Old" }),
    });
    assert.equal(stale.status, 409);
  });

  it("relays to mock target Core, wakes stopped sandbox, and returns 410 for missing parent", async () => {
    const dataDir = makeTempDir();
    const state = makeMemoryState();

    const received: Array<{ url: string; auth: string | undefined; sender: string | undefined; body: Record<string, unknown> }> = [];
    const targetCore = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      received.push({
        url: req.url || "",
        auth: req.headers.authorization,
        sender: typeof req.headers["x-cloudroom-sender"] === "string" ? req.headers["x-cloudroom-sender"] : undefined,
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cr_sess_p1", state: "queued" }));
    });
    cleanupServers.push(targetCore);
    const targetCoreUrl = await listen(targetCore);

    const parent = makeSandbox({
      threadId: "thr_parent1",
      sandboxName: "cr-parent1",
      storeId: "store_parent1",
      sessionId: "cr_sess_p1",
      coreUrl: targetCoreUrl,
      coreToken: "tok_parent_target",
    });
    const child = makeSandbox({
      threadId: "thr_child1",
      sandboxName: "cr-child1",
      storeId: "store_child1",
      sessionId: "cr_sess_c1",
      parentThreadId: "thr_parent1",
      coreToken: "tok_child_sender",
    });
    const orphan = makeSandbox({
      threadId: "thr_orphan1",
      sandboxName: "cr-orphan1",
      storeId: "store_orphan1",
      sessionId: "cr_sess_o1",
      parentThreadId: "thr_on_laptop",
      coreToken: "tok_orphan_sender",
    });
    state.upsertSandbox(parent);
    state.upsertSandbox(child);
    state.upsertSandbox(orphan);
    state.setThreadSession(parent.storeId, "cr_sess_p1");

    const states = new Map<string, SandboxState>([
      ["cr-parent1", "stopped"],
      ["cr-child1", "running"],
      ["cr-orphan1", "running"],
    ]);
    const { driver, started } = makeFakeDriver(states);
    const base = await startControlPlane(state, driver, dataDir);

    // Child tells parent -> wakes stopped cr-parent1 and forwards strictly allowed fields.
    const tellRes = await fetch(`${base}/api/core/relay`, {
      method: "POST",
      headers: authHeaders(child),
      body: JSON.stringify({
        action: "tell",
        thread: "parent",
        text: "hello parent",
        request_id: "relay_123",
        label: false,
        parent: true,
      }),
    });
    assert.equal(tellRes.status, 200);
    assert.deepEqual(started, ["cr-parent1"]);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/v1/sessions/cr_sess_p1/relay");
    assert.equal(received[0].auth, "Bearer tok_parent_target");
    assert.equal(received[0].sender, "thr_child1");
    assert.deepEqual(received[0].body, {
      request_id: "relay_123",
      action: "tell",
      text: "hello parent",
    });

    // Orphan tells local/host parent with no sandbox -> 410 with exact Core PARENT_ON_COMPUTER message.
    const orphanRes = await fetch(`${base}/api/core/relay`, {
      method: "POST",
      headers: authHeaders(orphan),
      body: JSON.stringify({
        action: "tell",
        thread: "parent",
        text: "ping laptop",
        request_id: "relay_456",
        label: false,
        parent: true,
      }),
    });
    assert.equal(orphanRes.status, 410);
    const orphanJson = (await orphanRes.json()) as { error: string };
    assert.equal(
      orphanJson.error,
      "Not delivered: your parent runs on the user's computer, which this message can't reach. It still gets your reply when this turn ends.",
    );
  });

  it("handles /api/core/automation CRUD and /api/core/diagnostics + /api/core/report + unsupported routes", async () => {
    const dataDir = makeTempDir();
    const state = makeMemoryState();
    const sandbox = makeSandbox();
    state.upsertSandbox(sandbox);
    const { driver } = makeFakeDriver(new Map());
    const base = await startControlPlane(state, driver, dataDir);

    // Create automation.
    const createRes = await fetch(`${base}/api/core/automation`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({
        action: "create",
        name: "Check CI",
        prompt: "Check status",
        cron: "0 * * * *",
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { id: string; ok: boolean };
    assert.equal(created.ok, true);
    assert.match(created.id, /^[0-9a-f-]{36}$/);

    // List automations.
    const listRes = await fetch(`${base}/api/core/automation`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ action: "list" }),
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { automations: Array<{ id: string; enabled: boolean }> };
    assert.equal(listed.automations.length, 1);
    assert.equal(listed.automations[0].id, created.id);
    assert.equal(listed.automations[0].enabled, true);

    // Pause, resume, delete.
    const pauseRes = await fetch(`${base}/api/core/automation`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ action: "pause", id: created.id }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(state.getLoop(created.id)?.paused, true);

    const resumeRes = await fetch(`${base}/api/core/automation`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ action: "resume", id: created.id }),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(state.getLoop(created.id)?.paused, false);

    const delRes = await fetch(`${base}/api/core/automation`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ action: "delete", id: created.id }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(state.getLoop(created.id), null);

    // Diagnostics.
    const diagRes = await fetch(`${base}/api/core/diagnostics`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify([{ level: "warn", msg: "slow" }, { level: "info", msg: "ok" }]),
    });
    assert.equal(diagRes.status, 200);
    assert.deepEqual(await diagRes.json(), { saved: 2 });
    const diagContent = readFileSync(join(dataDir, "diagnostics", `${sandbox.storeId}.jsonl`), "utf8");
    assert.equal(diagContent.trim().split("\n").length, 2);

    // Report.
    const reportRes = await fetch(`${base}/api/core/report`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({ message: "nice", context: { step: 1 } }),
    });
    assert.equal(reportRes.status, 200);
    assert.deepEqual(await reportRes.json(), { sent: true });

    // Unsupported SaaS route returns clean 404 JSON.
    const hostingRes = await fetch(`${base}/api/core/hosting`, {
      method: "POST",
      headers: authHeaders(sandbox),
      body: JSON.stringify({}),
    });
    assert.equal(hostingRes.status, 404);
    const hostingJson = (await hostingRes.json()) as { error: string };
    assert.match(hostingJson.error, /not supported/i);
  });
});
