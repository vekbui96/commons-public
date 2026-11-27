import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * The gateway's own database, public.db (contract: "Hand-off files", 2). The
 * private commons-api reads `meta` and `public_runs` read-only as untrusted input.
 * Rollback-journal mode so a read-only reader in another process needs no -shm.
 * Never stores a key or a raw IP.
 */
export const MIGRATIONS: readonly string[] = [
  // 1: instance id, runs, request audit.
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE public_runs (
     id INTEGER PRIMARY KEY,
     at TEXT NOT NULL,
     tag_id TEXT NOT NULL,
     action_type TEXT NOT NULL,
     code TEXT NOT NULL
   );
   CREATE INDEX public_runs_at ON public_runs (at);
   CREATE TABLE public_audit (
     id INTEGER PRIMARY KEY,
     at TEXT NOT NULL,
     method TEXT NOT NULL,
     route TEXT NOT NULL,
     tag_id TEXT,
     status INTEGER NOT NULL,
     code TEXT NOT NULL,
     ip_hash TEXT NOT NULL
   );
   CREATE INDEX public_audit_at ON public_audit (at);`,
];

export type RunCode = "opened" | "shown" | "counted" | "deduped" | "capped";

export interface AuditEntry {
  method: string;
  route: string;
  tagId: string | null;
  status: number;
  code: string;
  ipHash: string;
}

export interface Store {
  db: DatabaseSync;
  instance(): string;
  recordRun(tagId: string, actionType: string, code: RunCode, at: string): void;
  audit(entry: AuditEntry, at: string): void;
  /** Drops runs older than 200 days and audit rows older than 30; at most once an hour. */
  prune(nowMs: number, force?: boolean): void;
  close(): void;
}

const DAY = 24 * 60 * 60 * 1000;
export const RUN_RETENTION_DAYS = 200;
export const AUDIT_RETENTION_DAYS = 30;

function migrate(db: DatabaseSync): void {
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('instance', ?)").run(randomUUID());
}

export function openStore(file: string): Store {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA busy_timeout = 2000");
  migrate(db);

  const insertRun = db.prepare("INSERT INTO public_runs (at, tag_id, action_type, code) VALUES (?, ?, ?, ?)");
  const insertAudit = db.prepare(
    "INSERT INTO public_audit (at, method, route, tag_id, status, code, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const pruneRuns = db.prepare("DELETE FROM public_runs WHERE at < ?");
  const pruneAudit = db.prepare("DELETE FROM public_audit WHERE at < ?");
  let prunedAt = -Infinity;

  return {
    db,
    instance: () =>
      (db.prepare("SELECT value FROM meta WHERE key = 'instance'").get() as { value: string }).value,
    recordRun(tagId, actionType, code, at) {
      insertRun.run(at, tagId, actionType, code);
    },
    audit(e, at) {
      insertAudit.run(at, e.method, e.route, e.tagId, e.status, e.code, e.ipHash);
    },
    prune(nowMs, force = false) {
      if (!force && nowMs - prunedAt < 60 * 60 * 1000) return;
      prunedAt = nowMs;
      pruneRuns.run(new Date(nowMs - RUN_RETENTION_DAYS * DAY).toISOString());
      pruneAudit.run(new Date(nowMs - AUDIT_RETENTION_DAYS * DAY).toISOString());
    },
    close: () => db.close(),
  };
}
