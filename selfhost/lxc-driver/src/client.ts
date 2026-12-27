import { existsSync } from "node:fs";
import { request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { LxcBackendKind } from "../../shared/types.ts";

export interface DetectedBackend {
  backend: LxcBackendKind;
  socketPath: string;
}

export const DEFAULT_SOCKET_CANDIDATES: readonly DetectedBackend[] = [
  { backend: "incus", socketPath: "/var/lib/incus/unix.socket" },
  { backend: "lxd", socketPath: "/var/snap/lxd/common/lxd/unix.socket" },
  { backend: "lxd", socketPath: "/var/lib/lxd/unix.socket" },
];

export interface LxcApiEnvelope<T = unknown> {
  type: "sync" | "async" | "error";
  status?: string;
  status_code?: number;
  error?: string;
  error_code?: number;
  operation?: string;
  metadata?: T;
}

export interface LxcOperation<T = Record<string, unknown>> {
  id: string;
  class?: string;
  description?: string;
  status?: string;
  status_code?: number;
  err?: string;
  metadata?: T;
}

export interface LxcRawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface LxcRequestOptions {
  body?: unknown;
  raw?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface LxcClientOptions {
  socketPath?: string;
  backend?: LxcBackendKind;
  defaultTimeoutMs?: number;
}

export class LxcApiError extends Error {
  readonly statusCode: number;
  readonly errorCode: number | undefined;

  constructor(message: string, statusCode: number, errorCode?: number) {
    super(message);
    this.name = "LxcApiError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export class LxcTimeoutError extends Error {
  constructor(message = "LXC/Incus API request timed out.") {
    super(message);
    this.name = "LxcTimeoutError";
  }
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof LxcApiError && (error.statusCode === 404 || error.errorCode === 404);
}

function parseBackendKind(raw: string, source: string): LxcBackendKind {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "incus" || normalized === "lxd") return normalized;
  throw new Error(`Invalid ${source} value "${raw}": expected "incus" or "lxd".`);
}

function inferBackendFromSocket(socketPath: string): LxcBackendKind {
  return socketPath.toLowerCase().includes("incus") ? "incus" : "lxd";
}

/**
 * Resolve the Incus/LXD backend kind and Unix socket path using explicit options,
 * environment overrides (`CLOUDROOM_LXC_SOCKET`, `CLOUDROOM_LXC_BACKEND`), and
 * auto-detection of standard socket locations.
 */
export function detectBackend(options: { socketPath?: string; backend?: LxcBackendKind } = {}): DetectedBackend {
  const envSocket = process.env.CLOUDROOM_LXC_SOCKET?.trim() || undefined;
  const envBackendRaw = process.env.CLOUDROOM_LXC_BACKEND?.trim() || undefined;

  const explicitBackend = options.backend
    ? parseBackendKind(options.backend, "backend option")
    : envBackendRaw
      ? parseBackendKind(envBackendRaw, "CLOUDROOM_LXC_BACKEND")
      : undefined;

  const explicitSocket = options.socketPath?.trim() || envSocket;

  if (explicitSocket) {
    return {
      backend: explicitBackend ?? inferBackendFromSocket(explicitSocket),
      socketPath: explicitSocket,
    };
  }

  if (explicitBackend) {
    const candidates = DEFAULT_SOCKET_CANDIDATES.filter((c) => c.backend === explicitBackend);
    const existing = candidates.find((c) => existsSync(c.socketPath));
    return existing ?? candidates[0]!;
  }

  const found = DEFAULT_SOCKET_CANDIDATES.find((c) => existsSync(c.socketPath));
  if (found) return found;

  const checked = DEFAULT_SOCKET_CANDIDATES.map((c) => c.socketPath).join(", ");
  throw new Error(
    `No Incus or LXD Unix socket found (checked: ${checked}). Set CLOUDROOM_LXC_SOCKET to override.`,
  );
}

function extractOperationId(operationRef: string): string {
  const match = /\/operations\/([^/?#]+)/.exec(operationRef);
  const raw = match ? match[1]! : operationRef;
  let id: string;
  try {
    id = decodeURIComponent(raw).trim();
  } catch {
    throw new LxcApiError(`Invalid operation identifier: ${operationRef}`, 0);
  }
  if (!id || id.includes("/") || id.includes("\\") || id === "." || id === "..") {
    throw new LxcApiError(`Invalid operation identifier: ${operationRef}`, 0);
  }
  return id;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

function tryParseErrorMessage(body: Buffer): { message: string; errorCode?: number } {
  const text = body.toString("utf8").trim();
  if (!text) return { message: "Empty response body" };
  try {
    const parsed = JSON.parse(text) as Partial<LxcApiEnvelope>;
    if (typeof parsed.error === "string" && parsed.error.length > 0) {
      return {
        message: parsed.error,
        errorCode: typeof parsed.error_code === "number" ? parsed.error_code : undefined,
      };
    }
  } catch {
    // Non-JSON error body; fall through to raw snippet.
  }
  return { message: text.slice(0, 500) };
}

/**
 * Low-level HTTP/1.1 client over the Incus/LXD Unix domain socket (`/1.0/...`).
 */
export class LxcClient {
  readonly backend: LxcBackendKind;
  readonly socketPath: string;
  readonly defaultTimeoutMs: number;

  constructor(options: LxcClientOptions = {}) {
    const detected = detectBackend({ socketPath: options.socketPath, backend: options.backend });
    this.backend = detected.backend;
    this.socketPath = detected.socketPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  get headerPrefix(): "X-Incus" | "X-LXD" {
    return this.backend === "incus" ? "X-Incus" : "X-LXD";
  }

  fileHeaders(
    mode = "0640",
    uid = 0,
    gid = 0,
    type: "file" | "directory" = "file",
  ): Record<string, string> {
    const prefix = this.headerPrefix;
    return {
      [`${prefix}-mode`]: mode,
      [`${prefix}-uid`]: String(uid),
      [`${prefix}-gid`]: String(gid),
      [`${prefix}-type`]: type,
      [`${prefix}-write`]: "overwrite",
    };
  }

  request(method: string, path: string, options: LxcRequestOptions = {}): Promise<LxcRawResponse> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    let payload: Buffer | undefined;

    if (options.body !== undefined) {
      if (options.raw) {
        payload = Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(String(options.body), "utf8");
        if (!hasHeader(headers, "content-type")) {
          headers["content-type"] = "application/octet-stream";
        }
      } else {
        payload = Buffer.from(JSON.stringify(options.body), "utf8");
        if (!hasHeader(headers, "content-type")) {
          headers["content-type"] = "application/json";
        }
      }
      if (!hasHeader(headers, "content-length")) {
        headers["content-length"] = String(payload.length);
      }
    }

    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const req = request({ socketPath: this.socketPath, method, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          done(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        });
        res.on("error", (err) => done(() => reject(err)));
      });

      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          const err = new LxcTimeoutError(`${method} ${path} timed out after ${timeoutMs}ms.`);
          req.destroy(err);
          done(() => reject(err));
        });
      }

      req.on("error", (err) => done(() => reject(err)));
      if (payload !== undefined) req.end(payload);
      else req.end();
    });
  }

  async json<T = unknown>(
    method: string,
    path: string,
    options: LxcRequestOptions = {},
  ): Promise<LxcApiEnvelope<T>> {
    const res = await this.request(method, path, options);
    const text = res.body.toString("utf8");
    let envelope: LxcApiEnvelope<T>;
    try {
      envelope = JSON.parse(text) as LxcApiEnvelope<T>;
    } catch {
      if (res.status >= 400) {
        throw new LxcApiError(`${method} ${path} failed (${res.status}): ${text.slice(0, 500)}`, res.status);
      }
      throw new LxcApiError(`${method} ${path} returned invalid JSON: ${text.slice(0, 500)}`, res.status);
    }

    if (res.status >= 400 || envelope.type === "error") {
      const msg = envelope.error || envelope.status || text.slice(0, 500) || `HTTP ${res.status}`;
      const errorCode = typeof envelope.error_code === "number" ? envelope.error_code : undefined;
      throw new LxcApiError(`${method} ${path} failed (${res.status}): ${msg}`, res.status, errorCode);
    }

    return envelope;
  }

  async sync<T = unknown>(method: string, path: string, options: LxcRequestOptions = {}): Promise<T> {
    const envelope = await this.json<T>(method, path, options);
    if (envelope.type === "async") {
      const opRef = envelope.operation ?? (envelope.metadata as { id?: string } | undefined)?.id;
      if (!opRef) {
        throw new LxcApiError(`${method} ${path} returned async response without operation reference.`, 500);
      }
      const op = await this.waitOperation<T>(opRef, options.timeoutMs);
      return op.metadata as T;
    }
    return envelope.metadata as T;
  }

  async waitOperation<T = Record<string, unknown>>(
    operationRef: string,
    timeoutMs?: number,
  ): Promise<LxcOperation<T>> {
    const id = extractOperationId(operationRef);
    const effectiveTimeoutMs = timeoutMs ?? this.defaultTimeoutMs;
    const query =
      effectiveTimeoutMs > 0 ? `?timeout=${Math.max(1, Math.ceil(effectiveTimeoutMs / 1000))}` : "";
    const envelope = await this.json<LxcOperation<T>>(
      "GET",
      `/1.0/operations/${encodeURIComponent(id)}/wait${query}`,
      { timeoutMs: effectiveTimeoutMs },
    );

    const op = (envelope.metadata ?? { id }) as LxcOperation<T>;
    if (typeof op.status_code === "number" && op.status_code !== 200) {
      const detail = op.err || op.status || `operation status_code=${op.status_code}`;
      throw new LxcApiError(`Operation ${id} failed: ${detail}`, op.status_code, op.status_code);
    }
    return op;
  }

  async asyncOperation<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: LxcRequestOptions & { waitTimeoutMs?: number } = {},
  ): Promise<LxcOperation<T>> {
    const { waitTimeoutMs, ...reqOptions } = options;
    const envelope = await this.json<LxcOperation<T>>(method, path, reqOptions);

    if (envelope.type === "async") {
      const opRef = envelope.operation ?? envelope.metadata?.id;
      if (!opRef) {
        throw new LxcApiError(`${method} ${path} returned async response without operation reference.`, 500);
      }
      return this.waitOperation<T>(opRef, waitTimeoutMs ?? reqOptions.timeoutMs);
    }

    return {
      id: "",
      status: envelope.status,
      status_code: envelope.status_code ?? 200,
      metadata: envelope.metadata as unknown as T,
    };
  }

  async ensureRawOk(response: LxcRawResponse, what: string): Promise<LxcRawResponse> {
    if (response.status >= 300) {
      const { message, errorCode } = tryParseErrorMessage(response.body);
      throw new LxcApiError(`${what} failed (${response.status}): ${message}`, response.status, errorCode);
    }
    return response;
  }
}
