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

# 1. PostgreSQL port check
$pgUp = Test-NetConnection -ComputerName 127.0.0.1 -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue
Write-Host ("PostgreSQL (127.0.0.1:{0}): {1}" -f $PgPort, $(if ($pgUp) { "LISTENING" } else { "DOWN" }))

# 2. Server env summary (redacting password)
$cfgEnv = Join-Path $DataRoot 'config\server.env'
if (Test-Path $cfgEnv) {
  $lines = Get-Content $cfgEnv | ForEach-Object { $_ -replace '(:\/\/[^:]+:)[^@]+(@)', '$1***$2' }
  Write-Host "server.env ($cfgEnv):"
  $lines | ForEach-Object { Write-Host "  $_" }
} else {
  Write-Warning "server.env not found at $cfgEnv"
}

# 3. Scheduled tasks
foreach ($taskName in @('AnchorLANServer', 'AnchorPrintAgent', 'AnchorLANBackup')) {
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($t) {
    Write-Host ("ScheduledTask {0}: {1}" -f $taskName, $t.State)
  } else {
    Write-Host ("ScheduledTask {0}: NOT_REGISTERED" -f $taskName)
  }
}

# 4. Firewall rule
$fw = Get-NetFirewallRule -DisplayName "Anchor LAN API (TCP $HttpPort)" -ErrorAction SilentlyContinue
Write-Host ("Firewall Rule (TCP {0}): {1}" -f $HttpPort, $(if ($fw) { "ENABLED ($($fw.Profile))" } else { "NOT_SET" }))

# 5. Latest backup + SHA256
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

# 6. HTTP /health/ready & /health/compatibility
try {
  $ready = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$HttpPort/health/ready" -TimeoutSec 3
  $compat = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$HttpPort/health/compatibility" -TimeoutSec 3
  Write-Host ("HTTP /health/ready: {0} (postgres={1})" -f $ready.status, $ready.checks.postgres)
  Write-Host ("Compatibility: server=v{0} schema={1} minAgent=v{2}" -f $compat.serverVersion, $compat.schemaVersion, $compat.minAgentVersion)
} catch {
  Write-Warning "HTTP health probe failed on 127.0.0.1:$HttpPort : $($_.Exception.Message)"
}
