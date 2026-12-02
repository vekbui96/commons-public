<#
.SYNOPSIS
  Vendors the homelab ServiceOps PowerShell module (ps-service-ops) into this repo. Copy this
  file to scripts/sync-ps-service-ops.ps1; source of truth: vekbui96/homelab
  packages/ps-service-ops/consumer/sync-ps-service-ops.ps1.

.DESCRIPTION
  The pin lives in scripts/ps-service-ops.pin.json:  { "version": "0.1.0", "tree": "<sha256>" }
  The copy lives in vendor/ps-service-ops/: the module's src files plus KIT.json
  { name, version, tree, commit, files }.

    sync-ps-service-ops.ps1               copy the pinned version from a homelab checkout
                                          (-HomelabDir, else $env:HOMELAB_DIR, else
                                          D:\projects\homelab, else ../homelab). The checkout must
                                          be at that version and the version must be released
                                          (releases.json); the tree hash is pinned on first sync.
    sync-ps-service-ops.ps1 -Pin X.Y.Z    move the pin to another released version, then copy it
    sync-ps-service-ops.ps1 -Check        CI: vendor/ps-service-ops must match KIT.json and the pin
                                          exactly. Needs no homelab checkout and no secrets.

  The tree hash: sha256 over "<sha256 of file>  <path>\n" for every module file, sorted by path
  (ordinal), with CRLF read as LF, so Windows and Linux checkouts hash the same. Same function
  as homelab's node-kit.

  Never edit vendor/ps-service-ops by hand: change the module in homelab, release, sync.
  Windows PowerShell 5.1 and pwsh 7 both run this.
#>
param(
  [switch]$Check,
  [string]$Pin,
  [string]$HomelabDir
)

$ErrorActionPreference = 'Stop'

function Get-OpsTextHash([string]$Text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return (($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)) | ForEach-Object { $_.ToString('x2') }) -join '') }
  finally { $sha.Dispose() }
}

function Get-OpsFileText([string]$Path) {
  return ([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) -replace "`r`n", "`n")
}

function Get-OpsFileHash([string]$Path) { return (Get-OpsTextHash (Get-OpsFileText $Path)) }

