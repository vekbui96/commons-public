import { exportDb } from "./handoff";

// Hand-off copy of public.db, run next to the gateway (never by it):
//   docker exec commons-public-app-1 node dist/export.js /export/public.db
// Source: GATEWAY_DB_PATH (/data/public.db in the image). Prints one JSON line; exit 1 on failure.
// Not a route and no network: the gateway's three-route rule (CLAUDE.md) is untouched.
const target = process.argv[2];
const source = process.env.GATEWAY_DB_PATH?.trim();
try {
  if (!target) throw new Error("usage: node dist/export.js <target file>");
  if (!source) throw new Error("GATEWAY_DB_PATH is not set");
  process.stdout.write(`${JSON.stringify(exportDb(source, target))}\n`);
} catch (err) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`,
  );
  process.exitCode = 1;
}
