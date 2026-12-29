[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\AnchorLAN\app\current",
  [string]$BackupRoot = "C:\ProgramData\AnchorLAN\backups"
)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$relativeFiles = @(
  "server\src\localApi.mjs",
  "server\src\services\printService.mjs",
  "restaurantos\frontend\capabilities\billing\ui\TaxInvoicePrintModal.js",
  "restaurantos\frontend\capabilities\billing\ui\CashierWorkspaceView.js",
  "restaurantos\frontend\shared\printing\standardPrint.js"
)

Write-Host "Anchor - Cashier Silent Document Printing Update" -ForegroundColor Cyan
Write-Host "Package: $sourceRoot"
Write-Host "Install: $InstallRoot"

if (!(Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  throw "Install root not found: $InstallRoot. No files were changed."
}

# Validate the complete package and all existing targets before changing anything.
foreach ($relative in $relativeFiles) {
  $src = Join-Path $sourceRoot $relative
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Package file missing: $src. No files were changed."
  }
  $dst = Join-Path $InstallRoot $relative
  if (!(Test-Path -LiteralPath $dst -PathType Leaf)) {
    throw "Target file missing: $dst. No files were changed. Confirm this is the Anchor app source/runtime root."
  }
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "cashier-silent-printing-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null

foreach ($relative in $relativeFiles) {
  $dst = Join-Path $InstallRoot $relative
  $saved = Join-Path $backup $relative
  New-Item -ItemType Directory -Path (Split-Path -Parent $saved) -Force | Out-Null
  Copy-Item -LiteralPath $dst -Destination $saved -Force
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
    $src = Join-Path $sourceRoot $relative
    $dst = Join-Path $InstallRoot $relative
    $saved = Join-Path $backup $relative
    if (Test-Path -LiteralPath $saved -PathType Leaf) {
      Copy-Item -LiteralPath $saved -Destination $dst -Force
    }
    elseif (Test-Path -LiteralPath $dst -PathType Leaf) {
      Remove-Item -LiteralPath $dst -Force
    }
  }
  throw "Update failed; original files restored from $backup. $($_.Exception.Message)"
}

Write-Host ""
Write-Host "Cashier silent-printing runtime files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated $($relativeFiles.Count) runtime files."
Write-Host "No database migration or printer-agent change is included."
Write-Host "Restart the Anchor LAN server process, then hard-refresh the cashier client (Ctrl+Shift+R)."
Write-Host "Keep the backup until real-LAN acceptance testing passes."
