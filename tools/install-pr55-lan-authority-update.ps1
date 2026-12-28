[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\AnchorLAN\app\current",
  [string]$BackupRoot = "C:\ProgramData\AnchorLAN\backups"
)
$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$relativeFiles = @(
  "businessos\platform\connectivity\connectivityComponent.js",
  "businessos\platform\connectivity\connectivityManager.js",
  "businessos\platform\ordering\orderModel.js",
  "businessos\platform\ordering\productionRoutingEngine.js"
)
Write-Host "Anchor PR #55 LAN authority update" -ForegroundColor Cyan
Write-Host "Source: $sourceRoot"
Write-Host "Target: $InstallRoot"
if (!(Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  throw "Install root not found: $InstallRoot. No files were changed."
}
foreach ($relative in $relativeFiles) {
  $src = Join-Path $sourceRoot $relative
  $dst = Join-Path $InstallRoot $relative
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) { throw "Package file missing: $src. No files were changed." }
  if (!(Test-Path -LiteralPath $dst -PathType Leaf)) { throw "Target file missing: $dst. No files were changed. Confirm this is the Anchor app source root." }
}
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "pr55-lan-authority-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($relative in $relativeFiles) {
  $saved = Join-Path $backup $relative
  New-Item -ItemType Directory -Path (Split-Path -Parent $saved) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $InstallRoot $relative) -Destination $saved -Force
}
try {
  foreach ($relative in $relativeFiles) {
    $dst = Join-Path $InstallRoot $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $sourceRoot $relative) -Destination $dst -Force
    $srcHash = (Get-FileHash -LiteralPath (Join-Path $sourceRoot $relative) -Algorithm SHA256).Hash
    $dstHash = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
    if ($srcHash -ne $dstHash) { throw "SHA256 verification failed after copying $relative" }
  }
} catch {
  foreach ($relative in $relativeFiles) {
    $saved = Join-Path $backup $relative
    if (Test-Path -LiteralPath $saved -PathType Leaf) {
      $dst = Join-Path $InstallRoot $relative
      Copy-Item -LiteralPath $saved -Destination $dst -Force
    }
  }
  throw "Update failed; original files restored from $backup. $($_.Exception.Message)"
}
Write-Host ""
Write-Host "PR #55 files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated exactly $($relativeFiles.Count) shared application files."
Write-Host "No database migrations, server code, printing code, or configuration files were changed."
Write-Host "On each client device, close/reopen the Anchor app and hard-refresh (Ctrl+Shift+R)."
Write-Host "Keep this update unmerged until the real-LAN acceptance tests pass."
