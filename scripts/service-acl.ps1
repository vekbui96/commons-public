<#
.SYNOPSIS
  Keeps an NSSM service's Parameters registry key private. Dot-sourced by deploy.ps1
  and check-key-acl.ps1.

.DESCRIPTION
  NSSM keeps AppEnvironmentExtra (secrets included) in
  HKLM\SYSTEM\CurrentControlSet\Services\<service>\Parameters. By default that key
  inherits Read for BUILTIN\Users and ALL APPLICATION PACKAGES from the Services key,
  so any local account (every unelevated process, NT SERVICE\* virtual accounts,
  app containers) could read the secrets.

  The fix gives the Parameters key a protected DACL: SYSTEM and Administrators Full,
  plus Read for each account the service process runs as (NSSM's own process reads its
  Parameters key as the service account). Container-inherit, so NSSM's AppExit subkey
  and anything it adds later get the same. The service key itself holds no secrets and
  is left alone.

  The pure functions (SDDL parsing, the target DACL) touch no registry and are tested
  in test/service-acl.test.ts. Keep this file Windows PowerShell 5.1 compatible.
#>

# ---------------------------------------------------------------- pure (tested)

$script:SddlAliases = @{
  SY = 'S-1-5-18'; BA = 'S-1-5-32-544'; BU = 'S-1-5-32-545'; BG = 'S-1-5-32-546'
  PU = 'S-1-5-32-547'; BO = 'S-1-5-32-551'; WD = 'S-1-1-0'; AU = 'S-1-5-11'
  IU = 'S-1-5-4'; NU = 'S-1-5-2'; AN = 'S-1-5-7'; SU = 'S-1-5-6'; LS = 'S-1-5-19'
  NS = 'S-1-5-20'; RC = 'S-1-5-12'; PS = 'S-1-5-10'; CO = 'S-1-3-0'; CG = 'S-1-3-1'
  OW = 'S-1-3-4'; AC = 'S-1-15-2-1'; LW = 'S-1-16-4096'; ME = 'S-1-16-8192'
  HI = 'S-1-16-12288'; SI = 'S-1-16-16384'
}
$script:AdminSids = @('S-1-5-18', 'S-1-5-32-544')

function ConvertTo-SidString([string]$s) {
  $u = $s.Trim().ToUpperInvariant()
  if ($script:SddlAliases.ContainsKey($u)) { return $script:SddlAliases[$u] }
  return $u
}

function Get-SddlDaclAces([string]$Sddl) {
  # $null when there is no DACL at all (everyone has full access); otherwise the ACEs.
  if ($Sddl -notmatch 'D:(?<flags>[A-Z_]*)(?<aces>(\([^)]*\))*)') { return $null }
  if ($Matches['flags'] -match 'NO_ACCESS_CONTROL') { return $null }
  $out = @()
  foreach ($m in [regex]::Matches($Matches['aces'], '\(([^)]*)\)')) {
    $f = $m.Groups[1].Value -split ';'
    if ($f.Count -lt 6) { continue }
    $out += [pscustomobject]@{ Type = $f[0]; Flags = $f[1]; Rights = $f[2]; Sid = (ConvertTo-SidString $f[5]) }
  }
  return , $out
}

function Test-SddlReadRight([string]$Rights) {
  # True when the rights can read registry values: KEY_QUERY_VALUE (0x1, "CC"), KEY_READ,
  # KEY_ALL_ACCESS, or a generic read/execute/all right.
  if ($Rights -match '^0[xX]([0-9a-fA-F]+)$') {
    $v = [Convert]::ToInt64($Matches[1], 16)
    return (($v -band 0x1) -ne 0) -or (($v -band 0xB0000000) -ne 0)
  }
  for ($i = 0; $i + 1 -lt $Rights.Length; $i += 2) {
    if (@('KA', 'KR', 'KX', 'GA', 'GR', 'GX', 'CC') -contains $Rights.Substring($i, 2).ToUpperInvariant()) { return $true }
  }
  return $false
}

