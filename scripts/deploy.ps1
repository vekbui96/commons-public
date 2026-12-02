<#
.SYNOPSIS
  Deploys the public NFC gateway to D:\services\commons-public as the NSSM service
  `commons-public` (node on the compiled dist\index.js, 127.0.0.1:8792), rolls the
  last deploy back, or removes the service. Needs an elevated shell. Only Ve asks
  for a deploy.

.DESCRIPTION
  Deploy: verify + build here, stop the service, swap dist\ (the old one is kept as
  dist.prev\), `npm ci --omit=dev` when the lockfile changed, (re)apply the service
  settings, start, and poll http://127.0.0.1:8792/health. If health does not come
  up, it rolls back by itself.

  Layout of D:\services\commons-public:
    dist\  dist.prev\  node_modules\  package.json  package-lock.json  DEPLOYED.txt
    data\public.db              this gateway's runs + audit (the service may write here)
    snapshot\public-tags.json   written by the private commons-api (LocalSystem); read only here
    logs\commons-public.*.log   NSSM stdout/stderr, rotated at 10 MB

  Low privilege: the service runs as the virtual account NT SERVICE\commons-public
  (no password exists or is ever asked for) with a *restricted* service SID, so its
  token is write-restricted: it can write only where that SID is granted (data\ and
  logs\), even though D:\ grants Authenticated Users Modify everywhere. It is denied
  read on D:\services\commons-api\data (the private database). See README, "Low privilege".

  This script never touches Tailscale. Funnel :10000 -> 127.0.0.1:8792 is a separate
  step by the main session (README, "Funnel").

.EXAMPLE
  npm run deploy                 # verify, build, deploy (installs the service the first time), health check
  npm run deploy -- -Rollback    # put dist.prev back and restart
  npm run deploy -- -Remove      # stop and remove the service (keeps data\, snapshot\, logs\)
  npm run deploy -- -SecureKey   # only make the Parameters key private (backup ACL first), restart, health check
  npm run deploy -- -RestoreKeyAcl D:\backups\commons-public\commons-public-params-acl-<time>.sddl   # undo that, restart

  The service's Parameters registry key (NSSM's settings, AppEnvironmentExtra included)
  inherits Read for BUILTIN\Users by default. Every path here that installs the service
  or rewrites its settings (deploy, -Rollback, -SecureKey) gives it a protected DACL:
  SYSTEM and Administrators Full, NT SERVICE\commons-public Read (NSSM runs as that
  account and reads its own Parameters key to start the app). The old ACL is backed up
  to -BackupDir the first time, and the script fails loudly if the key is still broadly
  readable or a non-admin token can open it. scripts/check-key-acl.ps1 is the unelevated
  after-check. That logic, the env editor (registry, never an nssm command line; no
  empty values; names only) and the health probe come from the shared ServiceOps module
  (vendor/ps-service-ops, loaded by scripts/service-acl.ps1).
