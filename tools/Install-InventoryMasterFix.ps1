[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\AnchorLAN\app\current",
  [string]$BackupRoot = "C:\ProgramData\AnchorLAN\backups"
)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$relativeFiles = @(
  "restaurantos\frontend\capabilities\inventory\ui\InventoryWorkspaceView.js",
  "server\src\database.mjs",
  "server\src\migrations\022_standardize_kingfisher_can_uom.sql"
)

Write-Host "Anchor - Inventory Master Item + UOM Fix" -ForegroundColor Cyan
Write-Host "Package: $sourceRoot"
Write-Host "Install: $InstallRoot"

if (!(Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  throw "Install root not found: $InstallRoot. No files were changed."
}
$manifest = Join-Path $sourceRoot "SHA256SUMS.txt"
if (!(Test-Path -LiteralPath $manifest -PathType Leaf)) {
  throw "SHA256SUMS.txt is missing. No files were changed."
}

$expected = @{}
foreach ($line in Get-Content -LiteralPath $manifest) {
  if ($line -match '^([A-Fa-f0-9]{64})\s+\*?(.+)$') {
    $key = $matches[2].Trim().Replace("/", "\\")
    $expected[$key] = $matches[1].ToUpperInvariant()
  }
}
foreach ($relative in $relativeFiles) {
  $src = Join-Path $sourceRoot $relative
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Package file missing: $src. No files were changed."
  }
  if (!$expected.ContainsKey($relative)) {
    throw "Checksum entry missing for $relative. No files were changed."
  }
  $actual = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
  if ($actual -ne $expected[$relative]) {
    throw "Package checksum mismatch for $relative. No files were changed."
  }
}

# All existing runtime targets must be present; migration 022 is new.
foreach ($relative in ($relativeFiles | Where-Object { $_ -notlike "*022_standardize_kingfisher_can_uom.sql" })) {
  $dst = Join-Path $InstallRoot $relative
  if (!(Test-Path -LiteralPath $dst -PathType Leaf)) {
    throw "Target file missing: $dst. No files were changed. Confirm this is the Anchor LAN app root."
  }
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "inventory-master-fix-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
$existingFiles = @()

foreach ($relative in $relativeFiles) {
  $dst = Join-Path $InstallRoot $relative
  if (Test-Path -LiteralPath $dst -PathType Leaf) {
    $saved = Join-Path $backup $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $saved) -Force | Out-Null
    Copy-Item -LiteralPath $dst -Destination $saved -Force
    $existingFiles += $relative
  }
}

try {
  foreach ($relative in $relativeFiles) {
    $src = Join-Path $sourceRoot $relative
    $dst = Join-Path $InstallRoot $relative
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $srcHash = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
    $dstHash = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
    if ($srcHash -ne $dstHash) {
      throw "SHA256 verification failed after copying $relative"
    }
  }
}
catch {
  foreach ($relative in $relativeFiles) {
    $dst = Join-Path $InstallRoot $relative
    if ($existingFiles -contains $relative) {
      $saved = Join-Path $backup $relative
      if (Test-Path -LiteralPath $saved -PathType Leaf) {
        Copy-Item -LiteralPath $saved -Destination $dst -Force
      }
    }
    elseif (Test-Path -LiteralPath $dst -PathType Leaf) {
      Remove-Item -LiteralPath $dst -Force
    }
  }
  throw "Update failed; original files restored from $backup. $($_.Exception.Message)"
}

Write-Host ""
Write-Host "Inventory runtime files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated $($relativeFiles.Count) files."
Write-Host "Migration 022 is registered and will be applied by the existing local database migration runner on server startup."
Write-Host "No production Supabase changes are included."
Write-Host "Restart the Anchor LAN server using your normal service/process procedure, then hard-refresh clients (Ctrl+Shift+R)."
Write-Host "Keep the backup until Add Master Item, Create Variant, and the affected Kingfisher CAN stock records are verified."
