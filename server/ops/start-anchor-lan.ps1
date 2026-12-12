<#
.SYNOPSIS
  Starts local PostgreSQL (if not already listening) and launches Anchor LAN API server.
#>
param(
  [string]$PgBin = "C:\ProgramData\AnchorLAN\pgsql\bin",
  [string]$PgData = "C:\ProgramData\AnchorLAN\pgdata",
  [int]$PgPort = 5432,
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
)

$pgReady = Test-NetConnection -ComputerName 127.0.0.1 -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $pgReady) {
  Write-Host "Starting local PostgreSQL on 127.0.0.1:$PgPort..." -ForegroundColor Cyan
  $pgCtl = Join-Path $PgBin "pg_ctl.exe"
  $pgLog = Join-Path $PgData "anchor-postgres.log"
  if (-not (Test-Path $pgCtl)) {
    Write-Error "PostgreSQL not found at $pgCtl"
    exit 1
  }
  & $pgCtl -D $PgData -l $pgLog -o "-p $PgPort" start | Out-Null
  Start-Sleep -Seconds 2
}

Write-Host "Starting Anchor LAN API server..." -ForegroundColor Green
Set-Location $RepoRoot
npm start --prefix server
