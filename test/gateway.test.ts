import { describe, expect, it } from "vitest";
import { KEY, KEY_HASH, OTHER_KEY, PAGES, start, TAGS, writeSnapshot } from "./helpers";
import { clientIp } from "../src/server";

const UNAVAILABLE = { ok: false, error: "tag_unavailable" };

describe("routes", () => {
  it("health answers at / and under the prefix", async () => {
    const g = await start();
    for (const p of ["/health", "/public/v1/health"]) {
      const r = await g.call("GET", p);
      expect(r.status).toBe(200);
      expect(r.json).toEqual({
        ok: true,
        app: "commons-public",
        version: "dev",
        service: "commons-public",
        snapshot: "ok",
        checks: { db: { ok: true }, snapshot: { ok: true } },
      });
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-powered-by")).toBeNull();
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("everything else is not_found", async () => {
    const g = await start();
    for (const [m, p] of [
      ["GET", "/"],
      ["GET", "/api/health"],
      ["POST", "/public/v1/nfc/t/focus"],
      ["PUT", "/public/v1/nfc/t/focus"],
      ["DELETE", "/public/v1/nfc/t/focus"],
      ["GET", "/public/v1/nfc/t/focus/run"],
      ["GET", "/public/v1/nfc/tags"],
    ] as const) {
      const r = await g.call(m, p, { headers: { "X-Tag-Key": KEY } });
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.json).toEqual({ ok: false, error: "not_found" });
    }
  });

  it("reads a tag: only the public projection", async () => {
    const g = await start();
    const r = await g.read("k7m2q9xpa3b4");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      ok: true,
      tag: {
        id: "k7m2q9xpa3b4",
        name: "Fridge note",
        action: { type: "note", params: { title: "Hi", text: "Milk", items: [] } },
      },
    });
    const log = await g.read("cat-fed");
    expect(log.json.tag).toEqual({
      id: "cat-fed",
      name: "Fed the cat",
      action: { type: "log", params: { label: "Fed the cat" } },
    });
    for (const res of [r, log]) {
      expect(res.text).not.toContain(KEY_HASH);
      expect(res.text).not.toContain("keyHash");
      expect(res.text).not.toContain("private");
    }
  });

  it("runs each type with its message and code", async () => {
    const g = await start();
    for (const [id, message, code] of [
      ["focus", "Opened", "opened"],
      ["k7m2q9xpa3b4", "Shown", "shown"],
      ["cat-fed", "Logged", "counted"],
    ]) {
      const r = await g.run(id!);
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ ok: true, run: { at: "2026-11-27T12:00:00.000Z", ok: true, message } });
      const row = g.store.db.prepare("SELECT * FROM public_runs ORDER BY id DESC LIMIT 1").get() as Record<
        string,
        unknown
      >;
      expect(row).toMatchObject({ tag_id: id, code, at: "2026-11-27T12:00:00.000Z" });
    }
  });
});