function Get-KeyAclProblems {
  <# Returns why the DACL is not private (empty when it is). Fails closed: any allow ACE
     that can read values must be for SYSTEM, Administrators or a listed reader, and each
     required reader must be able to read. #>
  param([string]$Sddl, [string[]]$Readers = @())
  $readers = @($Readers | Where-Object { $_ } | ForEach-Object { ConvertTo-SidString $_ })
  $allowed = $script:AdminSids + $readers
  $aces = Get-SddlDaclAces $Sddl
  if ($null -eq $aces) { return , @('no DACL: everyone has full access') }
  $problems = @()
  foreach ($a in $aces) {
    $allow = $a.Type -eq 'A' -or $a.Type -eq 'OA'
    if ($allow -and (Test-SddlReadRight $a.Rights) -and ($allowed -notcontains $a.Sid)) {
      $problems += "$($a.Sid) can read the key"
    }
  }
  foreach ($r in $readers) {
    $grant = @($aces | Where-Object { ($_.Type -eq 'A') -and ($_.Sid -eq $r) -and ($_.Flags -notmatch 'IO') -and (Test-SddlReadRight $_.Rights) })
    $deny = @($aces | Where-Object { ($_.Type -eq 'D') -and ($_.Sid -eq $r) -and (Test-SddlReadRight $_.Rights) })
    if ($grant.Count -eq 0 -or $deny.Count -gt 0) { $problems += "$r cannot read the key (the service needs it)" }
  }
  return , $problems
}

function New-PrivateKeyDacl([string[]]$Readers = @()) {
  # Protected (no inheritance from the Services key); CI so subkeys such as AppExit match.
  $d = 'D:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)'
  foreach ($r in @($Readers | Where-Object { $_ })) { $d += "(A;CI;KR;;;$(ConvertTo-SidString $r))" }
  return $d
}

# ---------------------------------------------------------------- live (Windows)

function Get-ServiceParamsPath([string]$Service) { "SYSTEM\CurrentControlSet\Services\$Service\Parameters" }

function Resolve-AccountSid([string]$Account) {
  ([Security.Principal.NTAccount]$Account).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-KeySddl([string]$Path) {
  # Needs READ_CONTROL on the key: elevated once the key is private. (.NET, not Get-Acl:
  # Get-Acl -LiteralPath fails on registry paths in Windows PowerShell 5.1.)
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Path, [Microsoft.Win32.RegistryKeyPermissionCheck]::Default,
    [Security.AccessControl.RegistryRights]::ReadPermissions)
  if (-not $key) { throw "HKLM\$Path does not exist" }
  try { $key.GetAccessControl([Security.AccessControl.AccessControlSections]::All -bxor [Security.AccessControl.AccessControlSections]::Audit).GetSecurityDescriptorSddlForm('All') }
  finally { $key.Close() }
}

function Set-KeyDacl([string]$Path, [string]$Sddl) {
  # DACL only; owner and group stay as they are. A DACL without P re-inherits from the parent.
  $rights = [Security.AccessControl.RegistryRights]'ReadPermissions, ChangePermissions'
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Path, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)
  if (-not $key) { throw "HKLM\$Path does not exist" }
  try {
    $sec = $key.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
    $sec.SetSecurityDescriptorSddlForm($Sddl, [Security.AccessControl.AccessControlSections]::Access)
    $key.SetAccessControl($sec)
  } finally { $key.Close() }
}

