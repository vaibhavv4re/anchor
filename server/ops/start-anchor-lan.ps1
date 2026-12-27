<#
.SYNOPSIS
  Supervises local PostgreSQL and Anchor Node startup. Logs each stage, verifies HTTP
  readiness, and exits non-zero if the child dies or becomes unhealthy so Task Scheduler
  can apply its configured restart policy.
#>
param(
  [string]$DataRoot = "C:\ProgramData\AnchorLAN",
  [int]$PgPort = 5432,
  [int]$HttpPort = 4100,
  [string]$NodeExe = "",
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
)
$ErrorActionPreference = 'Stop'
$PgBin = Join-Path $DataRoot "pgsql\bin"
$PgData = Join-Path $DataRoot "pgdata"
$LogDir = Join-Path $DataRoot "logs"
$PgLog = Join-Path $LogDir "postgres.log"
$SrvOutLog = Join-Path $LogDir "anchor-server.out.log"
$SrvErrLog = Join-Path $LogDir "anchor-server.err.log"
$SupervisorLog = Join-Path $LogDir "anchor-supervisor.log"
$CfgEnv = Join-Path $DataRoot "config\server.env"
$ServerDir = Join-Path $RepoRoot "server"
$RepoEnv = Join-Path $ServerDir ".env"
$NodeProcess = $null

function Write-SupervisorLog([string]$Message) {
  Add-Content -Path $SupervisorLog -Value ("{0} {1}" -f (Get-Date -Format o), $Message)
}
function Test-AnchorHttpReady {
  $listeners = @(Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue)
  $targets = @()
  foreach ($listener in $listeners) {
    if ($listener.LocalAddress -and $listener.LocalAddress -notin @("0.0.0.0", "::", "127.0.0.1", "::1")) {
      $targets += $listener.LocalAddress
    }
  }
  if ($listeners | Where-Object { $_.LocalAddress -in @("0.0.0.0", "::") }) { $targets += "127.0.0.1" }
  foreach ($ip in ($targets | Select-Object -Unique)) {
    try {
      Invoke-RestMethod -Method Get -Uri ("http://" + $ip + ":" + $HttpPort + "/health/ready") -TimeoutSec 3 | Out-Null
      return $true
    } catch {}
  }
  return $false
}
try {
  if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
  Write-SupervisorLog "START supervisor pid=$PID repo=$RepoRoot"
  if (-not $NodeExe) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source }
  }
  if (-not $NodeExe -or -not (Test-Path $NodeExe)) { throw "node.exe not found: $NodeExe" }
  if (-not (Test-Path $ServerDir)) { throw "Server directory not found: $ServerDir" }
  if (-not (Test-Path (Join-Path $ServerDir "src\server.mjs"))) { throw "src\server.mjs not found under $ServerDir" }

  Write-SupervisorLog "CHECK postgres port=$PgPort"
  $pgIsReady = Join-Path $PgBin "pg_isready.exe"
  $ready = $false
  for ($i = 0; $i -lt 45; $i++) {
    if (Test-Path $pgIsReady) {
      & $pgIsReady -h 127.0.0.1 -p $PgPort -q 2>$null
      if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    } else {
      $tcpOk = Test-NetConnection -ComputerName 127.0.0.1 -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue
      if ($tcpOk) { $ready = $true; break }
    }
    if ($i -eq 0) {
      $pgCtl = Join-Path $PgBin "pg_ctl.exe"
      if (Test-Path $pgCtl) {
        Write-SupervisorLog "POSTGRES not ready; requesting pg_ctl start"
        & $pgCtl -D $PgData -l $PgLog -o "-p $PgPort" start 2>&1 | ForEach-Object { Write-SupervisorLog "$_" }
      }
    }
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw "PostgreSQL did not become ready on 127.0.0.1:$PgPort within 45 seconds." }
  Write-SupervisorLog "POSTGRES ready"

  $envArg = if (Test-Path $RepoEnv) { $RepoEnv } elseif (Test-Path $CfgEnv) { $CfgEnv } else { "" }
  $nodeArgs = if ($envArg) { @("--env-file=$envArg", "src/server.mjs") } else { @("src/server.mjs") }
  Write-SupervisorLog "NODE launch executable=$NodeExe envFilePresent=$([bool]$envArg)"
  $NodeProcess = Start-Process -FilePath $NodeExe -ArgumentList $nodeArgs -WorkingDirectory $ServerDir -PassThru -RedirectStandardOutput $SrvOutLog -RedirectStandardError $SrvErrLog
  Write-SupervisorLog "NODE spawned pid=$($NodeProcess.Id)"

  $healthy = $false
  for ($i = 0; $i -lt 60; $i++) {
    $NodeProcess.Refresh()
    if ($NodeProcess.HasExited) { throw "Node exited during startup with code $($NodeProcess.ExitCode)." }
    if (Test-AnchorHttpReady) { $healthy = $true; break }
    Start-Sleep -Seconds 1
  }
  if (-not $healthy) {
    Write-SupervisorLog "NODE did not pass HTTP readiness within 60 seconds; stopping child"
    Stop-Process -Id $NodeProcess.Id -Force -ErrorAction SilentlyContinue
    throw "Anchor HTTP readiness failed on port $HttpPort within 60 seconds."
  }
  Write-SupervisorLog "HTTP ready port=$HttpPort; entering watchdog"

  $failedHealthChecks = 0
  while ($true) {
    Start-Sleep -Seconds 15
    $NodeProcess.Refresh()
    if ($NodeProcess.HasExited) {
      $exitCode = $NodeProcess.ExitCode
      Write-SupervisorLog "NODE exited pid=$($NodeProcess.Id) code=$exitCode"
      exit $exitCode
    }
    if (Test-AnchorHttpReady) {
      $failedHealthChecks = 0
    } else {
      $failedHealthChecks++
      Write-SupervisorLog "HTTP health probe failed count=$failedHealthChecks/4"
      if ($failedHealthChecks -ge 4) {
        Write-SupervisorLog "HTTP remained unhealthy for 60 seconds; stopping Node to trigger task recovery"
        Stop-Process -Id $NodeProcess.Id -Force -ErrorAction SilentlyContinue
        throw "Anchor HTTP health remained unavailable for 60 seconds."
      }
    }
  }
} catch {
  $message = $_.Exception.Message
  try { Write-SupervisorLog "FATAL $message" } catch {}
  Write-Error "[anchor-lan] $message"
  if ($NodeProcess -and -not $NodeProcess.HasExited) { Stop-Process -Id $NodeProcess.Id -Force -ErrorAction SilentlyContinue }
  exit 1
}
