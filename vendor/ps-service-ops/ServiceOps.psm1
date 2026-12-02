<#
  ServiceOps: shared PowerShell helpers for NSSM services on server-pc (vekbui96/homelab,
  packages/ps-service-ops). Vendored into consumers under vendor/ps-service-ops/; never edit
  a vendored copy, change it here and release a new version.

  What it holds (the union of the copies that lived in commons-api, commons-public, cardlens
  and personal-site-api until 0.1.0):
    - a private NSSM Parameters key: SDDL backup, protected DACL, re-read, non-admin probe;
    - restore of a key ACL from an SDDL backup;
    - the non-admin read probe (this user's token with Administrators disabled);
    - an NSSM AppEnvironmentExtra editor that writes the registry directly (never a command
      line), never writes an empty-valued variable and prints names only;
    - a health probe that decodes byte[] bodies, retries, and can require a stable PID;
    - a correct elevation check;
    - "restart, verify, else roll back".

  Keep it Windows PowerShell 5.1 compatible and ASCII only. The pure functions run anywhere
  (pwsh on Linux too); the live ones need Windows and say so when called elsewhere.
#>

Set-StrictMode -Off

# ---------------------------------------------------------------- output

function Write-OpsNote([string]$Message) { Write-Host "== $Message" -ForegroundColor Cyan }
function Write-OpsWarn([string]$Message) { Write-Host $Message -ForegroundColor Yellow }

# ---------------------------------------------------------------- platform and elevation

function Test-IsWindowsHost {
  return ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT)
}

function Assert-WindowsHost([string]$What) {
  if (-not (Test-IsWindowsHost)) { throw "$What needs Windows" }
}

