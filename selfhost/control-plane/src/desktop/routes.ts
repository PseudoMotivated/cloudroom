/**
 * Router dispatching all /api/desktop/* endpoints and /loops/templates.json.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ControlPlaneConfig, ControlPlaneState, LoopRecord, SandboxDriver } from "../../../shared/types.ts";
import { handleConnect, handleHandoff, handleSignOut, readJsonBody, requireDesktopAuth, sendJson } from "./auth.ts";
import { createSandboxController, unlimitedUsageResponse } from "./sandboxes.ts";

export interface DesktopHandlerDeps {
  config: ControlPlaneConfig;
  state: ControlPlaneState;
  driver: SandboxDriver;
}

const LOGIN_NAMES = [
  "claude",
  "codex",
  "pi",
  "github",
  "cursor",
  "opencode",
  "mcp",
  "hermes",
  "devin",
  "kimi",
  "antigravity",
  "openclaw",
  "agent-zero",
  "omp",
  "a0lite",
] as const;

const SAAS_STUB_PATHS = new Set([
  "popups",
  "leaderboard",
  "referrals",
  "wrapped",
  "gpu",
  "gpu-offer",
  "loop-offer",
  "setup-events",
  "shares",
  "org",
  "push",
  "snippets",
  "plugins",
  "projects",
  "project-shares",
  "codex-accounts",
  "connectors",
  "decide",
  "director",
  "inference",
  "uncensored",
  "sandbox-resize",
  "setup-share",
  "project-suggest",
  "refusal-check",
  "search-rank",
  "skill-rank",
  "usage-request",
  "voice-token",
  "config",
]);

const VALID_THREAD_ACCESS = new Set(["off", "read", "full"]);
const VALID_AUTO_DELETE_DAYS = new Set([30, 90, 180, 365]);

function hintForValue(value: string): string {
  if (value.length >= 8) return `…${value.slice(-4)}`;
  return "set";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatLoopForApi(loop: LoopRecord): Record<string, unknown> {
  const payload = loop.payload;
  const schedule = loop.schedule;
  return {
    id: loop.id,
    thread_id: typeof payload.thread_id === "string" ? payload.thread_id : "",
    session_id: typeof payload.session_id === "string" ? payload.session_id : null,
    project_id: loop.projectId || null,
    name: loop.name,
    prompt: typeof payload.prompt === "string" ? payload.prompt : "",
    cron: typeof schedule.cron === "string" ? schedule.cron : null,
    timezone: typeof schedule.timezone === "string" ? schedule.timezone : "UTC",
    run_at: typeof schedule.run_at === "string" ? schedule.run_at : null,
    enabled: !loop.paused,
    next_run_at: typeof schedule.next_run_at === "string" ? schedule.next_run_at : null,
    last_run_at: loop.lastRunAt === null ? null : new Date(loop.lastRunAt).toISOString(),
    last_error: null,
    failures: 0,
    runs: typeof payload.runs === "number" ? payload.runs : 0,
    origin: payload.origin === "agent" ? "agent" : "app",
    created_at: new Date(loop.createdAt).toISOString(),
    updated_at: new Date(loop.updatedAt).toISOString(),
    kind: payload.kind === "wake" ? "wake" : "loop",
    new_thread: typeof payload.new_thread === "boolean" ? payload.new_thread : false,
    script: typeof payload.script === "string" ? payload.script : null,
    secrets: Array.isArray(payload.secrets)
      ? payload.secrets.filter((x): x is string => typeof x === "string")
      : null,
    allow_mac: typeof payload.allow_mac === "boolean" ? payload.allow_mac : null,
    priority: typeof payload.priority === "number" ? payload.priority : 2,
    pin_model: typeof payload.pin_model === "boolean" ? payload.pin_model : false,
    schedule: loop.schedule,
    payload: loop.payload,
  };
}

function buildEnvironmentResponse(state: ControlPlaneState): Record<string, unknown> {
  const settings = state.getSettings();
  const envVars = state.getEnvVars();
  const variables = Object.entries(envVars)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, hint: hintForValue(value) }));
  const mcpMap = asRecord(settings.envMcp);
  const repoSyncRaw = Array.isArray(settings.envRepoSync) ? settings.envRepoSync : [];
  return {
    variables,
    setup: typeof settings.envSetup === "string" ? settings.envSetup : "",
    repos: asStringArray(settings.envRepos),
    mcp: Object.keys(mcpMap).sort(),
    repoSync: repoSyncRaw,
    commitEmail: typeof settings.envCommitEmail === "string" ? settings.envCommitEmail : "",
    commitSigning: { enabled: false },
    envId: null,
    envName: "Default",
    githubAccountId: null,
    matchOrgs: [],
    matchRepos: [],
    inheritSkills: true,
    skills: [],
    environments: [],
    githubAccounts: [],
  };
}

async function handleVps(
  body: Record<string, unknown>,
  deps: DesktopHandlerDeps,
): Promise<Record<string, unknown>> {
  const { state, driver } = deps;
  const action = typeof body.action === "string" ? body.action : "status";
  const settings = state.getSettings();

  if (action === "settings") {
    const patch: Record<string, unknown> = {};
    if (typeof body.useForCloud === "boolean") patch.vpsUseForCloud = body.useForCloud;
    if (typeof body.fallback === "boolean") patch.vpsFallback = body.fallback;
    state.patchSettings(patch);
  } else if (action === "code") {
    return { code: "SELFHOST", expiresAt: null };
  } else if (action === "disconnect") {
    return {
      connected: true,
      name: `selfhost-${driver.backend}`,
      useForCloud: true,
      fallback: false,
      busy: null,
      state: "online",
      critical: null,
      health: null,
    };
  }

  const nextSettings = action === "settings" ? state.getSettings() : settings;
  const useForCloud = typeof nextSettings.vpsUseForCloud === "boolean" ? nextSettings.vpsUseForCloud : true;
  const fallback = typeof nextSettings.vpsFallback === "boolean" ? nextSettings.vpsFallback : false;

  try {
    const health = await driver.health();
    return {
      connected: true,
      name: `selfhost-${health.backend}`,
      useForCloud,
      fallback,
      busy: null,
      state: "online",
      critical: null,
      health: {
        cpu: health.cpuLoad,
        memory: { used: health.memoryUsedBytes, total: health.memoryTotalBytes },
        disk: {
          used: Math.max(0, health.diskTotalBytes - health.diskAvailableBytes),
          total: health.diskTotalBytes,
        },
        running: health.running,
        os: health.os,
      },
    };
  } catch {
    return {
      connected: true,
      name: `selfhost-${driver.backend}`,
      useForCloud,
      fallback,
      busy: null,
      state: "unreachable",
      critical: null,
      health: null,
    };
  }
}

function handleLogins(
  body: Record<string, unknown>,
  state: ControlPlaneState,
): { status: number; body: Record<string, unknown> } {
  const action = typeof body.action === "string" ? body.action : "save";
  const logins = state.getLogins();

  if (action === "status") {
    const result: Record<string, boolean> = {};
    for (const name of LOGIN_NAMES) {
      result[name] = logins[name] !== undefined && logins[name] !== null && logins[name] !== "";
    }
    return { status: 200, body: result };
  }

  if (action === "get") {
    const name = typeof body.name === "string" ? body.name : "";
    if (!name) return { status: 400, body: { error: "Missing login name." } };
    const value = logins[name];
    return { status: 200, body: { value: typeof value === "string" ? value : null } };
  }

  if (action === "remove") {
    const name = typeof body.name === "string" ? body.name : "";
    if (!name) return { status: 400, body: { error: "Missing login name." } };
    state.removeLogin(name);
    return { status: 200, body: { ok: true } };
  }

  if (action === "github") {
    return { status: 200, body: { account: null } };
  }

  if (action === "deepapi") {
    return { status: 200, body: { key: null, enabled: false } };
  }

  if (action === "deepapi-consent") {
    return { status: 200, body: { ok: true, approved: false } };
  }

  // Save login: { name, value }
  const name = typeof body.name === "string" ? body.name : "";
  if (!name || !("value" in body)) {
    return { status: 400, body: { error: "Missing login name or value." } };
  }
  state.setLogin(name, body.value);
  return { status: 200, body: { ok: true } };
}

function handleEnvironment(
  body: Record<string, unknown>,
  state: ControlPlaneState,
): Record<string, unknown> {
  const action = typeof body.action === "string" ? body.action : "get";
  const settings = state.getSettings();

  switch (action) {
    case "set": {
      const incoming = asRecord(body.variables);
      const vars = state.getEnvVars();
      for (const [k, v] of Object.entries(incoming)) {
        if (typeof v === "string") vars[k] = v;
      }
      state.setEnvVars(vars);
      break;
    }
    case "remove": {
      const name = typeof body.name === "string" ? body.name : "";
      if (name) {
        const vars = state.getEnvVars();
        delete vars[name];
        state.setEnvVars(vars);
      }
      break;
    }
    case "setup": {
      state.patchSettings({ envSetup: typeof body.setup === "string" ? body.setup : "" });
      break;
    }
    case "commitEmail": {
      state.patchSettings({ envCommitEmail: typeof body.email === "string" ? body.email : "" });
      break;
    }
    case "addRepo": {
      const repo = typeof body.repo === "string" ? body.repo.trim() : "";
      if (repo) {
        const repos = new Set(asStringArray(settings.envRepos));
        repos.add(repo);
        state.patchSettings({ envRepos: [...repos].sort() });
      }
      break;
    }
    case "removeRepo": {
      const repo = typeof body.repo === "string" ? body.repo.trim() : "";
      if (repo) {
        const repos = asStringArray(settings.envRepos).filter((r) => r !== repo);
        state.patchSettings({ envRepos: repos });
      }
      break;
    }
    case "mcp": {
      const current = { ...asRecord(settings.envMcp) };
      const servers = asRecord(body.servers);
      for (const [name, server] of Object.entries(servers)) {
        current[name] = server;
      }
      for (const name of asStringArray(body.remove)) {
        delete current[name];
      }
      state.patchSettings({ envMcp: current });
      break;
    }
    case "repoSync": {
      const repo = typeof body.repo === "string" ? body.repo.trim() : "";
      const list = Array.isArray(settings.envRepoSync)
        ? (settings.envRepoSync as Record<string, unknown>[]).map((r) => ({ ...r }))
        : [];
      if (repo) {
        const idx = list.findIndex((r) => r.repo === repo);
        if (body.remove === true) {
          if (idx >= 0) list.splice(idx, 1);
        } else {
          const entry = idx >= 0 ? list[idx]! : { repo, branch: "main", every: 60, on: true };
          if (typeof body.on === "boolean") entry.on = body.on;
          if (typeof body.branch === "string" && body.branch) entry.branch = body.branch;
          if (typeof body.every === "number" && Number.isFinite(body.every)) entry.every = body.every;
          if (idx >= 0) list[idx] = entry;
          else list.push(entry);
        }
        state.patchSettings({ envRepoSync: list });
      }
      break;
    }
    case "githubBranches": {
      return { ...buildEnvironmentResponse(state), branches: [] };
    }
    case "githubRepos": {
      return { ...buildEnvironmentResponse(state), available: [] };
    }
    default:
      break;
  }

  return buildEnvironmentResponse(state);
}

function handleAutomations(
  body: Record<string, unknown>,
  state: ControlPlaneState,
): { status: number; body: Record<string, unknown> } {
  const action = typeof body.action === "string" ? body.action : "list";

  switch (action) {
    case "list": {
      const threadFilter = typeof body.thread === "string" ? body.thread : null;
      const projectFilter = typeof body.project === "string" ? body.project : null;
      const loops = state.listLoops().filter((loop) => {
        if (threadFilter && loop.payload.thread_id !== threadFilter) return false;
        if (projectFilter && loop.projectId !== projectFilter) return false;
        return true;
      });
      return {
        status: 200,
        body: { automations: loops.map(formatLoopForApi) },
      };
    }

    case "create": {
      const now = Date.now();
      const id = typeof body.id === "string" && body.id ? body.id : randomUUID().replace(/-/g, "");
      const schedule: Record<string, unknown> = {
        ...asRecord(body.schedule),
        ...(body.cron !== undefined ? { cron: body.cron } : {}),
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        ...(body.run_at !== undefined ? { run_at: body.run_at } : {}),
        ...(body.next_run_at !== undefined ? { next_run_at: body.next_run_at } : {}),
      };
      const payload: Record<string, unknown> = {
        ...asRecord(body.payload),
        thread_id: typeof body.thread === "string" ? body.thread : (typeof body.thread_id === "string" ? body.thread_id : ""),
        session_id: typeof body.session === "string" ? body.session : (typeof body.session_id === "string" ? body.session_id : null),
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        new_thread: typeof body.new_thread === "boolean" ? body.new_thread : false,
        script: typeof body.script === "string" ? body.script : null,
        secrets: Array.isArray(body.secrets) ? body.secrets : null,
        allow_mac: typeof body.allow_mac === "boolean" ? body.allow_mac : null,
        origin: body.origin === "agent" ? "agent" : "app",
        kind: body.kind === "wake" ? "wake" : "loop",
        priority: typeof body.priority === "number" ? body.priority : 2,
        pin_model: typeof body.pin_model === "boolean" ? body.pin_model : false,
        runs: 0,
      };
      const loop = state.upsertLoop({
        id,
        projectId: typeof body.project === "string" ? body.project : (typeof body.project_id === "string" ? body.project_id : "personal"),
        name: typeof body.name === "string" && body.name ? body.name : "Loop",
        schedule,
        payload,
        paused: body.enabled === false || body.paused === true,
        createdAt: now,
        updatedAt: now,
        lastRunAt: null,
      });
      return { status: 200, body: { automation: formatLoopForApi(loop) } };
    }

    case "update": {
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return { status: 400, body: { error: "Missing loop id." } };
      const existing = state.getLoop(id);
      if (!existing) return { status: 404, body: { error: "Loop not found." } };
      const nextSchedule: Record<string, unknown> = {
        ...existing.schedule,
        ...asRecord(body.schedule),
        ...(body.cron !== undefined ? { cron: body.cron } : {}),
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        ...(body.run_at !== undefined ? { run_at: body.run_at } : {}),
        ...(body.next_run_at !== undefined ? { next_run_at: body.next_run_at } : {}),
      };
      const nextPayload: Record<string, unknown> = {
        ...existing.payload,
        ...asRecord(body.payload),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(typeof body.script === "string" || body.script === null ? { script: body.script } : {}),
        ...(typeof body.allow_mac === "boolean" || body.allow_mac === null ? { allow_mac: body.allow_mac } : {}),
        ...(typeof body.priority === "number" ? { priority: body.priority } : {}),
        ...(typeof body.pin_model === "boolean" ? { pin_model: body.pin_model } : {}),
        ...(body.computer !== undefined ? { computer: body.computer } : {}),
      };
      const paused =
        typeof body.enabled === "boolean"
          ? !body.enabled
          : typeof body.paused === "boolean"
            ? body.paused
            : existing.paused;
      const updated = state.upsertLoop({
        ...existing,
        name: typeof body.name === "string" && body.name ? body.name : existing.name,
        projectId: typeof body.project === "string" ? body.project : existing.projectId,
        schedule: nextSchedule,
        payload: nextPayload,
        paused,
        updatedAt: Date.now(),
      });
      return { status: 200, body: { automation: formatLoopForApi(updated) } };
    }

    case "delete": {
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return { status: 400, body: { error: "Missing loop id." } };
      const deleted = state.deleteLoop(id);
      return { status: 200, body: { ok: true, deleted } };
    }

    case "run": {
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return { status: 400, body: { error: "Missing loop id." } };
      const existing = state.getLoop(id);
      if (!existing) return { status: 404, body: { error: "Loop not found." } };
      const now = Date.now();
      const prevRuns = typeof existing.payload.runs === "number" ? existing.payload.runs : 0;
      const updated = state.upsertLoop({
        ...existing,
        payload: { ...existing.payload, runs: prevRuns + 1 },
        lastRunAt: now,
        updatedAt: now,
      });
      return { status: 200, body: { ok: true, automation: formatLoopForApi(updated) } };
    }

    case "archived": {
      const thread = typeof body.thread === "string" ? body.thread : "";
      const now = Date.now();
      for (const loop of state.listLoops()) {
        if (thread && loop.payload.thread_id === thread && !loop.paused) {
          state.upsertLoop({ ...loop, paused: true, updatedAt: now });
        }
      }
      return { status: 200, body: { ok: true } };
    }

    case "settings": {
      const settings = state.getSettings();
      const current = asRecord(settings.automationSettings);
      const { action: _action, ...rest } = body;
      if (Object.keys(rest).length > 0) {
        const next = { ...current, ...rest };
        state.patchSettings({ automationSettings: next });
        return { status: 200, body: next };
      }
      return { status: 200, body: current };
    }

    case "runs":
    case "tokens":
      return { status: 200, body: { runs: [] } };
    case "history":
      return { status: 200, body: { history: [] } };
    case "events":
      return { status: 200, body: { events: [] } };
    case "reports":
      return { status: 200, body: { reports: [] } };
    case "averages":
      return { status: 200, body: { averages: [] } };
    case "loop_keys":
      return { status: 200, body: { keys: [] } };
    case "experimental_agents":
      return { status: 200, body: { agents: [] } };
    case "ack":
    case "hook":
    case "unhook":
    case "env":
    case "report":
      return { status: 200, body: { ok: true } };
    default:
      return { status: 400, body: { error: `Unknown automations action: ${action}` } };
  }
}

function handleThreadAccess(
  body: Record<string, unknown>,
  state: ControlPlaneState,
): { status: number; body: Record<string, unknown> } {
  const settings = state.getSettings();
  const order: Record<string, number> = { off: 0, read: 1, full: 2 };
  const current =
    typeof settings.threadAccessLevel === "string" && VALID_THREAD_ACCESS.has(settings.threadAccessLevel)
      ? settings.threadAccessLevel
      : "full";
  const action = typeof body.action === "string" ? body.action : "get";

  if (action === "get") {
    return { status: 200, body: { level: current } };
  }

  const requested = typeof body.level === "string" ? body.level : "";
  if (!VALID_THREAD_ACCESS.has(requested)) {
    return { status: 400, body: { error: "Invalid thread access level." } };
  }

  if (action === "lower") {
    const next = order[requested]! < order[current]! ? requested : current;
    state.patchSettings({ threadAccessLevel: next });
    return { status: 200, body: { level: next } };
  }

  state.patchSettings({ threadAccessLevel: requested });
  return { status: 200, body: { level: requested } };
}

function handleAutoDelete(
  body: Record<string, unknown>,
  state: ControlPlaneState,
): { status: number; body: Record<string, unknown> } {
  const settings = state.getSettings();
  const action = typeof body.action === "string" ? body.action : "get";

  if (action === "deleted") {
    return { status: 200, body: { threads: [] } };
  }

  if (action === "set") {
    const days = body.days;
    if (days !== null && (typeof days !== "number" || !VALID_AUTO_DELETE_DAYS.has(days))) {
      return { status: 400, body: { error: "Invalid auto-delete days value." } };
    }
    state.patchSettings({ autoDeleteDays: days });
    return { status: 200, body: { days, kept: null, plan: null, upgrade: null } };
  }

  const raw = settings.autoDeleteDays;
  const days = typeof raw === "number" && VALID_AUTO_DELETE_DAYS.has(raw) ? raw : null;
  return { status: 200, body: { days, kept: null, plan: null, upgrade: null } };
}

export function createDesktopRouter(
  deps: DesktopHandlerDeps,
): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> {
  const { config, state } = deps;
  const sandboxes = createSandboxController(deps);

  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const pathname = url.pathname;

    if (pathname === "/loops/templates.json" && req.method === "GET") {
      sendJson(res, 200, []);
      return true;
    }

    if (!pathname.startsWith("/api/desktop/")) {
      return false;
    }

    const route = pathname.slice("/api/desktop/".length).replace(/\/+$/, "");

    // Local bootstrap endpoints (no desktop token required yet).
    if (route === "handoff" && (req.method === "GET" || req.method === "POST")) {
      handleHandoff(req, res, config);
      return true;
    }
    if (route === "redeem" && req.method === "POST") {
      handleHandoff(req, res, config);
      return true;
    }

    if (!requireDesktopAuth(req, res, config)) {
      return true;
    }

    if (route === "sign-out") {
      handleSignOut(req, res);
      return true;
    }

    if (route === "connect") {
      handleConnect(req, res, config);
      return true;
    }

    if (SAAS_STUB_PATHS.has(route)) {
      sendJson(res, 200, {});
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
        ? await readJsonBody(req)
        : {};
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 400;
      sendJson(res, status, { error: error instanceof Error ? error.message : "Invalid request body." });
      return true;
    }

    try {
      switch (route) {
        case "sandboxes": {
          const result = await sandboxes.handleAction(body);
          sendJson(res, result.status, result.body);
          return true;
        }
        case "vps": {
          sendJson(res, 200, await handleVps(body, deps));
          return true;
        }
        case "logins": {
          const result = handleLogins(body, state);
          sendJson(res, result.status, result.body);
          return true;
        }
        case "environment": {
          sendJson(res, 200, handleEnvironment(body, state));
          return true;
        }
        case "automations": {
          const result = handleAutomations(body, state);
          sendJson(res, result.status, result.body);
          return true;
        }
        case "thread-access": {
          const result = handleThreadAccess(body, state);
          sendJson(res, result.status, result.body);
          return true;
        }
        case "auto-delete": {
          const result = handleAutoDelete(body, state);
          sendJson(res, result.status, result.body);
          return true;
        }
        case "usage": {
          sendJson(res, 200, unlimitedUsageResponse());
          return true;
        }
        default: {
          sendJson(res, 404, { error: `Unknown desktop route: ${route}` });
          return true;
        }
      }
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : "Internal control-plane error.",
      });
      return true;
    }
  };
}
