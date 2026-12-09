param(
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [int]$Port = 5432,
  [int]$RetentionDays = 14
)

$ErrorActionPreference = 'Stop'
$pgDump    = Join-Path $DataRoot 'pgsql\bin\pg_dump.exe'
$backupDir = Join-Path $DataRoot 'backups'
$envFile   = Join-Path $DataRoot 'config\server.env'
if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir -Force | Out-Null }

if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1
  if ($line -and $line -match 'postgres(?:ql)?:\/\/[^:]+:([^@]+)@') {
    $env:PGPASSWORD = $Matches[1]
  }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$dumpFile = Join-Path $backupDir "anchor_lan-$stamp.dump"
try {
  & $pgDump -h 127.0.0.1 -p $Port -U anchor_app -w -Fc -f $dumpFile anchor_lan
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

$hash = (Get-FileHash -Path $dumpFile -Algorithm SHA256).Hash
Set-Content -Path "$dumpFile.sha256" -Value "$hash  $(Split-Path $dumpFile -Leaf)" -Encoding ASCII

Get-ChildItem -Path $backupDir -Filter 'anchor_lan-*.dump' |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$RetentionDays) } |
  ForEach-Object {
    Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
    Remove-Item "$($_.FullName).sha256" -Force -ErrorAction SilentlyContinue
  }

Write-Host "[anchor-lan] Backup created: $dumpFile (SHA256: $hash)"
