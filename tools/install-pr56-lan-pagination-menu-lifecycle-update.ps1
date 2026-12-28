[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\AnchorLAN\app\current",
  [string]$BackupRoot = "C:\ProgramData\AnchorLAN\backups"
)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot

# Runtime files from PR #56 only. Test, documentation and CI files are not deployed.
$relativeFiles = @(
  "businessos\platform\data\adapters\lanDataAdapter.js",
  "businessos\platform\kitchen\kitchenMenuModel.js",
  "restaurantos\frontend\capabilities\bar\ui\BarWorkspaceView.js",
  "restaurantos\frontend\capabilities\kitchen\ui\KitchenMenuView.js",
  "server\src\database.mjs",
  "server\src\localApi.mjs",
  "server\src\migrations\020_lan_pagination_indexes.sql",
  "server\src\security\collectionPermissions.mjs",
  "server\src\services\billingService.mjs",
  "server\src\services\collectionRouter.mjs"
)

Write-Host "Anchor PR #56 - LAN pagination, billing integrity and menu lifecycle" -ForegroundColor Cyan
Write-Host "Package: $sourceRoot"
Write-Host "Install: $InstallRoot"

if (!(Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  throw "Install root not found: $InstallRoot. No files were changed."
}

# Validate the complete package before touching the installation.
foreach ($relative in $relativeFiles) {
  $src = Join-Path $sourceRoot $relative
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Package file missing: $src. No files were changed."
  }
}

# Existing runtime files must be present; migration 020 is a new file.
foreach ($relative in ($relativeFiles | Where-Object { $_ -notlike "*020_lan_pagination_indexes.sql" })) {
  $dst = Join-Path $InstallRoot $relative
  if (!(Test-Path -LiteralPath $dst -PathType Leaf)) {
    throw "Target file missing: $dst. No files were changed. Confirm this is the Anchor app source root."
  }
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "pr56-lan-pagination-menu-lifecycle-$stamp"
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
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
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
Write-Host "PR #56 runtime files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated $($relativeFiles.Count) runtime files."
Write-Host "Migration 020 is included and will be applied by the existing database migration runner on server startup."
Write-Host "No database was modified by this installer itself. No print-agent files or printer configuration were changed."
Write-Host "Now restart the Anchor LAN server process. Watch startup logs for migration 020, then verify anchor_schema_migrations."
Write-Host "After server startup, close/reopen and hard-refresh (Ctrl+Shift+R) each client."
Write-Host "Keep this PR unmerged until real-LAN acceptance testing passes."