function Test-IsElevated {
  <# True when this process runs with the Administrators group enabled (an elevated shell).
     Uses the WindowsBuiltInRole enum: the string overload of IsInRole wants a group NAME and
     returns False even when elevated. False on non-Windows hosts. #>
  if (-not (Test-IsWindowsHost)) { return $false }
  $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return [bool]$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Elevated([string]$Why = 'this needs Administrators') {
  if (-not (Test-IsElevated)) { throw "run this from an elevated shell ($Why)" }
}

# ---------------------------------------------------------------- SDDL (pure)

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

# ---------------------------------------------------------------- health bodies (pure)

function Get-HealthBodyText($Content) {
  # Windows PowerShell 5.1's Invoke-WebRequest returns .Content as byte[] for a content type it
  # does not treat as text (Spring's application/vnd.spring-boot.actuator.v3+json did exactly
  # this, and a healthy service read as down and was rolled back). Decode before parsing.
  if ($null -eq $Content) { return '' }
  if ($Content -is [byte[]]) { return [Text.Encoding]::UTF8.GetString($Content) }
  return [string]$Content
}

function ConvertFrom-HealthBody($Content) {
  # The parsed JSON body (string or byte[]), or $null when it is empty or not JSON.
  $text = Get-HealthBodyText $Content
  if (-not $text) { return $null }
  try { return ($text | ConvertFrom-Json) } catch { return $null }
}

function Test-ActuatorUpBody($Content) {
  # True for a Spring actuator body whose status is UP.
  $j = ConvertFrom-HealthBody $Content
  return ($null -ne $j) -and ($j.status -eq 'UP')
}

function Test-HealthOkBody($Content, [string]$Service) {
  # True only for a body whose "ok" is the boolean true (and, with -Service, whose "service"
  # is that name): the homelab standard health shape.
  $j = ConvertFrom-HealthBody $Content
  if ($null -eq $j) { return $false }
  if (-not (($j.ok -is [bool]) -and $j.ok)) { return $false }
  if ($Service -and $j.service -ne $Service) { return $false }
  return $true
}

# ---------------------------------------------------------------- NSSM env lists (pure)

function Test-NssmEnvLine([string]$Line) {
  # True for a KEY=VALUE line NSSM passes on reliably: a name, '=', and a non-empty value.
  return [bool]($Line -match '^[^=\s][^=]*=.+$')
}

function Get-NssmEnvName([string]$Line) { return ((("$Line") -split '=', 2)[0]) }

function Get-NssmEnvNames([string[]]$List) {
  # The variable names of a list, in order. Never the values.
  return , [string[]]@(@($List) | Where-Object { $_ } | ForEach-Object { Get-NssmEnvName $_ })
}

function Get-NssmEnvListProblems([string[]]$List) {
  # Names (never values) of lines that would make NSSM drop what follows them; empty when fine.
  $i = 0
  return , @(foreach ($l in @($List)) {
      $i++
      if (-not (Test-NssmEnvLine $l)) { "line $i ('$(Get-NssmEnvName $l)') is blank or has an empty value" }
    })
}

function Get-NssmEnvWritePlan([string[]]$List) {
  <# What Set-NssmServiceEnv writes for $List: the lines NSSM passes on reliably, in order,
     and the names of the ones dropped (blank or empty-valued). NSSM 2.24-101 silently drops
     every variable AFTER an empty-valued one (server-pc, 2026-12-02: `RESEND_API_KEY=` hid
     SERVER_ADDRESS from java), and the apps read unset and empty alike, so empty values go. #>
  $keep = @(); $dropped = @()
  foreach ($l in @($List)) {
    if (Test-NssmEnvLine $l) { $keep += $l }
    elseif ("$l".Trim()) { $dropped += (Get-NssmEnvName $l) }
  }
  return [pscustomobject]@{ List = [string[]]$keep; Dropped = [string[]]$dropped }
}

function Get-UpdatedEnvList([string[]]$Current, [string]$Key, $Value) {
  # The list with $Key set to $Value (appended at the end), or removed when $Value is $null or
  # ''. Other lines are kept in order; blank and empty-valued lines are dropped. Prints nothing.
  $kept = @(@($Current) | Where-Object { (Test-NssmEnvLine $_) -and ($_ -notmatch "^$([regex]::Escape($Key))=") })
  if ($null -ne $Value -and "$Value" -ne '') { $kept += "$Key=$Value" }
  return [string[]]$kept
}

function Merge-NssmEnvList([string[]]$Current, [string[]]$Entries) {
  <# Sets every KEY=VALUE in $Entries (first, in their order; an empty value removes that key)
     and keeps every other valid line of $Current after them, in order. A deploy that manages
     some variables uses this so it never drops a secret it does not manage. #>
  $keys = @(@($Entries) | Where-Object { $_ } | ForEach-Object { Get-NssmEnvName $_ })
  $set = @(@($Entries) | Where-Object { Test-NssmEnvLine $_ })
  $kept = @(@($Current) | Where-Object { (Test-NssmEnvLine $_) -and ($keys -notcontains (Get-NssmEnvName $_)) })
  return [string[]]@($set + $kept)
}

# ---------------------------------------------------------------- addresses (pure)

function Test-BindAddress([string]$Address) {
  # A literal IP (Spring resolves host names in server.address, which is not wanted here).
  $ip = $null
  return [Net.IPAddress]::TryParse($Address, [ref]$ip)
}

function Test-LoopbackOnly([string[]]$Addresses) {
  # True when there is at least one listener and every one is 127.x.x.x or ::1.
  $list = @($Addresses | Where-Object { $_ })
  if ($list.Count -eq 0) { return $false }
  foreach ($a in $list) {
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($a, [ref]$ip) -or -not [Net.IPAddress]::IsLoopback($ip)) { return $false }
  }
  return $true
}

# ---------------------------------------------------------------- registry ACL (Windows)

function Get-ServiceParamsPath([string]$Service) { "SYSTEM\CurrentControlSet\Services\$Service\Parameters" }

