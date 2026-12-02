<#
.SYNOPSIS
  After-check for the commons-public service's private Parameters key. No elevation needed.

.DESCRIPTION
  Passes only when all of these hold:
    - a non-admin token (this user with Administrators disabled, as any unelevated
      process) gets ACCESS_DENIED opening HKLM\...\Services\commons-public\Parameters;
    - the service is Running;
      (so NT SERVICE\commons-public, which NSSM runs as, can still read its own
      Parameters key: NSSM cannot start the app without it);
    - GET /health answers 200 with ok: true and service: commons-public.
  When run elevated it also checks the DACL itself (only SYSTEM, Administrators and NT SERVICE\commons-public; the service account must be able to may
  read). Never reads or prints a value. Exit 0 = pass, 1 = fail.

  The checks are Invoke-KeyAclCheck in the shared ServiceOps module (vendor/ps-service-ops).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File D:\projects\commons-public\scripts\check-key-acl.ps1
#>
param(
  [string]$Service = 'commons-public',
  [string]$HealthUrl = 'http://127.0.0.1:8792/health'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-acl.ps1')
$ok = Invoke-KeyAclCheck -Service $Service -HealthUrl $HealthUrl -ReaderAccounts @("NT SERVICE\$Service") -HealthTest { param($text) Test-HealthOkBody $text $Service }
if ($ok) { exit 0 }
exit 1
