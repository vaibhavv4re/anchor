<#
.SYNOPSIS
  Builds versioned, checksummed Windows LAN Server and Print Agent release bundles
  from the current Anchor checkout without including secrets, logs, tests, or dev files.
#>
param(
  [string]$Version = "",
  [string]$OutDir = "",
  [switch]$SkipNpmCi
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ServerPkgPath = Join-Path $RepoRoot 'server\package.json'
$ServerPkg = Get-Content $ServerPkgPath -Raw | ConvertFrom-Json

if (-not $Version) {
  $Version = [string]$ServerPkg.version
}
if (-not $OutDir) {
  $OutDir = Join-Path $RepoRoot 'release\lan'
}

$GitSha = (& git -C $RepoRoot rev-parse --short HEAD 2>$null)
if (-not $GitSha) { $GitSha = 'unknown' }
$GitBranch = (& git -C $RepoRoot branch --show-current 2>$null)
if (-not $GitBranch) { $GitBranch = 'detached' }

$MigrationFiles = Get-ChildItem -Path (Join-Path $RepoRoot 'server\src\migrations') -Filter '*.sql' | Sort-Object Name
$LatestSchema = if ($MigrationFiles.Count -gt 0) {
  [int](($MigrationFiles[-1].Name -split '_')[0])
} else { 0 }

$BuiltAt = (Get-Date).ToUniversalTime().ToString('o')
$StageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("anchor-lan-build-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$ServerStage = Join-Path $StageRoot 'server-pkg'
$AgentStage = Join-Path $StageRoot 'agent-pkg'

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
New-Item -ItemType Directory -Path $ServerStage -Force | Out-Null
New-Item -ItemType Directory -Path $AgentStage -Force | Out-Null

function Copy-DirClean {
  param([string]$Src, [string]$Dst)
  if (-not (Test-Path $Src)) { return }
  New-Item -ItemType Directory -Path $Dst -Force | Out-Null
  Copy-Item -Path (Join-Path $Src '*') -Destination $Dst -Recurse -Force
}

try {
  $versionMeta = [ordered]@{
    product = 'Anchor RestaurantOS LAN'
    version = $Version
    schemaVersion = $LatestSchema
    minClientVersion = '1.0.0'
    minAgentVersion = '1.0.0'
    gitBranch = [string]$GitBranch
    gitSha = [string]$GitSha
    builtAt = $BuiltAt
  }
  $versionJson = $versionMeta | ConvertTo-Json -Depth 4

  # 1. Stage AnchorLAN-Server bundle (preserving RepoRoot layout expected by server/ops/*.ps1)
  Write-Host "[build-lan-release] Staging AnchorLAN-Server v$Version ($GitBranch@$GitSha)..." -ForegroundColor Cyan
  $serverDst = Join-Path $ServerStage 'server'
  New-Item -ItemType Directory -Path $serverDst -Force | Out-Null

  foreach ($sub in @('src', 'public', 'captain', 'printers', 'sync', 'logs', 'ops', 'agent')) {
    Copy-DirClean -Src (Join-Path $RepoRoot "server\$sub") -Dst (Join-Path $serverDst $sub)
  }
  # Exclude runtime log files if any exist in server/logs
  Get-ChildItem -Path (Join-Path $serverDst 'logs') -Filter '*.jsonl' -ErrorAction SilentlyContinue | Remove-Item -Force

  foreach ($f in @('package.json', 'package-lock.json', '.env.example', 'sync.env.example', 'seed.example.json', 'README.md')) {
    $srcFile = Join-Path $RepoRoot "server\$f"
    if (Test-Path $srcFile) { Copy-Item -Path $srcFile -Destination (Join-Path $serverDst $f) -Force }
  }

  # Install production-only server node_modules
  if (-not $SkipNpmCi) {
    Write-Host "[build-lan-release] Installing production server dependencies (npm ci --omit=dev)..."
    & npm ci --omit=dev --prefix $serverDst
    if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed for server package" }
  } else {
    $existingNm = Join-Path $RepoRoot 'server\node_modules'
    if (Test-Path $existingNm) {
      Write-Host "[build-lan-release] Copying existing server/node_modules (-SkipNpmCi)..."
      Copy-DirClean -Src $existingNm -Dst (Join-Path $serverDst 'node_modules')
    }
  }

  # Copy frontend application & shared platform code
  Copy-DirClean -Src (Join-Path $RepoRoot 'restaurantos') -Dst (Join-Path $ServerStage 'restaurantos')
  Copy-DirClean -Src (Join-Path $RepoRoot 'businessos') -Dst (Join-Path $ServerStage 'businessos')
  foreach ($rootFile in @('index.html', 'app.webmanifest', 'sw.js')) {
    $srcFile = Join-Path $RepoRoot $rootFile
    if (Test-Path $srcFile) { Copy-Item -Path $srcFile -Destination (Join-Path $ServerStage $rootFile) -Force }
  }
  # Remove test files from the production bundle, then restore the five suites
  # imported by restaurantos/frontend/app.js. These suites are also exposed by the
  # in-app diagnostic buttons, so omitting them prevents the POS module graph loading.
  Get-ChildItem -Path (Join-Path $ServerStage 'restaurantos'), (Join-Path $ServerStage 'businessos') -Recurse -Include '*.test.js','*.test.mjs' -ErrorAction SilentlyContinue | Remove-Item -Force

  $RuntimeTestFiles = @(
    'businessos\platform\tests\capability_group_1.test.js',
    'restaurantos\frontend\capabilities\restaurant_layout\tests\capability_group_2.test.js',
    'restaurantos\frontend\capabilities\guest_service\tests\capability_group_3.test.js',
    'restaurantos\frontend\capabilities\order_management\tests\capability_group_4.test.js',
    'restaurantos\frontend\capabilities\setup_wizard\tests\milestone_1_setup.test.js'
  )

  foreach ($relativePath in $RuntimeTestFiles) {
    $sourcePath = Join-Path $RepoRoot $relativePath
    $targetPath = Join-Path $ServerStage $relativePath
    if (-not (Test-Path $sourcePath)) {
      throw "Required runtime test module missing from source: $relativePath"
    }
    New-Item -ItemType Directory -Path (Split-Path $targetPath -Parent) -Force | Out-Null
    Copy-Item -Path $sourcePath -Destination $targetPath -Force
    if (-not (Test-Path $targetPath)) {
      throw "Required runtime test module missing from release stage: $relativePath"
    }
  }

  Set-Content -Path (Join-Path $ServerStage 'version.json') -Value $versionJson -Encoding UTF8
  # Place one-click installer at the root of the Server zip
  $installServerBat = Join-Path $RepoRoot 'server\ops\INSTALL-SERVER.bat'
  if (Test-Path $installServerBat) {
    Copy-Item -Path $installServerBat -Destination (Join-Path $ServerStage 'INSTALL-SERVER.bat') -Force
  }

  # Safety check: guarantee no secrets leaked into the bundle
  foreach ($forbidden in @('server\.env', 'server\sync.env')) {
    $leak = Join-Path $ServerStage $forbidden
    if (Test-Path $leak) { throw "SECURITY STOP: forbidden secret file present in stage: $forbidden" }
  }

  # 2. Stage AnchorPrintAgent bundle
  Write-Host "[build-lan-release] Staging AnchorPrintAgent v$Version..." -ForegroundColor Cyan
  $agentSrv = Join-Path $AgentStage 'server'
  New-Item -ItemType Directory -Path (Join-Path $agentSrv 'agent') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $agentSrv 'ops') -Force | Out-Null
  Copy-Item -Path (Join-Path $RepoRoot 'server\agent\print-agent.ps1') -Destination (Join-Path $agentSrv 'agent\print-agent.ps1') -Force
  Copy-Item -Path (Join-Path $RepoRoot 'server\ops\install-print-agent-task.ps1') -Destination (Join-Path $agentSrv 'ops\install-print-agent-task.ps1') -Force
  Set-Content -Path (Join-Path $AgentStage 'version.json') -Value $versionJson -Encoding UTF8
  # Place one-click installer at the root of the Print Agent zip
  $installAgentBat = Join-Path $RepoRoot 'server\ops\INSTALL-PRINT-AGENT.bat'
  if (Test-Path $installAgentBat) {
    Copy-Item -Path $installAgentBat -Destination (Join-Path $AgentStage 'INSTALL-PRINT-AGENT.bat') -Force
  }

  # 3. Compress both artifacts
  $ServerZipName = "AnchorLAN-Server-$Version.zip"
  $AgentZipName = "AnchorPrintAgent-$Version.zip"
  $ServerZipPath = Join-Path $OutDir $ServerZipName
  $AgentZipPath = Join-Path $OutDir $AgentZipName
  if (Test-Path $ServerZipPath) { Remove-Item $ServerZipPath -Force }
  if (Test-Path $AgentZipPath) { Remove-Item $AgentZipPath -Force }

  Write-Host "[build-lan-release] Creating $ServerZipName..."
  [System.IO.Compression.ZipFile]::CreateFromDirectory($ServerStage, $ServerZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
  Write-Host "[build-lan-release] Creating $AgentZipName..."
  [System.IO.Compression.ZipFile]::CreateFromDirectory($AgentStage, $AgentZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)

  # 4. Generate SHA256SUMS.txt and latest-lan.json
  $serverHash = (Get-FileHash -Path $ServerZipPath -Algorithm SHA256).Hash.ToLower()
  $agentHash = (Get-FileHash -Path $AgentZipPath -Algorithm SHA256).Hash.ToLower()
  $serverSize = (Get-Item $ServerZipPath).Length
  $agentSize = (Get-Item $AgentZipPath).Length

  $sumsPath = Join-Path $OutDir 'SHA256SUMS.txt'
  @(
    "$serverHash  $ServerZipName",
    "$agentHash  $AgentZipName"
  ) | Set-Content -Path $sumsPath -Encoding ASCII

  $manifest = [ordered]@{
    product = 'Anchor RestaurantOS LAN'
    version = $Version
    schemaVersion = $LatestSchema
    minClientVersion = '1.0.0'
    minAgentVersion = '1.0.0'
    gitBranch = [string]$GitBranch
    gitSha = [string]$GitSha
    builtAt = $BuiltAt
    artifacts = @(
      [ordered]@{ name = $ServerZipName; kind = 'server'; sizeBytes = $serverSize; sha256 = $serverHash },
      [ordered]@{ name = $AgentZipName; kind = 'print-agent'; sizeBytes = $agentSize; sha256 = $agentHash }
    )
  }
  $manifestPath = Join-Path $OutDir 'latest-lan.json'
  $manifest | ConvertTo-Json -Depth 6 | Set-Content -Path $manifestPath -Encoding UTF8

  Write-Host ""
  Write-Host "[build-lan-release] Build complete:" -ForegroundColor Green
  Write-Host "  $ServerZipPath ($([math]::Round($serverSize / 1MB, 2)) MB) sha256=$serverHash"
  Write-Host "  $AgentZipPath ($([math]::Round($agentSize / 1KB, 2)) KB) sha256=$agentHash"
  Write-Host "  $sumsPath"
  Write-Host "  $manifestPath"
} finally {
  if (Test-Path $StageRoot) {
    Remove-Item -Path $StageRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
