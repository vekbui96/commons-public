/**
 * The standard health answer (docs/standards.md, "Health"):
 *
 *   200 { "ok": true,  "app": "commons-api", "version": "0.1.0+abc1234", "checks": { "db": { "ok": true } } }
 *   503 { "ok": false, ..., "checks": { "db": { "ok": false, "detail": "timeout after 2000 ms" } } }
 *
 * Every check runs at the same time, each with its own timeout. A check that throws, times out or
 * returns false fails. `ok` is true only when every critical check passed; a non-critical check
 * (`critical: false`) is reported but never turns `ok` false.
 */
import type { IncomingMessage } from "node:http";

export interface CheckResult {
  ok: boolean;
  detail?: string;
}

/** void or true = ok, false = failed, or a full result. Throwing = failed (detail: the message). */
export type CheckFn = () => CheckResult | boolean | void | Promise<CheckResult | boolean | void>;

export interface CheckSpec {
  run: CheckFn;
  /** Default true. A non-critical check is reported but does not make the service unhealthy. */
  critical?: boolean;
  /** Overrides the default timeout for this check. */
  timeoutMs?: number;
}

export interface HealthOptions {
  app: string;
  version: string;
  checks: Record<string, CheckFn | CheckSpec>;
  /** Per check, default 2000 ms. */
  timeoutMs?: number;
}

export interface HealthBody {
  ok: boolean;
  app: string;
  version: string;
  checks: Record<string, CheckResult>;
}

export const CHECK_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_DETAIL = 200;

function detailOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, " ");
  return s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s;
}

function normalise(v: CheckResult | boolean | void): CheckResult {
  if (v === undefined || v === true) return { ok: true };
  if (v === false) return { ok: false };
  const detail = detailOf(v.detail);
  return detail === undefined ? { ok: v.ok === true } : { ok: v.ok === true, detail };
}

async function runOne(fn: CheckFn, timeoutMs: number): Promise<CheckResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<CheckResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, detail: `timeout after ${timeoutMs} ms` }), timeoutMs);
    timer.unref?.();
  });
  try {
    const work = (async () => normalise(await fn()))().catch((err: unknown): CheckResult => ({
      ok: false,
      detail: detailOf(err instanceof Error ? err.message : err) ?? "error",
    }));
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs the checks and builds the answer. Never throws. */
export async function runHealth(opts: HealthOptions): Promise<{ status: 200 | 503; body: HealthBody }> {
  const names = Object.keys(opts.checks);
  for (const n of names) if (!CHECK_NAME.test(n)) throw new Error(`health check name "${n}" is not allowed`);
  const specs = names.map((n) => {
    const c = opts.checks[n]!;
    return typeof c === "function" ? { run: c } : c;
  });
  const results = await Promise.all(specs.map((s) => runOne(s.run, s.timeoutMs ?? opts.timeoutMs ?? 2000)));
  const checks: Record<string, CheckResult> = {};
  let ok = true;
  names.forEach((n, i) => {
    checks[n] = results[i]!;
    if (!results[i]!.ok && specs[i]!.critical !== false) ok = false;
  });
  return { status: ok ? 200 : 503, body: { ok, app: opts.app, version: opts.version, checks } };
}

/** The part of an Express-style response the handler uses. */
export interface JsonResponse {
  status(code: number): this;
  set(field: string, value: string): this;
  json(body: unknown): unknown;
}

/**
 * An Express-style handler for GET /health. `extra` adds service-specific fields (kept for older
 * readers); it cannot replace ok, app, version or checks.
 */
export function healthHandler(
  opts: HealthOptions | (() => HealthOptions),
  extra?: (body: HealthBody) => Record<string, unknown>,
) {
  return (_req: IncomingMessage, res: JsonResponse, next?: (err?: unknown) => void) => {
    const o = typeof opts === "function" ? opts() : opts;
    runHealth(o).then(
      ({ status, body }) => {
        const more = { ...extra?.(body) };
        for (const k of ["ok", "app", "version", "checks"]) delete more[k];
        res
          .status(status)
          .set("Cache-Control", "no-store")
          .json({ ok: body.ok, app: body.app, version: body.version, ...more, checks: body.checks });
      },
      next ?? (() => undefined),
    );
  };
}
