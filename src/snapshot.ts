import { readFileSync, statSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { parseSnapshotEntry, type PublicTag } from "./validate";

/**
 * The public-tag snapshot written by the private commons-api (contract: "Hand-off
 * files", 1). Re-stat at most once per second; reload when mtime or size changes.
 * Invalid entries are skipped; an unreadable or malformed file serves no tags.
 */
export type SnapshotStatus = "ok" | "missing" | "invalid";

export interface Snapshot {
  status(): SnapshotStatus;
  find(id: string): PublicTag | undefined;
}

export function createSnapshot(file: string, now: () => number = Date.now): Snapshot {
  let tags = new Map<string, PublicTag>();
  let status: SnapshotStatus = "missing";
  let checkedAt = -Infinity;
  let signature = "";

  const refresh = () => {
    const t = now();
    if (t - checkedAt < 1000) return;
    checkedAt = t;
    let sig: string;
    try {
      const st = statSync(file);
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      tags = new Map();
      status = "missing";
      signature = "";
      return;
    }
    if (sig === signature) return;
    signature = sig;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      const list = (parsed as { version?: unknown; tags?: unknown } | null) ?? {};
      if (list.version !== 1 || !Array.isArray(list.tags)) throw new Error("bad snapshot");
      const next = new Map<string, PublicTag>();
      for (const raw of list.tags) {
        const tag = parseSnapshotEntry(raw);
        if (tag && !next.has(tag.id)) next.set(tag.id, tag);
      }
      tags = next;
      status = "ok";
    } catch {
      tags = new Map();
      status = "invalid";
    }
  };

  return {
    status() {
      refresh();
      return status;
    },
    find(id) {
      refresh();
      return tags.get(id);
    },
  };
}

export function hashKey(key: string): Buffer {
  return createHash("sha256").update(key, "utf8").digest();
}

const DUMMY_HASH = hashKey("commons-public/no-such-tag");

/** Constant-time key check. Compares against a dummy hash when the tag is unknown. */
export function keyMatches(tag: PublicTag | undefined, key: string): boolean {
  const expected = tag ? Buffer.from(tag.keyHash, "hex") : DUMMY_HASH;
  const same = timingSafeEqual(hashKey(key), expected);
  return tag !== undefined && same;
}
