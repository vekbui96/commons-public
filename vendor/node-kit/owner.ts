/**
 * Owner-only routes behind `tailscale serve` (docs/standards.md, "Private routes"). Extracted from
 * commons-api src/core/security.ts (whose behaviour this keeps exactly) and the hub action server.
 *
 * - originGuard: a present Origin that is not allowed is refused (403 origin_not_allowed). An allowed
 *   cross-origin request gets CORS headers; preflights are answered here (they carry no identity); a
 *   preflight asking for Private Network Access gets it only from `privateNetworkOrigins`.
 * - requireOwner, in this order: identity not loaded yet (503 identity_not_ready); TCP peer is not
 *   tailscaled (403 not_via_tailscale); no Tailscale-User-Login (401 identity_required); Host not in
 *   `hosts` (403 wrong_host); login is not the owner, case-insensitive (403 not_owner); first
 *   X-Forwarded-For entry missing or one of this node's own tailnet IPs (403 self_request).
 *   `tailscale serve` sets the identity headers and overwrites client copies; they are trusted only
 *   because the service listens on loopback and (in production) the peer check passes.
 * - requireCsrf, on writes (POST/PUT/PATCH/DELETE): an allowed Origin (403 origin_required), and the
 *   per-boot token in the token header, compared in constant time (403 csrf_token_invalid). Optional
 *   hub-style checks: Origin must be https://<Host>, Sec-Fetch-Site same-origin when sent, JSON body.
 *
 * The config object is read on every request, so production can fill ownerLogin and selfIps in once
 * `tailscale status` answers.
 */
import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Next } from "./http.ts";

export interface PeerVerdict {
  ok: boolean;
  why?: string;
}
export type PeerCheck = (socket: Socket) => Promise<PeerVerdict>;

export interface OwnerConfig {
  /** The tailnet login of the owner; null until known. Compared case-insensitively. */
  ownerLogin: string | null;
  /** Allowed Host header values (e.g. "node.tailnet.ts.net:8445"); null = no Host check. */
  hosts: string[] | null;
  /** This node's tailnet IPs: requests forwarded from them are refused. */
  selfIps: string[];
  /** In production: the TCP peer must be tailscaled. Omitted = no peer check (dev, tests). */
  peerCheck?: PeerCheck;
}

export interface CorsConfig {
  /** Browser origins allowed at all (exact strings or patterns). */
  allowedOrigins: (string | RegExp)[];
  /** Cross-origin preflights from these get Access-Control-Allow-Private-Network. */
  privateNetworkOrigins: string[];
}

export interface CsrfConfig {
  /** Origins a write may come from. Ignored when `sameHostOrigin` is set. */
  allowedOrigins: (string | RegExp)[];
  /** The per-boot token (newCsrfToken()). */
  csrfToken: string;
}

export interface CsrfOptions {
  /** The header the token arrives in, e.g. "X-Commons-Token". */
  tokenHeader: string;
  /** Hub style: Origin (or Referer) must be exactly "https://" + Host. */
  sameHostOrigin?: boolean;
  /** Hub style: refuse a Sec-Fetch-Site other than same-origin when the browser sends one. */
  sameOriginFetch?: boolean;
  /** Hub style: writes must be Content-Type application/json (415 json_required). */
  requireJson?: boolean;
}

/** The part of an Express response these guards use (Express's Response satisfies it). */
export interface GuardResponse {
  status(code: number): this;
  set(field: string, value: string): this;
  set(fields: Record<string, string>): this;
  json(body: unknown): unknown;
  vary(field: string): unknown;
  end(): unknown;
}

export type Guard = (req: IncomingMessage, res: GuardResponse, next: Next) => void;

export const WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function newCsrfToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/** Constant-time comparison; false for a missing or empty value. */
export function tokenMatches(given: string | undefined, token: string): boolean {
  if (!given || !token) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function originAllowed(origin: string, allowed: (string | RegExp)[]): boolean {
  return allowed.some((rule) => (typeof rule === "string" ? rule === origin : rule.test(origin)));
}

/** "name:port" for each allowed port: the Host allowlist for a node serving on several ports. */
export function hostsForPorts(dnsName: string, ports: readonly number[]): string[] {
  const name = dnsName.replace(/\.$/, "");
  return ports.map((p) => `${name}:${p}`);
}

/** A string header value; a repeated header (array) counts as missing. */
export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return typeof value === "string" ? value : undefined;
}

/** The first X-Forwarded-For entry (set by tailscale serve), or "". */
export function firstForwarded(req: IncomingMessage): string {
  return (header(req, "x-forwarded-for") ?? "").split(",")[0]!.trim();
}

