import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from "express";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { keyMatches, type Snapshot } from "./snapshot";
import type { RunCode, Store } from "./store";
import { ExpiringMap, Limits, MINUTE } from "./limits";
import { isLoopback, type TrustProxy } from "./proxy";
import { PAGES_ORIGIN } from "./config";
import { isIdempotencyKey, isTagId, isTagKey, type PublicTag } from "./validate";
import { createLogger, getRequestId, healthHandler, requestId } from "../vendor/node-kit/index.ts";

/** The service name in logs and /health. */
export const APP_NAME = "commons-public";
/** `<package version>+<commit>` from scripts/build.mjs; "dev" under tsx. */
declare const __GATEWAY_VERSION__: string | undefined;
export const VERSION: string = typeof __GATEWAY_VERSION__ === "string" ? __GATEWAY_VERSION__ : "dev";

/** The default (and always allowed) browser origin for CORS (contract: "Public gateway"). */
export const ALLOWED_ORIGIN = PAGES_ORIGIN;
export const PREFIX = "/public/v1";
const TAG_ROUTE = `${PREFIX}/nfc/t/:id`;
const RUN_ROUTE = `${PREFIX}/nfc/t/:id/run`;
const IDEMPOTENCY_MS = 10 * MINUTE;

export interface GatewayDeps {
  snapshot: Snapshot;
  store: Store;
  limits?: Limits;
  now?: () => number;
  /** Where each JSON log line goes (default stdout). Lines never hold keys, raw IPs or tag ids. */
  log?: (line: string) => void;
  /** Peers whose X-Forwarded-For is believed (default loopback; GATEWAY_TRUSTED_PROXIES). */
  trustProxy?: TrustProxy;
  /** Exact origins that get CORS headers (default the Pages origin; GATEWAY_ALLOWED_ORIGINS). */
  allowedOrigins?: readonly string[];
}

type RunAnswer = {
  ok: true;
  run: { at: string; ok: true; message: string };
};

const RUN_MESSAGE: Record<PublicTag["action"]["type"], string> = {
  open_url: "Opened",
  note: "Shown",
  log: "Logged",
};

/**
 * The client IP: the last X-Forwarded-For entry when the TCP peer is a trusted proxy
 * (default: loopback, where tailscaled's Funnel proxy appends it), otherwise the peer address.
 */
export function clientIp(
  peer: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: TrustProxy = isLoopback,
): string {
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  if (trustProxy(peer) && header) {
    const last = header.split(",").pop()!.trim();
    if (isIP(last)) return last;
  }
  return peer ?? "unknown";
}

/** Salted per UTC day, salt in memory only: the stored hash can't be mapped back to an IP later. */
function createIpHasher(now: () => number) {
  let day = "";
  let salt = Buffer.alloc(0);
  return (ip: string) => {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      salt = randomBytes(32);
    }
    return createHash("sha256").update(salt).update(ip).digest("hex").slice(0, 16);
  };
}

