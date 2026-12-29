[CmdletBinding()]
param([string]$InstallRoot="C:\AnchorLAN\app\current",[string]$BackupRoot="C:\ProgramData\AnchorLAN\backups")
$ErrorActionPreference="Stop"
Set-StrictMode -Version Latest
$PackageRoot=Split-Path -Parent $PSScriptRoot
$RelativeFiles=@("restaurantos\frontend\capabilities\inventory\ui\InventoryWorkspaceView.js","server\src\localApi.mjs","server\src\services\inventoryService.mjs")
Write-Host "Anchor - Live Stock Correction (Cumulative)" -ForegroundColor Cyan
Write-Host "Package: $PackageRoot"
Write-Host "Install: $InstallRoot"
$manifestPath=Join-Path $PackageRoot "SHA256SUMS.txt"
if(-not(Test-Path -LiteralPath $manifestPath)){throw "SHA256SUMS.txt missing. No files changed."}
$expected=@{}
foreach($line in Get-Content -LiteralPath $manifestPath){
 if($line -match '^\s*([A-Fa-f0-9]{64})\s+\*?(.+?)\s*$'){
  $key=$matches[2].Trim().Replace("/","\")
  $key=$key -replace '^\.[\\/]',''
  $expected[$key]=$matches[1].ToUpperInvariant()
 }
}
foreach($relative in $RelativeFiles){
 if(-not $expected.ContainsKey($relative)){throw "Checksum entry missing for $relative. No files changed."}
 $source=Join-Path $PackageRoot $relative
 $target=Join-Path $InstallRoot $relative
 if(-not(Test-Path -LiteralPath $source -PathType Leaf)){throw "Package file missing: $source. No files changed."}
 if(-not(Test-Path -LiteralPath $target -PathType Leaf)){throw "Runtime target missing: $target. No files changed."}
 $actual=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToUpperInvariant()
 if($actual -ne $expected[$relative]){throw "Package checksum mismatch for $relative. No files changed."}
}
$stamp=Get-Date -Format "yyyyMMdd-HHmmss"
$backup=Join-Path $BackupRoot "inventory-live-stock-correction-$stamp"
New-Item -ItemType Directory -Path $backup -Force|Out-Null
foreach($relative in $RelativeFiles){
 $target=Join-Path $InstallRoot $relative
 $backupFile=Join-Path $backup $relative
 New-Item -ItemType Directory -Path (Split-Path -Parent $backupFile) -Force|Out-Null
 Copy-Item -LiteralPath $target -Destination $backupFile -Force
}
try{
 foreach($relative in $RelativeFiles){Copy-Item -LiteralPath (Join-Path $PackageRoot $relative) -Destination (Join-Path $InstallRoot $relative) -Force}
 foreach($relative in $RelativeFiles){
  $sourceHash=(Get-FileHash -LiteralPath (Join-Path $PackageRoot $relative) -Algorithm SHA256).Hash
  $targetHash=(Get-FileHash -LiteralPath (Join-Path $InstallRoot $relative) -Algorithm SHA256).Hash
  if($sourceHash -ne $targetHash){throw "Installed checksum verification failed for $relative."}
 }
}catch{
 Write-Warning "Installation failed. Restoring all three files from backup."
 foreach($relative in $RelativeFiles){
  $backupFile=Join-Path $backup $relative
  if(Test-Path -LiteralPath $backupFile){Copy-Item -LiteralPath $backupFile -Destination (Join-Path $InstallRoot $relative) -Force}
 }
 throw
}
Write-Host ""
Write-Host "Live-stock correction runtime files installed and SHA256-verified." -ForegroundColor Green
Write-Host "Backup: $backup"
Write-Host "Updated $($RelativeFiles.Count) files."
Write-Host "No database migration and no production Supabase changes are included."
Write-Host "Restart Anchor LAN server, then hard-refresh clients (Ctrl+Shift+R)."
Write-Host "Keep backup until quantity, cost-only, and combined correction tests pass."
