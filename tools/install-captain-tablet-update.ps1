[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\\AnchorLAN\\app\\current",
  [string]$BackupRoot = "C:\\ProgramData\\AnchorLAN\\backups"
)
$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $sourceRoot "server\\captain"
$target = Join-Path $InstallRoot "server\\captain"
$files = @("app.js", "index.html", "styles.css")
if (!(Test-Path -LiteralPath $source -PathType Container)) {
  throw "Captain source folder not found: $source. Run this script from the extracted Anchor repository folder."
}
foreach ($name in $files) {
  if (!(Test-Path -LiteralPath (Join-Path $source $name) -PathType Leaf)) {
    throw "Required source file missing: $name"
  }
}
if (!(Test-Path -LiteralPath $target -PathType Container)) {
  throw "Live Captain folder not found: $target. No files were changed."
}
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "captain-tablet-ux-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($name in $files) {
  $live = Join-Path $target $name
  if (!(Test-Path -LiteralPath $live -PathType Leaf)) {
    throw "Live file missing: $live. No files were copied."
  }
  Copy-Item -LiteralPath $live -Destination (Join-Path $backup $name) -Force
}
try {
  foreach ($name in $files) {
    Copy-Item -LiteralPath (Join-Path $source $name) -Destination (Join-Path $target $name) -Force
  }
} catch {
  foreach ($name in $files) {
    $saved = Join-Path $backup $name
    if (Test-Path -LiteralPath $saved) {
      Copy-Item -LiteralPath $saved -Destination (Join-Path $target $name) -Force
    }
  }
  throw "Install failed; original Captain files restored from $backup. $($_.Exception.Message)"
}
Write-Host ""
Write-Host "Captain tablet update installed." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated only: server\\captain\\app.js, index.html, styles.css"
Write-Host "No database, server routes, KDS/BDS, cashier, billing, or printing files were changed."
Write-Host "On each tablet, close Captain and reopen it, then perform a hard refresh (Ctrl+Shift+R if using a browser)."