export function createGateway({
  snapshot,
  store,
  limits = new Limits(),
  now = Date.now,
  trustProxy = isLoopback,
  allowedOrigins = [ALLOWED_ORIGIN],
  log = (line) =>
    void process.stdout.write(`${line}
`),
}: GatewayDeps): express.Express {
  const logger = createLogger({ app: APP_NAME, write: log, now: () => new Date(now()) });
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("trust proxy", false);
  const hashIp = createIpHasher(now);
  const replays = new ExpiringMap<RunAnswer>(5000);

  const ipOf = (req: Request) =>
    clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], trustProxy);

  /** Answers, logs one line and (unless told not to) writes an audit row. */
  const answer = (
    req: Request,
    res: Response,
    status: number,
    body: Record<string, unknown>,
    opts: { route: string; code: string; audit?: boolean },
  ) => {
    res.status(status).json(body);
    const at = new Date(now()).toISOString();
    // One JSON line per answer: the route template and outcome code, never the tag id, key or IP.
    logger.info("request", {
      requestId: getRequestId(req),
      method: req.method,
      route: opts.route,
      status,
      code: opts.code,
    });
    if (opts.audit === false) return;
    const id = req.params?.id;
    try {
      store.audit(
        {
          method: req.method,
          route: opts.route,
          tagId: isTagId(id) ? id : null,
          status,
          code: opts.code,
          ipHash: hashIp(ipOf(req)),
        },
        at,
      );
      store.prune(now());
    } catch {
      // The answer is already sent; a failed audit write must not crash the gateway.
    }
  };

  // X-Request-Id: a well-formed one is kept, otherwise generated; echoed on every answer.
  app.use(requestId());

  // Headers on every answer.
  app.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      Vary: "Origin",
    });
    next();
  });

  // Global limit first: over it, nothing else runs and nothing is audited.
  app.use((req, res, next) => {
    const t = now();
    const g = limits.global.hit("all", t);
    if (!g.ok || limits.overloaded(t)) {
      const retryAfter = g.ok ? 60 : g.retryAfter;
      res.set("Retry-After", String(retryAfter));
      return answer(
        req,
        res,
        503,
        { ok: false, error: "busy", retryAfter },
        { route: "*", code: "busy", audit: false },
      );
    }
    next();
  });

  // CORS: an exact-match allowlist; any other Origin is refused.
  const origins = new Set(allowedOrigins);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin === undefined) return next();
    if (!origins.has(origin)) {
      return answer(
        req,
        res,
        403,
        { ok: false, error: "origin_not_allowed" },
        { route: "*", code: "origin_not_allowed" },
      );
    }
    res.set("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS") {
      res.set({
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Headers": "Content-Type, X-Tag-Key, Idempotency-Key",
        "Access-Control-Max-Age": "600",
      });
      res.status(204).end();
      return;
    }
    next();
  });

  // The standard health shape plus the older fields (service, snapshot). The database is critical; a
  // missing or invalid snapshot only means no public tags, so it is reported but stays 200.
  const health: RequestHandler = healthHandler(
    {
      app: APP_NAME,
      version: VERSION,
      checks: {
        db: () => void store.db.prepare("SELECT 1").get(),
        snapshot: {
          critical: false,
          run: () => {
            const s = snapshot.status();
            return s === "ok" ? true : { ok: false, detail: s };
          },
        },
      },
    },
    () => ({ service: APP_NAME, snapshot: snapshot.status() }),
  );
  app.get("/health", health);
  app.get(`${PREFIX}/health`, health);

  // Per-IP limits for everything that isn't health: lockout, then 30 / minute.
  app.use((req, res, next) => {
    const t = now();
    const ip = ipOf(req);
    const locked = limits.lockedFor(ip, t);
    const verdict = locked === null ? limits.perIp.hit(ip, t) : { ok: false, retryAfter: locked };
    if (!verdict.ok) {
      res.set("Retry-After", String(verdict.retryAfter));
      return answer(
        req,
        res,
        429,
        { ok: false, error: "rate_limited", retryAfter: verdict.retryAfter },
        { route: "*", code: locked === null ? "rate_limited" : "locked_out" },
      );
    }
    next();
  });

  const unavailable = (req: Request, res: Response, route: string, code: string) => {
    limits.noteUnavailable(ipOf(req), now());
    answer(req, res, 404, { ok: false, error: "tag_unavailable" }, { route, code });
  };

  /** Format checks, then the snapshot lookup and the constant-time key check. */
  const lookup = (req: Request): { tag: PublicTag } | { reason: string } => {
    const id = req.params.id;
    const key = req.headers["x-tag-key"];
    if (!isTagId(id)) return { reason: "bad_id" };
    if (!isTagKey(key)) return { reason: "bad_key" };
    const tag = snapshot.find(id);
    if (!keyMatches(tag, key)) return { reason: tag ? "wrong_key" : "unknown_tag" };
    return { tag: tag! };
  };

  app.get(TAG_ROUTE, (req, res) => {
    const found = lookup(req);
    if ("reason" in found) return unavailable(req, res, TAG_ROUTE, found.reason);
    const { id, name, action } = found.tag;
    answer(req, res, 200, { ok: true, tag: { id, name, action } }, { route: TAG_ROUTE, code: "read" });
  });

  const json = express.json({ limit: "1kb", strict: true, type: "application/json" });
  app.post(
    RUN_ROUTE,
    (req, res, next) => {
      if (!req.is("application/json")) return unavailable(req, res, RUN_ROUTE, "bad_content_type");
      next();
    },
    json,
    (req, res) => {
      const found = lookup(req);
      if ("reason" in found) return unavailable(req, res, RUN_ROUTE, found.reason);
      const idem = req.headers["idempotency-key"];
      if (idem !== undefined && !isIdempotencyKey(idem)) {
        return unavailable(req, res, RUN_ROUTE, "bad_idempotency_key");
      }
      const body: unknown = req.body;
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return unavailable(req, res, RUN_ROUTE, "bad_body");
      }
      const t = now();
      const tag = found.tag;
      const replayKey = idem ? `${tag.id}|${idem}` : null;
      const previous = replayKey ? replays.get(replayKey, t) : undefined;
      if (previous) {
        return answer(req, res, 200, { ...previous, replayed: true }, { route: RUN_ROUTE, code: "replayed" });
      }
      const hourly = limits.runsPerTag.hit(tag.id, t);
      if (!hourly.ok) {
        res.set("Retry-After", String(hourly.retryAfter));
        return answer(
          req,
          res,
          429,
          { ok: false, error: "rate_limited", retryAfter: hourly.retryAfter },
          { route: RUN_ROUTE, code: "tag_rate_limited" },
        );
      }
      const code: RunCode =
        tag.action.type === "open_url"
          ? "opened"
          : tag.action.type === "note"
            ? "shown"
            : limits.logTap(tag.id, ipOf(req), t);
      const at = new Date(t).toISOString();
      store.recordRun(tag.id, tag.action.type, code, at);
      const result: RunAnswer = { ok: true, run: { at, ok: true, message: RUN_MESSAGE[tag.action.type] } };
      if (replayKey) replays.set(replayKey, result, t + IDEMPOTENCY_MS);
      answer(req, res, 200, result, { route: RUN_ROUTE, code });
    },
  );

  app.use((req, res) => {
    answer(req, res, 404, { ok: false, error: "not_found" }, { route: "other", code: "not_found" });
  });

  // Body parse errors (bad JSON, over 1 KB) on the run route: the uniform answer. Never a stack trace.
  const onError: ErrorRequestHandler = (_err, req, res, _next) => {
    if (res.headersSent) return;
    unavailable(req, res, req.method === "POST" ? RUN_ROUTE : "other", "bad_body");
  };
  app.use(onError);

  return app;
}
