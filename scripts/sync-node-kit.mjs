#!/usr/bin/env node
/**
 * Vendors @homelab/node-kit into this repo (copy this file to scripts/sync-node-kit.mjs; source of truth:
 * vekbui96/homelab packages/node-kit/consumer/sync-node-kit.mjs).
 *
 * The pin lives in package.json:   "nodeKit": { "version": "0.1.0", "tree": "<sha256>" }
 * The copy lives in vendor/node-kit/: the kit's src/*.ts plus KIT.json { version, tree, commit, files }.
 *
 *   node scripts/sync-node-kit.mjs            copy the pinned version from a homelab checkout
 *                                             (HOMELAB_DIR, else D:\projects\homelab, else ../homelab).
 *                                             The checkout must be at that version and the version must be
 *                                             released (releases.json); the tree hash is pinned on first sync.
 *   node scripts/sync-node-kit.mjs --pin X.Y.Z  move the pin to another released version, then copy it
 *   node scripts/sync-node-kit.mjs --check    CI: vendor/node-kit must match KIT.json and the pin exactly.
 *                                             Needs no homelab checkout and no secrets.
 *
 * Never edit vendor/node-kit by hand: change the kit in homelab, release a new version, sync.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

/** sha256 of a file with CRLF read as LF (checkouts on Windows and Linux hash the same). */
export function fileHash(file) {
  return sha(readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
}

/** Kit files under dir: every .ts except tests, as sorted forward-slash paths. */
export function kitFiles(dir, prefix = "") {
  const out = [];
  for (const e of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...kitFiles(dir, rel));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(rel);
  }
  return out.sort();
}

export function treeHash(dir, files) {
  return sha(files.map((f) => `${fileHash(path.join(dir, f))}  ${f}\n`).join(""));
}

/** Problems with vendorDir against the pin; [] when it matches. */
export function checkVendor(vendorDir, pin) {
  const problems = [];
  if (!pin || typeof pin.version !== "string" || typeof pin.tree !== "string")
    return ['package.json has no "nodeKit": { "version", "tree" } pin'];
  let kit;
  try {
    kit = JSON.parse(readFileSync(path.join(vendorDir, "KIT.json"), "utf8"));
  } catch {
    return [`${vendorDir}/KIT.json is missing or not JSON (run the sync)`];
  }
  if (kit.version !== pin.version) problems.push(`KIT.json is ${kit.version}, the pin is ${pin.version}`);
  if (kit.tree !== pin.tree) problems.push("KIT.json tree hash differs from the pin");
  const files = kitFiles(vendorDir);
  const listed = Object.keys(kit.files ?? {}).sort();
  for (const f of files) if (!(f in (kit.files ?? {}))) problems.push(`extra file: ${f}`);
  for (const f of listed) if (!files.includes(f)) problems.push(`missing file: ${f}`);
  for (const f of files)
    if (kit.files?.[f] && kit.files[f] !== fileHash(path.join(vendorDir, f))) problems.push(`edited: ${f}`);
  if (problems.length === 0 && treeHash(vendorDir, files) !== pin.tree)
    problems.push("tree hash of the vendored files differs from the pin");
  return problems;
}

function homelabDir(repoRoot) {
  const candidates = [
    process.env.HOMELAB_DIR,
    "D:\\projects\\homelab",
    path.resolve(repoRoot, "..", "homelab"),
  ];
  return candidates.find((d) => d && existsSync(path.join(d, "packages", "node-kit", "releases.json")));
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "..");
  const pkgFile = path.join(repoRoot, "package.json");
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  const vendorDir = path.join(repoRoot, "vendor", "node-kit");
  const args = process.argv.slice(2);

  if (args.includes("--check")) {
    const problems = checkVendor(vendorDir, pkg.nodeKit);
    if (problems.length) {
      console.error(`node-kit: vendor/node-kit drifted from the pin:\n  ${problems.join("\n  ")}`);
      console.error("Fix: node scripts/sync-node-kit.mjs (never edit vendor/node-kit by hand).");
      return 1;
    }
    console.log(
      `node-kit: vendor/node-kit matches ${pkg.nodeKit.version} (${pkg.nodeKit.tree.slice(0, 12)})`,
    );
    return 0;
  }

  const home = homelabDir(repoRoot);
  if (!home) {
    console.error("node-kit: no homelab checkout found (set HOMELAB_DIR)");
    return 1;
  }
  const kitDir = path.join(home, "packages", "node-kit");
  const srcDir = path.join(kitDir, "src");
  const pinAt = args.indexOf("--pin");
  const want = pinAt >= 0 ? args[pinAt + 1] : pkg.nodeKit?.version;
  if (!want) {
    console.error("node-kit: no pin; run with --pin <version>");
    return 1;
  }
  const have = JSON.parse(readFileSync(path.join(kitDir, "package.json"), "utf8")).version;
  if (have !== want) {
    console.error(
      `node-kit: the homelab checkout is at ${have}, the pin is ${want} (check out that version)`,
    );
    return 1;
  }
  const releases = JSON.parse(readFileSync(path.join(kitDir, "releases.json"), "utf8"));
  const files = kitFiles(srcDir);
  const tree = treeHash(srcDir, files);
  if (releases[want] !== tree) {
    console.error(`node-kit: ${want} in the checkout is not the released ${want} (unreleased changes?)`);
    return 1;
  }
  if (pinAt < 0 && pkg.nodeKit?.tree && pkg.nodeKit.tree !== tree) {
    console.error(`node-kit: released ${want} has a different tree hash than the pin; refusing`);
    return 1;
  }
  let commit = "unknown";
  try {
    commit = execFileSync("git", ["-C", home, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // not a git checkout
  }
  rmSync(vendorDir, { recursive: true, force: true });
  const hashes = {};
  for (const f of files) {
    mkdirSync(path.dirname(path.join(vendorDir, f)), { recursive: true });
    const text = readFileSync(path.join(srcDir, f), "utf8").replace(/\r\n/g, "\n");
    writeFileSync(path.join(vendorDir, f), text);
    hashes[f] = sha(text);
  }
  const kit = {
    name: "@homelab/node-kit",
    version: want,
    tree,
    commit,
    note: "Vendored by scripts/sync-node-kit.mjs from vekbui96/homelab. Do not edit; CI checks it.",
    files: hashes,
  };
  writeFileSync(path.join(vendorDir, "KIT.json"), JSON.stringify(kit, null, 2) + "\n");
  if (pkg.nodeKit?.version !== want || pkg.nodeKit?.tree !== tree) {
    pkg.nodeKit = { version: want, tree };
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
  }
  console.log(`node-kit: vendored ${want} (${tree.slice(0, 12)}, homelab ${commit.slice(0, 7)})`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
