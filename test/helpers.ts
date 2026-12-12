import { afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createGateway } from "../src/server";
import { createSnapshot } from "../src/snapshot";
import { openStore, type Store } from "../src/store";
import { DEFAULT_LIMITS, Limits, type LimitsConfig } from "../src/limits";

/** The contract's test vector. */
export const KEY = "AAAAAAAAAAAAAAAAAAAAAAAA";
export const KEY_HASH = "1bda9f0aed80857d43c9329457f28b1ca29f736a0c539901e1ba16a909eb07b4";
export const OTHER_KEY = "BBBBBBBBBBBBBBBBBBBBBBBB";
export const PAGES = "https://vekbui96.github.io";

export const TAGS = [
  {
    id: "k7m2q9xpa3b4",
    name: "Fridge note",
    keyHash: KEY_HASH,
    action: { type: "note", params: { title: "Hi", text: "Milk", items: [] } },
    notes: "private notes must never leave",
  },
  {
    id: "cat-fed",
    name: "Fed the cat",
    keyHash: KEY_HASH,
    action: { type: "log", params: { label: "Fed the cat", note: "private" } },
  },
  {
    id: "focus",
    name: "Focus",
    keyHash: KEY_HASH,
    action: { type: "open_url", params: { url: "https://example.com/x", label: "Go" } },
  },
];

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

export function writeSnapshot(file: string, tags: unknown[], extra = "") {
  writeFileSync(file, JSON.stringify({ version: 1, generatedAt: "2026-11-27T00:00:00.000Z", tags }) + extra);
}

export async function start(
  opts: {
    tags?: unknown[];
    limits?: Partial<LimitsConfig>;
    store?: Store;
    allowedOrigins?: readonly string[];
  } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "commons-public-"));
  const snapshotPath = path.join(dir, "public-tags.json");
  writeSnapshot(snapshotPath, opts.tags ?? TAGS);
  const clock = { t: Date.parse("2026-11-27T12:00:00.000Z") };
  const now = () => clock.t;
  const store = opts.store ?? openStore(":memory:");
  const logs: string[] = [];
  const app = createGateway({
    snapshot: createSnapshot(snapshotPath, now),
    store,
    limits: new Limits({ ...DEFAULT_LIMITS, ...opts.limits }),
    now,
    log: (l) => logs.push(l),
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  cleanup.push(() => {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  let ipCounter = 1;
  /** A fresh client IP (via X-Forwarded-For from loopback, as Funnel does). */
  const freshIp = () => `203.0.113.${ipCounter++}`;
  const call = async (
    method: string,
    p: string,
    {
      headers = {},
      body,
      ip = "198.51.100.7",
    }: { headers?: Record<string, string>; body?: string; ip?: string } = {},
  ) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { "X-Forwarded-For": ip, ...headers },
      body,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    return { status: res.status, headers: res.headers, text, json };
  };
  const run = (
    id: string,
    opts2: { key?: string; idem?: string; ip?: string; headers?: Record<string, string> } = {},
  ) =>
    call("POST", `/public/v1/nfc/t/${id}/run`, {
      ip: opts2.ip,
      headers: {
        "Content-Type": "application/json",
        "X-Tag-Key": opts2.key ?? KEY,
        ...(opts2.idem ? { "Idempotency-Key": opts2.idem } : {}),
        ...opts2.headers,
      },
      body: "{}",
    });
  const read = (id: string, opts2: { key?: string; ip?: string; headers?: Record<string, string> } = {}) =>
    call("GET", `/public/v1/nfc/t/${id}`, {
      ip: opts2.ip,
      headers: { "X-Tag-Key": opts2.key ?? KEY, ...opts2.headers },
    });
  return { base, call, run, read, clock, store, logs, snapshotPath, freshIp };
}
