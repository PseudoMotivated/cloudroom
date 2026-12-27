/**
 * Atomic JSON-file implementation of ControlPlaneState.
 * Persists to <dataDir>/state.json with mode 0600 via write-to-tmp + rename.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ControlPlaneState, LoopRecord, SandboxRecord } from "../../shared/types.ts";

interface PersistedState {
  version: 1;
  sandboxes: Record<string, SandboxRecord>;
  envVars: Record<string, string>;
  logins: Record<string, unknown>;
  loops: Record<string, LoopRecord>;
  threadSessions: Record<string, string>;
  settings: Record<string, unknown>;
}

function emptyState(): PersistedState {
  return {
    version: 1,
    sandboxes: {},
    envVars: {},
    logins: {},
    loops: {},
    threadSessions: {},
    settings: {},
  };
}

function cloneSandbox(record: SandboxRecord): SandboxRecord {
  return {
    ...record,
    secrets: record.secrets === null ? null : [...record.secrets],
  };
}

function cloneLoop(loop: LoopRecord): LoopRecord {
  return {
    ...loop,
    schedule: { ...loop.schedule },
    payload: { ...loop.payload },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLoadedState(raw: unknown): PersistedState {
  if (!isObject(raw)) return emptyState();
  const base = emptyState();
  if (isObject(raw.sandboxes)) {
    for (const [k, v] of Object.entries(raw.sandboxes)) {
      if (isObject(v)) base.sandboxes[k] = v as unknown as SandboxRecord;
    }
  }
  if (isObject(raw.envVars)) {
    for (const [k, v] of Object.entries(raw.envVars)) {
      if (typeof v === "string") base.envVars[k] = v;
    }
  }
  if (isObject(raw.logins)) {
    base.logins = { ...raw.logins };
  }
  if (isObject(raw.loops)) {
    for (const [k, v] of Object.entries(raw.loops)) {
      if (isObject(v)) base.loops[k] = v as unknown as LoopRecord;
    }
  }
  if (isObject(raw.threadSessions)) {
    for (const [k, v] of Object.entries(raw.threadSessions)) {
      if (typeof v === "string") base.threadSessions[k] = v;
    }
  }
  if (isObject(raw.settings)) {
    base.settings = { ...raw.settings };
  }
  return base;
}

class JsonControlPlaneState implements ControlPlaneState {
  private readonly filePath: string | null;
  private readonly dataDir: string | null;
  private data: PersistedState;

  constructor(dataDir: string | null) {
    this.dataDir = dataDir;
    this.filePath = dataDir ? join(dataDir, "state.json") : null;
    this.data = this.load();
  }

  private load(): PersistedState {
    if (!this.filePath || !existsSync(this.filePath)) return emptyState();
    const raw = readFileSync(this.filePath, "utf8");
    if (!raw.trim()) return emptyState();
    return normalizeLoadedState(JSON.parse(raw));
  }

  private save(): void {
    if (!this.filePath || !this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = `${JSON.stringify(this.data, null, 2)}\n`;
    try {
      writeFileSync(tmpPath, serialized, { mode: 0o600, encoding: "utf8" });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore if filesystem does not support chmod.
      }
      renameSync(tmpPath, this.filePath);
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best effort cleanup.
      }
      throw error;
    }
  }

  getSandbox(threadId: string): SandboxRecord | null {
    const rec = this.data.sandboxes[threadId];
    return rec ? cloneSandbox(rec) : null;
  }

  getSandboxByStore(storeId: string): SandboxRecord | null {
    for (const rec of Object.values(this.data.sandboxes)) {
      if (rec.storeId === storeId) return cloneSandbox(rec);
    }
    return null;
  }

  getSandboxByName(sandboxName: string): SandboxRecord | null {
    for (const rec of Object.values(this.data.sandboxes)) {
      if (rec.sandboxName === sandboxName) return cloneSandbox(rec);
    }
    return null;
  }

  listSandboxes(): SandboxRecord[] {
    return Object.values(this.data.sandboxes).map(cloneSandbox);
  }

  upsertSandbox(record: SandboxRecord): SandboxRecord {
    const saved = cloneSandbox(record);
    this.data.sandboxes[saved.threadId] = saved;
    this.save();
    return cloneSandbox(saved);
  }

  deleteSandbox(threadId: string): boolean {
    if (!(threadId in this.data.sandboxes)) return false;
    delete this.data.sandboxes[threadId];
    this.save();
    return true;
  }

  listChildren(parentThreadId: string): SandboxRecord[] {
    return Object.values(this.data.sandboxes)
      .filter((rec) => rec.parentThreadId === parentThreadId)
      .map(cloneSandbox);
  }

  getEnvVars(): Record<string, string> {
    return { ...this.data.envVars };
  }

  setEnvVars(vars: Record<string, string>): void {
    this.data.envVars = { ...vars };
    this.save();
  }

  getLogins(): Record<string, unknown> {
    return { ...this.data.logins };
  }

  setLogin(name: string, value: unknown): void {
    this.data.logins[name] = value;
    this.save();
  }

  removeLogin(name: string): void {
    if (!(name in this.data.logins)) return;
    delete this.data.logins[name];
    this.save();
  }

  listLoops(): LoopRecord[] {
    return Object.values(this.data.loops).map(cloneLoop);
  }

  getLoop(id: string): LoopRecord | null {
    const loop = this.data.loops[id];
    return loop ? cloneLoop(loop) : null;
  }

  upsertLoop(loop: LoopRecord): LoopRecord {
    const saved = cloneLoop(loop);
    this.data.loops[saved.id] = saved;
    this.save();
    return cloneLoop(saved);
  }

  deleteLoop(id: string): boolean {
    if (!(id in this.data.loops)) return false;
    delete this.data.loops[id];
    this.save();
    return true;
  }

  getThreadSession(storeId: string): string | null {
    return this.data.threadSessions[storeId] ?? null;
  }

  setThreadSession(storeId: string, sessionId: string): void {
    this.data.threadSessions[storeId] = sessionId;
    this.save();
  }

  getSettings(): Record<string, unknown> {
    return { ...this.data.settings };
  }

  patchSettings(patch: Record<string, unknown>): Record<string, unknown> {
    this.data.settings = { ...this.data.settings, ...patch };
    this.save();
    return { ...this.data.settings };
  }
}

export function createFileState(dataDir: string): ControlPlaneState {
  return new JsonControlPlaneState(dataDir);
}

export function createMemoryState(): ControlPlaneState {
  return new JsonControlPlaneState(null);
}
