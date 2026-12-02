import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// scripts/service-acl.ps1 keeps the NSSM Parameters key (which holds AppEnvironmentExtra,
// secrets included) readable only by SYSTEM, Administrators and the service account.
// These tests cover its pure SDDL logic through PowerShell (powershell.exe on Windows,
// pwsh elsewhere; GitHub's ubuntu runners have pwsh). No registry is touched.

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "service-acl.ps1");
const SHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";
const available = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"]).status === 0;

// The ACL every NSSM Parameters key on server-pc had (inherited from the Services key).
const INHERITED =
  "O:BAG:S-1-5-21-1-2-3-513D:AI(A;CIID;KR;;;BU)(A;CIID;KA;;;BA)(A;CIID;KA;;;SY)(A;CIIOID;KA;;;CO)" +
  "(A;CIID;KR;;;AC)(A;CIID;KR;;;S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681)";
const SVC = "S-1-5-80-4197483411-2797566045-1306181108-729148808-1323217193";

function run(body: string): Record<string, unknown> {
  const command = `$ErrorActionPreference='Stop'; . '${SCRIPT.replace(/'/g, "''")}'; ${body}`;
  const r = spawnSync(SHELL, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

describe.skipIf(!available)("service-acl.ps1", () => {
  it("flags the inherited ACL, builds a private one, and checks required readers", () => {
    const out = run(`
      $inherited = Get-KeyAclProblems -Sddl '${INHERITED}'
      $private = New-PrivateKeyDacl
      $privateOk = Get-KeyAclProblems -Sddl $private
      $withSvc = New-PrivateKeyDacl @('${SVC}')
      $withSvcOk = Get-KeyAclProblems -Sddl $withSvc -Readers @('${SVC}')
      $svcMissing = Get-KeyAclProblems -Sddl $private -Readers @('${SVC}')
      $svcDenied = Get-KeyAclProblems -Sddl ($withSvc + '(D;;KR;;;${SVC})') -Readers @('${SVC}')
      $svcIoOnly = Get-KeyAclProblems -Sddl 'D:P(A;CI;KA;;;SY)(A;CIIO;KR;;;${SVC})' -Readers @('${SVC}')
      @{
        inherited = $inherited; private = $private; privateOk = $privateOk; withSvc = $withSvc
        withSvcOk = $withSvcOk; svcMissing = $svcMissing; svcDenied = $svcDenied; svcIoOnly = $svcIoOnly
      } | ConvertTo-Json -Depth 4 -Compress`);
    expect(out.inherited).toEqual([
      "S-1-5-32-545 can read the key",
      "S-1-3-0 can read the key",
      "S-1-15-2-1 can read the key",
      "S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681 can read the key",
    ]);
    expect(out.private).toBe("D:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)");
    expect(out.privateOk).toEqual([]);
    expect(out.withSvc).toBe(`D:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)(A;CI;KR;;;${SVC})`);
    expect(out.withSvcOk).toEqual([]);
    expect(out.svcMissing).toEqual([`${SVC} cannot read the key (the service needs it)`]);
    expect(out.svcDenied).toEqual([`${SVC} cannot read the key (the service needs it)`]);
    expect(out.svcIoOnly).toEqual([`${SVC} cannot read the key (the service needs it)`]);
  });

  it("fails closed on a missing DACL and on broad grants in any spelling", () => {
    const out = run(`
      $noDacl = Get-KeyAclProblems -Sddl 'O:BAG:SY'
      $nullDacl = Get-KeyAclProblems -Sddl 'D:NO_ACCESS_CONTROL'
      $everyoneHex = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(A;;0x20019;;;WD)'
      $authQuery = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(A;;CC;;;AU)'
      $genericRead = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(A;;GR;;;S-1-5-32-545)'
      $unknownAlias = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(A;;KR;;;ZZ)'
      $readControlOnly = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(A;;RC;;;WD)(A;;KW;;;BU)'
      $withSacl = Get-KeyAclProblems -Sddl 'O:BAD:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)S:(AU;SA;KA;;;WD)'
      $denyEveryone = Get-KeyAclProblems -Sddl 'D:P(A;;KA;;;SY)(D;;KR;;;WD)'
      @{
        noDacl = $noDacl; nullDacl = $nullDacl; everyoneHex = $everyoneHex; authQuery = $authQuery
        genericRead = $genericRead; unknownAlias = $unknownAlias; readControlOnly = $readControlOnly
        withSacl = $withSacl; denyEveryone = $denyEveryone
      } | ConvertTo-Json -Depth 4 -Compress`);
    expect(out.noDacl).toEqual(["no DACL: everyone has full access"]);
    expect(out.nullDacl).toEqual(["no DACL: everyone has full access"]);
    expect(out.everyoneHex).toEqual(["S-1-1-0 can read the key"]);
    expect(out.authQuery).toEqual(["S-1-5-11 can read the key"]);
    expect(out.genericRead).toEqual(["S-1-5-32-545 can read the key"]);
    expect(out.unknownAlias).toEqual(["ZZ can read the key"]);
    expect(out.readControlOnly).toEqual([]);
    expect(out.withSacl).toEqual([]);
    expect(out.denyEveryone).toEqual([]);
  });

  it("classifies read rights", () => {
    const out = run(`
      @{ r = @('KA','KR','KX','GA','GR','GX','CC','0x1','0x80000000','0x20019','KW','RC','0x2','WDWO','') |
        ForEach-Object { [bool](Test-SddlReadRight $_) } } | ConvertTo-Json -Compress`);
    expect(out.r).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});
