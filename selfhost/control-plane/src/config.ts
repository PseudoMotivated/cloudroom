import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ControlPlaneConfig } from "../../shared/types.ts";

interface PersistedIdentity {
  accountId: string;
  accountEmail: string;
  desktopToken: string;
}

const DEFAULT_LISTEN_HOST = "127.0.0.1";
const DEFAULT_LISTEN_PORT = 9860;
const DEFAULT_CORE_CALLBACK_URL = "http://10.244.0.1:9860/api/core";
const DEFAULT_ACCOUNT_EMAIL = "selfhost@local.invalid";
const DEFAULT_SANDBOX_TEMPLATE = "cloudroom-sandbox";
const DEFAULT_SANDBOX_PROFILES = ["cloudroom-sandbox"];
const DEFAULT_SANDBOX_MEMORY_LIMIT = "8GiB";
const DEFAULT_SANDBOX_CPU_LIMIT = "4";
const DEFAULT_SANDBOX_PIDS_LIMIT = "8192";

function defaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, "cloudroom-selfhost");
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value: ${raw}`);
  }
  return parsed;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  return fallback;
}

function parseList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw || raw.trim() === "") return [...fallback];
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : [...fallback];
}

function isValidPersistedIdentity(value: unknown): value is PersistedIdentity {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.accountId === "string" &&
    rec.accountId.length > 0 &&
    typeof rec.accountEmail === "string" &&
    rec.accountEmail.length > 0 &&
    typeof rec.desktopToken === "string" &&
    rec.desktopToken.length >= 32
  );
}

function loadOrCreateIdentity(dataDir: string, envAccountId?: string, envEmail?: string): PersistedIdentity {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configPath = join(dataDir, "control-plane.json");

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isValidPersistedIdentity(parsed)) {
      throw new Error(`Invalid persisted control plane config in ${configPath}`);
    }
    return {
      accountId: envAccountId && envAccountId.length > 0 ? envAccountId : parsed.accountId,
      accountEmail: envEmail && envEmail.length > 0 ? envEmail : parsed.accountEmail,
      desktopToken: parsed.desktopToken,
    };
  }

  const identity: PersistedIdentity = {
    accountId: envAccountId && envAccountId.length > 0 ? envAccountId : randomUUID(),
    accountEmail: envEmail && envEmail.length > 0 ? envEmail : DEFAULT_ACCOUNT_EMAIL,
    desktopToken: randomBytes(32).toString("hex"),
  };

  const tmpPath = `${configPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);
  return identity;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig {
  const dataDir = env.CLOUDROOM_CONTROL_PLANE_DATA_DIR?.trim() || defaultDataDir();
  const listenHost = env.CLOUDROOM_CONTROL_PLANE_HOST?.trim() || DEFAULT_LISTEN_HOST;
  const listenPort = parsePort(env.CLOUDROOM_CONTROL_PLANE_PORT, DEFAULT_LISTEN_PORT);
  const coreCallbackUrl = (
    env.CLOUDROOM_CONTROL_PLANE_CORE_URL?.trim() || DEFAULT_CORE_CALLBACK_URL
  ).replace(/\/+$/, "");
  const websiteUrl = (
    env.CLOUDROOM_WEBSITE_URL?.trim() || `http://${listenHost}:${listenPort}`
  ).replace(/\/+$/, "");

  const identity = loadOrCreateIdentity(
    dataDir,
    env.CLOUDROOM_CONTROL_PLANE_ACCOUNT_ID?.trim(),
    env.CLOUDROOM_CONTROL_PLANE_ACCOUNT_EMAIL?.trim(),
  );

  const envToken = env.CLOUDROOM_CONTROL_PLANE_DESKTOP_TOKEN?.trim();
  const desktopToken = envToken && envToken.length > 0 ? envToken : identity.desktopToken;
  const storagePool = env.CLOUDROOM_SANDBOX_STORAGE_POOL?.trim() || undefined;

  return {
    listenHost,
    listenPort,
    coreCallbackUrl,
    websiteUrl,
    dataDir,
    accountId: identity.accountId,
    accountEmail: identity.accountEmail,
    desktopToken,
    sandboxTemplate: env.CLOUDROOM_SANDBOX_TEMPLATE?.trim() || DEFAULT_SANDBOX_TEMPLATE,
    sandboxProfiles: parseList(env.CLOUDROOM_SANDBOX_PROFILES, DEFAULT_SANDBOX_PROFILES),
    sandboxMemoryLimit: env.CLOUDROOM_SANDBOX_MEMORY_LIMIT?.trim() || DEFAULT_SANDBOX_MEMORY_LIMIT,
    sandboxCpuLimit: env.CLOUDROOM_SANDBOX_CPU_LIMIT?.trim() || DEFAULT_SANDBOX_CPU_LIMIT,
    sandboxPidsLimit: env.CLOUDROOM_SANDBOX_PIDS_LIMIT?.trim() || DEFAULT_SANDBOX_PIDS_LIMIT,
    attachGpuByDefault: parseBool(env.CLOUDROOM_SANDBOX_ATTACH_GPU, false),
    ...(storagePool ? { storagePool } : {}),
  };
}