describe("uniform tag_unavailable", () => {
  it("for unknown ids, wrong, missing and malformed keys, malformed ids", async () => {
    const g = await start();
    const cases = [
      await g.read("nope12345678"),
      await g.read("focus", { key: OTHER_KEY }),
      await g.call("GET", "/public/v1/nfc/t/focus"),
      await g.read("focus", { key: "short" }),
      await g.read("focus", { key: KEY + "x" }),
      await g.read("Focus"),
      await g.read("a".repeat(33)),
      await g.read("bad--id"),
      await g.run("nope12345678"),
      await g.run("focus", { key: OTHER_KEY }),
    ];
    for (const r of cases) {
      expect(r.status).toBe(404);
      expect(r.json).toEqual(UNAVAILABLE);
    }
  });

  it("the key only counts in the header, never the query", async () => {
    const g = await start();
    const r = await g.call("GET", `/public/v1/nfc/t/focus?k=${KEY}`);
    expect(r.json).toEqual(UNAVAILABLE);
  });

  it("for a disabled tag (absent from the snapshot)", async () => {
    const g = await start({ tags: TAGS.filter((t) => t.id !== "focus") });
    expect((await g.read("focus")).json).toEqual(UNAVAILABLE);
    expect((await g.run("focus")).json).toEqual(UNAVAILABLE);
  });

  it("for bad run requests: content type, body, size, idempotency key", async () => {
    const g = await start();
    const url = "/public/v1/nfc/t/focus/run";
    const h = { "X-Tag-Key": KEY };
    const cases = [
      await g.call("POST", url, { headers: h, body: "{}" }),
      await g.call("POST", url, { headers: { ...h, "Content-Type": "text/plain" }, body: "{}" }),
      await g.call("POST", url, { headers: { ...h, "Content-Type": "application/json" }, body: "{not json" }),
      await g.call("POST", url, { headers: { ...h, "Content-Type": "application/json" }, body: "[]" }),
      await g.call("POST", url, { headers: { ...h, "Content-Type": "application/json" }, body: '"x"' }),
      await g.call("POST", url, {
        headers: { ...h, "Content-Type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(2000) }),
      }),
      await g.run("focus", { idem: "short" }),
      await g.run("focus", { idem: "bad key with spaces" }),
    ];
    for (const r of cases) {
      expect(r.status).toBe(404);
      expect(r.json).toEqual(UNAVAILABLE);
      expect(r.text).not.toMatch(/stack|Error|at /);
    }
    expect(g.store.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 0 });
  });
});

