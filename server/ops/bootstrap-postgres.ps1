param(
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [string]$PgZipUrl = 'https://get.enterprisedb.com/postgresql/postgresql-16.8-1-windows-x64-binaries.zip',
  [int]$Port = 5432,
  [string]$RepoServerDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$SuperuserPassword = $env:ANCHOR_PG_SUPERUSER_PASSWORD,
  [switch]$PromptSuperuserPassword
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$pgsqlDir  = Join-Path $DataRoot 'pgsql'
$pgBin     = Join-Path $pgsqlDir 'bin'
$pgData    = Join-Path $DataRoot 'pgdata'
$cfgDir    = Join-Path $DataRoot 'config'
$backupDir = Join-Path $DataRoot 'backups'
$logDir    = Join-Path $DataRoot 'logs'
$zipPath   = Join-Path $DataRoot 'postgresql-16.8-1-windows-x64-binaries.zip'

foreach ($d in @($DataRoot, $cfgDir, $backupDir, $logDir)) {
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

if (-not (Test-Path (Join-Path $pgBin 'pg_ctl.exe'))) {
  if (-not (Test-Path $zipPath)) {
    Write-Host "[anchor-lan] Downloading PostgreSQL 16.8 Windows x64 binaries..."
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
      & curl.exe -fSL -o "$zipPath.part" $PgZipUrl
      if ($LASTEXITCODE -ne 0) { throw "curl download failed with exit code $LASTEXITCODE" }
      Move-Item -Path "$zipPath.part" -Destination $zipPath -Force
    } else {
      Invoke-WebRequest -Uri $PgZipUrl -OutFile $zipPath -UseBasicParsing
    }
  }
  Write-Host "[anchor-lan] Extracting PostgreSQL binaries to $DataRoot..."
  Expand-Archive -Path $zipPath -DestinationPath $DataRoot -Force
}

$superPass = $null
if (-not (Test-Path (Join-Path $pgData 'PG_VERSION'))) {
  Write-Host "[anchor-lan] Initializing PostgreSQL data directory at $pgData..."
  if ($PromptSuperuserPassword -and -not $SuperuserPassword) {
    $secInput = Read-Host "Enter PostgreSQL superuser (postgres) password (leave blank to auto-generate)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secInput)
    try { $SuperuserPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr) } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
    if ([string]::IsNullOrWhiteSpace($SuperuserPassword)) {
      Write-Host "[anchor-lan] No password entered — auto-generating a strong random password (saved with machine DPAPI)." -ForegroundColor Yellow
      $SuperuserPassword = $null
    }
  }
  $pwFile = Join-Path $cfgDir 'init_superuser.tmp'
  if ($SuperuserPassword) {
    $superPass = $SuperuserPassword
  } else {
    $superPass = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Maximum 256 })) -replace '[^a-zA-Z0-9]', 'A'
  }
  Set-Content -Path $pwFile -Value $superPass -NoNewline -Encoding ASCII
  try {
    & (Join-Path $pgBin 'initdb.exe') -D $pgData -U postgres --auth=scram-sha-256 --pwfile=$pwFile --encoding=UTF8 --locale=C
    if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE" }
  } finally {
    Remove-Item $pwFile -Force -ErrorAction SilentlyContinue
  }

  # Persist break-glass postgres credential encrypted with machine-scoped DPAPI + strict ACLs (SYSTEM + Administrators only)
  Add-Type -AssemblyName System.Security
  $dpapiPath = Join-Path $cfgDir 'pg_superuser.dpapi'
  $plainBytes = [System.Text.Encoding]::UTF8.GetBytes($superPass)
  try {
    $encBytes = [System.Security.Cryptography.ProtectedData]::Protect(
      $plainBytes,
      $null,
      [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    Set-Content -Path $dpapiPath -Value ([Convert]::ToBase64String($encBytes)) -NoNewline -Encoding ASCII
    & icacls $dpapiPath /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Remove-Item $dpapiPath -Force -ErrorAction SilentlyContinue
      throw "icacls failed setting ACLs on $dpapiPath (exit code $LASTEXITCODE)"
    }
  } finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }

  $pgConf = Join-Path $pgData 'postgresql.conf'
  Add-Content -Path $pgConf -Value "`nlisten_addresses = '127.0.0.1'`nport = $Port`n"
}

$pgLog = Join-Path $logDir 'postgres.log'
& (Join-Path $pgBin 'pg_ctl.exe') -D $pgData status | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Host "[anchor-lan] Starting PostgreSQL on 127.0.0.1:$Port..."
  & (Join-Path $pgBin 'pg_ctl.exe') -D $pgData -l $pgLog -o "-p $Port" start
  if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed with exit code $LASTEXITCODE" }
}

$serverEnvPath = Join-Path $RepoServerDir '.env'
$cfgEnvPath    = Join-Path $cfgDir 'server.env'

$envContent = $null
try {
  if (-not (Test-Path $cfgEnvPath)) {
    $appPass = [Convert]::ToBase64String((1..24 | ForEach-Object { Get-Random -Maximum 256 })) -replace '[^a-zA-Z0-9]', 'X'
    $env:PGUSER = 'postgres'
    $env:PGHOST = '127.0.0.1'
    $env:PGPORT = "$Port"
    if ($superPass) { $env:PGPASSWORD = $superPass }
    $psql = Join-Path $pgBin 'psql.exe'

    # Create restricted non-superuser role + anchor_lan database
    $sql = @"
DO `$`$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anchor_app') THEN
    CREATE ROLE anchor_app LOGIN PASSWORD '$appPass' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
`$`$;
"@
    $sql | & $psql -d postgres -v ON_ERROR_STOP=1
    if ($LASTEXITCODE -ne 0) { throw "Failed creating role anchor_app" }

    $dbExists = & $psql -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='anchor_lan'"
    if ("$dbExists".Trim() -ne '1') {
      & $psql -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE anchor_lan OWNER anchor_app;"
      if ($LASTEXITCODE -ne 0) { throw "Failed creating database anchor_lan" }
    }

    $envContent = @"
HOST=127.0.0.1
PORT=4100
ALLOW_LAN_BIND=false
DATABASE_URL=postgres://anchor_app:$appPass@127.0.0.1:$Port/anchor_lan
"@
    Set-Content -Path $cfgEnvPath -Value $envContent -Encoding ASCII
    Copy-Item -Path $cfgEnvPath -Destination $serverEnvPath -Force
    Write-Host "[anchor-lan] Created restricted DB user anchor_app, database anchor_lan, and server/.env"
  } elseif (-not (Test-Path $serverEnvPath)) {
    Copy-Item -Path $cfgEnvPath -Destination $serverEnvPath -Force
  }
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $cfgDir 'init_superuser.tmp') -Force -ErrorAction SilentlyContinue
  $superPass = $null
  $SuperuserPassword = $null
}

Write-Host "[anchor-lan] PostgreSQL ready at 127.0.0.1:$Port"