function Protect-ServiceParamsKey {
  <# Idempotent. Backs up the current SDDL (never the values: they hold secrets) to
     $BackupDir before changing anything, applies the private DACL, then re-reads it and
     throws if it is still broadly readable. Returns the backup file, or $null when the
     key was already private. #>
  param([string]$Service, [string[]]$Readers = @(), [string]$BackupDir)
  $path = Get-ServiceParamsPath $Service
  $exists = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($path, $false)
  if (-not $exists) { throw "HKLM\$path does not exist (is $Service installed?)" }
  $exists.Close()
  $before = Get-KeySddl $path
  $backup = $null
  if ((Get-KeyAclProblems -Sddl $before -Readers $Readers).Count -gt 0) {
    New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    $backup = Join-Path $BackupDir ("{0}-params-acl-{1}.sddl" -f $Service, (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Set-Content -LiteralPath $backup -Value $before -Encoding ascii
    Set-KeyDacl $path (New-PrivateKeyDacl $Readers)
  }
  Assert-ServiceParamsKeyPrivate -Service $Service -Readers $Readers
  return $backup
}

function Assert-ServiceParamsKeyPrivate {
  param([string]$Service, [string[]]$Readers = @())
  $problems = Get-KeyAclProblems -Sddl (Get-KeySddl (Get-ServiceParamsPath $Service)) -Readers $Readers
  if ($problems.Count -gt 0) {
    throw "HKLM\$(Get-ServiceParamsPath $Service) is NOT private: $($problems -join '; ')"
  }
}

function Restore-ServiceParamsKey([string]$Service, [string]$File) {
  # Puts a backed-up SDDL back (the broad, inherited ACL, if that is what was saved).
  Set-KeyDacl (Get-ServiceParamsPath $Service) ((Get-Content -Raw -LiteralPath $File).Trim())
}

function Test-NonAdminRegistryOpen([string]$Path) {
  <# Opens HKLM\$Path for KEY_QUERY_VALUE under this user's token with Administrators
     disabled (deny-only), as an unelevated process would. Returns the Win32 result:
     0 = readable, 5 = access denied, 2 = missing. Never reads a value. Works elevated
     or not. #>
  if (-not ('CommonsNonAdminProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class CommonsNonAdminProbe {
  [StructLayout(LayoutKind.Sequential)] struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr existing, uint flags,
    uint disableCount, SidAndAttributes[] disable, uint deleteCount, IntPtr delete, uint restrictCount, IntPtr restrict, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool ImpersonateLoggedOnUser(IntPtr token);
  [DllImport("advapi32.dll")] static extern bool RevertToSelf();
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int RegOpenKeyEx(UIntPtr root, string sub, uint options, uint sam, out UIntPtr key);
  [DllImport("advapi32.dll")] static extern int RegCloseKey(UIntPtr key);
  public static int Open(string sub) {
    IntPtr token, restricted;
    // TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_IMPERSONATE | TOKEN_ASSIGN_PRIMARY
    if (!OpenProcessToken(GetCurrentProcess(), 0x2 | 0x8 | 0x4 | 0x1, out token)) throw new Exception("OpenProcessToken " + Marshal.GetLastWin32Error());
    string[] sids = { "S-1-5-32-544", "S-1-5-114" };   // Administrators; local account and member of Administrators
    var pins = new GCHandle[sids.Length];
    var disable = new SidAndAttributes[sids.Length];
    try {
      for (int i = 0; i < sids.Length; i++) {
        var bytes = new byte[SecurityIdentifier.MaxBinaryLength];
        new SecurityIdentifier(sids[i]).GetBinaryForm(bytes, 0);
        pins[i] = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        disable[i].Sid = pins[i].AddrOfPinnedObject();
      }
      // DISABLE_MAX_PRIVILEGE
      if (!CreateRestrictedToken(token, 0x1, (uint)sids.Length, disable, 0, IntPtr.Zero, 0, IntPtr.Zero, out restricted))
        throw new Exception("CreateRestrictedToken " + Marshal.GetLastWin32Error());
    } finally {
      foreach (var p in pins) if (p.IsAllocated) p.Free();
      CloseHandle(token);
    }
    try {
      if (!ImpersonateLoggedOnUser(restricted)) throw new Exception("ImpersonateLoggedOnUser " + Marshal.GetLastWin32Error());
      try {
        UIntPtr key;
        // HKEY_LOCAL_MACHINE; KEY_QUERY_VALUE | KEY_WOW64_64KEY
        int rc = RegOpenKeyEx(new UIntPtr(0x80000002u), sub, 0, 0x0001 | 0x0100, out key);
        if (rc == 0) RegCloseKey(key);
        return rc;
      } finally { RevertToSelf(); }
    } finally { CloseHandle(restricted); }
  }
}
'@
  }
  return [CommonsNonAdminProbe]::Open($Path)
}
