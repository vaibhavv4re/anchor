<#
.SYNOPSIS
  Unified Windows installation and operational diagnostics for Anchor LAN.
#>
param(
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [int]$PgPort = 5432,
  [int]$HttpPort = 4100
)
$ErrorActionPreference = 'Continue'
Write-Host "=== Anchor LAN Diagnostics ===" -ForegroundColor Cyan

# PostgreSQL readiness, not merely an open TCP port.
$pgReadyExe = Join-Path $DataRoot 'pgsql\bin\pg_isready.exe'
$pgUp = $false
if (Test-Path $pgReadyExe) {
  & $pgReadyExe -h 127.0.0.1 -p $PgPort -t 3 -q 2>$null
  $pgUp = ($LASTEXITCODE -eq 0)
}
Write-Host ("PostgreSQL (127.0.0.1:{0}): {1}" -f $PgPort, $(if ($pgUp) { "READY" } else { "NOT_READY" }))

# Report server environment keys only; never print credentials.
$cfgEnv = Join-Path $DataRoot 'config\server.env'
if (Test-Path $cfgEnv) {
  $keys = Get-Content $cfgEnv | Where-Object { $_ -match '^\s*[A-Za-z_][A-Za-z0-9_]*\s*=' } | ForEach-Object { ($_ -split '=',2)[0].Trim() } | Select-Object -Unique
  Write-Host ("server.env: PRESENT; keys: {0}" -f ($keys -join ', '))
} else {
  Write-Warning "server.env not found at $cfgEnv"
}

# Scheduled tasks.
foreach ($taskName in @('AnchorLANServer', 'AnchorPrintAgent', 'AnchorLANBackup')) {
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($t) { Write-Host ("ScheduledTask {0}: {1}" -f $taskName, $t.State) }
  else { Write-Host ("ScheduledTask {0}: NOT_REGISTERED" -f $taskName) }
}

$listener = @(Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue)
if ($listener.Count) {
  $targets = @($listener | ForEach-Object { $_.LocalAddress } | Where-Object { $_ -and $_ -notin @('0.0.0.0','::') } | Select-Object -Unique)
  if (-not $targets.Count) { $targets = @('127.0.0.1') }
  Write-Host ("HTTP listeners (TCP {0}): {1}" -f $HttpPort, (($listener | ForEach-Object { "$($_.LocalAddress) PID=$($_.OwningProcess)" }) -join '; '))
  $healthOk = $false
  foreach ($ip in $targets) {
    try {
      $ready = Invoke-RestMethod -Method Get -Uri ("http://" + $ip + ":" + $HttpPort + "/health/ready") -TimeoutSec 3
      Write-Host ("HTTP /health/ready: OK at {0}; status={1}" -f $ip, $ready.status) -ForegroundColor Green
      $healthOk = $true
      break
    } catch {}
  }
  if (-not $healthOk) { Write-Warning "HTTP listener exists but /health/ready failed on its bound address(es)." }
} else {
  Write-Warning "No listener found on TCP $HttpPort."
}

# Latest backup + SHA256.
$backupDir = Join-Path $DataRoot 'backups'
$latest = Get-ChildItem -Path $backupDir -Filter 'anchor_lan-*.dump' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latest) {
  $shaOk = $false
  if (Test-Path "$($latest.FullName).sha256") {
    $exp = ((Get-Content "$($latest.FullName).sha256" -Raw).Trim() -split '\s+')[0].ToUpperInvariant()
    $act = (Get-FileHash -Path $latest.FullName -Algorithm SHA256).Hash.ToUpperInvariant()
    $shaOk = ($exp -eq $act)
  }
  Write-Host ("Latest Backup: {0} ({1}) SHA256={2}" -f $latest.Name, $latest.LastWriteTime, $(if ($shaOk) { "VALID" } else { "MISSING_OR_INVALID" }))
} else {
  Write-Warning "No backups found in $backupDir"
}
