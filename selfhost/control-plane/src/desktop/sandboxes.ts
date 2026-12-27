/**
 * /api/desktop/sandboxes action handlers.
 * Matches viewSchema, awakeSchema, secretsAnswerSchema, threadPageSchema,
 * and planUsage schemas in gui/apps/server/src/services/cloudroom/sandboxes.ts.
 */

import { createHash, randomBytes } from "node:crypto";
import type {
  ControlPlaneConfig,
  ControlPlaneState,
  SandboxDriver,
  SandboxRecord,
  SandboxState,
} from "../../../shared/types.ts";

export interface SandboxHandlerDeps {
  config: ControlPlaneConfig;
  state: ControlPlaneState;
  driver: SandboxDriver;
}

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
}

const SESSION_RE = /^cr_[A-Za-z0-9_-]{1,80}$/;

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArrayOrNull(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
    } catch {
      return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  if (Array.isArray(value)) return value.filter((x): x is string => typeof x === "string");
  return null;
}

/** LXC-safe DNS label (lowercase [a-z0-9-], max 63 chars). */
export function sandboxNameForThread(threadId: string): string {
  const slug = threadId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const candidate = `cr-${slug || "sandbox"}`;
  if (candidate.length <= 63) return candidate;
  const hash = createHash("sha256").update(threadId).digest("hex").slice(0, 8);
  return `${candidate.slice(0, 54).replace(/-+$/, "")}-${hash}`;
}

function makeStoreId(threadId: string): string {
  const hash = createHash("sha256").update(threadId).digest("hex").slice(0, 16);
  return `st_${hash}`;
}

function makeCoreToken(): string {
  return randomBytes(32).toString("hex");
}

function normalizeSessionId(candidate: unknown, fallbackStoreId: string): string {
  if (typeof candidate === "string" && SESSION_RE.test(candidate)) return candidate;
  const cleaned = fallbackStoreId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 77);
  return `cr_${cleaned}`;
}

function buildCoreEnv(
  config: ControlPlaneConfig,
  state: ControlPlaneState,
  storeId: string,
  coreToken: string,
  secrets: string[] | null,
): Record<string, string> {
  const env: Record<string, string> = {};
  const saved = state.getEnvVars();
  for (const [k, v] of Object.entries(saved)) {
    if (secrets === null || secrets.includes(k)) {
      env[k] = v;
    }
  }
  // Core control variables always take precedence.
  env.CLOUDROOM_LISTEN = "127.0.0.1:9840";
  env.CLOUDROOM_STORE = storeId;
  env.CLOUDROOM_API_URL = config.coreCallbackUrl;
  env.CLOUDROOM_TOKEN = coreToken;
  return env;
}

function buildReach(record: SandboxRecord): Record<string, unknown> {
  const restrictedEnv = Boolean(record.environmentId);
  const allowMac = restrictedEnv ? false : record.allowMac;
  return {
    keys: record.secrets,
    environment: record.environmentId,
    allow_mac: allowMac,
    mac_jobs: allowMac,
    unlockable: record.secrets !== null || !record.allowMac,
  };
}

function buildView(
  thread: string,
  viewState: "new" | "awake" | "asleep" | "archived" | "deleted" | "failed",
  record: SandboxRecord | null,
  startup?: { source: "spare" | "image" | "template" | "backup" | "resume" | "restart" | "reuse"; duration_ms: number },
): Record<string, unknown> {
  const view: Record<string, unknown> = {
    thread,
    state: viewState,
    generation: 1,
    issue: null,
    vps: true,
  };
  if (viewState === "awake" && record) {
    view.origin = record.coreUrl;
    view.coreUrl = record.coreUrl;
    view.token = record.coreToken;
    view.reach = buildReach(record);
  }
  if (startup) {
    view.startup = startup;
  }
  return view;
}