function Resolve-AccountSid([string]$Account) {
  ([Security.Principal.NTAccount]$Account).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-KeySddl([string]$Path) {
  # HKLM\$Path's security descriptor without the SACL. Needs READ_CONTROL on the key (elevated
  # once the key is private). .NET, not Get-Acl: Get-Acl -LiteralPath fails on registry paths
  # in Windows PowerShell 5.1.
  Assert-WindowsHost 'Get-KeySddl'
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Path, [Microsoft.Win32.RegistryKeyPermissionCheck]::Default,
    [Security.AccessControl.RegistryRights]::ReadPermissions)
  if (-not $key) { throw "HKLM\$Path does not exist" }
  try { $key.GetAccessControl([Security.AccessControl.AccessControlSections]::All -bxor [Security.AccessControl.AccessControlSections]::Audit).GetSecurityDescriptorSddlForm('All') }
  finally { $key.Close() }
}

function Set-KeyDacl([string]$Path, [string]$Sddl) {
  # DACL only; owner and group stay as they are. A DACL without P re-inherits from the parent.
  Assert-WindowsHost 'Set-KeyDacl'
  $rights = [Security.AccessControl.RegistryRights]'ReadPermissions, ChangePermissions'
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Path, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)
  if (-not $key) { throw "HKLM\$Path does not exist" }
  try {
    $sec = $key.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
    $sec.SetSecurityDescriptorSddlForm($Sddl, [Security.AccessControl.AccessControlSections]::Access)
    $key.SetAccessControl($sec)
  } finally { $key.Close() }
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

