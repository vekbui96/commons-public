/**
 * Request IDs and access logs (docs/standards.md, "Request IDs").
 *
 * - `requestId()` middleware: takes `X-Request-Id` when it is well-formed (one value, 8-128 chars of
 *   `A-Z a-z 0-9 . _ : -`), otherwise generates a UUID; echoes it on the response and remembers it
 *   for `getRequestId(req)`. Pass it on with `downstreamHeaders(req)` on every outbound call.
 * - `accessLog()` middleware: one JSON line per finished request: method, path (no query string),
 *   status, durationMs, requestId. Never headers, bodies, query strings or client addresses.
 *
 * Typed against node:http, so it works under Express (whose req/res extend these) and raw http.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Fields, Logger } from "./log.ts";

export const REQUEST_ID_HEADER = "X-Request-Id";
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export type Next = (err?: unknown) => void;
export type Middleware = (req: IncomingMessage, res: ServerResponse, next: Next) => void;

const ids = new WeakMap<IncomingMessage, string>();

/** The incoming value if well-formed, else a new UUID. */
export function acceptRequestId(given: string | string[] | undefined, generate: () => string = randomUUID) {
  return typeof given === "string" && REQUEST_ID_PATTERN.test(given) ? given : generate();
}

export function requestId(opts: { generate?: () => string } = {}): Middleware {
  return (req, res, next) => {
    const id = acceptRequestId(req.headers["x-request-id"], opts.generate);
    ids.set(req, id);
    res.setHeader(REQUEST_ID_HEADER, id);
    next();
  };
}

/** The request's ID (set by `requestId()`), or undefined before it ran. */
export function getRequestId(req: IncomingMessage): string | undefined {
  return ids.get(req);
}

/** Headers to add to an outbound call made while serving `req`. */
export function downstreamHeaders(req: IncomingMessage): Record<string, string> {
  const id = ids.get(req);
  return id ? { [REQUEST_ID_HEADER]: id } : {};
}

/** The URL path without the query string (which may hold personal data), clipped to 200 chars. */
export function pathOnly(url: string | undefined): string {
  const p = (url ?? "").split("?")[0]!.split("#")[0]!;
  return p.length > 200 ? `${p.slice(0, 200)}…` : p;
}

export interface AccessLogOptions {
  /** Skip some requests (e.g. a health check polled every few seconds). */
  skip?: (req: IncomingMessage) => boolean;
  /** What to log as the path. Default: the original URL path without the query string. */
  path?: (req: IncomingMessage) => string;
  /** Extra fields for the line (never personal data). */
  fields?: (req: IncomingMessage, res: ServerResponse) => Fields;
  now?: () => number;
}

export function accessLog(log: Logger, opts: AccessLogOptions = {}): Middleware {
  const now = opts.now ?? (() => performance.now());
  return (req, res, next) => {
    if (opts.skip?.(req)) return next();
    const start = now();
    // Express rewrites req.url inside mounted routers; originalUrl keeps the full path.
    const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url;
    const path = opts.path ? undefined : pathOnly(url);
    let done = false;
    const finish = (aborted: boolean) => {
      if (done) return;
      done = true;
      const status = aborted && !res.headersSent ? 499 : res.statusCode;
      const line: Fields = {
        requestId: ids.get(req),
        method: req.method,
        path: opts.path ? opts.path(req) : path,
        status,
        durationMs: Math.round((now() - start) * 10) / 10,
        ...(aborted ? { aborted: true } : {}),
        ...opts.fields?.(req, res),
      };
      if (status >= 500) log.error("request", line);
      else log.info("request", line);
    };
    res.once("finish", () => finish(false));
    res.once("close", () => finish(!res.writableFinished));
    next();
  };
}
