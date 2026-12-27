import { randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type {
  ControlPlaneState,
  LoopRecord,
  SandboxDriver,
  SandboxRecord,
} from "../../shared/types.ts";
import {
  createHistoryStore,
  formatChunkFilename,
  sanitizeSegment,
  validateChunkFilename,
} from "./history.ts";
import type { HistoryStore } from "./history.ts";
import { handleRelay } from "./relay.ts";

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 64 * 1024 * 1024;

export interface CoreApiDeps {
  state: ControlPlaneState;
  driver: Pick<SandboxDriver, "status" | "start">;
  dataDir: string;
  history?: HistoryStore;
  relayTimeoutMs?: number;
  wakeRetryCount?: number;
  wakeRetryDelayMs?: number;
  onThreadUpdate?: (sandbox: SandboxRecord, payload: Record<string, unknown>) => void;
  onDiagnostic?: (sandbox: SandboxRecord, items: unknown[]) => void;
  onReport?: (sandbox: SandboxRecord, payload: Record<string, unknown>) => void;
}

const UNSUPPORTED_SAAS_OPS = new Set([
  "hosting",
  "storage",
  "connectors",
  "snippets",
  "mac",
  "limit",
  "child",
  "launch",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(encoded.length),
  });
  res.end(encoded);
}

function sendEmpty(res: ServerResponse, status: number): void {
  res.writeHead(status, { "content-length": "0" });
  res.end();
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;

    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req, MAX_JSON_BODY_BYTES);
  if (raw.length === 0) return null;
  return JSON.parse(raw.toString("utf8"));
}

function appendJsonl(dataDir: string, subdir: string, storeId: string, lines: unknown[]): void {
  const safeStore = sanitizeSegment(storeId);
  if (!safeStore || lines.length === 0) return;
  const dir = join(dataDir, subdir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, `${safeStore}.jsonl`);
  const content = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
  appendFileSync(filePath, content, { mode: 0o600 });
}

function authenticateSandbox(req: IncomingMessage, state: ControlPlaneState): SandboxRecord | null {
  const auth = req.headers.authorization;
  const storeHeader = req.headers["x-cloudroom-store"];
  if (typeof auth !== "string" || typeof storeHeader !== "string") return null;
  const match = /^Bearer (.+)$/.exec(auth);
  if (!match) return null;
  const token = match[1];
  const storeId = storeHeader.trim();
  if (!token || !storeId) return null;

  const sandbox = state.getSandboxByStore(storeId);
  if (!sandbox) return null;
  if (!tokensEqual(token, sandbox.coreToken)) return null;
  return sandbox;
}

