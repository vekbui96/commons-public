import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTrustedProxies, type TrustProxy } from "./proxy";

/** This module's folder: src/ under tsx, dist/ in the compiled build. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface Config {
  production: boolean;
  port: number;
  host: string;
  /** public-tags.json, written by the private commons-api; read only here. */
  snapshotPath: string;
  /** public.db, this gateway's own database. */
  dbPath: string;
  /** Peers whose X-Forwarded-For is believed (GATEWAY_TRUSTED_PROXIES; default loopback). */
  trustProxy: TrustProxy;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.GATEWAY_HOST?.trim() || "127.0.0.1";
  // GATEWAY_CONTAINER=1 only in the container image: there the gateway must listen on the
  // container's own interface (0.0.0.0) for Caddy to reach it, and compose publishes no host port.
  const container = env.GATEWAY_CONTAINER?.trim() === "1";
  const trustedProxies = env.GATEWAY_TRUSTED_PROXIES?.trim();
  if (container) {
    if (isIP(host) === 0) throw new Error(`GATEWAY_HOST must be an IP address (got ${host})`);
    // Behind Caddy every request comes from Caddy's address; trusting only loopback would put every
    // visitor in one rate-limit bucket. Refuse to start rather than guess.
    if (!trustedProxies) {
      throw new Error(
        "GATEWAY_CONTAINER=1 needs GATEWAY_TRUSTED_PROXIES (Caddy's address on the edge network)",
      );
    }
  } else if (!LOOPBACK.has(host)) {
    // Funnel proxies to loopback; X-Forwarded-For is trusted only because of this.
    throw new Error(`GATEWAY_HOST must be a loopback address (got ${host})`);
  }
  const port = Number(env.GATEWAY_PORT ?? 8792);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("GATEWAY_PORT is not a port");
  return {
    production: env.NODE_ENV === "production",
    port,
    host,
    snapshotPath: path.resolve(
      env.GATEWAY_SNAPSHOT_PATH?.trim() || path.join(ROOT, "data", "public-tags.json"),
    ),
    dbPath: path.resolve(env.GATEWAY_DB_PATH?.trim() || path.join(ROOT, "data", "public.db")),
    trustProxy: parseTrustedProxies(trustedProxies),
  };
}
