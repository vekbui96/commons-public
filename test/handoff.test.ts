import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { exportDb } from "../src/handoff";
import { openStore } from "../src/store";

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cp-handoff-"));
  return dir;
}

describe("exportDb (public.db hand-off copy)", () => {
  it("copies runs and the instance id while the live database stays open for writes", () => {
    const dir = tempDir();
    try {
      const live = path.join(dir, "public.db");
      const store = openStore(live);
      store.recordRun("cat-fed", "log", "counted", "2026-12-02T10:00:00.000Z");
      store.recordRun("cat-fed", "log", "deduped", "2026-12-02T10:00:01.000Z");
      const target = path.join(dir, "copy.db");

      const first = exportDb(live, target);
      expect(first).toMatchObject({ ok: true, instance: store.instance(), maxId: 2, runs: 2 });
      expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(first.bytes).toBe(statSync(target).size);

      // The gateway keeps writing; a second export replaces the copy and carries the new run.
      store.recordRun("focus", "open_url", "opened", "2026-12-02T10:00:02.000Z");
      const second = exportDb(live, target);
      expect(second).toMatchObject({ instance: first.instance, maxId: 3, runs: 3 });

      // commons-api reads it the way it reads the live file: read-only, rollback journal, no -wal.
      const reader = new DatabaseSync(target, { readOnly: true });
      const rows = reader.prepare("SELECT id, tag_id, code FROM public_runs ORDER BY id").all();
      const mode = reader.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      reader.close();
      expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
      expect(mode.journal_mode).toBe("delete");
      // No temp file left behind.
      expect(readdirSync(dir).sort()).toEqual(["copy.db", "public.db"]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports maxId 0 for a database with no runs yet", () => {
    const dir = tempDir();
    try {
      const live = path.join(dir, "public.db");
      openStore(live).close();
      expect(exportDb(live, path.join(dir, "copy.db"))).toMatchObject({ maxId: 0, runs: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails without touching the target when the source is missing or not a gateway database", () => {
    const dir = tempDir();
    try {
      const target = path.join(dir, "copy.db");
      expect(() => exportDb(path.join(dir, "nope.db"), target)).toThrow(/does not exist/);
      expect(existsSync(target)).toBe(false);

      const other = path.join(dir, "other.db");
      const db = new DatabaseSync(other);
      db.exec("CREATE TABLE public_runs (id INTEGER PRIMARY KEY)");
      db.close();
      writeFileSync(target, "previous copy");
      expect(() => exportDb(other, target)).toThrow();
      // The previous copy survives a failed export, and no temp file is left.
      expect(statSync(target).size).toBe("previous copy".length);
      expect(readdirSync(dir).sort()).toEqual(["copy.db", "other.db"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
