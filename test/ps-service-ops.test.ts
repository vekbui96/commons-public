import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// scripts/service-acl.ps1 only imports the shared ServiceOps module vendored in
// vendor/ps-service-ops (vekbui96/homelab packages/ps-service-ops). The drift check fails when
// a vendored file was edited, added or removed, or the copy is not the version and tree hash
// pinned in scripts/ps-service-ops.pin.json. Fix: scripts/sync-ps-service-ops.ps1.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const available = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"]).status === 0;

function ps(args: string[]) {
  return spawnSync(SHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

describe.skipIf(!available)("vendored ps-service-ops", { timeout: 60_000 }, () => {
  it("matches its pin", () => {
    const r = ps(["-File", path.join(ROOT, "scripts", "sync-ps-service-ops.ps1"), "-Check"]);
    expect(r.stdout + r.stderr).toContain("matches");
    expect(r.status).toBe(0);
  });

  it("gives the scripts the module functions they call", () => {
    const shim = path.join(ROOT, "scripts", "service-acl.ps1").replace(/'/g, "''");
    const r = ps([
      "-Command",
      `$ErrorActionPreference='Stop'; . '${shim}'; ` +
        "@('Test-IsElevated','Protect-ServiceParamsKey','Restore-ServiceParamsKey','Get-NssmServiceEnv','Set-NssmServiceEnv'," +
        "'Set-NssmServiceEnvValue','Merge-NssmEnvList','Wait-HttpHealthy','Invoke-RestartVerifyRollback','Invoke-KeyAclCheck') | " +
        'Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) } | ForEach-Object { "missing $_" }',
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });
});
