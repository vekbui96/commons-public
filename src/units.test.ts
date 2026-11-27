import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isAllowedUrl, parsePublicAction, parseSnapshotEntry } from "./validate";
import { hashKey, keyMatches } from "./snapshot";
import { openStore } from "./store";
import { Limits, DEFAULT_LIMITS, WindowCounter } from "./limits";

describe("validate", () => {
  it("allows https and run-shortcut only", () => {
    for (const ok of [
      "https://example.com",
      "https://example.com/a?b=c#d",
      "shortcuts://run-shortcut?name=Focus",
      "shortcuts://run-shortcut?name=My%20Shortcut&input=text&text=hello",
    ]) {
      expect(isAllowedUrl(ok), ok).toBe(true);
    }
    for (const bad of [
      "http://example.com",
      "javascript:alert(1)",
      "data:text/html,x",
      "https://u:p@example.com",
      "https:example.com",
      "shortcuts://run-shortcut?name=X&input=clipboard",
      "shortcuts://run-shortcut?name=X&input=text",
      "shortcuts://run-shortcut?name=X&foo=1",
      "shortcuts://run-shortcut?name=X&name=Y",
      "shortcuts://open-shortcut?name=X",
      "shortcuts://run-shortcut",
      "https://example.com/" + "a".repeat(2000),
      "https://exa mple.com",
      "",
    ]) {
      expect(isAllowedUrl(bad), bad).toBe(false);
    }
  });

  it("projects actions and drops unknown keys", () => {
    expect(parsePublicAction({ type: "log", params: { label: "x", dedupeSeconds: 5 } })).toEqual({
      type: "log",
      params: { label: "x" },
    });
    expect(parsePublicAction({ type: "note", params: { text: "hi" } })).toEqual({
      type: "note",
      params: { title: "", text: "hi", items: [] },
    });
    expect(parsePublicAction({ type: "note", params: { items: ["a"] } })).not.toBeNull();
    expect(parsePublicAction({ type: "note", params: { text: "  " } })).toBeNull();
    expect(parsePublicAction({ type: "note", params: { text: "x", items: Array(51).fill("a") } })).toBeNull();
    expect(parsePublicAction({ type: "note", params: { text: "x".repeat(4001) } })).toBeNull();
    expect(parsePublicAction({ type: "log", params: { label: "" } })).toBeNull();
    expect(parsePublicAction({ type: "log", params: { label: "a\u0007" } })).toBeNull();
    expect(parsePublicAction({ type: "forward", params: {} })).toBeNull();
  });

  it("checks snapshot entries", () => {
    const entry = {
      id: "a-b",
      name: "N",
      keyHash: "0".repeat(64),
      action: { type: "log", params: { label: "x" } },
      notes: "x",
    };
    expect(parseSnapshotEntry(entry)).toEqual({
      id: "a-b",
      name: "N",
      keyHash: "0".repeat(64),
      action: entry.action,
    });
    expect(parseSnapshotEntry({ ...entry, id: "a".repeat(33) })).toBeNull();
    expect(parseSnapshotEntry({ ...entry, name: "x".repeat(61) })).toBeNull();
    expect(parseSnapshotEntry({ ...entry, keyHash: "A".repeat(64) })).toBeNull();
  });
});

describe("keys", () => {
  it("matches the contract's test vector in constant time", () => {
    expect(hashKey("AAAAAAAAAAAAAAAAAAAAAAAA").toString("hex")).toBe(
      "1bda9f0aed80857d43c9329457f28b1ca29f736a0c539901e1ba16a909eb07b4",
    );
    const tag = {
      id: "x",
      name: "x",
      keyHash: "1bda9f0aed80857d43c9329457f28b1ca29f736a0c539901e1ba16a909eb07b4",
      action: { type: "log" as const, params: { label: "x" } },
    };
    expect(keyMatches(tag, "AAAAAAAAAAAAAAAAAAAAAAAA")).toBe(true);
    expect(keyMatches(tag, "AAAAAAAAAAAAAAAAAAAAAAAB")).toBe(false);
    expect(keyMatches(undefined, "AAAAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
  });
});

describe("store", () => {
  it("migrates once, keeps its instance id across reopens, uses a rollback journal", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "commons-public-store-"));
    try {
      const file = path.join(dir, "public.db");
      const a = openStore(file);
      const instance = a.instance();
      a.recordRun("focus", "open_url", "opened", "2026-11-27T00:00:00.000Z");
      expect(a.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
      a.close();
      const b = openStore(file);
      expect(b.instance()).toBe(instance);
      expect(b.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
      expect(b.db.prepare("SELECT tag_id, action_type, code FROM public_runs").all()).toEqual([
        { tag_id: "focus", action_type: "open_url", code: "opened" },
      ]);
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes runs after 200 days and audit after 30, at most hourly", () => {
    const s = openStore(":memory:");
    const now = Date.parse("2026-11-27T00:00:00.000Z");
    const day = 86_400_000;
    s.recordRun("a", "log", "counted", new Date(now - 201 * day).toISOString());
    s.recordRun("a", "log", "counted", new Date(now - 199 * day).toISOString());
    const audit = {
      method: "GET",
      route: "r",
      tagId: null,
      status: 200,
      code: "read",
      ipHash: "0".repeat(16),
    };
    s.audit(audit, new Date(now - 31 * day).toISOString());
    s.audit(audit, new Date(now - 29 * day).toISOString());
    s.prune(now);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 1 });
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM public_audit").get()).toEqual({ n: 1 });
    s.recordRun("a", "log", "counted", new Date(now - 300 * day).toISOString());
    s.prune(now + 1000);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 2 });
    s.prune(now + 3_600_001);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 1 });
    s.close();
  });
});

describe("limits", () => {
  it("window counter resets and sweeps", () => {
    const c = new WindowCounter(1000, 2);
    expect(c.hit("a", 0).ok).toBe(true);
    expect(c.hit("a", 10).ok).toBe(true);
    expect(c.hit("a", 20)).toEqual({ ok: false, retryAfter: 1 });
    expect(c.hit("a", 1000).ok).toBe(true);
    c.hit("b", 1000);
    c.sweep(5000, true);
    expect(c.size).toBe(0);
  });

  it("log taps: dedupe, cap, next day", () => {
    const l = new Limits({ ...DEFAULT_LIMITS, dailyCountCap: 2 });
    const t = Date.parse("2026-11-27T23:59:00.000Z");
    expect(l.logTap("x", "ip1", t)).toBe("counted");
    expect(l.logTap("x", "ip1", t + 1000)).toBe("deduped");
    expect(l.logTap("x", "ip2", t)).toBe("counted");
    expect(l.logTap("x", "ip3", t)).toBe("capped");
    expect(l.logTap("x", "ip3", t + 120_000)).toBe("counted");
  });
});