describe("CORS", () => {
  it("allows only the Pages origin", async () => {
    const g = await start();
    const ok = await g.read("focus", { headers: { Origin: PAGES } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(PAGES);
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    expect(ok.headers.get("vary")).toMatch(/Origin/);

    for (const origin of [
      "https://evil.example",
      "https://vekbui96.github.io.evil.example",
      "null",
      "http://localhost:5173",
    ]) {
      const bad = await g.read("focus", { headers: { Origin: origin } });
      expect(bad.status).toBe(403);
      expect(bad.json).toEqual({ ok: false, error: "origin_not_allowed" });
      expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    }

    const none = await g.read("focus");
    expect(none.status).toBe(200);
    expect(none.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers the preflight", async () => {
    const g = await start();
    const r = await g.call("OPTIONS", "/public/v1/nfc/t/focus/run", {
      headers: { Origin: PAGES, "Access-Control-Request-Method": "POST" },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe(PAGES);
    expect(r.headers.get("access-control-allow-methods")).toBe("GET, POST");
    expect(r.headers.get("access-control-allow-headers")).toBe("Content-Type, X-Tag-Key, Idempotency-Key");
    expect(r.headers.get("access-control-max-age")).toBe("600");
    const bad = await g.call("OPTIONS", "/public/v1/nfc/t/focus/run", {
      headers: { Origin: "https://evil.example" },
    });
    expect(bad.status).toBe(403);
  });
});

describe("CORS with a custom-domain origin (GATEWAY_ALLOWED_ORIGINS)", () => {
  const CUSTOM = "https://commons.example.com";
  it("echoes whichever allowed origin asked, and still refuses others", async () => {
    const g = await start({ allowedOrigins: [PAGES, CUSTOM] });
    for (const origin of [PAGES, CUSTOM]) {
      const ok = await g.read("focus", { headers: { Origin: origin } });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("access-control-allow-origin")).toBe(origin);
      const pre = await g.call("OPTIONS", "/public/v1/nfc/t/focus/run", {
        headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
      });
      expect(pre.status).toBe(204);
      expect(pre.headers.get("access-control-allow-origin")).toBe(origin);
    }
    for (const origin of [
      "https://evil.example.com",
      "http://commons.example.com",
      `${CUSTOM}.evil.example`,
    ]) {
      const bad = await g.read("focus", { headers: { Origin: origin } });
      expect(bad.status).toBe(403);
      expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});

describe("client IP behind the Cloudflare edge", () => {
  it("never reads CF-Connecting-IP: a spoofed one does not pick the bucket", async () => {
    const g = await start({ limits: { unavailablePerIpPerMinute: 2 } });
    // Lock out 198.51.100.50 (as Caddy would forward it in X-Forwarded-For).
    for (let i = 0; i < 4; i++) await g.read(`nope-${i}`, { ip: "198.51.100.50" });
    expect((await g.read("focus", { ip: "198.51.100.50" })).status).toBe(429);
    // Another visitor naming the locked address in CF-Connecting-IP is not affected.
    const other = await g.read("focus", {
      ip: "198.51.100.51",
      headers: { "CF-Connecting-IP": "198.51.100.50" },
    });
    expect(other.status).toBe(200);
  });
});

describe("idempotency", () => {
  it("replays the first answer for 10 minutes and records nothing", async () => {
    const g = await start();
    const first = await g.run("cat-fed", { idem: "tap-0001-abcdef" });
    g.clock.t += 5 * 60 * 1000;
    const again = await g.run("cat-fed", { idem: "tap-0001-abcdef" });
    expect(again.json).toEqual({ ...first.json, replayed: true });
    expect(g.store.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 1 });
    g.clock.t += 6 * 60 * 1000;
    const later = await g.run("cat-fed", { idem: "tap-0001-abcdef" });
    expect(later.json.replayed).toBeUndefined();
    expect(g.store.db.prepare("SELECT COUNT(*) AS n FROM public_runs").get()).toEqual({ n: 2 });
  });
});

describe("limits", () => {
  it("per IP: 30 / minute, then 429 with Retry-After", async () => {
    const g = await start();
    for (let i = 0; i < 30; i++) expect((await g.read("focus")).status).toBe(200);
    const r = await g.read("focus");
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ ok: false, error: "rate_limited" });
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await g.read("focus", { ip: g.freshIp() })).status).toBe(200);
    g.clock.t += 61_000;
    expect((await g.read("focus")).status).toBe(200);
  });

  it("health is not under the per-IP limit", async () => {
    const g = await start({ limits: { perIpPerMinute: 1 } });
    for (let i = 0; i < 5; i++) expect((await g.call("GET", "/health")).status).toBe(200);
  });

  it("locks an IP out for 10 minutes after 10 unavailable answers in a minute", async () => {
    const g = await start();
    for (let i = 0; i < 10; i++) expect((await g.read("nope12345678")).status).toBe(404);
    expect((await g.read("nope12345678")).status).toBe(404); // the 11th trips the lockout
    const locked = await g.read("focus");
    expect(locked.status).toBe(429);
    expect(locked.json.retryAfter).toBeGreaterThan(500);
    expect((await g.read("focus", { ip: g.freshIp() })).status).toBe(200);
    g.clock.t += 9 * 60 * 1000;
    expect((await g.read("focus")).status).toBe(429);
    g.clock.t += 2 * 60 * 1000;
    expect((await g.read("focus")).status).toBe(200);
  });

  it("per tag: 30 runs an hour", async () => {
    const g = await start();
    for (let i = 0; i < 30; i++) expect((await g.run("focus", { ip: g.freshIp() })).status).toBe(200);
    const r = await g.run("focus", { ip: g.freshIp() });
    expect(r.status).toBe(429);
    expect(r.json.error).toBe("rate_limited");
    expect((await g.run("k7m2q9xpa3b4", { ip: g.freshIp() })).status).toBe(200);
    g.clock.t += 60 * 60 * 1000;
    expect((await g.run("focus", { ip: g.freshIp() })).status).toBe(200);
  });

  it("log: one count per tag + IP per 60 s; the answer never tells", async () => {
    const g = await start();
    const a = await g.run("cat-fed");
    const b = await g.run("cat-fed");
    expect(a.json.run).toMatchObject({ message: "Logged" });
    expect(b.json.run).toMatchObject({ message: "Logged" });
    await g.run("cat-fed", { ip: g.freshIp() });
    g.clock.t += 61_000;
    await g.run("cat-fed");
    const codes = (
      g.store.db.prepare("SELECT code FROM public_runs ORDER BY id").all() as { code: string }[]
    ).map((r) => r.code);
    expect(codes).toEqual(["counted", "deduped", "counted", "counted"]);
  });

  it("log: daily cap per tag, then capped (still Logged)", async () => {
    const g = await start({ limits: { dailyCountCap: 3 } });
    for (let i = 0; i < 5; i++)
      expect((await g.run("cat-fed", { ip: g.freshIp() })).json.run).toMatchObject({ message: "Logged" });
    const codes = (
      g.store.db.prepare("SELECT code FROM public_runs ORDER BY id").all() as { code: string }[]
    ).map((r) => r.code);
    expect(codes).toEqual(["counted", "counted", "counted", "capped", "capped"]);
    g.clock.t += 24 * 60 * 60 * 1000;
    await g.run("cat-fed", { ip: g.freshIp() });
    const last = g.store.db.prepare("SELECT code FROM public_runs ORDER BY id DESC LIMIT 1").get();
    expect(last).toEqual({ code: "counted" });
  });

  it("global: 503 busy, not audited", async () => {
    const g = await start({ limits: { globalPerMinute: 3 } });
    for (let i = 0; i < 3; i++) await g.call("GET", "/health");
    const before = g.store.db.prepare("SELECT COUNT(*) AS n FROM public_audit").get();
    const r = await g.read("focus", { ip: g.freshIp() });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ ok: false, error: "busy" });
    expect(r.headers.get("retry-after")).not.toBeNull();
    expect(g.store.db.prepare("SELECT COUNT(*) AS n FROM public_audit").get()).toEqual(before);
  });

  it("too many tracked IPs: busy", async () => {
    const g = await start({ limits: { maxTrackedIps: 3 } });
    for (let i = 0; i < 4; i++) await g.read("focus", { ip: g.freshIp() });
    expect((await g.read("focus", { ip: g.freshIp() })).status).toBe(503);
  });
});

