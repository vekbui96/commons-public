<#
.SYNOPSIS
  Loads the shared ServiceOps module (vendor/ps-service-ops, from vekbui96/homelab
  packages/ps-service-ops) for the scripts that dot-source this file: deploy.ps1, check-key-acl.ps1 and test/service-acl.test.ts.

.DESCRIPTION
  The logic that used to live here (private NSSM Parameters key, SDDL checks, non-admin
  probe, byte[]-safe health bodies, NSSM env lists) is in the vendored module now, with the
  same function names. Never edit vendor/ps-service-ops: change it in homelab, release, and
  run scripts/sync-ps-service-ops.ps1 -Pin <version>. Keep this file Windows PowerShell 5.1
  compatible.
#>
Import-Module (Join-Path (Split-Path -Parent $PSScriptRoot) 'vendor/ps-service-ops/ServiceOps.psd1') -Force -Global
