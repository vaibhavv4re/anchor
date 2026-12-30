[CmdletBinding()]
param(
  [string]$InstallRoot = "C:\\AnchorLAN\\app\\current"
)
$ErrorActionPreference = "Stop"
$PackageRoot = Split-Path -Parent $PSScriptRoot
$Files = @(
  "server\\src\\services\\billingService.mjs",
  "restaurantos\\frontend\\capabilities\\billing\\ui\\TaxInvoicePrintModal.js",
  "restaurantos\\frontend\\capabilities\\billing\\ui\\CashierWorkspaceView.js",
  "restaurantos\\frontend\\capabilities\\billing\\ui\\CashierBillEditModal.js"
)
foreach ($relative in $Files) {
  $source = Join-Path $PackageRoot $relative
  $target = Join-Path $InstallRoot $relative
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Package file missing: $source" }
  if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "Installed target missing: $target" }
}
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $env:ProgramData "AnchorLAN\\backups\\billing-single-source-of-truth-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
$copied = @()
try {
  foreach ($relative in $Files) {
    $source = Join-Path $PackageRoot $relative
    $target = Join-Path $InstallRoot $relative
    $targetDir = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $targetDir)) { throw "Target directory missing: $targetDir" }
    $backupFile = Join-Path $backup $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $backupFile) -Force | Out-Null
    Copy-Item -LiteralPath $target -Destination $backupFile -Force
    $copied += $relative
    Copy-Item -LiteralPath $source -Destination $target -Force
    $sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
    $targetHash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash
    if ($sourceHash -ne $targetHash) { throw "SHA256 verification failed: $relative" }
  }
  Write-Host "Billing update installed and SHA256-verified." -ForegroundColor Green
  Write-Host "Backup: $backup"
  Write-Host "Restart the Anchor LAN Server and refresh cashier clients."
} catch {
  Write-Warning "Installation failed. Rolling back copied files."
  foreach ($relative in $copied) {
    $backupFile = Join-Path $backup $relative
    $target = Join-Path $InstallRoot $relative
    if (Test-Path -LiteralPath $backupFile) { Copy-Item -LiteralPath $backupFile -Destination $target -Force }
  }
  throw
}