describe("snapshot", () => {
  it("reloads when the file changes", async () => {
    const g = await start();
    expect((await g.read("focus")).status).toBe(200);
    writeSnapshot(
      g.snapshotPath,
      TAGS.filter((t) => t.id !== "focus"),
      "\n",
    );
    expect((await g.read("focus")).status).toBe(200); // checked at most once a second
    g.clock.t += 1500;
    expect((await g.read("focus")).status).toBe(404);
  });

  it("skips invalid entries and keeps the valid ones", async () => {
    const bad = (url: string, id: string) => ({
      id,
      name: "Bad",
      keyHash: KEY_HASH,
      action: { type: "open_url", params: { url, label: "x" } },
    });
    const g = await start({
      tags: [
        ...TAGS,
        bad("javascript:alert(1)", "js"),
        bad("http://example.com", "plain-http"),
        bad("https://user:pw@example.com", "userinfo"),
        bad("shortcuts://run-shortcut?name=X&input=clipboard", "clipboard"),
        bad("shortcuts://open-shortcut?name=X", "open-shortcut"),
        bad("data:text/html,hi", "data"),
        { id: "toggle", name: "T", keyHash: KEY_HASH, action: { type: "toggle", params: {} } },
        { id: "badhash", name: "B", keyHash: "ABC", action: { type: "log", params: { label: "x" } } },
        { id: "BadId", name: "B", keyHash: KEY_HASH, action: { type: "log", params: { label: "x" } } },
        { ...bad("shortcuts://run-shortcut?name=Focus", "shortcut-ok") },
      ],
    });
    for (const id of [
      "js",
      "plain-http",
      "userinfo",
      "clipboard",
      "open-shortcut",
      "data",
      "toggle",
      "badhash",
    ]) {
      expect((await g.read(id, { ip: g.freshIp() })).json, id).toEqual(UNAVAILABLE);
    }
    expect((await g.read("shortcut-ok")).status).toBe(200);
    expect((await g.read("focus")).status).toBe(200);
  });

  it("missing or invalid file: no tags, health says so", async () => {
    const g = await start();
    const { rmSync, writeFileSync } = await import("node:fs");
    rmSync(g.snapshotPath);
    g.clock.t += 1500;
    const missing = await g.call("GET", "/health");
    expect(missing.status).toBe(200);
    expect(missing.json).toMatchObject({
      ok: true,
      snapshot: "missing",
      checks: { snapshot: { ok: false, detail: "missing" } },
    });
    expect((await g.read("focus")).json).toEqual(UNAVAILABLE);
    writeFileSync(g.snapshotPath, "{oops");
    g.clock.t += 1500;
    expect((await g.call("GET", "/health")).json.snapshot).toBe("invalid");
    writeFileSync(g.snapshotPath, JSON.stringify({ version: 2, tags: TAGS }));
    g.clock.t += 1500;
    expect((await g.call("GET", "/health")).json.snapshot).toBe("invalid");
  });
});

