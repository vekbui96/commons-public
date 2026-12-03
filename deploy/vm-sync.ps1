<#
.SYNOPSIS
  Hand-off sync between commons-api (Windows) and commons-public (docker-host VM). Runs forever.

.DESCRIPTION
  RUNBOOK.md, "docker-host VM: hand-off while commons-api stays on Windows". Windows PowerShell 5.1,
  ASCII only. Installed by D:\projects\plans\2026-12-02-server-architecture\phase3\cutover-commons-public.ps1
  into D:\services\commons-public\vm-sync\ and run by the scheduled task \Commons\commons-public-vm-sync
  (VeBui, S4U, at startup + every minute as a watchdog; a named mutex keeps one copy running).

  1. Snapshot, Windows -> VM, on change. Every second it stats public-tags.json (written by commons-api);
     when the size or mtime moves and the SHA-256 differs from what it last pushed, it copies those bytes with
     scp to <dir>/.public-tags.json.sync and renames that over public-tags.json in the VM's snapshot
     bind directory (atomic; the gateway re-stats by mtime/size at most once a second). The remote SHA-256
     printed after the rename must match. A disabled tag or rotated key reaches the gateway in ~1-3 s.
  2. public.db, VM -> Windows, every minute. `docker exec <container> node dist/export.js /export/public.db`
     (VACUUM INTO from a read-only connection: one consistent point in time, never a raw copy of the live
     file), then scp to <db>.vm-sync next to the Windows copy, SHA-256 and SQLite header checked, and
     swapped over the file commons-api reads (ReplaceFile; retried while commons-api has it open).
     Skipped when the export's SHA-256 equals the last pulled one. Refused when the same instance's
     highest run id went DOWN (the VM's data was reset or restored: a person decides), and whenever the
     Windows service commons-public is running (it owns that file then; e.g. after a rollback).
  3. Verify, every minute in the same ssh call: the VM's snapshot SHA-256 must equal the Windows file's;
     a mismatch forces a push on the next tick.
  4. status.json (atomic) after every push and every minute: ok, times, SHA-256s, instance/maxId, last
     error. The hub's vm:commons-public-sync check alerts when it is not ok or older than 5 minutes.
     Events and errors go to the log (5 MB, one .1 kept). The VM starts 90 s after Windows: until ssh
     answers, attempts back off (5 s doubling to 60 s) and status.json says why.

  Nothing here holds a secret. ssh uses the docker-host key with StrictHostKeyChecking=yes.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\services\commons-public\vm-sync\vm-sync.ps1 -Once
  One push + one export/verify/pull, then exit 0 (ok) or 1. Stop the task first (the mutex allows one copy).
#>
[CmdletBinding()]
param(
  [string]$SnapshotFile = 'D:\services\commons-public\snapshot\public-tags.json',
  [string]$DbFile = 'D:\services\commons-public\data\public.db',
  [string]$StatusFile = 'D:\services\commons-public\vm-sync\status.json',
  [string]$LogFile = 'D:\services\commons-public\logs\vm-sync.log',
  [string]$KeyPath = '',
  [string]$KnownHosts = '',
  [string]$VmHost = '192.168.250.10',
  [string]$VmUser = 've',
  [string]$RemoteSnapshotDir = '/srv/data/commons-public/snapshot',
  [string]$RemoteExport = '/srv/data/commons-public/export/public.db',
  [string]$Container = 'commons-public-app-1',
  [string]$WindowsService = 'commons-public',
  [int]$PollMs = 1000,
  [int]$PullEverySec = 60,
  [int]$RunForSec = 0,
  [switch]$Once,
  [switch]$LibOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

# ------------------------------------------------------------------ pure helpers (tested: test/vm-sync.test.ts)

function ConvertTo-ArgString([string]$A) {
  # Windows command-line quoting for ProcessStartInfo.Arguments (CommandLineToArgvW rules).
  if ($A -eq '') { return '""' }
  if ($A -notmatch '[\s"]') { return $A }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($ch in $A.ToCharArray()) {
    if ($ch -eq '\') { $bs++; continue }
    if ($ch -eq '"') { [void]$sb.Append('\' * ($bs * 2 + 1)); [void]$sb.Append('"'); $bs = 0; continue }
    if ($bs) { [void]$sb.Append('\' * $bs); $bs = 0 }
    [void]$sb.Append($ch)
  }
  if ($bs) { [void]$sb.Append('\' * ($bs * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Get-Sha256Hex([byte[]]$Bytes) {
  $h = [System.Security.Cryptography.SHA256]::Create()
  try { return (-join ($h.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') })) } finally { $h.Dispose() }
}

function Get-FileSignature([string]$Path) {
  # "<mtime ticks>:<size>", or '' when the file is missing. The same idea as the gateway's re-stat.
  try {
    $fi = New-Object System.IO.FileInfo $Path
    if (-not $fi.Exists) { return '' }
    return ('{0}:{1}' -f $fi.LastWriteTimeUtc.Ticks, $fi.Length)
  } catch { return '' }
}

function Read-FileShared([string]$Path) {
  # The whole file, opened so a concurrent rename by commons-api cannot fail; $null when missing.
  for ($i = 0; $i -lt 5; $i++) {
    try {
      if (-not [System.IO.File]::Exists($Path)) { return $null }
      $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read,
        ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
      try {
        $ms = New-Object System.IO.MemoryStream
        $fs.CopyTo($ms)
        return , $ms.ToArray()
      } finally { $fs.Dispose() }
    } catch [System.IO.FileNotFoundException] {
      return $null
    } catch [System.IO.IOException] {
      Start-Sleep -Milliseconds (50 * ($i + 1))
    }
  }
  throw "cannot read $Path (busy)"
}

function ConvertFrom-CycleOutput([string]$Text) {
  # The verify/export ssh call prints the export's JSON line, then "SNAP <sha256|missing>".
  $res = [pscustomobject]@{ Export = $null; RemoteSnapshotSha = $null }
  foreach ($line in @(([string]$Text) -split "`r?`n")) {
    $l = $line.Trim()
    if ($l.StartsWith('{')) {
      try { $res.Export = ($l | ConvertFrom-Json) } catch { }
    } elseif ($l.StartsWith('SNAP ')) {
      $v = $l.Substring(5).Trim()
      if ($v -match '^[0-9a-f]{64}$' -or $v -eq 'missing') { $res.RemoteSnapshotSha = $v }
    }
  }
  return $res
}

function Get-Field($Obj, [string]$Name) {
  if ($null -eq $Obj) { return $null }
  $p = $Obj.PSObject.Properties[$Name]
  if ($p) { return $p.Value }
  return $null
}

function Test-ExportAcceptable($Export, $LastPulled) {
  # $null when the export may replace the Windows copy, else the reason it may not.
  if ($null -eq $Export) { return 'no export result' }
  if ((Get-Field $Export 'ok') -ne $true) {
    $e = [string](Get-Field $Export 'error')
    if (-not $e) { $e = 'export failed' }
    return "export failed: $e"
  }
  $instance = [string](Get-Field $Export 'instance')
  if ($instance -notmatch '^[A-Za-z0-9-]{8,64}$') { return 'export has no valid instance id' }
  if ([string](Get-Field $Export 'sha256') -notmatch '^[0-9a-f]{64}$') { return 'export has no sha256' }
  $bytes = Get-Field $Export 'bytes'
  if ($null -eq $bytes -or [long]$bytes -le 0 -or [long]$bytes -gt 536870912) { return 'export size out of range' }
  $maxId = Get-Field $Export 'maxId'
  if ($null -eq $maxId -or [long]$maxId -lt 0) { return 'export has no maxId' }
  if ($LastPulled -and [string](Get-Field $LastPulled 'instance') -eq $instance) {
    $prev = Get-Field $LastPulled 'maxId'
    if ($null -ne $prev -and [long]$maxId -lt [long]$prev) {
      return ('the VM database went back: run id {0} < {1} already pulled for the same instance (restored or reset?)' -f $maxId, $prev)
    }
  }
  return $null
}

function Test-SqliteHeader([byte[]]$Bytes) {
  if ($null -eq $Bytes -or $Bytes.Length -lt 100) { return $false }
  $magic = [System.Text.Encoding]::ASCII.GetString($Bytes, 0, 15)
  return ($magic -eq 'SQLite format 3' -and $Bytes[15] -eq 0)
}

function Set-FileAtomic([string]$Temp, [string]$Target, [int]$Tries = 10) {
  # Temp (same folder, so it inherits the folder's ACL) replaces Target in one step. ReplaceFile fails
  # while a reader holds Target open without delete sharing (SQLite on Windows): retry, then give up
  # for this round (the next minute tries again).
  for ($i = 1; $i -le $Tries; $i++) {
    try {
      if ([System.IO.File]::Exists($Target)) { [System.IO.File]::Replace($Temp, $Target, [NullString]::Value) }
      else { [System.IO.File]::Move($Temp, $Target) }
      return
    } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
      if ($i -eq $Tries) { throw }
      Start-Sleep -Milliseconds (100 * $i)
    }
  }
}

function Write-TextAtomic([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp = $Path + '.tmp'
  [System.IO.File]::WriteAllText($tmp, $Text, (New-Object System.Text.UTF8Encoding $false))
  Set-FileAtomic $tmp $Path
}

function Get-Backoff([int]$Failures) {
  # Seconds before the next attempt after N failures in a row: 5, 10, 20, 40, 60, 60, ...
  if ($Failures -le 0) { return 0 }
  return [int][Math]::Min(60, 5 * [Math]::Pow(2, $Failures - 1))
}

function Get-RemotePushCommand([string]$Dir) {
  # After scp put the bytes at <dir>/.public-tags.json.sync: rename over the live name (atomic), print the SHA-256.
  # (Not ssh stdin: .NET's redirected stdin can prepend a UTF-8 BOM, depending on the console's input encoding.)
  return ("set -e; d='{0}'; chmod 644 `"`$d/.public-tags.json.sync`"; mv -f `"`$d/.public-tags.json.sync`" `"`$d/public-tags.json`"; sha256sum `"`$d/public-tags.json`" | cut -d' ' -f1" -f $Dir)
}

function Get-RemoteCycleCommand([string]$Container, [string]$ExportPath, [string]$SnapshotDir) {
  # The export's container path is /export/<file name>; the bind directory on the VM is $ExportPath's folder.
  $leaf = ($ExportPath -split '/')[-1]
  return ("docker exec {0} node dist/export.js /export/{1}; f='{2}/public-tags.json'; if [ -f `"`$f`" ]; then echo `"SNAP `$(sha256sum < `"`$f`" | cut -d' ' -f1)`"; else echo 'SNAP missing'; fi" -f $Container, $leaf, $SnapshotDir)
}

if ($LibOnly) { return }

# ------------------------------------------------------------------ runtime

$WinDir = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
$SshExe = Join-Path $WinDir 'System32\OpenSSH\ssh.exe'
$ScpExe = Join-Path $WinDir 'System32\OpenSSH\scp.exe'
if (-not $KeyPath) { $KeyPath = Join-Path $env:USERPROFILE '.ssh\docker-host_ed25519' }
if (-not $KnownHosts) { $KnownHosts = Join-Path $env:USERPROFILE '.ssh\known_hosts_docker-host' }

function Invoke-Native {
  # Own windowless console, stdout/stderr captured, optional stdin bytes, hard timeout. Never throws for a non-zero exit.
  param([string]$File, [string[]]$ArgList = @(), [int]$TimeoutSec = 60, [byte[]]$InputBytes = $null)
  $res = [pscustomobject]@{ Code = -1; Out = ''; Err = ''; TimedOut = $false }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $File
  $psi.Arguments = (@($ArgList | ForEach-Object { ConvertTo-ArgString $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $p = [System.Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  try {
    if ($InputBytes) { $p.StandardInput.BaseStream.Write($InputBytes, 0, $InputBytes.Length); $p.StandardInput.BaseStream.Flush() }
  } catch { } finally { try { $p.StandardInput.Close() } catch { } }
  if (-not $p.WaitForExit($TimeoutSec * 1000)) {
    try { $p.Kill() } catch { }
    $res.TimedOut = $true
  } else {
    $p.WaitForExit()
    $res.Code = $p.ExitCode
  }
  if ($outTask.Wait(5000)) { $res.Out = $outTask.Result }
  if ($errTask.Wait(5000)) { $res.Err = $errTask.Result }
  $p.Dispose()
  return $res
}

function Get-SshOptions {
  return @('-i', $KeyPath, '-o', 'IdentitiesOnly=yes', '-o', "UserKnownHostsFile=$KnownHosts", '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR')
}

function Get-Why($R) {
  if ($R.TimedOut) { return 'timed out' }
  $t = @(([string]$R.Err + "`n" + [string]$R.Out) -split "`r?`n" | Where-Object { $_.Trim() }) | Select-Object -First 1
  if (-not $t) { $t = "exit $($R.Code)" }
  return ([string]$t).Trim()
}

function Write-Log([string]$Message) {
  try {
    $dir = Split-Path -Parent $LogFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 5MB) {
      Move-Item -LiteralPath $LogFile -Destination ($LogFile + '.1') -Force
    }
    $line = '{0} {1}' -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz'), $Message
    [System.IO.File]::AppendAllText($LogFile, $line + "`r`n", (New-Object System.Text.UTF8Encoding $false))
  } catch { }
}

$Stamp = { (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz') }
$statusDir = Split-Path -Parent $StatusFile
if ($statusDir -and -not (Test-Path -LiteralPath $statusDir)) { New-Item -ItemType Directory -Force -Path $statusDir | Out-Null }

# Status kept across restarts: the last pulled export (the regression guard needs it).
$prev = $null
try { if (Test-Path -LiteralPath $StatusFile) { $prev = [System.IO.File]::ReadAllText($StatusFile) | ConvertFrom-Json } } catch { $prev = $null }
$state = [ordered]@{
  version   = 1
  ok        = $false
  updatedAt = (& $Stamp)
  startedAt = (& $Stamp)
  pid       = $PID
  vm        = $VmHost
  container = $Container
  snapshot  = [ordered]@{ sha256 = $null; pushedAt = $null; pushMs = $null; pushOk = $null; verifiedAt = $null; remoteSha256 = $null; match = $null }
  db        = [ordered]@{ ok = $null; checkedAt = $null; pulledAt = $null; instance = $null; maxId = $null; runs = $null; sha256 = $null; bytes = $null; note = $null }
  lastError = $null
}
$lastPulled = $null
if ($prev) {
  $pdb = Get-Field $prev 'db'
  if ($pdb -and (Get-Field $pdb 'instance')) {
    $lastPulled = [pscustomobject]@{ instance = [string](Get-Field $pdb 'instance'); maxId = Get-Field $pdb 'maxId'; sha256 = [string](Get-Field $pdb 'sha256') }
    foreach ($k in 'pulledAt', 'instance', 'maxId', 'runs', 'sha256', 'bytes') { $state.db[$k] = Get-Field $pdb $k }
  }
}

function Save-Status {
  $snapOk = ($state.snapshot.pushOk -ne $false) -and ($state.snapshot.match -ne $false)
  $state.ok = [bool]($snapOk -and ($state.db.ok -eq $true) -and ($null -ne $state.snapshot.verifiedAt))
  $state.updatedAt = (& $Stamp)
  try { Write-TextAtomic $StatusFile ($state | ConvertTo-Json -Depth 5) } catch { Write-Log ('status write failed: ' + $_.Exception.Message) }
}

$script:LastErrorText = ''
$script:LastErrorLogged = [datetime]::MinValue
function Set-Error([string]$What, [string]$Message) {
  $state.lastError = [ordered]@{ at = (& $Stamp); what = $What; message = $Message }
  $text = "$What`: $Message"
  if ($text -ne $script:LastErrorText -or ((Get-Date) - $script:LastErrorLogged).TotalMinutes -ge 10) {
    Write-Log ('ERROR ' + $text)
    $script:LastErrorText = $text
    $script:LastErrorLogged = Get-Date
  }
}

function Invoke-Push([byte[]]$Bytes, [string]$Sha) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  # The exact bytes that were hashed go to a private temp file, then scp (binary-safe), then rename + hash in the VM.
  $tmp = Join-Path (Split-Path -Parent $StatusFile) 'push.tmp'
  [System.IO.File]::WriteAllBytes($tmp, $Bytes)
  $c = Invoke-Native -File $ScpExe -ArgList (@(Get-SshOptions) + @('-q', $tmp, "$VmUser@${VmHost}:$RemoteSnapshotDir/.public-tags.json.sync")) -TimeoutSec 30
  if ($c.Code -ne 0) { throw ('scp push: ' + (Get-Why $c)) }
  $r = Invoke-Native -File $SshExe -ArgList (@(Get-SshOptions) + @("$VmUser@$VmHost", (Get-RemotePushCommand $RemoteSnapshotDir))) -TimeoutSec 30
  $sw.Stop()
  if ($r.Code -ne 0) { throw ('ssh push: ' + (Get-Why $r)) }
  $remote = ([string]$r.Out).Trim()
  if ($remote -ne $Sha) { throw "remote sha256 $remote after the push, wanted $Sha" }
  $state.snapshot.sha256 = $Sha
  $state.snapshot.pushedAt = (& $Stamp)
  $state.snapshot.pushMs = [int]$sw.ElapsedMilliseconds
  $state.snapshot.pushOk = $true
  Write-Log ('pushed snapshot {0} ({1} bytes, {2} ms)' -f $Sha.Substring(0, 12), $Bytes.Length, $sw.ElapsedMilliseconds)
}

function Invoke-Cycle([string]$LocalSha) {
  # Export + verify in one ssh call, then pull the copy if it changed. Returns $true when the snapshot must be re-pushed.
  $repush = $false
  $state.db.checkedAt = (& $Stamp)
  $r = Invoke-Native -File $SshExe -ArgList (@(Get-SshOptions) + @("$VmUser@$VmHost", (Get-RemoteCycleCommand $Container $RemoteExport $RemoteSnapshotDir))) -TimeoutSec 60
  $parsed = ConvertFrom-CycleOutput $r.Out
  if (-not $parsed.RemoteSnapshotSha) { throw ('ssh verify/export: ' + (Get-Why $r)) }

  # verify
  $state.snapshot.verifiedAt = (& $Stamp)
  $state.snapshot.remoteSha256 = $parsed.RemoteSnapshotSha
  $state.snapshot.match = ($LocalSha -and $parsed.RemoteSnapshotSha -eq $LocalSha)
  if (-not $state.snapshot.match) {
    $repush = $true
    Set-Error 'verify' ('VM snapshot {0} differs from Windows {1}; pushing again' -f $parsed.RemoteSnapshotSha, $(if ($LocalSha) { $LocalSha } else { 'missing' }))
  }

  # public.db
  if ($null -eq $parsed.Export) { $state.db.ok = $false; $state.db.note = 'export: ' + (Get-Why $r); throw $state.db.note }
  $why = Test-ExportAcceptable $parsed.Export $lastPulled
  if ($why) { $state.db.ok = $false; $state.db.note = $why; throw $why }
  $ex = $parsed.Export
  $svc = Get-Service -Name $WindowsService -ErrorAction SilentlyContinue
  if ($svc -and [string]$svc.Status -ne 'Stopped') {
    $state.db.ok = $false
    $state.db.note = "Windows service $WindowsService is $($svc.Status): it owns $DbFile, so the VM copy is not swapped in"
    throw $state.db.note
  }
  $localSha = $null
  $localBytes = Read-FileShared $DbFile
  if ($localBytes) { $localSha = Get-Sha256Hex $localBytes }
  if ($localSha -ne [string]$ex.sha256) {
    $tmp = $DbFile + '.vm-sync'
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    $d = Invoke-Native -File $ScpExe -ArgList (@(Get-SshOptions) + @('-q', "$VmUser@${VmHost}:$RemoteExport", $tmp)) -TimeoutSec 120
    if ($d.Code -ne 0) { throw ('scp: ' + (Get-Why $d)) }
    $got = [System.IO.File]::ReadAllBytes($tmp)
    if ($got.Length -ne [long]$ex.bytes -or (Get-Sha256Hex $got) -ne [string]$ex.sha256 -or -not (Test-SqliteHeader $got)) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      throw 'downloaded copy does not match the export (size, sha256 or SQLite header)'
    }
    Set-FileAtomic $tmp $DbFile
    $state.db.pulledAt = (& $Stamp)
    Write-Log ('pulled public.db: instance {0}, max run id {1}, {2} runs, {3} bytes' -f $ex.instance, $ex.maxId, $ex.runs, $ex.bytes)
  }
  $script:lastPulled = [pscustomobject]@{ instance = [string]$ex.instance; maxId = $ex.maxId; sha256 = [string]$ex.sha256 }
  foreach ($k in 'instance', 'maxId', 'runs', 'sha256', 'bytes') { $state.db[$k] = $ex.$k }
  $state.db.ok = $true
  $state.db.note = $null
  return $repush
}

# One copy at a time (the task's every-minute trigger is only a watchdog).
$mutex = New-Object System.Threading.Mutex($false, 'Global\commons-public-vm-sync')
$owned = $false
try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { if ($Once) { Write-Host 'another vm-sync is running (stop the task first)'; exit 1 }; exit 0 }

Write-Log ("start pid $PID (vm $VmHost, container $Container, poll $PollMs ms, pull every $PullEverySec s)" + $(if ($Once) { ', once' } else { '' }))
$deadline = if ($RunForSec -gt 0) { (Get-Date).AddSeconds($RunForSec) } else { [datetime]::MaxValue }
$lastSig = $null
$pushedSha = $null
$forcePush = $true
$pushFailures = 0
$nextPushAt = [datetime]::MinValue
$nextCycleAt = [datetime]::MinValue
$cycleFailures = 0
$exitCode = 0

try {
  while ($true) {
    $now = Get-Date
    # --- snapshot: push on change
    $sig = Get-FileSignature $SnapshotFile
    if (($forcePush -or $sig -ne $lastSig) -and $now -ge $nextPushAt) {
      try {
        $bytes = Read-FileShared $SnapshotFile
        if ($null -eq $bytes) { throw "$SnapshotFile is missing (commons-api writes it on start and on every tag change)" }
        $sha = Get-Sha256Hex $bytes
        if ($forcePush -or $sha -ne $pushedSha) { Invoke-Push $bytes $sha; $pushedSha = $sha }
        $lastSig = $sig
        $forcePush = $false
        $pushFailures = 0
        $nextPushAt = [datetime]::MinValue
        Save-Status
      } catch {
        $pushFailures++
        $state.snapshot.pushOk = $false
        $nextPushAt = (Get-Date).AddSeconds((Get-Backoff $pushFailures))
        Set-Error 'push' $_.Exception.Message
        Save-Status
      }
    }

    # --- every minute: verify + export + pull
    if ((Get-Date) -ge $nextCycleAt) {
      try {
        $localSnap = $null
        $sb = Read-FileShared $SnapshotFile
        if ($sb) { $localSnap = Get-Sha256Hex $sb }
        if (Invoke-Cycle $localSnap) { $forcePush = $true }
        $cycleFailures = 0
        $nextCycleAt = (Get-Date).AddSeconds($PullEverySec)
      } catch {
        $cycleFailures++
        if ($state.db.ok -ne $false) { $state.db.ok = $false; $state.db.note = $_.Exception.Message }
        Set-Error 'cycle' $_.Exception.Message
        $nextCycleAt = (Get-Date).AddSeconds([Math]::Min($PullEverySec, [Math]::Max(5, (Get-Backoff $cycleFailures))))
      }
      Save-Status
      if ($Once) {
        if ($state.ok) { Write-Host 'vm-sync: ok' } else { Write-Host ('vm-sync: FAILED: ' + $(if ($state.lastError) { $state.lastError.what + ': ' + $state.lastError.message } else { 'see status.json' })) }
        $exitCode = $(if ($state.ok) { 0 } else { 1 })
        break
      }
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds $PollMs
  }
} finally {
  Write-Log "stop pid $PID"
  try { $mutex.ReleaseMutex() } catch { }
  $mutex.Dispose()
}
exit $exitCode