function handleAutomation(
  state: ControlPlaneState,
  dataDir: string,
  sandbox: SandboxRecord,
  payload: unknown,
): { status: number; body: Record<string, unknown> } {
  if (!isObject(payload) || typeof payload.action !== "string") {
    return { status: 400, body: { error: "Missing automation action." } };
  }

  const action = payload.action;
  const now = Date.now();

  if (action === "list") {
    const automations = state.listLoops().map((loop) => ({
      id: loop.id,
      project_id: loop.projectId,
      name: loop.name,
      enabled: !loop.paused,
      kind: loop.payload.kind === "wake" ? "wake" : "loop",
      schedule: loop.schedule,
      agent: loop.payload.agent ?? null,
      thread_id: loop.payload.thread_id ?? null,
      created_at: loop.createdAt,
      updated_at: loop.updatedAt,
      last_run_at: loop.lastRunAt,
    }));
    return { status: 200, body: { automations } };
  }

  if (action === "create") {
    const id = randomUUID();
    const isWake =
      (typeof payload.at === "string" || typeof payload.delay === "string") &&
      payload.new_thread !== true;
    const schedule: Record<string, unknown> = {};
    for (const key of ["cron", "timezone", "at", "delay", "webhook", "if_changed", "backoff", "max_interval"]) {
      if (key in payload && payload[key] !== undefined) {
        schedule[key] = payload[key];
      }
    }
    const loopPayload: Record<string, unknown> = {
      ...payload,
      kind: isWake ? "wake" : "loop",
      thread_id: sandbox.threadId,
    };
    if (typeof payload.harness === "string" || typeof payload.model === "string" || typeof payload.reasoning === "string") {
      loopPayload.agent = {
        provider: payload.harness ?? null,
        model: payload.model ?? null,
        reasoning: payload.reasoning ?? null,
      };
    }
    const record: LoopRecord = {
      id,
      projectId: typeof payload.project_id === "string" ? payload.project_id : sandbox.threadId,
      name: typeof payload.name === "string" ? payload.name : id,
      schedule,
      payload: loopPayload,
      paused: false,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
    };
    state.upsertLoop(record);
    return { status: 200, body: { id, ok: true } };
  }

  if (action === "report") {
    appendJsonl(dataDir, "loop-reports", sandbox.storeId, [
      { ...payload, threadId: sandbox.threadId, receivedAt: now },
    ]);
    return { status: 200, body: { ok: true, saved: true } };
  }

  if (action === "hook" || action === "wait_ci") {
    return {
      status: 501,
      body: { error: `Automation action '${action}' is not supported in self-hosted mode.` },
    };
  }

  const id = typeof payload.id === "string" ? payload.id : "";
  if (!id) {
    return { status: 400, body: { error: "Missing automation id." } };
  }

  const existing = state.getLoop(id);
  if (!existing) {
    return { status: 404, body: { error: "Automation not found." } };
  }

  if (action === "delete") {
    if (payload.kind === "wake" && existing.payload.kind !== "wake") {
      return { status: 404, body: { error: "Wake event not found." } };
    }
    state.deleteLoop(id);
    return { status: 200, body: { id, ok: true } };
  }

  if (action === "pause") {
    state.upsertLoop({ ...existing, paused: true, updatedAt: now });
    return { status: 200, body: { id, ok: true } };
  }

  if (action === "resume") {
    state.upsertLoop({ ...existing, paused: false, updatedAt: now });
    return { status: 200, body: { id, ok: true } };
  }

  if (action === "run") {
    state.upsertLoop({ ...existing, paused: false, lastRunAt: now, updatedAt: now });
    return { status: 200, body: { id, ok: true, queued: true } };
  }

  if (action === "runs") {
    return { status: 200, body: { id, runs: [] } };
  }

  if (action === "update") {
    const nextSchedule: Record<string, unknown> = { ...existing.schedule };
    for (const key of ["cron", "timezone", "at", "delay", "if_changed", "backoff", "max_interval"]) {
      if (key in payload) {
        if (payload[key] === null) {
          delete nextSchedule[key];
        } else if (payload[key] !== undefined) {
          nextSchedule[key] = payload[key];
        }
      }
    }
    const nextPayload: Record<string, unknown> = { ...existing.payload, ...payload };
    const updated: LoopRecord = {
      ...existing,
      name: typeof payload.name === "string" ? payload.name : existing.name,
      schedule: nextSchedule,
      payload: nextPayload,
      updatedAt: now,
    };
    state.upsertLoop(updated);
    return { status: 200, body: { id, ok: true } };
  }

  return { status: 400, body: { error: "Unknown automation action." } };
}

