param(
  [Parameter(Mandatory = $true)]
  [string]$InstallRoot
)
$ErrorActionPreference = "Stop"
$packageRoot = Split-Path -Parent $PSScriptRoot
$files = @(
  "server/src/localApi.mjs",
  "server/src/services/printService.mjs",
  "restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js",
  "restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js"
)
$root = (Resolve-Path -LiteralPath $InstallRoot).Path
foreach ($relative in $files) {
  $source = Join-Path $packageRoot $relative
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Package is incomplete; missing $relative" }
  $destination = Join-Path $root $relative
  if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) { throw "Install root is missing $relative" }
}
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupRoot = Join-Path $root "backups\cashier-silent-printing-$stamp"
foreach ($relative in $files) {
  $source = Join-Path $packageRoot $relative
  $destination = Join-Path $root $relative
  $backup = Join-Path $backupRoot $relative
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $backup) | Out-Null
  Copy-Item -LiteralPath $destination -Destination $backup
  Copy-Item -LiteralPath $source -Destination $destination -Force
  Write-Host "Updated $relative"
}
Write-Host ""
Write-Host "Cashier silent-printing files installed."
Write-Host "Backup: $backupRoot"
Write-Host "Restart the Anchor LAN server before testing. No database migration was included."
