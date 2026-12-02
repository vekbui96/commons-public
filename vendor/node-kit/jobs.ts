/**
 * A job table on node:sqlite (docs/standards.md, "Jobs"), generalised from commons-api's resume-tailor
 * scheduler. One table per app (named `<app>_jobs`), a small meta table beside it.
 *
 * States:
 *
 *   queued ──claim──► running ──complete──► succeeded
 *     ▲   │              │
 *     │   │ expires_at   ├──fail (retryable, attempts < maxAttempts)──► queued (runAfter = now + backoff)
 *     │   ▼              ├──fail (final, or attempts used up)──────────► failed
 *     │ failed(expired)  └──lease runs out (worker died)───────────────► queued with backoff, or failed
 *     │
 *     └── retry (from failed / cancelled; attempts reset)        cancel (queued / running) ──► cancelled
 *
 * - attempts counts claims. A claim takes a lease (owner + leaseUntil); only the lease holder can
 *   heartbeat, complete or fail the job. A late answer after the lease was lost or the job was
 *   cancelled is refused (false / null), never applied.
 * - idempotencyKey: unique per type. Enqueueing again with the same key returns the existing job
 *   (whatever its state) and `created: false`, until that job is pruned.
 * - expiresAt: a job still queued at that time fails with lastError "expired".
 * - Claim order is FIFO by creation time among jobs whose runAfter has passed: a retried job keeps its
 *   place in line once its backoff is over.
 * - Every change bumps a per-table change sequence and stamps the row with it: poll `seq()` or
 *   `changes(since)`, or stream them with `sseHandler()`. Pruned rows just disappear (the seq still moves).
 * - Payloads and results are JSON. They live in the app's database like any other app data: never
 *   secrets; logs carry ids, types, states and error codes, never payloads.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export const JOB_STATES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const FINISHED_STATES: readonly JobState[] = ["succeeded", "failed", "cancelled"];

export interface Job<P = unknown, R = unknown> {
  id: string;
  type: string;
  state: JobState;
  payload: P;
  result: R | null;
  idempotencyKey: string | null;
  attempts: number;
  maxAttempts: number;
  /** ISO time before which the job is not claimed (backoff). */
  runAfter: string;
  leaseOwner: string | null;
  leaseUntil: string | null;
  expiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** The change sequence value of this row's last change. */
  seq: number;
}

export interface BackoffOptions {
  /** Delay after the first failed attempt. Default 30 s. */
  baseMs?: number;
  /** Upper bound. Default 1 h. */
  maxMs?: number;
  /** Growth per attempt. Default 2. */
  factor?: number;
  /** 0..1: the delay is reduced by up to this fraction at random. Default 0.2. */
  jitter?: number;
}

export interface JobTableOptions {
  /** Table name, `<app>_jobs` by convention: lower case, digits and underscores. */
  name: string;
  now?: () => number;
  random?: () => number;
  newId?: () => string;
  /** Default lease for a claim. Default 5 min. */
  leaseMs?: number;
  /** Default attempts per job. Default 3. */
  maxAttempts?: number;
  backoff?: BackoffOptions;
}

export interface EnqueueInput<P> {
  type: string;
  payload: P;
  idempotencyKey?: string;
  maxAttempts?: number;
  /** Not before this time (ms since epoch). Default now. */
  runAfter?: number;
  /** Fail as "expired" if still queued at this time (ms since epoch). */
  expiresAt?: number;
}

export interface JobFilter {
  state?: JobState;
  type?: string;
  limit?: number;
}

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const TYPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const KEY = /^[\x21-\x7e]{1,200}$/;
const MAX_ERROR = 500;

