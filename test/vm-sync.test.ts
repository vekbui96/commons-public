import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// deploy/vm-sync.ps1 (the host-side hand-off sync for the docker-host VM). These tests dot-source it
// with -LibOnly and exercise its pure helpers through PowerShell (powershell.exe on Windows, pwsh
// elsewhere). No ssh, no service, no network.

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "deploy", "vm-sync.ps1");
const SHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const available = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"]).status === 0;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function run(body: string): Record<string, unknown> {
  const command = `$ErrorActionPreference='Stop'; . '${SCRIPT.replace(/'/g, "''")}' -LibOnly; ${body}`;
  const r = spawnSync(SHELL, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

const SHA = "a".repeat(64);
const exportJson = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    ok: true,
    instance: "0f9c2d4e-1111-2222-3333-444455556666",
    maxId: 7,
    runs: 7,
    bytes: 28672,
    sha256: SHA,
    ...over,
  });
const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;

describe.skipIf(!available)("vm-sync.ps1 helpers", () => {
  it("parses the export line and the remote snapshot hash, ignoring noise", () => {
    const text = `Warning: something\n${exportJson()}\nSNAP ${"b".repeat(64)}\n`;
    const out = run(`
      $a = ConvertFrom-CycleOutput ${ps(text)}
      $b = ConvertFrom-CycleOutput "Error: No such container: commons-public-app-1\`nSNAP missing"
      $c = ConvertFrom-CycleOutput 'ssh: connect to host 192.168.250.10 port 22: Connection timed out'
      $d = ConvertFrom-CycleOutput 'SNAP not-a-hash'
      @{ aMax = $a.Export.maxId; aSnap = $a.RemoteSnapshotSha; bExport = ($null -eq $b.Export); bSnap = $b.RemoteSnapshotSha
         cSnap = $c.RemoteSnapshotSha; dSnap = $d.RemoteSnapshotSha } | ConvertTo-Json -Compress`);
    expect(out).toEqual({
      aMax: 7,
      aSnap: "b".repeat(64),
      bExport: true,
      bSnap: "missing",
      cSnap: null,
      dSnap: null,
    });
  });

  it("accepts a good export and refuses failed, malformed or regressed ones", () => {
    const out = run(`
      $good = ${ps(exportJson())} | ConvertFrom-Json
      $last = [pscustomobject]@{ instance = '0f9c2d4e-1111-2222-3333-444455556666'; maxId = 9; sha256 = 'x' }
      $otherInstance = [pscustomobject]@{ instance = 'ffffffff-0000'; maxId = 99; sha256 = 'x' }
      $lower = [pscustomobject]@{ instance = '0f9c2d4e-1111-2222-3333-444455556666'; maxId = 5; sha256 = 'x' }
      @{
        first = Test-ExportAcceptable $good $null
        sameOrHigher = Test-ExportAcceptable $good $lower
        newInstance = Test-ExportAcceptable $good $otherInstance
        regressed = Test-ExportAcceptable $good $last
        failed = Test-ExportAcceptable (${ps(JSON.stringify({ ok: false, error: "source database does not exist" }))} | ConvertFrom-Json) $null
        badInstance = Test-ExportAcceptable (${ps(exportJson({ instance: "x;rm" }))} | ConvertFrom-Json) $null
        badSha = Test-ExportAcceptable (${ps(exportJson({ sha256: "zz" }))} | ConvertFrom-Json) $null
        empty = Test-ExportAcceptable (${ps(exportJson({ bytes: 0 }))} | ConvertFrom-Json) $null
        none = Test-ExportAcceptable $null $null
      } | ConvertTo-Json -Compress`);
    expect(out.first).toBeNull();
    expect(out.sameOrHigher).toBeNull();
    expect(out.newInstance).toBeNull(); // a fresh public.db gets a new instance; commons-api restarts its cursor at 0
    expect(out.regressed).toMatch(/went back: run id 7 < 9/);
    expect(out.failed).toBe("export failed: source database does not exist");
    expect(out.badInstance).toMatch(/instance/);
    expect(out.badSha).toMatch(/sha256/);
    expect(out.empty).toMatch(/size/);
    expect(out.none).toBe("no export result");
  });

  it("hashes, checks the SQLite header, backs off and builds the remote commands", () => {
    const out = run(`
      $hdr = New-Object byte[] 100
      $magic = [Text.Encoding]::ASCII.GetBytes('SQLite format 3')
      [Array]::Copy($magic, $hdr, 15)
      @{
        sha = Get-Sha256Hex ([Text.Encoding]::UTF8.GetBytes('abc'))
        sqlite = Test-SqliteHeader $hdr
        notSqlite = Test-SqliteHeader ([Text.Encoding]::ASCII.GetBytes(('x' * 120)))
        short = Test-SqliteHeader ([byte[]]@(1, 2, 3))
        backoff = @(0, 1, 2, 3, 4, 5, 9 | ForEach-Object { Get-Backoff $_ })
        push = Get-RemotePushCommand '/srv/data/commons-public/snapshot'
        cycle = Get-RemoteCycleCommand 'commons-public-app-1' '/srv/data/commons-public/export/public.db' '/srv/data/commons-public/snapshot'
        arg = ConvertTo-ArgString 'a "b" c\\'
      } | ConvertTo-Json -Compress`);
    expect(out.sha).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(out.sqlite).toBe(true);
    expect(out.notSqlite).toBe(false);
    expect(out.short).toBe(false);
    expect(out.backoff).toEqual([0, 5, 10, 20, 40, 60, 60]);
    expect(out.push).toBe(
      "set -e; d='/srv/data/commons-public/snapshot'; chmod 644 \"$d/.public-tags.json.sync\"; " +
        'mv -f "$d/.public-tags.json.sync" "$d/public-tags.json"; sha256sum "$d/public-tags.json" | cut -d\' \' -f1',
    );
    expect(out.cycle).toBe(
      "docker exec commons-public-app-1 node dist/export.js /export/public.db; " +
        "f='/srv/data/commons-public/snapshot/public-tags.json'; " +
        'if [ -f "$f" ]; then echo "SNAP $(sha256sum < "$f" | cut -d\' \' -f1)"; else echo \'SNAP missing\'; fi',
    );
    expect(out.arg).toBe('"a \\"b\\" c\\\\"');
  });

  it("replaces a file atomically, reads it shared, and signs it by mtime and size", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cp-vmsync-"));
    dirs.push(dir);
    const target = path.join(dir, "public.db");
    const temp = path.join(dir, "public.db.vm-sync");
    writeFileSync(target, "old");
    writeFileSync(temp, "new copy");
    const out = run(`
      $before = Get-FileSignature ${ps(target)}
      Set-FileAtomic ${ps(temp)} ${ps(target)}
      $after = Get-FileSignature ${ps(target)}
      $bytes = Read-FileShared ${ps(target)}
      Write-TextAtomic ${ps(path.join(dir, "sub", "status.json"))} '{"ok":true}'
      @{ changed = ($before -ne $after); tempGone = -not (Test-Path ${ps(temp)}); text = [Text.Encoding]::UTF8.GetString($bytes)
         missingSig = Get-FileSignature ${ps(path.join(dir, "nope"))}; missingRead = ($null -eq (Read-FileShared ${ps(path.join(dir, "nope"))})) } | ConvertTo-Json -Compress`);
    expect(out).toEqual({
      changed: true,
      tempGone: true,
      text: "new copy",
      missingSig: "",
      missingRead: true,
    });
    expect(JSON.parse(readFileSync(path.join(dir, "sub", "status.json"), "utf8"))).toEqual({ ok: true });
  });
});
