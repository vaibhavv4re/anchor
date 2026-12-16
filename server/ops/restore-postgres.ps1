<#
.SYNOPSIS
  SHA-256 + pg_restore --list verified PostgreSQL restore with server stop/connection termination,
  pre-restore preservation snapshot, staging verification (when permitted), and post-restore migration check.
#>
param(
  [string]$DumpFile = '',
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [int]$Port = 5432,
  [int]$HttpPort = 4100,
  [string]$TaskName = 'AnchorLANServer',
  [bool]$StagingVerify = $true,
  [string]$RepoServerDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
)

$ErrorActionPreference = 'Stop'
$pgBin     = Join-Path $DataRoot 'pgsql\bin'
$pgDump    = Join-Path $pgBin 'pg_dump.exe'
$pgRestore = Join-Path $pgBin 'pg_restore.exe'
$psql      = Join-Path $pgBin 'psql.exe'
$backupDir = Join-Path $DataRoot 'backups'
$envFile   = Join-Path $DataRoot 'config\server.env'
if (-not (Test-Path $envFile)) { $envFile = Join-Path $RepoServerDir '.env' }

if (-not (Test-Path $pgRestore)) { throw "pg_restore.exe not found at $pgRestore" }

if (-not $DumpFile) {
  $latest = Get-ChildItem -Path $backupDir -Filter 'anchor_lan-*.dump' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latest) { throw "No backup .dump files found in $backupDir" }
  $DumpFile = $latest.FullName
}
if (-not (Test-Path $DumpFile)) { throw "Backup file not found: $DumpFile" }

# 1. Mandatory SHA-256 verification + archive TOC validation
$shaFile = "$DumpFile.sha256"
if (-not (Test-Path $shaFile)) { throw "Missing checksum file: $shaFile" }
$expectedHash = ((Get-Content $shaFile -Raw).Trim() -split '\s+')[0].ToUpperInvariant()
$actualHash = (Get-FileHash -Path $DumpFile -Algorithm SHA256).Hash.ToUpperInvariant()
if ($expectedHash -ne $actualHash) {
  throw "SHA-256 checksum mismatch for $DumpFile! Expected=$expectedHash Actual=$actualHash"
}
& $pgRestore --list $DumpFile | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "pg_restore --list failed for $DumpFile (archive may be corrupt)"
}
Write-Host "[anchor-lan] SHA-256 and pg_restore --list verified for $DumpFile" -ForegroundColor Green

# 2. Stop AnchorLANServer & wait for active connections to close
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$wasRunning = $false
if ($task -and $task.State -eq 'Running') {
  $wasRunning = $true
  Write-Host "[anchor-lan] Stopping Scheduled Task '$TaskName' before restore..." -ForegroundColor Cyan
  Stop-ScheduledTask -TaskName $TaskName
}
for ($i = 0; $i -lt 15; $i++) {
  $inUse = Test-NetConnection -ComputerName 127.0.0.1 -Port $HttpPort -InformationLevel Quiet -WarningAction SilentlyContinue
  if (-not $inUse) { break }
  Start-Sleep -Seconds 1
}

if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
  if ($line -and $line -match 'postgres(?:ql)?:\/\/[^:]+:([^@]+)@') {
    $env:PGPASSWORD = $Matches[1]
  }
}

try {
  & $psql -h 127.0.0.1 -p $Port -U anchor_app -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='anchor_lan' AND pid <> pg_backend_pid();" 2>$null | Out-Null

  # 3. Preserve current production database before replacement
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $preserveDump = Join-Path $backupDir "pre_restore_preserved-$stamp.dump"
  Write-Host "[anchor-lan] Preserving current database to $preserveDump..."
  & $pgDump -h 127.0.0.1 -p $Port -U anchor_app -w -Fc -f $preserveDump anchor_lan
  if ($LASTEXITCODE -ne 0) { throw "Pre-restore preservation dump failed with exit code $LASTEXITCODE" }
  $pHash = (Get-FileHash -Path $preserveDump -Algorithm SHA256).Hash
  Set-Content -Path "$preserveDump.sha256" -Value "$pHash  $(Split-Path $preserveDump -Leaf)" -Encoding ASCII

  # 4. Staging restore verification (explicitly report limitation if CREATEDB is unavailable)
  $stagingVerified = $false
  if ($StagingVerify) {
    $stageDb = "anchor_lan_restore_stage"
    & $psql -h 127.0.0.1 -p $Port -U anchor_app -d postgres -c "DROP DATABASE IF EXISTS $stageDb;" 2>$null
    & $psql -h 127.0.0.1 -p $Port -U anchor_app -d postgres -c "CREATE DATABASE $stageDb;" 2>$null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "[anchor-lan] Verifying restore in staging DB '$stageDb'..."
      & $pgRestore -h 127.0.0.1 -p $Port -U anchor_app -d $stageDb --no-owner --exit-on-error $DumpFile
      $stageRc = $LASTEXITCODE
      & $psql -h 127.0.0.1 -p $Port -U anchor_app -d postgres -c "DROP DATABASE IF EXISTS $stageDb;" 2>$null
      if ($stageRc -ne 0) { throw "Staging restore verification failed with exit code $stageRc" }
      $stagingVerified = $true
      Write-Host "[anchor-lan] Staging restore verification PASSED." -ForegroundColor Green
    } else {
      Write-Warning "[LIMITATION] Staging DB restore skipped because anchor_app lacks CREATEDB; archive verified via SHA-256 + pg_restore --list only."
    }
  }

  # 5. Restore into anchor_lan
  Write-Host "[anchor-lan] Restoring $DumpFile into anchor_lan..."
  & $pgRestore -h 127.0.0.1 -p $Port -U anchor_app -d anchor_lan --clean --if-exists --no-owner $DumpFile
  if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }

  # 6. Run migrations & restart server if it was running
  Set-Location $RepoServerDir
  & node --env-file="$envFile" -e "import('./src/database.mjs').then(async ({createDatabase}) => { const db = createDatabase(process.env.DATABASE_URL); await db.migrate(); await db.close(); })"
  if ($LASTEXITCODE -ne 0) { throw "Post-restore migration check failed" }

  if ($wasRunning -and $task) {
    Start-ScheduledTask -TaskName $TaskName
  }
  Write-Host "[anchor-lan] Restore complete (stagingVerified=$stagingVerified). Preserved prior DB at: $preserveDump" -ForegroundColor Green
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