/** Append-only. `$` is replaced with the table name. */
const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS $ (
     id              TEXT PRIMARY KEY,
     type            TEXT NOT NULL,
     state           TEXT NOT NULL,
     payload         TEXT NOT NULL,
     result          TEXT,
     idempotency_key TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     max_attempts    INTEGER NOT NULL,
     run_after       INTEGER NOT NULL,
     lease_owner     TEXT,
     lease_until     INTEGER,
     expires_at      INTEGER,
     last_error      TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     finished_at     INTEGER,
     seq             INTEGER NOT NULL,
     UNIQUE (type, idempotency_key)
   ) WITHOUT ROWID;
   CREATE INDEX IF NOT EXISTS $_claim ON $ (state, created_at, id);
   CREATE INDEX IF NOT EXISTS $_seq ON $ (seq);`,
];

interface Row {
  id: string;
  type: string;
  state: string;
  payload: string;
  result: string | null;
  idempotency_key: string | null;
  attempts: number;
  max_attempts: number;
  run_after: number;
  lease_owner: string | null;
  lease_until: number | null;
  expires_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  seq: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toJob<P, R>(r: Row): Job<P, R> {
  return {
    id: r.id,
    type: r.type,
    state: r.state as JobState,
    payload: parseJson(r.payload) as P,
    result: parseJson(r.result) as R | null,
    idempotencyKey: r.idempotency_key,
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    runAfter: iso(Number(r.run_after)),
    leaseOwner: r.lease_owner,
    leaseUntil: isoOrNull(r.lease_until === null ? null : Number(r.lease_until)),
    expiresAt: isoOrNull(r.expires_at === null ? null : Number(r.expires_at)),
    lastError: r.last_error,
    createdAt: iso(Number(r.created_at)),
    updatedAt: iso(Number(r.updated_at)),
    finishedAt: isoOrNull(r.finished_at === null ? null : Number(r.finished_at)),
    seq: Number(r.seq),
  };
}

/** Error text for lastError: control characters removed, at most 500 chars. */
export function cleanError(e: unknown): string {
  const s = (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return (s || "error").slice(0, MAX_ERROR);
}

/** The delay before attempt `attempts + 1`, given `attempts` already used (>= 1). */
export function backoffDelay(
  attempts: number,
  opts: BackoffOptions = {},
  random: () => number = Math.random,
) {
  const base = opts.baseMs ?? 30_000;
  const max = opts.maxMs ?? 3_600_000;
  const factor = opts.factor ?? 2;
  const jitter = Math.min(Math.max(opts.jitter ?? 0.2, 0), 1);
  const raw = Math.min(max, base * factor ** Math.max(0, attempts - 1));
  return Math.round(raw * (1 - jitter * random()));
}

export function createJobTable(db: DatabaseSync, opts: JobTableOptions) {
  if (!NAME.test(opts.name)) throw new Error(`job table name "${opts.name}" is not allowed`);
  const t = opts.name;
  const meta = `${t}_meta`;
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const newId = opts.newId ?? (() => `job_${randomUUID().replace(/-/g, "").slice(0, 20)}`);
  const defaultLease = opts.leaseMs ?? 5 * 60_000;
  const defaultMax = opts.maxAttempts ?? 3;
  const listeners = new Set<(seq: number) => void>();

  db.exec(`CREATE TABLE IF NOT EXISTS ${meta} (key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`);
  const metaGet = (key: string) =>
    Number(
      (db.prepare(`SELECT value FROM ${meta} WHERE key = ?`).get(key) as { value: number } | undefined)
        ?.value ?? 0,
    );
  {
    const applied = metaGet("schema");
    for (let i = applied; i < MIGRATIONS.length; i++) {
      tx(() => {
        db.exec(MIGRATIONS[i]!.replaceAll("$", t));
        db.prepare(
          `INSERT INTO ${meta} (key, value) VALUES ('schema', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        ).run(i + 1);
      });
    }
  }

  /** A savepoint, so it works inside or outside a caller's transaction. */
  function tx<T>(fn: () => T): T {
    const sp = `jt_${t}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      db.exec(`RELEASE ${sp}`);
      return out;
    } catch (err) {
      db.exec(`ROLLBACK TO ${sp}`);
      db.exec(`RELEASE ${sp}`);
      throw err;
    }
  }

  let pendingSeq = 0;
  function bump(): number {
    const r = db
      .prepare(
        `INSERT INTO ${meta} (key, value) VALUES ('seq', 1) ON CONFLICT (key) DO UPDATE SET value = value + 1 RETURNING value`,
      )
      .get() as { value: number };
    pendingSeq = Number(r.value);
    return pendingSeq;
  }

  /** Runs a mutation in a savepoint; listeners hear the new seq after it is released. */
  function mutate<T>(fn: () => T): T {
    pendingSeq = 0;
    const out = tx(fn);
    if (pendingSeq) {
      const s = pendingSeq;
      pendingSeq = 0;
      for (const l of listeners) {
        try {
          l(s);
        } catch {
          // a listener never breaks a mutation
        }
      }
    }
    return out;
  }

  const getRow = (id: string) => db.prepare(`SELECT * FROM ${t} WHERE id = ?`).get(id) as Row | undefined;

  function update(id: string, set: Record<string, SQLInputValue>): void {
    const at = now();
    const seq = bump();
    const fields: Record<string, SQLInputValue> = { ...set, updated_at: at, seq };
    const cols = Object.keys(fields);
    db.prepare(`UPDATE ${t} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(
      ...cols.map((c) => fields[c]!),
      id,
    );
  }

  function finalFail(r: Row, error: string, at: number) {
    update(r.id, {
      state: "failed",
      last_error: error,
      lease_owner: null,
      lease_until: null,
      finished_at: at,
    });
  }

  function requeue(r: Row, error: string, delayMs: number, at: number) {
    update(r.id, {
      state: "queued",
      last_error: error,
      lease_owner: null,
      lease_until: null,
      run_after: at + delayMs,
    });
  }

  /** Expires queued jobs past expiresAt and takes back running jobs whose lease ran out. */
  function sweepNow(at: number): { expired: number; reclaimed: number } {
    const expired = db
      .prepare(`SELECT * FROM ${t} WHERE state = 'queued' AND expires_at IS NOT NULL AND expires_at <= ?`)
      .all(at) as unknown as Row[];
    for (const r of expired) finalFail(r, "expired", at);
    const lost = db
      .prepare(`SELECT * FROM ${t} WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until <= ?`)
      .all(at) as unknown as Row[];
    for (const r of lost) {
      if (Number(r.attempts) >= Number(r.max_attempts)) finalFail(r, "lease_expired", at);
      else requeue(r, "lease_expired", backoffDelay(Number(r.attempts), opts.backoff, random), at);
    }
    return { expired: expired.length, reclaimed: lost.length };
  }

  function typeClause(types?: readonly string[]): { sql: string; args: string[] } {
    if (!types || types.length === 0) return { sql: "", args: [] };
    return { sql: ` AND type IN (${types.map(() => "?").join(", ")})`, args: [...types] };
  }

  function held(id: string, owner: string, at: number): Row | null {
    const r = getRow(id);
    if (!r || r.state !== "running" || r.lease_owner !== owner) return null;
    if (r.lease_until !== null && Number(r.lease_until) <= at) return null;
    return r;
  }

  return {
    name: t,

    enqueue<P>(input: EnqueueInput<P>): { job: Job<P>; created: boolean } {
      if (!TYPE.test(input.type)) throw new Error(`job type "${input.type}" is not allowed`);
      const key = input.idempotencyKey ?? null;
      if (key !== null && !KEY.test(key))
        throw new Error("idempotencyKey must be 1-200 printable ASCII chars");
      const max = input.maxAttempts ?? defaultMax;
      if (!Number.isInteger(max) || max < 1) throw new Error("maxAttempts must be a positive integer");
      const payload = JSON.stringify(input.payload ?? null);
      return mutate(() => {
        if (key !== null) {
          const existing = db
            .prepare(`SELECT * FROM ${t} WHERE type = ? AND idempotency_key = ?`)
            .get(input.type, key) as Row | undefined;
          if (existing) return { job: toJob<P, unknown>(existing), created: false };
        }
        const at = now();
        const id = newId();
        db.prepare(
          `INSERT INTO ${t} (id, type, state, payload, idempotency_key, attempts, max_attempts, run_after,
             expires_at, created_at, updated_at, seq)
           VALUES (?, ?, 'queued', ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.type,
          payload,
          key,
          max,
          input.runAfter ?? at,
          input.expiresAt ?? null,
          at,
          at,
          bump(),
        );
        return { job: toJob<P, unknown>(getRow(id)!), created: true };
      });
    },

    /** Takes the oldest due job (optionally of these types) and leases it to `owner`. */
    claim<P = unknown>(
      owner: string,
      o: { types?: readonly string[]; leaseMs?: number } = {},
    ): Job<P> | null {
      if (!owner) throw new Error("claim needs an owner");
      return mutate(() => {
        const at = now();
        sweepNow(at);
        const tc = typeClause(o.types);
        const r = db
          .prepare(
            `SELECT * FROM ${t} WHERE state = 'queued' AND run_after <= ?${tc.sql} ORDER BY created_at, id LIMIT 1`,
          )
          .get(at, ...tc.args) as Row | undefined;
        if (!r) return null;
        update(r.id, {
          state: "running",
          attempts: Number(r.attempts) + 1,
          lease_owner: owner,
          lease_until: at + (o.leaseMs ?? defaultLease),
        });
        return toJob<P, unknown>(getRow(r.id)!);
      });
    },

    /** Extends the lease. False when `owner` no longer holds it. */
    heartbeat(id: string, owner: string, leaseMs: number = defaultLease): boolean {
      return mutate(() => {
        const at = now();
        if (!held(id, owner, at)) return false;
        update(id, { lease_until: at + leaseMs });
        return true;
      });
    },

    /** Marks the job succeeded. False when `owner` no longer holds the lease (the result is dropped). */
    complete(id: string, owner: string, result?: unknown): boolean {
      return mutate(() => {
        const at = now();
        if (!held(id, owner, at)) return false;
        update(id, {
          state: "succeeded",
          result: result === undefined ? null : JSON.stringify(result),
          lease_owner: null,
          lease_until: null,
          last_error: null,
          finished_at: at,
        });
        return true;
      });
    },

    /**
     * Records a failed attempt. Retryable (default) with attempts left: queued again after the backoff
     * (or `delayMs`). Otherwise failed. Returns the job after, or null when `owner` no longer holds it.
     */
    fail(
      id: string,
      owner: string,
      error: unknown,
      o: { retryable?: boolean; delayMs?: number } = {},
    ): Job | null {
      return mutate(() => {
        const at = now();
        const r = held(id, owner, at);
        if (!r) return null;
        const msg = cleanError(error);
        if (o.retryable !== false && Number(r.attempts) < Number(r.max_attempts)) {
          requeue(r, msg, o.delayMs ?? backoffDelay(Number(r.attempts), opts.backoff, random), at);
        } else finalFail(r, msg, at);
        return toJob(getRow(id)!);
      });
    },

    /** queued or running -> cancelled. Null when unknown or already finished. */
    cancel(id: string): Job | null {
      return mutate(() => {
        const r = getRow(id);
        if (!r || (r.state !== "queued" && r.state !== "running")) return null;
        update(id, { state: "cancelled", lease_owner: null, lease_until: null, finished_at: now() });
        return toJob(getRow(id)!);
      });
    },

    /** failed or cancelled -> queued now, attempts reset (lastError kept until the next outcome). */
    retry(id: string): Job | null {
      return mutate(() => {
        const r = getRow(id);
        if (!r || (r.state !== "failed" && r.state !== "cancelled")) return null;
        const at = now();
        update(id, { state: "queued", attempts: 0, run_after: at, finished_at: null, expires_at: null });
        return toJob(getRow(id)!);
      });
    },

    get<P = unknown, R = unknown>(id: string): Job<P, R> | null {
      const r = getRow(id);
      return r ? toJob<P, R>(r) : null;
    },

    list<P = unknown, R = unknown>(f: JobFilter = {}): Job<P, R>[] {
      const where: string[] = [];
      const args: SQLInputValue[] = [];
      if (f.state) (where.push("state = ?"), args.push(f.state));
      if (f.type) (where.push("type = ?"), args.push(f.type));
      const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
      const rows = db
        .prepare(
          `SELECT * FROM ${t}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id LIMIT ${limit}`,
        )
        .all(...args) as unknown as Row[];
      return rows.map((r) => toJob<P, R>(r));
    },

    counts(): Record<JobState, number> {
      const out = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
      const rows = db.prepare(`SELECT state, COUNT(*) AS n FROM ${t} GROUP BY state`).all() as {
        state: JobState;
        n: number;
      }[];
      for (const r of rows) out[r.state] = Number(r.n);
      return out;
    },

    /** The current change sequence (0 before the first change). */
    seq(): number {
      return metaGet("seq");
    },

    /** Jobs changed after `since`, oldest change first; `more` when the limit cut the list. */
    changes(since: number, limit = 100): { seq: number; jobs: Job[]; more: boolean } {
      const n = Math.min(Math.max(limit, 1), 1000);
      const rows = db
        .prepare(`SELECT * FROM ${t} WHERE seq > ? ORDER BY seq LIMIT ?`)
        .all(since, n + 1) as unknown as Row[];
      return { seq: metaGet("seq"), jobs: rows.slice(0, n).map((r) => toJob(r)), more: rows.length > n };
    },

    /** The earliest runAfter among queued jobs (when a worker should look again), or null. */
    nextRunAt(types?: readonly string[]): string | null {
      const tc = typeClause(types);
      const r = db
        .prepare(`SELECT MIN(run_after) AS at FROM ${t} WHERE state = 'queued'${tc.sql}`)
        .get(...tc.args) as { at: number | null };
      return r.at === null ? null : iso(Number(r.at));
    },

    /** Expiry and lease reclaim without claiming (claim does this too). */
    sweep(): { expired: number; reclaimed: number } {
      return mutate(() => sweepNow(now()));
    },

    /** Deletes finished jobs that finished more than `olderThanMs` ago. Returns how many. */
    prune(olderThanMs: number): number {
      return mutate(() => {
        const cutoff = now() - olderThanMs;
        const r = db
          .prepare(
            `DELETE FROM ${t} WHERE state IN ('succeeded', 'failed', 'cancelled') AND finished_at IS NOT NULL AND finished_at <= ?`,
          )
          .run(cutoff);
        const n = Number(r.changes);
        if (n > 0) bump();
        return n;
      });
    },

    /** Hear every change (the new seq). Returns the unsubscribe function. */
    onChange(fn: (seq: number) => void): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export type JobTable = ReturnType<typeof createJobTable>;

/**
 * Server-sent events for a job table: `event: change`, `id: <seq>`, `data: {"seq":<seq>}` on every change
 * (and once on connect), a comment every `heartbeatMs` to keep proxies open. Clients refetch what they
 * show when the seq moves; the stream never carries job contents. Mount it behind the same auth as the
 * job routes.
 */
export function sseHandler(table: Pick<JobTable, "seq" | "onChange">, o: { heartbeatMs?: number } = {}) {
  return (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (seq: number) => res.write(`event: change\nid: ${seq}\ndata: {"seq":${seq}}\n\n`);
    send(table.seq());
    const off = table.onChange(send);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), o.heartbeatMs ?? 25_000);
    beat.unref?.();
    const stop = () => {
      clearInterval(beat);
      off();
    };
    req.once("close", stop);
    res.once("close", stop);
  };
}
