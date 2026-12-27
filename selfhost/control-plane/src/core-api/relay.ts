import type { ControlPlaneState, SandboxDriver, SandboxRecord } from "../../shared/types.ts";

// Must match core/src/session/relay.rs `PARENT_ON_COMPUTER` verbatim so Core falls back to `parent_tell`.
const PARENT_ON_COMPUTER =
  "Not delivered: your parent runs on the user's computer, which this message can't reach. It still gets your reply when this turn ends.";
// Must match core/src/session/relay.rs `PARENT_BUSY` verbatim so Core treats it as refused rather than unconfirmed.
const PARENT_BUSY = "The other thread's Cloudroom is busy or updating. Try again shortly.";
// Matches core/src/session/thread.rs `NO_SESSION`.
const NO_SESSION = "It has no agent session yet: its setup is still running, or it failed.";

const THREAD_ID_RE = /^(?:thr|sbx)_[A-Za-z0-9_-]{1,60}$/;

const FORWARDED_ACTIONS = new Set([
  "tell",
  "report",
  "stop",
  "compact",
  "queue_list",
  "queue_delete",
  "queue_clear",
  "archive",
]);

export interface RelayDeps {
  state: ControlPlaneState;
  driver: Pick<SandboxDriver, "status" | "start">;
  relayTimeoutMs?: number;
  wakeRetryCount?: number;
  wakeRetryDelayMs?: number;
  onPin?: (target: SandboxRecord, requestId: string) => void;
}

export interface RelayResult {
  status: number;
  body: Record<string, unknown>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = err.cause as { code?: string } | undefined;
  const code = cause?.code ?? "";
  return (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    err.message.includes("fetch failed")
  );
}

export function isValidThreadId(id: string): boolean {
  return THREAD_ID_RE.test(id);
}

export async function handleRelay(
  deps: RelayDeps,
  sender: SandboxRecord,
  payload: unknown,
): Promise<RelayResult> {
  if (!isObject(payload)) {
    return { status: 400, body: { error: "Invalid relay payload." } };
  }

  const action = typeof payload.action === "string" ? payload.action : "";
  const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
  if (!action || !requestId) {
    return { status: 400, body: { error: "Missing action or request_id." } };
  }

  const isReport = action === "report";
  const explicitThread = typeof payload.thread === "string" ? payload.thread : null;
  const isParent =
    isReport ||
    payload.parent === true ||
    explicitThread === "parent" ||
    (sender.parentThreadId !== null && explicitThread === sender.parentThreadId);

  const targetThreadId = isReport || payload.parent === true || explicitThread === "parent"
    ? sender.parentThreadId
    : explicitThread;

  if (!targetThreadId) {
    return {
      status: 410,
      body: {
        error: isParent && action === "tell"
          ? PARENT_ON_COMPUTER
          : "Not delivered: target thread has no sandbox.",
      },
    };
  }

  const target = deps.state.getSandbox(targetThreadId);
  if (!target) {
    return {
      status: 410,
      body: {
        error: isParent && action === "tell"
          ? PARENT_ON_COMPUTER
          : "Not delivered: target thread has no sandbox.",
      },
    };
  }

  // `thread pin` records the pin without waking the target sandbox (core/src/session/relay.rs).
  if (action === "pin") {
    deps.onPin?.(target, requestId);
    return { status: 200, body: { id: target.threadId, pinned: true } };
  }

  if (!FORWARDED_ACTIONS.has(action)) {
    return { status: 400, body: { error: "Unknown relay action." } };
  }

  const targetSessionId = deps.state.getThreadSession(target.storeId) ?? target.sessionId;
  if (!targetSessionId) {
    return { status: 409, body: { error: NO_SESSION } };
  }

  // Wake stopped target sandbox before forwarding.
  const status = await deps.driver.status(target.sandboxName);
  if (status === "missing") {
    return {
      status: 410,
      body: {
        error: isParent && action === "tell"
          ? PARENT_ON_COMPUTER
          : "Not delivered: target sandbox is missing.",
      },
    };
  }

  let woke = false;
  if (status === "stopped") {
    await deps.driver.start(target.sandboxName);
    woke = true;
  }

  // Build strict body matching `Relayed` (#[serde(deny_unknown_fields)]) in core/src/session/relay.rs.
  const body: Record<string, unknown> = {
    request_id: requestId,
    action,
  };
  if (typeof payload.text === "string") {
    body.text = payload.text;
  }
  if (typeof payload.target_request_id === "string") {
    body.target_request_id = payload.target_request_id;
  }
  if (isReport) {
    body.child = sender.threadId;
    if (typeof payload.title === "string") body.title = payload.title;
    if (typeof payload.state === "string") body.state = payload.state;
    if (typeof payload.error === "string") body.error = payload.error;
    if (typeof payload.reply === "string") body.reply = payload.reply;
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${target.coreToken}`,
    "content-type": "application/json",
  };
  if (action === "tell" && isValidThreadId(sender.threadId)) {
    headers["x-cloudroom-sender"] = sender.threadId;
  }
  if (isReport && payload.background === true) {
    headers["x-cloudroom-background"] = "1";
  }

  const baseUrl = target.coreUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/v1/sessions/${encodeURIComponent(targetSessionId)}/relay`;
  const timeoutMs = deps.relayTimeoutMs ?? 30_000;
  const maxRetries = woke ? (deps.wakeRetryCount ?? 10) : 0;
  const baseDelayMs = deps.wakeRetryDelayMs ?? 150;

  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (err) {
      if (attempt < maxRetries && isConnectionError(err)) {
        await sleep(Math.min(baseDelayMs * (attempt + 1), 1_000));
        continue;
      }
      if (isConnectionError(err)) {
        return { status: 503, body: { error: PARENT_BUSY } };
      }
      return { status: 502, body: { error: "Could not reach target sandbox." } };
    }
  }

  let parsedBody: Record<string, unknown>;
  try {
    const json: unknown = await response.json();
    parsedBody = isObject(json) ? json : {};
  } catch {
    parsedBody = response.ok ? {} : { error: "Target sandbox returned an invalid response." };
  }

  return { status: response.status, body: parsedBody };
}
