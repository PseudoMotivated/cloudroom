/**
 * Desktop control-plane auth verification and local handoff endpoints.
 * Matches gui/apps/server/src/services/cloudroom/account.ts handoffSchema and
 * Authorization: Basic base64(userId:token) (plus Bearer <token>).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ControlPlaneConfig } from "../../../shared/types.ts";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body too large."), { status: 413 });
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw Object.assign(new Error("Expected a JSON object body."), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

export function verifyDesktopAuth(req: IncomingMessage, config: ControlPlaneConfig): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.trim()) return false;
  const trimmed = header.trim();

  if (trimmed.toLowerCase().startsWith("basic ")) {
    const encoded = trimmed.slice(6).trim();
    if (!encoded) return false;
    let decoded: string;
    try {
      decoded = Buffer.from(encoded, "base64").toString("utf8");
    } catch {
      return false;
    }
    const colon = decoded.indexOf(":");
    if (colon < 0) return false;
    const userId = decoded.slice(0, colon);
    const token = decoded.slice(colon + 1);
    return safeEqual(userId, config.accountId) && safeEqual(token, config.desktopToken);
  }

  if (trimmed.toLowerCase().startsWith("bearer ")) {
    const token = trimmed.slice(7).trim();
    if (!token) return false;
    return safeEqual(token, config.desktopToken);
  }

  return false;
}

export function requireDesktopAuth(
  req: IncomingMessage,
  res: ServerResponse,
  config: ControlPlaneConfig,
): boolean {
  if (verifyDesktopAuth(req, config)) return true;
  sendJson(res, 401, { error: "Unauthorized.", code: "desktop_signed_out" });
  return false;
}

export function buildHandoffResponse(config: ControlPlaneConfig): {
  account: { id: string; email: string };
  sandboxes: { token: string };
} {
  return {
    account: {
      id: config.accountId,
      email: config.accountEmail,
    },
    sandboxes: {
      token: config.desktopToken,
    },
  };
}

export function handleHandoff(req: IncomingMessage, res: ServerResponse, config: ControlPlaneConfig): void {
  const bootstrapToken = process.env.CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN?.trim();
  if (bootstrapToken) {
    const header = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
    const presented = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!presented || !safeEqual(presented, bootstrapToken)) {
      sendJson(res, 401, { error: "Bootstrap token required.", code: "bootstrap_unauthorized" });
      return;
    }
  }
  sendJson(res, 200, buildHandoffResponse(config));
}

export function handleSignOut(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, { ok: true });
}

export function handleConnect(_req: IncomingMessage, res: ServerResponse, config: ControlPlaneConfig): void {
  sendJson(res, 200, { ok: true, connected: true, url: config.websiteUrl });
}
