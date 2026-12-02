/**
 * JSON logs, one object per line (docs/standards.md, "Logs"):
 *
 *   {"ts":"2026-12-02T10:00:00.000Z","level":"info","app":"commons-api","msg":"request","requestId":"…",…}
 *
 * `ts`, `level`, `app` and `msg` always come first, then `requestId` when known, then the fields.
 * Fields whose NAME looks personal or secret (login, email, ip, token, cookie, …) are replaced with
 * "[redacted]": a guard, not a licence; callers still never pass personal data.
 */

export type Level = "debug" | "info" | "warn" | "error";
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export type Fields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  /** A logger that adds these fields to every line (e.g. `{ requestId }` or `{ component: "jobs" }`). */
  child(fields: Fields): Logger;
}

export interface LoggerOptions {
  /** The service name, e.g. "commons-api". Required. */
  app: string;
  /** Lowest level written. Default "info" (or LOG_LEVEL when it names a level). */
  level?: Level;
  /** Where a finished line goes. Default: process.stdout. */
  write?: (line: string) => void;
  now?: () => Date;
}

/** Field names that are never written as given (matched case-insensitively against the whole name). */
export const REDACT_KEY =
  /^(authorization|cookie|set-cookie|password|passwd|secret|token|csrf.*|.*token|.*secret|.*password|api[-_]?key|.*login|email|.*email|ip|client[-_]?ip|remote[-_]?addr(ess)?|x-forwarded-for|forwarded|tailscale-user-.*)$/i;

const MAX_MSG = 2000;
const MAX_STRING = 2000;

function isLevel(v: unknown): v is Level {
  return typeof v === "string" && v in RANK;
}

/** An Error as a small object: name, message and code. Never the stack (paths) or attached data. */
export function errorFields(err: unknown): Fields {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      name: err.name,
      message: clip(err.message, 500),
      ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    };
  }
  return { message: clip(String(err), 500) };
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function clean(value: unknown, depth: number): unknown {
  if (value instanceof Error) return errorFields(value);
  if (typeof value === "string") return clip(value, MAX_STRING);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1));
  const out: Fields = {};
  for (const [k, v] of Object.entries(value))
    out[k] = REDACT_KEY.test(k) ? "[redacted]" : clean(v, depth + 1);
  return out;
}

const RESERVED = new Set(["ts", "level", "app", "msg"]);

/** Builds one log line (without the newline). Exported for tests and for services with their own writer. */
export function formatLine(app: string, level: Level, msg: string, fields: Fields, now: Date): string {
  const line: Fields = { ts: now.toISOString(), level, app, msg: clip(String(msg), MAX_MSG) };
  if (fields.requestId !== undefined) line.requestId = fields.requestId;
  for (const [k, v] of Object.entries(fields)) {
    if (RESERVED.has(k) || k === "requestId" || v === undefined) continue;
    line[k] = REDACT_KEY.test(k) ? "[redacted]" : clean(v, 1);
  }
  try {
    return JSON.stringify(line);
  } catch {
    return JSON.stringify({ ts: line.ts, level, app, msg: line.msg, logError: "fields not serialisable" });
  }
}

export function createLogger(opts: LoggerOptions, bound: Fields = {}): Logger {
  const envLevel = process.env.LOG_LEVEL?.trim().toLowerCase();
  const min = RANK[opts.level ?? (isLevel(envLevel) ? envLevel : "info")];
  const write = opts.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = opts.now ?? (() => new Date());
  const emit = (level: Level, msg: string, fields?: Fields) => {
    if (RANK[level] < min) return;
    write(formatLine(opts.app, level, msg, { ...bound, ...fields }, now()));
  };
  return {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    child: (fields) => createLogger(opts, { ...bound, ...fields }),
  };
}