#>
param(
  [switch]$Rollback,
  [switch]$Remove,
  [switch]$SecureKey,
  [string]$RestoreKeyAcl,
  [string]$BackupDir = 'D:\backups\commons-public',
  [switch]$SkipVerify,
  [switch]$AllowDirty,
  [string]$Target = 'D:\services\commons-public'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$service = 'commons-public'
$account = "NT SERVICE\$service"
$nssm = 'C:\ProgramData\chocolatey\lib\NSSM\tools\nssm.exe'
$node = 'C:\Program Files\nodejs\node.exe'
$privateData = 'D:\services\commons-api\data'
$port = 8792
$healthUrl = "http://127.0.0.1:$port/health"
$dataDir = Join-Path $Target 'data'
$snapshotDir = Join-Path $Target 'snapshot'
$logDir = Join-Path $Target 'logs'

. (Join-Path $PSScriptRoot 'service-acl.ps1')

function PrevName([string]$f) { $f -replace '\.(json|txt)$', '.prev.$1' }
function Say([string]$msg) { Write-Host "== $msg" -ForegroundColor Cyan }
function Fail([string]$msg) { Write-Host "FAILED: $msg" -ForegroundColor Red; exit 1 }
function Exec([string]$what, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$what (exit $LASTEXITCODE)" }
}

if (-not (Test-IsElevated)) { Fail 'run this from an elevated shell (NSSM, sc.exe and icacls need it)' }

function Wait-Healthy([int]$seconds = 40) {
  # ok: true and service: commons-public, 3 answers in a row from the same listener PID; the parsed body.
  $h = Wait-HttpHealthy -Url $healthUrl -Test { param($text) Test-HealthOkBody $text 'commons-public' } -TimeoutSec $seconds -IntervalSec 1 -StableChecks 3 -Port $port
  if ($h) { return (ConvertFrom-HealthBody $h.Body) }
  return $null
}

function Stop-Gateway {
  if (Get-Service $service -ErrorAction SilentlyContinue) {
    & $nssm stop $service | Out-Null
    (Get-Service $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
  }
}

function Sync-Dependencies {
  $lock = Join-Path $Target 'package-lock.json'
  $stamp = Join-Path $Target 'node_modules\.deployed-lock'
  $same = (Test-Path $stamp) -and ((Get-FileHash $lock).Hash -eq (Get-Content -Raw $stamp).Trim())
  if ($same) { return }
  Say 'npm ci --omit=dev (lockfile changed)'
  Push-Location $Target
  try { Exec 'npm ci' { npm.cmd ci --omit=dev --no-audit --no-fund --ignore-scripts } } finally { Pop-Location }
  Set-Content -Path $stamp -Value (Get-FileHash $lock).Hash -Encoding ascii
}

function Set-Permissions {
  # The service SID exists once the service does. Grants are explicit (not inherited from D:\).
  Exec 'icacls target' { icacls $Target /grant "${account}:(OI)(CI)RX" /T /C /Q | Out-Null }
  Exec 'icacls data' { icacls $dataDir /grant "${account}:(OI)(CI)M" /T /C /Q | Out-Null }
  Exec 'icacls logs' { icacls $logDir /grant "${account}:(OI)(CI)M" /T /C /Q | Out-Null }
  # snapshot\ gets no write grant: the gateway only reads what commons-api writes there.
  if (Test-Path $privateData) {
    Exec 'icacls deny private data' { icacls $privateData /deny "${account}:(OI)(CI)R" /C /Q | Out-Null }
  }
  Say "permissions: $account RX on $Target, M on data\ and logs\, denied read on $privateData"
}

function Install-Service {
  $entry = Join-Path $Target 'dist\index.js'
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) {
    Say "installing NSSM service $service"
    Exec 'nssm install' { & $nssm install $service $node }
  }
  # Idempotent: (re)apply every setting on each deploy so the service matches this script.
  $settings = @(
    @('AppParameters', "--enable-source-maps --max-semi-space-size=1 --max-old-space-size=48 --v8-pool-size=1 `"$entry`""),
    @('AppDirectory', $Target),
    @('DisplayName', 'commons-public (NFC public gateway, Funnel :10000)'),
    @('Description', 'Public NFC gateway: node dist\index.js on 127.0.0.1:8792; Funnel :10000. No secrets.'),
    @('Start', 'SERVICE_AUTO_START'),
    @('AppExit', 'Default', 'Restart'),
    @('AppRestartDelay', '5000'),
    @('AppThrottle', '10000'),
    @('AppStdout', (Join-Path $logDir 'commons-public.out.log')),
    @('AppStderr', (Join-Path $logDir 'commons-public.err.log')),
    @('AppRotateFiles', '1'),
    @('AppRotateOnline', '1'),
    @('AppRotateBytes', '10485760')
  )
  foreach ($s in $settings) { Exec "nssm set $($s[0])" { & $nssm set $service @s | Out-Null } }
  $envVars = @(
    'NODE_ENV=production', "GATEWAY_PORT=$port", 'GATEWAY_HOST=127.0.0.1',
    "GATEWAY_SNAPSHOT_PATH=$(Join-Path $snapshotDir 'public-tags.json')",
    "GATEWAY_DB_PATH=$(Join-Path $dataDir 'public.db')"
  )
  # No secrets here, ever: the gateway holds none. The whole set is managed by this script.
  # Registry, not nssm set (prints names only).
  try { Set-NssmServiceEnv -Service $service -List $envVars }
  catch { Fail "AppEnvironmentExtra: $($_.Exception.Message)" }
  # Virtual account (no password) + restricted SID: a write-restricted token.
  Exec 'sc.exe config obj' { sc.exe config $service obj= $account | Out-Null }
  Exec 'sc.exe sidtype' { sc.exe sidtype $service restricted | Out-Null }
  Set-Permissions
  Protect-Key | Out-Null
}

function Protect-Key {
  # Idempotent: SYSTEM + Administrators Full, the service account Read (NSSM reads its own
  # Parameters key as NT SERVICE\commons-public). The service SID exists once the service does.
  # Backup, restrict, re-read, non-admin probe; restores the old ACL itself if the probe fails.
  try { $b = Protect-ServiceParamsKey -Service $service -Readers @(Resolve-AccountSid $account) -BackupDir $BackupDir }
  catch { Fail "Parameters key: $($_.Exception.Message)" }
  if ($b) { Say "Parameters key made private; old ACL saved to $b (undo: -RestoreKeyAcl `"$b`")" }
  else { Say "Parameters key is private (SYSTEM, Administrators, $account read)" }
  return $b
}

function Restart-Gateway([string]$label) {
  Say "starting $service ($label)"
  Exec 'nssm start' { & $nssm start $service | Out-Null }
  $h = Wait-Healthy
  if ($h) { Say "healthy: snapshot $($h.snapshot)" }
  return $h
}

function Invoke-Rollback {
  $prev = Join-Path $Target 'dist.prev'
  if (-not (Test-Path $prev)) { Fail 'no dist.prev to roll back to' }
  Stop-Gateway
  $cur = Join-Path $Target 'dist'
  $bad = Join-Path $Target 'dist.bad'
  if (Test-Path $bad) { Remove-Item -Recurse -Force $bad }
  if (Test-Path $cur) { Rename-Item $cur 'dist.bad' }
  Rename-Item $prev 'dist'
  foreach ($f in 'package.json', 'package-lock.json', 'DEPLOYED.txt') {
    $p = Join-Path $Target (PrevName $f)
    if (Test-Path $p) { Copy-Item $p (Join-Path $Target $f) -Force }
  }
  Sync-Dependencies
  Protect-Key | Out-Null
  if (-not (Restart-Gateway 'rollback')) { Fail "rolled back, but $healthUrl is still not healthy; see $logDir\commons-public.err.log" }
  Say 'rolled back (the failed build is in dist.bad)'
}

function Invoke-Remove {
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Say "service $service is not installed"; return }
  Stop-Gateway
  Exec 'nssm remove' { & $nssm remove $service confirm | Out-Null }
  Say "removed service $service (kept $dataDir, $snapshotDir, $logDir). Remove Funnel :10000 separately (README)."
}

function Invoke-SecureKey {
  if (-not (Get-Service $service -ErrorAction SilentlyContinue)) { Fail "service $service is not installed; deploy first" }
  $b = Protect-Key
  $rollback = $null
  if ($b) { $rollback = { Write-Host 'restoring the old key ACL' -ForegroundColor Yellow; Restore-ServiceParamsKey $service $b } }
  # A healthy restart proves the service account can still read its Parameters key.
  $r = Invoke-RestartVerifyRollback -Label 'private Parameters key' -Restart { Stop-Gateway; Say "starting $service (private Parameters key)"; & $nssm start $service | Out-Null } -Verify { $h = Wait-Healthy; if ($h) { Say "healthy: snapshot $($h.snapshot)" }; [bool]$h } -Rollback $rollback
  if ($r.Ok) { return }
  Fail "$healthUrl is not healthy after the restart$(if ($r.RolledBack) { "; old ACL restored from $b" }); see $logDir\commons-public.err.log"
}

function Invoke-RestoreKeyAcl([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { Fail "no such backup: $file" }
  Restore-ServiceParamsKey $service $file
  Write-Host "WARNING: the Parameters key has the ACL from $file again; if that is the old inherited one, any local account can read it" -ForegroundColor Yellow
  Stop-Gateway
  if (-not (Restart-Gateway 'key ACL restored')) { Fail "$healthUrl is not healthy after the restart; see $logDir\commons-public.err.log" }
}

if ($Rollback) { Invoke-Rollback; exit 0 }
if ($Remove) { Invoke-Remove; exit 0 }
if ($SecureKey) { Invoke-SecureKey; exit 0 }
if ($RestoreKeyAcl) { Invoke-RestoreKeyAcl $RestoreKeyAcl; exit 0 }

# ---------------------------------------------------------------- build
Set-Location $repo
$dirty = git status --porcelain
if ($dirty -and -not $AllowDirty) { Fail 'working tree has uncommitted changes (commit first, or pass -AllowDirty)' }
$commit = (git rev-parse --short HEAD).Trim()
if (-not (Test-Path (Join-Path $repo 'node_modules'))) { Exec 'npm install' { npm.cmd install --no-audit --no-fund } }
if (-not $SkipVerify) { Say 'npm run verify'; Exec 'verify' { npm.cmd run verify } }
Say 'npm run build'
Exec 'build' { npm.cmd run build }

# ---------------------------------------------------------------- stage
New-Item -ItemType Directory -Force -Path $Target, $dataDir, $snapshotDir, $logDir | Out-Null
$new = Join-Path $Target 'dist.new'
if (Test-Path $new) { Remove-Item -Recurse -Force $new }
Copy-Item -Recurse (Join-Path $repo 'dist') $new

# ---------------------------------------------------------------- swap
Stop-Gateway
$cur = Join-Path $Target 'dist'
$prev = Join-Path $Target 'dist.prev'
$hadPrevious = Test-Path $cur
if ($hadPrevious) {
  if (Test-Path $prev) { Remove-Item -Recurse -Force $prev }
  Rename-Item $cur 'dist.prev'
  foreach ($f in 'package.json', 'package-lock.json', 'DEPLOYED.txt') {
    $p = Join-Path $Target $f
    if (Test-Path $p) { Copy-Item $p (Join-Path $Target (PrevName $f)) -Force }
  }
}
Rename-Item $new 'dist'
Copy-Item (Join-Path $repo 'package.json'), (Join-Path $repo 'package-lock.json') $Target -Force
Sync-Dependencies
Set-Content -Path (Join-Path $Target 'DEPLOYED.txt') -Encoding ascii -Value "$commit $(Get-Date -Format o)"
Install-Service

if (-not (Restart-Gateway "deploy $commit")) {
  if ($hadPrevious) {
    Write-Host "health did not come up; rolling back" -ForegroundColor Yellow
    Invoke-Rollback
    Fail "deploy of $commit rolled back"
  }
  Fail "first deploy of $commit is not healthy; see $logDir\commons-public.err.log (if the restricted SID is the cause: sc.exe sidtype $service unrestricted)"
}
Get-Service $service | Format-Table Name, Status, StartType
Say "deployed $commit to $Target"
