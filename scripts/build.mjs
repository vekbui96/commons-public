// Production build: compiles src/index.ts to one plain ESM file, dist/index.js, so the
// service runs on node directly, not under tsx. Packages stay external (node_modules).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The version /health reports: <package version>+<short commit> (just the package version outside git).
const pkgVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
// BUILD_COMMIT is set by the Dockerfile (the image build has no .git); otherwise ask git.
let commit = (process.env.BUILD_COMMIT ?? "").trim().slice(0, 7);
if (!commit) {
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    // not a git checkout
  }
}
const version = commit ? `${pkgVersion}+${commit}` : pkgVersion;
rmSync(path.join(root, "dist"), { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile: path.join(root, "dist", "index.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  packages: "external",
  sourcemap: true,
  define: { __GATEWAY_VERSION__: JSON.stringify(version) },
  logLevel: "info",
});
