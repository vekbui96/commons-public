// Production build: compiles src/index.ts to one plain ESM file, dist/index.js, so the
// service runs on node directly, not under tsx. Packages stay external (node_modules).
import { build } from "esbuild";
import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
  logLevel: "info",
});
