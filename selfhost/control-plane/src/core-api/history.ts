import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export interface HistoryRecord {
  sequence: number;
  session_id?: string;
  kind?: string;
  timestamp_ms?: number | null;
  data?: unknown;
  native?: string | null;
  [key: string]: unknown;
}

export interface HistoryPage {
  records: HistoryRecord[];
  more: boolean;
}

export interface PutChunkResult {
  status: 200 | 400 | 412;
  error?: string;
}

export interface HistoryStore {
  putChunk(
    store: string,
    session: string,
    filename: string,
    data: Buffer,
    ifNoneMatch?: string,
  ): PutChunkResult;
  readRecords(store: string, session: string, after: number, limit: number): HistoryPage;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const CHUNK_FILENAME_RE = /^\d{1,20}-\d{1,20}\.jsonl\.gz$/;

export function sanitizeSegment(segment: string): string | null {
  if (!segment || segment === "." || segment === "..") return null;
  if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) return null;
  if (!SAFE_SEGMENT_RE.test(segment)) return null;
  return segment;
}

export function validateChunkFilename(filename: string): string | null {
  const safe = sanitizeSegment(filename);
  if (!safe || !CHUNK_FILENAME_RE.test(safe)) return null;
  return safe;
}

export function formatChunkFilename(first: number, last: number): string {
  const firstPad = String(first).padStart(20, "0");
  const lastPad = String(last).padStart(20, "0");
  return `${firstPad}-${lastPad}.jsonl.gz`;
}

function resolveInside(baseDir: string, ...segments: string[]): string | null {
  const root = resolve(baseDir);
  const target = resolve(root, ...segments);
  if (!target.startsWith(`${root}${sep}`)) return null;
  return target;
}

export function createHistoryStore(dataDir: string): HistoryStore {
  const historyRoot = resolve(dataDir, "history");

  return {
    putChunk(store, session, filename, data, ifNoneMatch) {
      const safeStore = sanitizeSegment(store);
      const safeSession = sanitizeSegment(session);
      const safeFile = validateChunkFilename(filename);
      if (!safeStore || !safeSession || !safeFile) {
        return { status: 400, error: "Invalid history path." };
      }

      const dir = resolveInside(historyRoot, safeStore, safeSession);
      const target = dir ? resolveInside(dir, safeFile) : null;
      if (!dir || !target) {
        return { status: 400, error: "Invalid history path." };
      }

      mkdirSync(dir, { recursive: true, mode: 0o700 });

      if (ifNoneMatch === "*" && existsSync(target)) {
        return { status: 412 };
      }

      const tmp = join(dir, `.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
      try {
        writeFileSync(tmp, data, { mode: 0o600 });
        if (ifNoneMatch === "*" && existsSync(target)) {
          unlinkSync(tmp);
          return { status: 412 };
        }
        renameSync(tmp, target);
      } catch (err) {
        try {
          if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }

      return { status: 200 };
    },

    readRecords(store, session, after, limit) {
      const safeStore = sanitizeSegment(store);
      const safeSession = sanitizeSegment(session);
      if (!safeStore || !safeSession) {
        return { records: [], more: false };
      }

      const dir = resolveInside(historyRoot, safeStore, safeSession);
      if (!dir || !existsSync(dir)) {
        return { records: [], more: false };
      }

      const files = readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl.gz") && CHUNK_FILENAME_RE.test(name))
        .sort();

      const found = new Map<number, HistoryRecord>();
      for (const file of files) {
        const filePath = resolveInside(dir, file);
        if (!filePath) continue;
        const compressed = readFileSync(filePath);
        const text = gunzipSync(compressed).toString("utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          const record = JSON.parse(line) as HistoryRecord;
          if (typeof record.sequence !== "number" || !Number.isFinite(record.sequence)) {
            continue;
          }
          if (!found.has(record.sequence)) {
            found.set(record.sequence, record);
          }
        }
      }

      const filtered = [...found.entries()]
        .filter(([seq]) => seq > after)
        .sort((a, b) => a[0] - b[0])
        .map(([, rec]) => rec);

      const safeLimit = Math.max(1, Math.min(limit, 10_000));
      return {
        records: filtered.slice(0, safeLimit),
        more: filtered.length > safeLimit,
      };
    },
  };
}
