import path from "node:path";
import { fileURLToPath } from "node:url";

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
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.GATEWAY_HOST?.trim() || "127.0.0.1";
  // Funnel proxies to loopback; X-Forwarded-For is trusted only because of this.
  if (!LOOPBACK.has(host)) throw new Error(`GATEWAY_HOST must be a loopback address (got ${host})`);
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
  };
}
