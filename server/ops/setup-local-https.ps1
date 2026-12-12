<#
.SYNOPSIS
  Generates a trusted local HTTPS certificate for Anchor LAN (for Android tablet PWA install & Wake Lock).
  Uses mkcert if installed (recommended), and prints the exact lines to add to server\.env.
#>
param(
  [string]$OutDir = "C:\ProgramData\AnchorLAN\tls",
  [string[]]$ExtraIps = @()
)

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$certFile = Join-Path $OutDir "anchor-lan.pem"
$keyFile = Join-Path $OutDir "anchor-lan-key.pem"

# Detect local IPv4 addresses automatically
$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
  Select-Object -ExpandProperty IPAddress -Unique

$hosts = @("localhost", "127.0.0.1", $env:COMPUTERNAME) + $lanIps + $ExtraIps | Select-Object -Unique

$mkcert = Get-Command mkcert -ErrorAction SilentlyContinue
if ($mkcert) {
  Write-Host "Installing local CA (if not already installed)..." -ForegroundColor Cyan
  & mkcert -install
  Write-Host "Generating certificate for: $($hosts -join ', ')" -ForegroundColor Cyan
  & mkcert -cert-file $certFile -key-file $keyFile @hosts
  $caRoot = (& mkcert -CAROOT).Trim()
  Write-Host ""
  Write-Host "Local HTTPS certificate generated!" -ForegroundColor Green
  Write-Host "Add these lines to server\.env and restart Anchor LAN:" -ForegroundColor Yellow
  Write-Host "  TLS_CERT_PATH=$certFile"
  Write-Host "  TLS_KEY_PATH=$keyFile"
  Write-Host ""
  Write-Host "To trust on Android tablets with zero browser warnings, copy and install:" -ForegroundColor Cyan
  Write-Host "  $(Join-Path $caRoot 'rootCA.pem')"
  exit 0
}

Write-Warning "mkcert is not installed on this PC."
Write-Host "Install mkcert first (requires internet once during setup): winget install FiloSottile.mkcert" -ForegroundColor Yellow
Write-Host "Then re-run: .\server\ops\setup-local-https.ps1" -ForegroundColor Cyan
exit 1
