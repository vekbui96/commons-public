import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("vendored node-kit", () => {
  it("matches the pinned version exactly (never edit vendor/node-kit; sync it)", () => {
    const out = execFileSync(process.execPath, ["scripts/sync-node-kit.mjs", "--check"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(out).toContain("matches");
  });
});