function Protect-ServiceParamsKey {
  <# Makes HKLM\...\Services\$Service\Parameters private. Idempotent.
       1. back up the current SDDL (never the values: they hold secrets; never `reg export`
          this key) to $BackupDir, only when a change is needed;
       2. apply the protected DACL: SYSTEM and Administrators Full, each -Readers SID Read;
       3. re-read it and throw if a non-admin principal can still read (or a reader cannot);
       4. unless -SkipNonAdminProbe: open the key with this user's token minus Administrators
          and require ACCESS_DENIED. On failure the old ACL is put back and it throws.
     Returns the backup file, or $null when the key was already private. #>
  param([string]$Service, [string[]]$Readers = @(), [string]$BackupDir, [switch]$SkipNonAdminProbe)
  Assert-WindowsHost 'Protect-ServiceParamsKey'
  $path = Get-ServiceParamsPath $Service
  $exists = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($path, $false)
  if (-not $exists) { throw "HKLM\$path does not exist (is $Service installed?)" }
  $exists.Close()
  $before = Get-KeySddl $path
  $backup = $null
  if ((Get-KeyAclProblems -Sddl $before -Readers $Readers).Count -gt 0) {
    if (-not $BackupDir) { throw 'Protect-ServiceParamsKey needs -BackupDir to change the key' }
    New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    $backup = Join-Path $BackupDir ("{0}-params-acl-{1}.sddl" -f $Service, (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Set-Content -LiteralPath $backup -Value $before -Encoding ascii
    Set-KeyDacl $path (New-PrivateKeyDacl $Readers)
  }
  try {
    Assert-ServiceParamsKeyPrivate -Service $Service -Readers $Readers
    if (-not $SkipNonAdminProbe) {
      $rc = Test-NonAdminRegistryOpen $path
      if ($rc -ne 5) { throw "a non-admin token can still open the key (Win32 result $rc, expected 5 ACCESS_DENIED)" }
    }
  } catch {
    if ($backup) { Restore-ServiceParamsKey $Service $backup; throw "$($_.Exception.Message); old ACL restored from $backup" }
    throw
  }
  return $backup
}

function Test-NonAdminRegistryOpen([string]$Path) {
  <# Opens HKLM\$Path for KEY_QUERY_VALUE under this user's token with Administrators
     disabled (deny-only), as an unelevated process would. Returns the Win32 result:
     0 = readable, 5 = access denied, 2 = missing. Never reads a value. Works elevated
     or not. #>
  Assert-WindowsHost 'Test-NonAdminRegistryOpen'
  if (-not ('HomelabNonAdminProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class HomelabNonAdminProbe {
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
  return [HomelabNonAdminProbe]::Open($Path)
}

function Get-NonAdminProbeText([int]$Code) {
  switch ($Code) { 0 { 'READABLE by a non-admin token' } 5 { 'access denied' } 2 { 'key missing' } default { "error $Code" } }
}

# ---------------------------------------------------------------- NSSM env (Windows)

function Get-NssmServiceEnv([string]$Service) {
  <# AppEnvironmentExtra straight from the registry (needs elevation once the key is private).
     The lines hold secrets: never print them; Get-NssmEnvNames gives the names. #>
  Assert-WindowsHost 'Get-NssmServiceEnv'
  $path = Get-ServiceParamsPath $Service
  $k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($path, $false)
  if (-not $k) { throw "HKLM\$path does not exist (is $Service installed?)" }
  try { return [string[]]@($k.GetValue('AppEnvironmentExtra', [string[]]@())) } finally { $k.Close() }
}

function Set-NssmServiceEnv {
  <# Replaces AppEnvironmentExtra with $List, written to the registry as REG_MULTI_SZ (never
     `nssm set`: a command line is visible to every local process while it runs). Blank and
     empty-valued lines are dropped first (Get-NssmEnvWritePlan) and named. Re-reads the value
     and throws if it differs. Prints names only. Returns nothing. #>
  param([string]$Service, [string[]]$List)
  Assert-WindowsHost 'Set-NssmServiceEnv'
  $plan = Get-NssmEnvWritePlan $List
  if ($plan.Dropped.Count) {
    Write-OpsNote ("dropping empty-valued service variables (NSSM would ignore what follows them): " + ($plan.Dropped -join ', '))
  }
  $path = Get-ServiceParamsPath $Service
  $k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($path, $true)
  if (-not $k) { throw "HKLM\$path does not exist (is $Service installed?)" }
  try { $k.SetValue('AppEnvironmentExtra', [string[]]@($plan.List), [Microsoft.Win32.RegistryValueKind]::MultiString) }
  finally { $k.Close() }
  $back = @(Get-NssmServiceEnv $Service)
  $want = @($plan.List)
  $same = $back.Count -eq $want.Count
  for ($i = 0; $same -and $i -lt $want.Count; $i++) { if ($back[$i] -cne $want[$i]) { $same = $false } }
  if (-not $same) { throw "AppEnvironmentExtra on $Service did not read back as written" }
  Write-OpsNote ("service env: " + ((Get-NssmEnvNames $want) -join ', '))
}

function Set-NssmServiceEnvValue {
  # Sets one variable ($Value $null or '' removes it), keeping the others. Names only.
  param([string]$Service, [string]$Key, $Value)
  $cur = Get-NssmServiceEnv $Service
  $dropped = (Get-NssmEnvWritePlan $cur).Dropped
  if ($dropped.Count) {
    Write-OpsNote ("dropping empty-valued service variables (NSSM would ignore what follows them): " + ($dropped -join ', '))
  }
  Set-NssmServiceEnv -Service $Service -List (Get-UpdatedEnvList -Current $cur -Key $Key -Value $Value)
}

# ---------------------------------------------------------------- health probe

function Get-ListenerPid([int]$Port) {
  Assert-WindowsHost 'Get-ListenerPid'
  $c = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($c.Count) { return [int]$c[0].OwningProcess }
  return $null
}

function Get-ServicePid([string]$Service) {
  Assert-WindowsHost 'Get-ServicePid'
  $s = Get-CimInstance Win32_Service -Filter "Name='$($Service -replace "'", "''")'" -ErrorAction SilentlyContinue
  if ($s -and $s.ProcessId) { return [int]$s.ProcessId }
  return $null
}

function Invoke-HealthRequest([string]$Url, [int]$TimeoutSec = 5) {
  # One GET. Returns { Status; Text; Error } and never throws; Text is decoded from byte[].
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec $TimeoutSec
    return [pscustomobject]@{ Status = [int]$r.StatusCode; Text = (Get-HealthBodyText $r.Content); Error = $null }
  } catch {
    $status = 0
    try { if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode } } catch { }
    return [pscustomobject]@{ Status = $status; Text = ''; Error = $_.Exception.Message }
  }
}

function Wait-HttpHealthy {
  <# Polls $Url until $Test passes on a 200 body -StableChecks times in a row with the same
     PID, or -TimeoutSec runs out. $Test gets the decoded body text (byte[] already handled);
     the default is Test-HealthOkBody. The PID comes from -GetPid, else the process listening
     on -Port, else -Service's process; without any of them only the streak counts. A PID
     change restarts the streak (a crash loop answers now and then; it is not healthy).
     Returns { Body; Pid; Checks } or $null. -Fetch replaces the HTTP call (tests). #>
  param(
    [string]$Url,
    [scriptblock]$Test = { param($text) Test-HealthOkBody $text },
    [int]$TimeoutSec = 60,
    [double]$IntervalSec = 2,
    [int]$StableChecks = 1,
    [int]$Port = 0,
    [string]$Service,
    [scriptblock]$GetPid,
    [scriptblock]$Fetch
  )
  if (-not $Fetch) { $Fetch = { param($u) Invoke-HealthRequest $u } }
  $pidSource = if ($GetPid) { 'block' } elseif ($Port -gt 0) { 'port' } elseif ($Service) { 'service' } else { $null }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $streak = 0; $lastPid = $null; $checks = 0
  while ($true) {
    $checks++
    $r = & $Fetch $Url
    $ok = $false
    if ($r -and $r.Status -eq 200) { $ok = [bool](& $Test (Get-HealthBodyText $r.Text) | Select-Object -Last 1) }
    if ($ok) {
      $procId = $null
      if ($pidSource -eq 'block') { $procId = & $GetPid }
      elseif ($pidSource -eq 'port') { $procId = Get-ListenerPid $Port }
      elseif ($pidSource -eq 'service') { $procId = Get-ServicePid $Service }
      if ($streak -gt 0 -and $pidSource -and "$procId" -ne "$lastPid") { $streak = 0 }
      $streak++
      $lastPid = $procId
      if ($streak -ge [Math]::Max(1, $StableChecks)) {
        return [pscustomobject]@{ Body = (Get-HealthBodyText $r.Text); Pid = $procId; Checks = $checks }
      }
    } else { $streak = 0 }
    if ((Get-Date) -ge $deadline) { return $null }
    if ($IntervalSec -gt 0) { Start-Sleep -Milliseconds ([int]($IntervalSec * 1000)) }
  }
}

# ---------------------------------------------------------------- restart, verify, roll back

function Invoke-RestartVerifyRollback {
  <# Runs $Restart, then $Verify (truthy = healthy). If that fails and $Rollback is given, runs
     $Rollback, $Restart again and $Verify again. Never throws for an unhealthy service; the
     caller decides how to fail. Returns { Ok; RolledBack; RollbackHealthy }. #>
  param([scriptblock]$Restart, [scriptblock]$Verify, [scriptblock]$Rollback, [string]$Label = 'change')
  & $Restart | Out-Null
  if ([bool](& $Verify | Select-Object -Last 1)) { return [pscustomobject]@{ Ok = $true; RolledBack = $false; RollbackHealthy = $null } }
  if (-not $Rollback) { return [pscustomobject]@{ Ok = $false; RolledBack = $false; RollbackHealthy = $null } }
  Write-OpsWarn "unhealthy after the $Label; rolling back"
  & $Rollback | Out-Null
  & $Restart | Out-Null
  $back = [bool](& $Verify | Select-Object -Last 1)
  return [pscustomobject]@{ Ok = $false; RolledBack = $true; RollbackHealthy = $back }
}

# ---------------------------------------------------------------- after-check

function Invoke-KeyAclCheck {
  <# The read-only after-check behind each repo's check-key-acl.ps1. Prints PASS/FAIL lines:
       - a non-admin token gets ACCESS_DENIED opening the Parameters key;
       - elevated only: the DACL lets only SYSTEM, Administrators and -ReaderAccounts read
         (and each reader can);
       - the service is Running;
       - one GET of -HealthUrl answers 200 and passes -HealthTest (byte[] decoded).
     Never reads or prints a value. Returns $true when everything passed. #>
  param(
    [string]$Service,
    [string]$HealthUrl,
    [string[]]$ReaderAccounts = @(),
    [scriptblock]$HealthTest = { param($text) Test-HealthOkBody $text }
  )
  $script:keyCheckFailed = $false
  $check = {
    param([string]$name, [bool]$ok, [string]$detail)
    $tag = if ($ok) { 'PASS' } else { 'FAIL' }
    Write-Host ("{0}  {1}: {2}" -f $tag, $name, $detail) -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
    if (-not $ok) { $script:keyCheckFailed = $true }
  }
  $path = Get-ServiceParamsPath $Service
  try {
    $rc = Test-NonAdminRegistryOpen $path
    & $check 'non-admin read of Parameters' ($rc -eq 5) (Get-NonAdminProbeText $rc)
  } catch { & $check 'non-admin read of Parameters' $false $_.Exception.Message }

  if (Test-IsElevated) {
    try {
      $readers = @($ReaderAccounts | Where-Object { $_ } | ForEach-Object { Resolve-AccountSid $_ })
      $problems = Get-KeyAclProblems -Sddl (Get-KeySddl $path) -Readers $readers
      $who = (@('SYSTEM', 'Administrators') + @($ReaderAccounts | Where-Object { $_ }))
      $whoText = if ($who.Count -le 2) { $who -join ' and ' } else { ($who[0..($who.Count - 2)] -join ', ') + ' and ' + $who[-1] }
      & $check 'DACL' ($problems.Count -eq 0) $(if ($problems.Count) { $problems -join '; ' } else { "only $whoText can read" })
    } catch { & $check 'DACL' $false $_.Exception.Message }
  }

  $svc = Get-Service $Service -ErrorAction SilentlyContinue
  & $check 'service' ([bool]($svc -and $svc.Status -eq 'Running')) $(if ($svc) { [string]$svc.Status } else { 'not installed' })

  $r = Invoke-HealthRequest $HealthUrl
  if ($r.Error) { & $check 'health' $false "$HealthUrl -> $($r.Error)" }
  else {
    $ok = $r.Status -eq 200 -and [bool](& $HealthTest $r.Text | Select-Object -Last 1)
    $body = if ($r.Text.Length -gt 200) { $r.Text.Substring(0, 200) + '...' } else { $r.Text }
    & $check 'health' $ok "$HealthUrl -> $($r.Status) $body"
  }
  return (-not $script:keyCheckFailed)
}

Export-ModuleMember -Function @(
  'Test-IsWindowsHost', 'Test-IsElevated', 'Assert-Elevated',
  'ConvertTo-SidString', 'Get-SddlDaclAces', 'Test-SddlReadRight', 'Get-KeyAclProblems', 'New-PrivateKeyDacl',
  'Get-HealthBodyText', 'ConvertFrom-HealthBody', 'Test-ActuatorUpBody', 'Test-HealthOkBody',
  'Test-NssmEnvLine', 'Get-NssmEnvNames', 'Get-NssmEnvListProblems', 'Get-NssmEnvWritePlan', 'Get-UpdatedEnvList', 'Merge-NssmEnvList',
  'Test-BindAddress', 'Test-LoopbackOnly',
  'Get-ServiceParamsPath', 'Resolve-AccountSid', 'Get-KeySddl', 'Set-KeyDacl',
  'Assert-ServiceParamsKeyPrivate', 'Restore-ServiceParamsKey', 'Protect-ServiceParamsKey',
  'Test-NonAdminRegistryOpen', 'Get-NonAdminProbeText',
  'Get-NssmServiceEnv', 'Set-NssmServiceEnv', 'Set-NssmServiceEnvValue',
  'Get-ListenerPid', 'Get-ServicePid', 'Invoke-HealthRequest', 'Wait-HttpHealthy',
  'Invoke-RestartVerifyRollback', 'Invoke-KeyAclCheck'
)