function Get-OpsKitFiles([string]$Dir) {
  # Every file under $Dir except KIT.json, as forward-slash relative paths, ordinal-sorted.
  $root = (Resolve-Path -LiteralPath $Dir).ProviderPath.TrimEnd('\', '/')
  $list = @(Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.Name -ne 'KIT.json' } | ForEach-Object {
      $_.FullName.Substring($root.Length + 1).Replace('\', '/')
    })
  $arr = [string[]]$list
  [Array]::Sort($arr, [StringComparer]::Ordinal)
  return , $arr
}

function Get-OpsTreeHash([string]$Dir, [string[]]$Files) {
  $sb = New-Object Text.StringBuilder
  foreach ($f in $Files) { [void]$sb.Append("$(Get-OpsFileHash (Join-Path $Dir $f))  $f`n") }
  return (Get-OpsTextHash $sb.ToString())
}

function Test-OpsVendor([string]$VendorDir, $PinData) {
  # Problems with $VendorDir against the pin; empty when it matches.
  if (-not $PinData -or -not $PinData.version -or -not $PinData.tree) { return , @('no pin: scripts/ps-service-ops.pin.json needs { "version", "tree" }') }
  $kitFile = Join-Path $VendorDir 'KIT.json'
  try { $kit = Get-Content -Raw -LiteralPath $kitFile | ConvertFrom-Json } catch { return , @("$kitFile is missing or not JSON (run the sync)") }
  $problems = @()
  if ($kit.version -ne $PinData.version) { $problems += "KIT.json is $($kit.version), the pin is $($PinData.version)" }
  if ($kit.tree -ne $PinData.tree) { $problems += 'KIT.json tree hash differs from the pin' }
  $files = Get-OpsKitFiles $VendorDir
  $listed = @(); if ($kit.files) { $listed = @($kit.files.PSObject.Properties | ForEach-Object { $_.Name }) }
  foreach ($f in $files) { if ($listed -notcontains $f) { $problems += "extra file: $f" } }
  foreach ($f in $listed) { if ($files -notcontains $f) { $problems += "missing file: $f" } }
  foreach ($f in $files) {
    if (($listed -contains $f) -and $kit.files.$f -ne (Get-OpsFileHash (Join-Path $VendorDir $f))) { $problems += "edited: $f" }
  }
  if ($problems.Count -eq 0 -and (Get-OpsTreeHash $VendorDir $files) -ne $PinData.tree) { $problems += 'tree hash of the vendored files differs from the pin' }
  return , $problems
}

function ConvertTo-OpsJson($Map, [string]$Indent = '') {
  # A map of strings (or nested maps) as Prettier-style JSON: 2-space indent, LF. ConvertTo-Json's
  # layout differs between Windows PowerShell 5.1 and pwsh and fails consumers' format checks.
  $inner = $Indent + '  '
  $parts = foreach ($k in $Map.Keys) {
    $v = $Map[$k]
    $val = if ($v -is [System.Collections.IDictionary]) { ConvertTo-OpsJson $v $inner } else { '"' + ([string]$v).Replace('\', '\\').Replace('"', '\"') + '"' }
    "$inner`"$k`": $val"
  }
  return "{`n" + (@($parts) -join ",`n") + "`n$Indent}"
}

function Find-OpsHomelab([string]$RepoRoot, [string]$Given) {
  foreach ($d in @($Given, $env:HOMELAB_DIR, 'D:\projects\homelab', (Join-Path (Split-Path -Parent $RepoRoot) 'homelab'))) {
    if ($d -and (Test-Path -LiteralPath (Join-Path $d 'packages/ps-service-ops/releases.json'))) { return $d }
  }
  return $null
}

function Invoke-OpsSync {
  $repoRoot = Split-Path -Parent $PSScriptRoot
  $pinFile = Join-Path $PSScriptRoot 'ps-service-ops.pin.json'
  $vendorDir = Join-Path $repoRoot 'vendor/ps-service-ops'
  $pinData = $null
  if (Test-Path -LiteralPath $pinFile) { $pinData = Get-Content -Raw -LiteralPath $pinFile | ConvertFrom-Json }

  if ($Check) {
    $problems = Test-OpsVendor $vendorDir $pinData
    if ($problems.Count) {
      Write-Host "ps-service-ops: vendor/ps-service-ops drifted from the pin:`n  $($problems -join "`n  ")"
      Write-Host 'Fix: scripts/sync-ps-service-ops.ps1 (never edit vendor/ps-service-ops by hand).'
      return 1
    }
    Write-Host "ps-service-ops: vendor/ps-service-ops matches $($pinData.version) ($($pinData.tree.Substring(0, 12)))"
    return 0
  }

  $home_ = Find-OpsHomelab $repoRoot $HomelabDir
  if (-not $home_) { Write-Host 'ps-service-ops: no homelab checkout found (-HomelabDir or HOMELAB_DIR)'; return 1 }
  $pkgDir = Join-Path $home_ 'packages/ps-service-ops'
  $srcDir = Join-Path $pkgDir 'src'
  $want = if ($Pin) { $Pin } elseif ($pinData) { $pinData.version } else { $null }
  if (-not $want) { Write-Host 'ps-service-ops: no pin; run with -Pin <version>'; return 1 }
  $have = [string](Import-PowerShellDataFile (Join-Path $srcDir 'ServiceOps.psd1')).ModuleVersion
  if ($have -ne $want) { Write-Host "ps-service-ops: the homelab checkout is at $have, the pin is $want (check out that version)"; return 1 }
  $releases = Get-Content -Raw -LiteralPath (Join-Path $pkgDir 'releases.json') | ConvertFrom-Json
  $files = Get-OpsKitFiles $srcDir
  $tree = Get-OpsTreeHash $srcDir $files
  if ($releases.$want -ne $tree) { Write-Host "ps-service-ops: $want in the checkout is not the released $want (unreleased changes?)"; return 1 }
  if (-not $Pin -and $pinData -and $pinData.tree -and $pinData.tree -ne $tree) { Write-Host "ps-service-ops: released $want has a different tree hash than the pin; refusing"; return 1 }
  $commit = 'unknown'
  try { $c = & git -C $home_ rev-parse HEAD 2>$null; if ($LASTEXITCODE -eq 0 -and $c) { $commit = "$c".Trim() } } catch { }

  if (Test-Path -LiteralPath $vendorDir) { Remove-Item -Recurse -Force -LiteralPath $vendorDir }
  $utf8 = New-Object Text.UTF8Encoding($false)
  $hashes = [ordered]@{}
  foreach ($f in $files) {
    $dest = Join-Path $vendorDir $f
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
    $text = Get-OpsFileText (Join-Path $srcDir $f)
    [IO.File]::WriteAllText($dest, $text, $utf8)
    $hashes[$f] = Get-OpsTextHash $text
  }
  $kit = [ordered]@{
    name    = 'ps-service-ops'
    version = $want
    tree    = $tree
    commit  = $commit
    note    = 'Vendored by scripts/sync-ps-service-ops.ps1 from vekbui96/homelab. Do not edit; CI checks it.'
    files   = $hashes
  }
  [IO.File]::WriteAllText((Join-Path $vendorDir 'KIT.json'), (ConvertTo-OpsJson $kit) + "`n", $utf8)
  if (-not $pinData -or $pinData.version -ne $want -or $pinData.tree -ne $tree) {
    $pinJson = ConvertTo-OpsJson ([ordered]@{ version = $want; tree = $tree })
    [IO.File]::WriteAllText($pinFile, $pinJson + "`n", $utf8)
  }
  Write-Host "ps-service-ops: vendored $want ($($tree.Substring(0, 12)), homelab $($commit.Substring(0, [Math]::Min(7, $commit.Length))))"
  return 0
}

# Dot-sourced (tests, homelab's release script): define the functions only.
if ($MyInvocation.InvocationName -eq '.') { return }
exit (Invoke-OpsSync)
