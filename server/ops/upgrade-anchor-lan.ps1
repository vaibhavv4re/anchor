<#
.SYNOPSIS
  Safe Anchor LAN upgrade helper: stops AnchorLANServer, closes active connections,
  takes a pre-upgrade backup, applies dependencies/migrations, restarts server, and
  preserves any failed DB state before controlled rollback.
#>
param(
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [int]$Port = 5432,
  [int]$HttpPort = 4100,
  [string]$TaskName = 'AnchorLANServer',
  [switch]$SkipNpm,
  [switch]$AutoRollback,
  [string]$RepoServerDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
)

$ErrorActionPreference = 'Stop'
$pgBin     = Join-Path $DataRoot 'pgsql\bin'
$psql      = Join-Path $pgBin 'psql.exe'
$backupDir = Join-Path $DataRoot 'backups'
$envFile   = Join-Path $DataRoot 'config\server.env'
if (-not (Test-Path $envFile)) { $envFile = Join-Path $RepoServerDir '.env' }

# 1. Stop AnchorLANServer & wait for port 4100 to close so zero writes occur during upgrade
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$wasRunning = $false
if ($task -and $task.State -eq 'Running') {
  $wasRunning = $true
  Write-Host "[anchor-lan] Stopping Scheduled Task '$TaskName'..." -ForegroundColor Cyan
  Stop-ScheduledTask -TaskName $TaskName
}
for ($i = 0; $i -lt 15; $i++) {
  $inUse = Test-NetConnection -ComputerName 127.0.0.1 -Port $HttpPort -InformationLevel Quiet -WarningAction SilentlyContinue
  if (-not $inUse) { break }
  Start-Sleep -Seconds 1
}
$stillListening = Test-NetConnection -ComputerName 127.0.0.1 -Port $HttpPort -InformationLevel Quiet -WarningAction SilentlyContinue
if ($stillListening) {
  throw "Port $HttpPort is still listening; stop Anchor LAN server before upgrading to prevent post-backup writes."
}

# Terminate any lingering anchor-lan-server DB sessions
if (Test-Path $psql) {
  $line = if (Test-Path $envFile) { Get-Content $envFile | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1 } else { $null }
  if ($line -and $line -match 'postgres(?:ql)?:\/\/[^:]+:([^@]+)@') { $env:PGPASSWORD = $Matches[1] }
  & $psql -h 127.0.0.1 -p $Port -U anchor_app -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='anchor_lan' AND application_name='anchor-lan-server' AND pid <> pg_backend_pid();" 2>$null | Out-Null
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

# 2. Mandatory pre-upgrade backup (while server is stopped)
Write-Host "[anchor-lan] Taking mandatory pre-upgrade backup..." -ForegroundColor Cyan
& (Join-Path $PSScriptRoot 'backup-postgres.ps1') -DataRoot $DataRoot -Port $Port
$preUpgradeDump = (Get-ChildItem -Path $backupDir -Filter 'anchor_lan-*.dump' | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName

try {
  if (-not $SkipNpm) {
    Write-Host "[anchor-lan] Installing server dependencies..."
    & npm ci --prefix $RepoServerDir
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
  }

  Write-Host "[anchor-lan] Running database migrations..."
  Set-Location $RepoServerDir
  & node --env-file="$envFile" -e "import('./src/database.mjs').then(async ({createDatabase}) => { const db = createDatabase(process.env.DATABASE_URL); await db.migrate(); await db.close(); })"
  if ($LASTEXITCODE -ne 0) { throw "Database migration failed" }

  if ($wasRunning -and $task) {
    Write-Host "[anchor-lan] Restarting Scheduled Task '$TaskName'..." -ForegroundColor Cyan
    Start-ScheduledTask -TaskName $TaskName
    for ($i = 0; $i -lt 15; $i++) {
      try {
        $compat = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$HttpPort/health/compatibility" -TimeoutSec 2
        Write-Host "[anchor-lan] Server compatibility verified: v$($compat.serverVersion) schema=$($compat.schemaVersion)" -ForegroundColor Green
        break
      } catch { Start-Sleep -Seconds 1 }
    }
  }
} catch {
  Write-Error "[anchor-lan] Upgrade failed: $($_.Exception.Message)"
  Write-Warning "[anchor-lan] Preserving failed database state before any rollback..."
  try {
    & (Join-Path $PSScriptRoot 'backup-postgres.ps1') -DataRoot $DataRoot -Port $Port
  } catch {
    Write-Warning "Could not snapshot failed DB: $($_.Exception.Message)"
  }
  if ($AutoRollback) {
    Write-Warning "[anchor-lan] -AutoRollback specified: restoring pre-upgrade backup $preUpgradeDump..."
    & (Join-Path $PSScriptRoot 'restore-postgres.ps1') -DumpFile $preUpgradeDump -DataRoot $DataRoot -Port $Port
  } else {
    Write-Host "Controlled rollback command:" -ForegroundColor Yellow
    Write-Host "  powershell -File `"$PSScriptRoot\restore-postgres.ps1`" -DumpFile `"$preUpgradeDump`"" -ForegroundColor Yellow
  }
  exit 1
}