describe("audit and logs", () => {
  it("audits tag requests without the key or raw IP", async () => {
    const g = await start();
    await g.read("focus", { ip: "192.0.2.55" });
    await g.read("focus", { ip: "192.0.2.55", key: OTHER_KEY });
    await g.call("GET", "/health");
    const rows = g.store.db.prepare("SELECT * FROM public_audit ORDER BY id").all() as Record<
      string,
      unknown
    >[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      method: "GET",
      route: "/public/v1/nfc/t/:id",
      tag_id: "focus",
      status: 200,
      code: "read",
    });
    expect(rows[1]).toMatchObject({ status: 404, code: "wrong_key" });
    expect(rows[0]!.ip_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(rows[0]!.ip_hash).toBe(rows[1]!.ip_hash);
    const dump = JSON.stringify(rows) + g.logs.join("\n");
    for (const secret of ["192.0.2.55", KEY, OTHER_KEY]) expect(dump).not.toContain(secret);
  });

  it("logs one JSON line per answer: route template, status, code and request id only", async () => {
    const g = await start();
    const res = await fetch(`${g.base}/public/v1/nfc/t/focus`, {
      headers: { "X-Tag-Key": KEY, "X-Request-Id": "tap-request-0001", "X-Forwarded-For": "192.0.2.77" },
    });
    expect(res.headers.get("x-request-id")).toBe("tap-request-0001");
    const bad = await fetch(`${g.base}/public/v1/nfc/t/focus`, { headers: { "X-Request-Id": "no" } });
    expect(bad.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const lines = g.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toEqual({
      ts: "2026-11-27T12:00:00.000Z",
      level: "info",
      app: "commons-public",
      msg: "request",
      requestId: "tap-request-0001",
      method: "GET",
      route: "/public/v1/nfc/t/:id",
      status: 200,
      code: "read",
    });
    expect(lines[1]).toMatchObject({
      status: 404,
      code: "bad_key",
      requestId: bad.headers.get("x-request-id"),
    });
    const dump = g.logs.join("\n");
    for (const secret of ["focus", KEY, "192.0.2.77"]) expect(dump).not.toContain(secret);
  });
});

describe("clientIp", () => {
  it("trusts X-Forwarded-For only from loopback, and only its last entry", () => {
    expect(clientIp("127.0.0.1", "1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
    expect(clientIp("::ffff:127.0.0.1", "203.0.113.9")).toBe("203.0.113.9");
    expect(clientIp("::1", "2001:db8::1")).toBe("2001:db8::1");
    expect(clientIp("100.64.0.2", "203.0.113.9")).toBe("100.64.0.2");
    expect(clientIp("127.0.0.1", undefined)).toBe("127.0.0.1");
    expect(clientIp("127.0.0.1", "garbage")).toBe("127.0.0.1");
  });
});