export function unlimitedUsageResponse(): Record<string, unknown> {
  return {
    plan: "self-hosted",
    credits: 999999,
    credits_limit: 999999,
    resets_at: null,
    extra_credits: 0,
    extra_credits_total: 0,
    call_eligible: true,
    threads_left: 999999,
    threads_hour_left: 999999,
    recheck_seconds: 600,
    burning: [],
  };
}

export function createSandboxController(deps: SandboxHandlerDeps) {
  const { config, state, driver } = deps;
  const inFlightWakes = new Map<string, Promise<HttpResult>>();

  async function safeStatus(name: string): Promise<SandboxState> {
    try {
      return await driver.status(name);
    } catch {
      return "missing";
    }
  }

  async function ensureSandboxAwake(thread: string, body: Record<string, unknown>): Promise<HttpResult> {
    const startedAt = Date.now();
    const existing = state.getSandbox(thread);
    const sandboxName = existing?.sandboxName ?? sandboxNameForThread(thread);
    const currentStatus = await safeStatus(sandboxName);

    let record: SandboxRecord;
    let source: "reuse" | "resume" | "template";

    if (existing && currentStatus === "running") {
      source = "reuse";
      const now = Date.now();
      record = state.upsertSandbox({
        ...existing,
        sessionId: asNullableString(body.session) ?? existing.sessionId,
        parentThreadId: asNullableString(body.parent) ?? existing.parentThreadId,
        updatedAt: now,
      });
    } else if (existing && currentStatus === "stopped") {
      source = "resume";
      await driver.start(sandboxName);
      const now = Date.now();
      record = state.upsertSandbox({
        ...existing,
        sessionId: asNullableString(body.session) ?? existing.sessionId,
        parentThreadId: asNullableString(body.parent) ?? existing.parentThreadId,
        updatedAt: now,
      });
    } else {
      source = "template";
      const usedPorts = state.listSandboxes().map((s) => s.corePort);
      const corePort = await driver.allocatePort(usedPorts);
      const coreToken = makeCoreToken();
      const storeId = existing?.storeId ?? makeStoreId(thread);
      const secrets = existing
        ? existing.secrets
        : asStringArrayOrNull(body.secrets);
      const environmentId = existing
        ? existing.environmentId
        : asNullableString(body.environment_id);
      const allowMac = existing
        ? existing.allowMac
        : typeof body.allow_mac === "boolean"
          ? body.allow_mac
          : true;
      const attachGpu = existing?.gpuAttached ?? config.attachGpuByDefault;
      const coreEnv = buildCoreEnv(config, state, storeId, coreToken, secrets);

      const created = await driver.create(sandboxName, {
        template: config.sandboxTemplate,
        corePort,
        coreEnv,
        profiles: config.sandboxProfiles,
        memoryLimit: config.sandboxMemoryLimit,
        cpuLimit: config.sandboxCpuLimit,
        pidsLimit: config.sandboxPidsLimit,
        attachGpu,
        storagePool: config.storagePool,
        labels: {
          "user.cloudroom.thread": thread,
          "user.cloudroom.store": storeId,
        },
      });

      if ((await safeStatus(created.name)) !== "running") {
        await driver.start(created.name);
      }

      const now = Date.now();
      const coreUrl = `http://127.0.0.1:${created.corePort}`;
      record = state.upsertSandbox({
        threadId: thread,
        sandboxName: created.name,
        corePort: created.corePort,
        coreUrl,
        coreToken,
        storeId,
        sessionId: asNullableString(body.session) ?? existing?.sessionId ?? null,
        parentThreadId: asNullableString(body.parent) ?? existing?.parentThreadId ?? null,
        environmentId,
        secrets,
        allowMac,
        gpuAttached: attachGpu,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
    }

    if (record.sessionId) {
      state.setThreadSession(record.storeId, record.sessionId);
    }

    return {
      status: 200,
      body: buildView(thread, "awake", record, {
        source,
        duration_ms: Math.max(0, Date.now() - startedAt),
      }),
    };
  }

  async function handleAction(body: Record<string, unknown>): Promise<HttpResult> {
    const action = typeof body.action === "string" ? body.action : "";

    switch (action) {
      case "wake": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const thread = body.thread;
        const existingPromise = inFlightWakes.get(thread);
        if (existingPromise) return existingPromise;
        const pending = ensureSandboxAwake(thread, body).finally(() => {
          inFlightWakes.delete(thread);
        });
        inFlightWakes.set(thread, pending);
        return pending;
      }

      case "awake": {
        const records = state.listSandboxes();
        const sandboxes: { thread: string; origin: string; token: string }[] = [];
        for (const rec of records) {
          if ((await safeStatus(rec.sandboxName)) === "running") {
            sandboxes.push({
              thread: rec.threadId,
              origin: rec.coreUrl,
              token: rec.coreToken,
            });
          }
        }
        return {
          status: 200,
          body: {
            sandboxes,
            runs: [],
            recheck_ms: 15_000,
          },
        };
      }

      case "lookup": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (!rec) {
          return { status: 200, body: buildView(body.thread, "new", null) };
        }
        const status = await safeStatus(rec.sandboxName);
        if (status === "running") {
          return { status: 200, body: buildView(body.thread, "awake", rec) };
        }
        if (status === "stopped") {
          return { status: 200, body: buildView(body.thread, "asleep", rec) };
        }
        return { status: 200, body: buildView(body.thread, "new", null) };
      }

      case "mode": {
        return {
          status: 200,
          body: {
            sandboxes: true,
            limited: false,
            queue: null,
            region_blocked: false,
            capacity: null,
            plan: "self-hosted",
            preload: false,
            failed_renewal: null,
            recheck_ms: 300_000,
          },
        };
      }

      case "usage": {
        return { status: 200, body: unlimitedUsageResponse() };
      }

      case "usage_wave": {
        return { status: 200, body: { wave: null } };
      }

      case "usage_view": {
        return {
          status: 200,
          body: {
            plan: "self-hosted",
            credits: 999999,
            credits_limit: 999999,
            threads_left: 999999,
            threads_hour_left: 999999,
            rows: [],
          },
        };
      }

      case "thread_credits": {
        return {
          status: 200,
          body: {
            since: new Date().toISOString(),
            credits: 0,
            minutes: [],
            gpu: [],
          },
        };
      }

      case "capabilities": {
        return { status: 200, body: { capabilities: null } };
      }

      case "warm": {
        return { status: 200, body: { ok: true, recheck_ms: 300_000 } };
      }

      case "secrets": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (!rec) {
          return {
            status: 200,
            body: {
              secrets: null,
              keys: null,
              allow_mac: false,
              mac_jobs: false,
              found: false,
              environment: null,
              unlockable: false,
            },
          };
        }
        const restrictedEnv = Boolean(rec.environmentId);
        const allowMac = restrictedEnv ? false : rec.allowMac;
        return {
          status: 200,
          body: {
            secrets: restrictedEnv ? [] : rec.secrets,
            keys: rec.secrets,
            allow_mac: allowMac,
            mac_jobs: allowMac,
            found: true,
            environment: rec.environmentId,
            unlockable: rec.secrets !== null || !rec.allowMac,
          },
        };
      }

      case "allow_mac": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (!rec) {
          return { status: 404, body: { error: "Sandbox not found." } };
        }
        state.upsertSandbox({ ...rec, allowMac: true, updatedAt: Date.now() });
        return { status: 200, body: { ok: true, allow_mac: true } };
      }

      case "unlock_access": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (!rec) {
          return { status: 404, body: { error: "Sandbox not found." } };
        }
        state.upsertSandbox({ ...rec, secrets: null, allowMac: true, updatedAt: Date.now() });
        return { status: 200, body: { ok: true, secrets: null, allow_mac: true } };
      }

      case "children": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const children = state.listChildren(body.thread).map((rec) => ({
          thread: rec.threadId,
          sandboxName: rec.sandboxName,
          coreUrl: rec.coreUrl,
          origin: rec.coreUrl,
          storeId: rec.storeId,
          session: rec.sessionId,
          parent: rec.parentThreadId,
          environment: rec.environmentId,
          gpuAttached: rec.gpuAttached,
          createdAt: rec.createdAt,
          updatedAt: rec.updatedAt,
        }));
        return { status: 200, body: { children } };
      }

      case "stop":
      case "archive": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (rec) {
          const status = await safeStatus(rec.sandboxName);
          if (status === "running") {
            await driver.stop(rec.sandboxName);
          }
          state.upsertSandbox({ ...rec, updatedAt: Date.now() });
        }
        return {
          status: 200,
          body: buildView(body.thread, action === "archive" ? "archived" : "asleep", null),
        };
      }

      case "restore": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (rec && (await safeStatus(rec.sandboxName)) === "running") {
          return { status: 200, body: buildView(body.thread, "awake", rec) };
        }
        return { status: 200, body: buildView(body.thread, "asleep", rec) };
      }

      case "delete":
      case "remove": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (rec) {
          const status = await safeStatus(rec.sandboxName);
          if (status === "running") {
            await driver.stop(rec.sandboxName, true);
          }
          if (status !== "missing") {
            await driver.delete(rec.sandboxName);
          }
          state.deleteSandbox(body.thread);
        }
        return { status: 200, body: buildView(body.thread, "deleted", null) };
      }

      case "label": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        if (rec) {
          const session = asNullableString(body.session);
          const parent = body.parent === null ? null : (asNullableString(body.parent) ?? rec.parentThreadId);
          state.upsertSandbox({
            ...rec,
            sessionId: session ?? rec.sessionId,
            parentThreadId: parent,
            updatedAt: Date.now(),
          });
          if (session) {
            state.setThreadSession(rec.storeId, session);
          }
        }
        return { status: 200, body: { saved: true } };
      }

      case "threads": {
        const sandboxes = state.listSandboxes();
        const threads = sandboxes.map((rec) => {
          const createdIso = new Date(rec.createdAt).toISOString();
          const updatedIso = new Date(rec.updatedAt).toISOString();
          return {
            thread: rec.threadId,
            session: normalizeSessionId(rec.sessionId, rec.storeId),
            project: "personal",
            project_name: null,
            repository: null,
            title: null,
            state: "open",
            sandbox: rec.sandboxName,
            harness: null,
            model: null,
            reasoning: null,
            parent: rec.parentThreadId,
            parent_state: null,
            loop: false,
            pinned_at: null,
            created_at: createdIso,
            woke_at: updatedIso,
            updated_at: updatedIso,
          };
        });
        return {
          status: 200,
          body: {
            threads,
            next: "",
            more: false,
            recheck_ms: 60_000,
            recheck_offline_ms: 600_000,
          },
        };
      }

      case "records": {
        return { status: 200, body: { records: [], more: false } };
      }

      case "local": {
        return { status: 200, body: { saved: true } };
      }

      case "move": {
        if (!isString(body.thread)) {
          return { status: 400, body: { error: "Missing thread id." } };
        }
        const rec = state.getSandbox(body.thread);
        const status = rec ? await safeStatus(rec.sandboxName) : "missing";
        return {
          status: 200,
          body: buildView(body.thread, status === "running" ? "awake" : status === "stopped" ? "asleep" : "new", rec),
        };
      }

      case "from_copy":
      case "codex":
      case "github": {
        return { status: 200, body: { ok: true } };
      }

      default: {
        return { status: 400, body: { error: `Unknown sandbox action: ${action || "(empty)"}` } };
      }
    }
  }

  return { handleAction };
}
