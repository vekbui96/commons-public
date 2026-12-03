import { chmodSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * A consistent copy of public.db for the private commons-api while the two run on different
 * machines (deploy/RUNBOOK.md, "Hand-off while commons-api stays on Windows"). `VACUUM INTO`
 * from a read-only connection: one read transaction, so the copy is a single point in time even
 * while the gateway keeps recording runs, and the live file is never written. The copy keeps
 * `meta.instance` and the run ids, so commons-api's import cursor ({instance, lastId}) carries on.
 */
export interface ExportResult {
  ok: true;
  /** meta.instance of the copy (commons-api keys its cursor on it). */
  instance: string;
  /** Highest public_runs.id in the copy (0 when there are none). */
  maxId: number;
  runs: number;
  bytes: number;
  sha256: string;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function exportDb(source: string, target: string): ExportResult {
  if (!existsSync(source)) throw new Error("source database does not exist");
  const tmp = `${target}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  try {
    const src = new DatabaseSync(source, { readOnly: true });
    try {
      src.exec("PRAGMA busy_timeout = 5000");
      src.exec(`VACUUM INTO ${sqlString(tmp)}`);
    } finally {
      src.close();
    }

    const copy = new DatabaseSync(tmp, { readOnly: true });
    let instance: string;
    let maxId: number;
    let runs: number;
    try {
      const check = copy.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
      if (check?.integrity_check !== "ok") throw new Error("copy failed integrity_check");
      const meta = copy.prepare("SELECT value FROM meta WHERE key = 'instance'").get() as
        { value?: unknown } | undefined;
      if (typeof meta?.value !== "string" || !meta.value) throw new Error("copy has no instance id");
      instance = meta.value;
      const row = copy
        .prepare("SELECT COALESCE(MAX(id), 0) AS maxId, COUNT(*) AS runs FROM public_runs")
        .get() as {
        maxId: number;
        runs: number;
      };
      maxId = Number(row.maxId);
      runs = Number(row.runs);
    } finally {
      copy.close();
    }

    // Readable by the host user that copies it out (the gateway runs as 10001, the copier as ve).
    chmodSync(tmp, 0o644);
    renameSync(tmp, target);
    const bytes = readFileSync(target);
    return {
      ok: true,
      instance,
      maxId,
      runs,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    rmSync(tmp, { force: true });
  }
}