export function createCoreApiRouter(
  deps: CoreApiDeps,
): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const history = deps.history ?? createHistoryStore(deps.dataDir);

  return async (req, res, url) => {
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    // Presigned-style chunk upload endpoint: PUT /files/<store>/<session>/<first>-<last>.jsonl.gz
    if (pathname.startsWith("/files/")) {
      if (method !== "PUT") {
        sendJson(res, 405, { error: "Method not allowed." });
        return true;
      }

      const rawParts = pathname.slice("/files/".length).split("/");
      if (rawParts.length !== 3) {
        sendJson(res, 400, { error: "Invalid file path." });
        return true;
      }

      let store: string;
      let session: string;
      let filename: string;
      try {
        store = decodeURIComponent(rawParts[0]);
        session = decodeURIComponent(rawParts[1]);
        filename = decodeURIComponent(rawParts[2]);
      } catch {
        sendJson(res, 400, { error: "Invalid file path encoding." });
        return true;
      }

      const safeStore = sanitizeSegment(store);
      const safeSession = sanitizeSegment(session);
      const safeFile = validateChunkFilename(filename);
      if (!safeStore || !safeSession || !safeFile) {
        sendJson(res, 400, { error: "Invalid file path." });
        return true;
      }

      if (!deps.state.getSandboxByStore(safeStore)) {
        sendJson(res, 404, { error: "Unknown store." });
        return true;
      }

      let data: Buffer;
      try {
        data = await readRawBody(req, MAX_UPLOAD_BODY_BYTES);
      } catch (err) {
        if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
          sendJson(res, 413, { error: "Chunk too large." });
          return true;
        }
        throw err;
      }

      const ifNoneMatchHeader = req.headers["if-none-match"];
      const ifNoneMatch = typeof ifNoneMatchHeader === "string" ? ifNoneMatchHeader.trim() : undefined;
      const result = history.putChunk(safeStore, safeSession, safeFile, data, ifNoneMatch);
      if (result.status === 412) {
        sendEmpty(res, 412);
        return true;
      }
      if (result.status !== 200) {
        sendJson(res, result.status, { error: result.error ?? "Upload failed." });
        return true;
      }
      sendEmpty(res, 200);
      return true;
    }

    if (!pathname.startsWith("/api/core/")) {
      return false;
    }

    const sandbox = authenticateSandbox(req, deps.state);
    if (!sandbox) {
      sendJson(res, 401, { error: "This Core is not signed in to Cloudroom." });
      return true;
    }

    const op = pathname.slice("/api/core/".length);
    if (!op || op.includes("/") || op.includes("..")) {
      sendJson(res, 404, { error: "Not found." });
      return true;
    }

    if (method === "GET" && op === "records") {
      const session = url.searchParams.get("session") ?? "";
      const safeSession = sanitizeSegment(session);
      if (!safeSession) {
        sendJson(res, 400, { error: "Invalid session." });
        return true;
      }
      const afterRaw = url.searchParams.get("after") ?? "0";
      const limitRaw = url.searchParams.get("limit") ?? "1000";
      const after = Number.parseInt(afterRaw, 10);
      const limit = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(after) || after < 0 || !Number.isFinite(limit) || limit < 1) {
        sendJson(res, 400, { error: "Invalid pagination parameters." });
        return true;
      }
      const page = history.readRecords(sandbox.storeId, safeSession, after, limit);
      sendJson(res, 200, { records: page.records, more: page.more });
      return true;
    }

    if (method === "GET" && op === "children") {
      const includeArchived = url.searchParams.get("archived") === "1";
      const children = deps.state.listChildren(sandbox.threadId).map((child) => ({
        id: child.threadId,
        title: null,
        state: "running",
        parent: child.parentThreadId,
      }));
      sendJson(res, 200, {
        thread: sandbox.threadId,
        archived: includeArchived ? false : undefined,
        children,
      });
      return true;
    }

    if (UNSUPPORTED_SAAS_OPS.has(op)) {
      sendJson(res, 404, { error: `Operation '${op}' is not supported in self-hosted mode.` });
      return true;
    }

    if (method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed." });
      return true;
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
        sendJson(res, 413, { error: "Request body too large." });
        return true;
      }
      sendJson(res, 400, { error: "Invalid JSON body." });
      return true;
    }

    if (op === "uploads") {
      if (!isObject(payload) || !Array.isArray(payload.chunks)) {
        sendJson(res, 400, { error: "Invalid chunks payload." });
        return true;
      }
      const host = req.headers.host;
      if (!host) {
        sendJson(res, 400, { error: "Missing Host header." });
        return true;
      }
      const protoHeader = req.headers["x-forwarded-proto"];
      const proto = typeof protoHeader === "string" && protoHeader.trim() === "https" ? "https" : "http";
      const uploads: Array<{ url: string }> = [];
      for (const item of payload.chunks) {
        if (!isObject(item)) {
          sendJson(res, 400, { error: "Invalid chunk descriptor." });
          return true;
        }
        const safeSession = typeof item.session === "string" ? sanitizeSegment(item.session) : null;
        const first = typeof item.first === "number" && Number.isInteger(item.first) && item.first >= 0 ? item.first : -1;
        const last = typeof item.last === "number" && Number.isInteger(item.last) && item.last >= first ? item.last : -1;
        if (!safeSession || first < 0 || last < 0) {
          sendJson(res, 400, { error: "Invalid chunk descriptor." });
          return true;
        }
        const filename = formatChunkFilename(first, last);
        uploads.push({
          url: `${proto}://${host}/files/${encodeURIComponent(sandbox.storeId)}/${encodeURIComponent(safeSession)}/${filename}`,
        });
      }
      sendJson(res, 200, { uploads });
      return true;
    }

    if (op === "diagnostics") {
      if (!Array.isArray(payload)) {
        sendJson(res, 400, { error: "Expected a JSON array of diagnostics." });
        return true;
      }
      appendJsonl(deps.dataDir, "diagnostics", sandbox.storeId, payload);
      deps.onDiagnostic?.(sandbox, payload);
      sendJson(res, 200, { saved: payload.length });
      return true;
    }

    if (op === "report") {
      if (!isObject(payload)) {
        sendJson(res, 400, { error: "Invalid report payload." });
        return true;
      }
      appendJsonl(deps.dataDir, "reports", sandbox.storeId, [
        { ...payload, threadId: sandbox.threadId, receivedAt: Date.now() },
      ]);
      deps.onReport?.(sandbox, payload);
      sendJson(res, 200, { sent: true });
      return true;
    }

    if (op === "thread") {
      if (!isObject(payload) || typeof payload.session !== "string") {
        sendJson(res, 400, { error: "Invalid thread payload." });
        return true;
      }
      const currentSession = deps.state.getThreadSession(sandbox.storeId);
      const step = isObject(payload.continue) ? payload.continue : null;
      const nextSession = step && typeof step.session === "string" ? step.session : null;

      if (step && nextSession && currentSession === nextSession) {
        sendJson(res, 200, { applied: true });
        return true;
      }
      if (currentSession !== payload.session) {
        sendJson(res, 409, { error: "This session is not the thread's." });
        return true;
      }
      if (step && nextSession) {
        deps.state.setThreadSession(sandbox.storeId, nextSession);
      }
      appendJsonl(deps.dataDir, "thread-reports", sandbox.storeId, [
        { ...payload, threadId: sandbox.threadId, receivedAt: Date.now() },
      ]);
      deps.onThreadUpdate?.(sandbox, payload);
      sendJson(res, 200, { applied: true });
      return true;
    }

    if (op === "relay") {
      const result = await handleRelay(
        {
          state: deps.state,
          driver: deps.driver,
          relayTimeoutMs: deps.relayTimeoutMs,
          wakeRetryCount: deps.wakeRetryCount,
          wakeRetryDelayMs: deps.wakeRetryDelayMs,
          onPin: (target, requestId) => {
            appendJsonl(deps.dataDir, "thread-reports", target.storeId, [
              { pinned: true, request_id: requestId, threadId: target.threadId, receivedAt: Date.now() },
            ]);
          },
        },
        sandbox,
        payload,
      );
      sendJson(res, result.status, result.body);
      return true;
    }

    if (op === "automation") {
      const result = handleAutomation(deps.state, deps.dataDir, sandbox, payload);
      sendJson(res, result.status, result.body);
      return true;
    }

    if (op === "push") {
      sendJson(res, 404, { error: "Push notifications are not supported in self-hosted mode." });
      return true;
    }

    sendJson(res, 404, { error: "Not found." });
    return true;
  };
}
