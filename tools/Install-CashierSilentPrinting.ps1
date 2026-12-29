[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\AnchorLAN\app\current",
  [string]$BackupRoot = "C:\ProgramData\AnchorLAN\backups"
)

$ErrorActionPreference = "Stop"
$sourceRoot = Split-Path -Parent $PSScriptRoot
$relativeFiles = @(
  "server\src\localApi.mjs",
  "server\src\security\collectionPermissions.mjs",
  "server\src\services\printService.mjs",
  "restaurantos\frontend\capabilities\billing\ui\TaxInvoicePrintModal.js",
  "restaurantos\frontend\capabilities\billing\ui\CashierWorkspaceView.js",
  "restaurantos\frontend\shared\printing\standardPrint.js",
  "restaurantos\frontend\capabilities\retail\ui\RetailPosView.js",
  "businessos\platform\retail\retailSaleModel.js",
  "server\src\database.mjs",
  "server\src\migrations\021_retail_invoice_bill_class.sql"
)

Write-Host "Anchor - Cashier Printing + Retail No-Service-Charge Fix" -ForegroundColor Cyan
Write-Host "Package: $sourceRoot"
Write-Host "Install: $InstallRoot"

if (!(Test-Path -LiteralPath $InstallRoot -PathType Container)) {
  throw "Install root not found: $InstallRoot. No files were changed."
}

# Validate all package files and the live app root before changing anything.
foreach ($relative in $relativeFiles) {
  $src = Join-Path $sourceRoot $relative
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Package file missing: $src. No files were changed."
  }
  $dst = Join-Path $InstallRoot $relative
  $parent = Split-Path -Parent $dst
  if (!(Test-Path -LiteralPath $parent -PathType Container)) {
    throw "Target directory missing: $parent. No files were changed."
  }
  if ($relative -ne "server\src\migrations\021_retail_invoice_bill_class.sql" -and !(Test-Path -LiteralPath $dst -PathType Leaf)) {
    throw "Target file missing: $dst. No files were changed. Confirm this is the Anchor app source/runtime root."
  }
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot "cashier-retail-fix-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null

# Back up every target that already exists; migration 021 is a new file.
foreach ($relative in $relativeFiles) {
  $dst = Join-Path $InstallRoot $relative
  if (Test-Path -LiteralPath $dst -PathType Leaf) {
    $saved = Join-Path $backup $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $saved) -Force | Out-Null
    Copy-Item -LiteralPath $dst -Destination $saved -Force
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
    $saved = Join-Path $backup $relative
    if (Test-Path -LiteralPath $saved -PathType Leaf) {
      Copy-Item -LiteralPath $saved -Destination $dst -Force
    }
    elseif ($relative -eq "server\src\migrations\021_retail_invoice_bill_class.sql" -and (Test-Path -LiteralPath $dst -PathType Leaf)) {
      Remove-Item -LiteralPath $dst -Force
    }
  }
  throw "Update failed; original files restored from $backup. $($_.Exception.Message)"
}

Write-Host ""
Write-Host "Cashier printing + Retail invoice, inventory, and no-service-charge runtime files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated/added $($relativeFiles.Count) files."
Write-Host "Migration 021 will be applied by the startup migration runner on server restart."
Write-Host "No Supabase changes or printer-agent reconfiguration are included."
Write-Host "Restart the Anchor LAN server process, then hard-refresh the browser (Ctrl+Shift+R)."
Write-Host "Keep the backup until Retail invoice acceptance testing passes."
