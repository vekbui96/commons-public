/**
 * Input and snapshot validation (contract: "Action types", "Public gateway").
 * Pure functions: the gateway re-checks every snapshot entry, even though the
 * private side wrote it, and never serves anything outside the public projection.
 */

export const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ID_MAX = 32;
export const KEY_PATTERN = /^[A-Za-z0-9_-]{24}$/;
export const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_HASH_PATTERN = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const URL_MAX = 2000;

export type PublicAction =
  | { type: "open_url"; params: { url: string; label: string } }
  | { type: "log"; params: { label: string } }
  | { type: "note"; params: { title: string; text: string; items: string[] } };

export interface PublicTag {
  id: string;
  name: string;
  keyHash: string;
  action: PublicAction;
}

export function isTagId(value: unknown): value is string {
  return typeof value === "string" && value.length <= ID_MAX && ID_PATTERN.test(value);
}

export function isTagKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value);
}

export function isIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A single-line label or name: trimmed length within [min, max], no control characters. */
function shortText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string" || CONTROL.test(value)) return null;
  const length = [...value].length;
  if (value.trim() !== value || length < min || length > max) return null;
  return value;
}

/** Multi-line text: newlines and tabs allowed, other control characters not. */
function longText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return null;
  return [...value].length <= max ? value : null;
}

/**
 * `https://` with a host and no user info, or exactly
 * `shortcuts://run-shortcut?name=<name>[&input=text&text=<text>]`.
 */
export function isAllowedUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > URL_MAX) return false;
  if (CONTROL.test(value) || /\s/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") {
    return (
      value.toLowerCase().startsWith("https://") && url.hostname !== "" && !url.username && !url.password
    );
  }
  if (url.protocol === "shortcuts:") {
    if (!value.startsWith("shortcuts://run-shortcut?")) return false;
    if (url.host !== "run-shortcut" || url.pathname !== "" || url.hash) return false;
    const keys = [...url.searchParams.keys()];
    const name = url.searchParams.get("name");
    if (!name || url.searchParams.getAll("name").length !== 1) return false;
    if (keys.length === 1) return keys[0] === "name";
    return (
      keys.length === 3 &&
      keys.every((k) => k === "name" || k === "input" || k === "text") &&
      new Set(keys).size === 3 &&
      url.searchParams.get("input") === "text"
    );
  }
  return false;
}

/** The public projection of an action, or null if anything is off. Unknown keys are dropped. */
export function parsePublicAction(raw: unknown): PublicAction | null {
  if (!isRecord(raw) || !isRecord(raw.params)) return null;
  const p = raw.params;
  switch (raw.type) {
    case "open_url": {
      const label = shortText(p.label, 1, 60);
      if (label === null || !isAllowedUrl(p.url)) return null;
      return { type: "open_url", params: { url: p.url, label } };
    }
    case "log": {
      const label = shortText(p.label, 1, 60);
      return label === null ? null : { type: "log", params: { label } };
    }
    case "note": {
      const title = p.title === undefined ? "" : shortText(p.title, 0, 80);
      const text = p.text === undefined ? "" : longText(p.text, 4000);
      const rawItems = p.items === undefined ? [] : p.items;
      if (title === null || text === null || !Array.isArray(rawItems) || rawItems.length > 50) return null;
      const items: string[] = [];
      for (const item of rawItems) {
        const ok = shortText(item, 1, 200);
        if (ok === null) return null;
        items.push(ok);
      }
      if (text.trim() === "" && items.length === 0) return null;
      return { type: "note", params: { title, text, items } };
    }
    default:
      return null;
  }
}

export function parseSnapshotEntry(raw: unknown): PublicTag | null {
  if (!isRecord(raw)) return null;
  if (!isTagId(raw.id)) return null;
  const name = shortText(raw.name, 1, 60);
  if (name === null) return null;
  if (typeof raw.keyHash !== "string" || !KEY_HASH_PATTERN.test(raw.keyHash)) return null;
  const action = parsePublicAction(raw.action);
  if (!action) return null;
  return { id: raw.id, name, keyHash: raw.keyHash, action };
}