export function refuse(res: GuardResponse, status: number, error: string) {
  res.status(status).set("Cache-Control", "no-store").json({ error });
}

export interface OriginGuardOptions {
  /** Added to Access-Control-Allow-Headers after Content-Type. */
  tokenHeader: string;
  methods?: string;
}

export function originGuard(cors: CorsConfig, opts: OriginGuardOptions): Guard {
  const methods = opts.methods ?? "GET, POST, PUT, PATCH, DELETE";
  return (req, res, next) => {
    res.vary("Origin");
    const origin = header(req, "origin");
    if (origin === undefined) return next();
    if (!originAllowed(origin, cors.allowedOrigins)) return refuse(res, 403, "origin_not_allowed");
    res.set("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS" && header(req, "access-control-request-method")) {
      res.set({
        "Access-Control-Allow-Methods": methods,
        "Access-Control-Allow-Headers": `Content-Type, ${opts.tokenHeader}`,
        "Access-Control-Max-Age": "600",
      });
      if (
        header(req, "access-control-request-private-network") === "true" &&
        cors.privateNetworkOrigins.includes(origin)
      ) {
        res.set("Access-Control-Allow-Private-Network", "true");
      }
      res.status(204).end();
      return;
    }
    next();
  };
}

export interface OwnerFailure {
  status: number;
  error: string;
  /** Only for logs (e.g. why the peer check failed); never sent to the client. */
  why?: string;
}

export interface OwnerCheckOptions {
  /** Let some requests from this node itself through (the hub's dashboard watchdog reads). */
  allowSelf?: (req: IncomingMessage) => boolean;
}

/** The owner checks, in the order above. null = the owner. */
export async function checkOwner(
  cfg: OwnerConfig,
  req: IncomingMessage,
  opts: OwnerCheckOptions = {},
): Promise<OwnerFailure | null> {
  if (!cfg.ownerLogin) return { status: 503, error: "identity_not_ready" };
  if (cfg.peerCheck) {
    const peer = await cfg.peerCheck(req.socket);
    if (!peer.ok) return { status: 403, error: "not_via_tailscale", why: peer.why };
  }
  const login = header(req, "tailscale-user-login");
  if (!login) return { status: 401, error: "identity_required" };
  if (cfg.hosts && !cfg.hosts.includes(header(req, "host") ?? ""))
    return { status: 403, error: "wrong_host" };
  if (login.toLowerCase() !== cfg.ownerLogin.toLowerCase()) return { status: 403, error: "not_owner" };
  const from = firstForwarded(req);
  if (!from || cfg.selfIps.includes(from)) {
    if (!(from && opts.allowSelf?.(req))) return { status: 403, error: "self_request" };
  }
  return null;
}

export function requireOwner(
  cfg: OwnerConfig,
  opts: OwnerCheckOptions & { onRefuse?: (req: IncomingMessage, failure: OwnerFailure) => void } = {},
): Guard {
  return (req, res, next) => {
    void checkOwner(cfg, req, opts).then((failure) => {
      if (!failure) return next();
      opts.onRefuse?.(req, failure);
      refuse(res, failure.status, failure.error);
    }, next);
  };
}

/** Hub style: Origin, or (when no Origin) a Referer, equals the expected origin. */
export function sameOrigin(req: IncomingMessage, expected: string): boolean {
  const o = header(req, "origin");
  if (o !== undefined) return o === expected;
  const r = header(req, "referer");
  return typeof r === "string" && (r === expected || r.startsWith(`${expected}/`));
}

export function requireCsrf(cfg: CsrfConfig, opts: CsrfOptions): Guard {
  return (req, res, next) => {
    if (!WRITE_METHODS.has(req.method ?? "")) return next();
    if (opts.sameOriginFetch) {
      const site = header(req, "sec-fetch-site");
      if (site !== undefined && site !== "same-origin") return refuse(res, 403, "cross_site");
    }
    if (opts.requireJson) {
      const type = (header(req, "content-type") ?? "").toLowerCase();
      if (!type.startsWith("application/json")) return refuse(res, 415, "json_required");
    }
    if (opts.sameHostOrigin) {
      const host = header(req, "host");
      if (!host || !sameOrigin(req, `https://${host}`)) return refuse(res, 403, "origin_required");
    } else {
      const origin = header(req, "origin");
      if (!origin || !originAllowed(origin, cfg.allowedOrigins)) return refuse(res, 403, "origin_required");
    }
    if (!tokenMatches(header(req, opts.tokenHeader), cfg.csrfToken))
      return refuse(res, 403, "csrf_token_invalid");
    next();
  };
}
