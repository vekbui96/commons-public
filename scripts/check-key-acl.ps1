<#
.SYNOPSIS
  After-check for the service's private Parameters key. No elevation needed.

.DESCRIPTION
  Passes only when all of these hold:
    - a non-admin token (this user with Administrators disabled, as any unelevated
      process) gets ACCESS_DENIED opening HKLM\...\Services\commons-public\Parameters;
    - the service is Running (so NT SERVICE\commons-public, which NSSM runs as, can
      still read its own Parameters key: NSSM cannot start the app without it);
    - GET /health answers 200 with ok: true and service: commons-public.
  When run elevated it also checks the DACL itself (only SYSTEM, Administrators and
  NT SERVICE\commons-public may read, and the service account must). Never reads or
  prints a value. Exit 0 = pass, 1 = fail.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-public\scripts\check-key-acl.ps1
#>
param(
  [string]$Service = 'commons-public',
  [string]$HealthUrl = 'http://127.0.0.1:8792/health'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-acl.ps1')
$failed = $false
function Check([string]$name, [bool]$ok, [string]$detail) {
  $tag = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Host ("{0}  {1}: {2}" -f $tag, $name, $detail) -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
  if (-not $ok) { $script:failed = $true }
}

$path = Get-ServiceParamsPath $Service
$rc = Test-NonAdminRegistryOpen $path
$what = switch ($rc) { 0 { 'READABLE by a non-admin token' } 5 { 'access denied' } 2 { 'key missing' } default { "error $rc" } }
Check 'non-admin read of Parameters' ($rc -eq 5) $what

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) {
  try {
    $readers = @(Resolve-AccountSid "NT SERVICE\$Service")
    $problems = Get-KeyAclProblems -Sddl (Get-KeySddl $path) -Readers $readers
    Check 'DACL' ($problems.Count -eq 0) $(if ($problems.Count) { $problems -join '; ' } else { "only SYSTEM, Administrators and NT SERVICE\$Service can read" })
  } catch { Check 'DACL' $false $_.Exception.Message }
}

$svc = Get-Service $Service -ErrorAction SilentlyContinue
Check 'service' ($svc -and $svc.Status -eq 'Running') $(if ($svc) { [string]$svc.Status } else { 'not installed' })

try {
  $r = Invoke-WebRequest -UseBasicParsing -Uri $HealthUrl -TimeoutSec 5
  $body = $r.Content | ConvertFrom-Json
  $ok = $r.StatusCode -eq 200 -and $body.ok -eq $true -and $body.service -eq $Service
  Check 'health' $ok "$HealthUrl -> $($r.StatusCode) (snapshot: $($body.snapshot))"
} catch { Check 'health' $false "$HealthUrl -> $($_.Exception.Message)" }

if ($failed) { exit 1 }
exit 0
