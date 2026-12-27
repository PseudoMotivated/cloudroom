/**
 * Zero-dependency sync core for room-plugin-selfhost-stdb.
 * Mirrors Cloudroom projects, threads, and events into SpacetimeDB via cloudroom-stdb-bridge
 * (/api/stdb/sync/*), keeping SpacetimeDB (:3000) isolated behind the bridge.
 */

export interface BridgeClientConfig {
  bridgeUrl: string;
  token: string;
  timeoutMs?: number;
}

export interface ProjectSummaryInput {
  id: string;
  name: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}

export type ThreadLifecycleStatus =
  | "pending"
  | "starting"
  | "active"
  | "idle"
  | "stopping"
  | "error"
  | "archived"
  | "deleted";

export interface ThreadSummaryInput {
  id: string;
  projectId: string;
  title?: string | null;
  status: ThreadLifecycleStatus;
  parentThreadId?: string | null;
  sandboxThreadId?: string | null;
}

export interface ThreadEventInput {
  threadId: string;
  sequence: number;
  kind: string;
  payload?: unknown;
  payloadJson?: string;
}

export interface SnapshotResponse {
  ok: boolean;
  counts: {
    projects: number;
    threads: number;
    sandboxes: number;
    loops: number;
    pendingLoopRuns: number;
  };
  projects: unknown[];
  threads: unknown[];
  sandboxes: unknown[];
  loops: unknown[];
}

export class StdbBridgeClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(config: BridgeClientConfig) {
    this.baseUrl = config.bridgeUrl.trim().replace(/\/+$/, "");
    this.token = config.token.trim();
    this.timeoutMs = config.timeoutMs ?? 8_000;
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (this.token) {
      out.Authorization = `Bearer ${this.token}`;
    }
    return out;
  }

  async health(): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`bridge /health returned HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async snapshot(): Promise<SnapshotResponse> {
    const res = await fetch(`${this.baseUrl}/api/stdb/snapshot`, {
      method: "GET",
      headers: this.headers(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`bridge /api/stdb/snapshot returned HTTP ${res.status}`);
    }
    return (await res.json()) as SnapshotResponse;
  }

  async syncProject(project: ProjectSummaryInput): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/stdb/sync/project`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        id: project.id,
        name: project.name,
        repoUrl: project.repoUrl ?? null,
        defaultBranch: project.defaultBranch ?? null,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`syncProject(${project.id}) failed with HTTP ${res.status}`);
    }
  }

  async syncThread(thread: ThreadSummaryInput): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/stdb/sync/thread`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title ?? null,
        status: thread.status,
        parentThreadId: thread.parentThreadId ?? null,
        sandboxThreadId: thread.sandboxThreadId ?? null,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`syncThread(${thread.id}) failed with HTTP ${res.status}`);
    }
  }

  async syncEvents(events: ThreadEventInput[]): Promise<number> {
    if (events.length === 0) return 0;
    const res = await fetch(`${this.baseUrl}/api/stdb/sync/event`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`syncEvents(${events.length}) failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { synced?: number };
    return typeof body.synced === "number" ? body.synced : events.length;
  }
}

export function normalizeProject(raw: Record<string, unknown>): ProjectSummaryInput | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || !name) return null;
  const repoUrl =
    typeof raw.repoUrl === "string"
      ? raw.repoUrl
      : typeof raw.gitRemoteUrl === "string"
        ? raw.gitRemoteUrl
        : null;
  const defaultBranch = typeof raw.defaultBranch === "string" ? raw.defaultBranch : null;
  return { id, name, repoUrl, defaultBranch };
}

export function normalizeThreadStatus(raw: unknown): ThreadLifecycleStatus {
  if (typeof raw !== "string") return "idle";
  switch (raw.trim().toLowerCase()) {
    case "pending":
      return "pending";
    case "starting":
      return "starting";
    case "active":
    case "running":
      return "active";
    case "stopping":
      return "stopping";
    case "error":
    case "failed":
      return "error";
    case "archived":
      return "archived";
    case "deleted":
      return "deleted";
    case "idle":
    case "waiting":
    case "open":
    default:
      return "idle";
  }
}

export function normalizeThread(raw: Record<string, unknown>): ThreadSummaryInput | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const projectId =
    typeof raw.projectId === "string" && raw.projectId.trim()
      ? raw.projectId.trim()
      : "proj_personal";
  if (!id) return null;
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : null;
  const status: ThreadLifecycleStatus =
    typeof raw.archivedAt === "number" || typeof raw.archivedAt === "string"
      ? "archived"
      : normalizeThreadStatus(raw.status);
  const parentThreadId =
    typeof raw.parentThreadId === "string" && raw.parentThreadId.trim()
      ? raw.parentThreadId.trim()
      : null;
  return {
    id,
    projectId,
    title,
    status,
    parentThreadId,
    sandboxThreadId: null,
  };
}

export function normalizeEvent(threadId: string, raw: Record<string, unknown>): ThreadEventInput | null {
  const seqRaw = raw.sequence ?? raw.seq;
  const sequence = typeof seqRaw === "number" && Number.isInteger(seqRaw) && seqRaw >= 0 ? seqRaw : -1;
  if (sequence < 0) return null;
  const kind =
    typeof raw.type === "string" && raw.type.trim()
      ? raw.type.trim()
      : typeof raw.kind === "string" && raw.kind.trim()
        ? raw.kind.trim()
        : "event";
  const payload = raw.payload ?? raw.data ?? raw;
  return { threadId, sequence, kind, payload };
}
