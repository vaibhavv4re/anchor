<#
.SYNOPSIS
  Supervises local PostgreSQL startup, waits for DB readiness, runs migrations/server startup,
  and preserves the exact Node.js exit code so Windows Scheduled Task handles crash recovery.
#>
param(
  [string]$DataRoot = "C:\ProgramData\AnchorLAN",
  [int]$PgPort = 5432,
  [string]$NodeExe = "",
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
)

$ErrorActionPreference = 'Stop'
$PgBin     = Join-Path $DataRoot "pgsql\bin"
$PgData    = Join-Path $DataRoot "pgdata"
$LogDir    = Join-Path $DataRoot "logs"
$PgLog     = Join-Path $LogDir "postgres.log"
$SrvOutLog = Join-Path $LogDir "anchor-server.out.log"
$SrvErrLog = Join-Path $LogDir "anchor-server.err.log"
$CfgEnv    = Join-Path $DataRoot "config\server.env"
$ServerDir = Join-Path $RepoRoot "server"
$RepoEnv   = Join-Path $ServerDir ".env"

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }

if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $NodeExe = $cmd.Source }
}
if (-not $NodeExe -or -not (Test-Path $NodeExe)) {
  throw "node.exe not found. Install Node.js 22.21.1 LTS (Node 22.x) system-wide (e.g. C:\Program Files\nodejs\node.exe) or pass -NodeExe."
}

# 1. Start PostgreSQL if not already listening
$pgReady = Test-NetConnection -ComputerName 127.0.0.1 -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $pgReady) {
  $pgCtl = Join-Path $PgBin "pg_ctl.exe"
  if (-not (Test-Path $pgCtl)) {
    throw "PostgreSQL not found at $pgCtl"
  }
  Write-Host "[anchor-lan] Starting local PostgreSQL on 127.0.0.1:$PgPort..."
  & $pgCtl -D $PgData -l $PgLog -o "-p $PgPort" start | Out-Null
}

# 2. Wait up to 30s for PostgreSQL readiness
$pgIsReady = Join-Path $PgBin "pg_isready.exe"
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  if (Test-Path $pgIsReady) {
    & $pgIsReady -h 127.0.0.1 -p $PgPort -q
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
  } else {
    $tcpOk = Test-NetConnection -ComputerName 127.0.0.1 -Port $PgPort -InformationLevel Quiet -WarningAction SilentlyContinue
    if ($tcpOk) { $ready = $true; break }
  }
  Start-Sleep -Seconds 1
}
if (-not $ready) {
  throw "PostgreSQL did not become ready on 127.0.0.1:$PgPort within 30 seconds."
}

# 3. Load canonical server.env if repo .env is missing
$envArg = if (Test-Path $RepoEnv) { $RepoEnv } elseif (Test-Path $CfgEnv) { $CfgEnv } else { "" }
$nodeArgs = if ($envArg) { @("--env-file=$envArg", "src/server.mjs") } else { @("src/server.mjs") }

Write-Host "[anchor-lan] Starting Anchor LAN Server via '$NodeExe' (migrations run on startup)..."
$proc = Start-Process -FilePath $NodeExe `
  -ArgumentList $nodeArgs `
  -WorkingDirectory $ServerDir `
  -NoNewWindow `
  -Wait `
  -PassThru `
  -RedirectStandardOutput $SrvOutLog `
  -RedirectStandardError $SrvErrLog

exit $proc.ExitCode
