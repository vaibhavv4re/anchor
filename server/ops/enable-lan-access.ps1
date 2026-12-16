<#
.SYNOPSIS
  Explicitly enables or disables LAN access for Anchor LAN Server.
  Default server installation remains loopback-only (127.0.0.1) until this script is run with -Enable.
#>
param(
  [switch]$Enable,
  [switch]$Disable,
  [string]$LanIp = '',
  [int]$Port = 4100,
  [string]$DataRoot = 'C:\ProgramData\AnchorLAN',
  [string]$RepoServerDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
)

$ErrorActionPreference = 'Stop'

if (-not $Enable -and -not $Disable) {
  throw "Explicit action required: pass -Enable to expose Anchor LAN on the private subnet, or -Disable to revert to loopback-only."
}
if ($Enable -and $Disable) {
  throw "Cannot pass both -Enable and -Disable."
}

function Test-PrivateIpv4([string]$ip) {
  return ($ip -match '^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$') -or
         ($ip -match '^192\.168\.\d{1,3}\.\d{1,3}$') -or
         ($ip -match '^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$')
}

function Update-EnvFile([string]$path, [hashtable]$updates) {
  if (-not (Test-Path $path)) { return }
  $lines = @(Get-Content -Path $path)
  $seen = @{}
  $out = @()
  foreach ($line in $lines) {
    if ($line -match '^([A-Za-z0-9_]+)=') {
      $k = $Matches[1]
      if ($updates.ContainsKey($k)) {
        $out += "$k=$($updates[$k])"
        $seen[$k] = $true
        continue
      }
    }
    $out += $line
  }
  foreach ($k in $updates.Keys) {
    if (-not $seen.ContainsKey($k)) {
      $out += "$k=$($updates[$k])"
    }
  }
  Set-Content -Path $path -Value $out -Encoding ASCII
}

$cfgEnvPath = Join-Path $DataRoot 'config\server.env'
$repoEnvPath = Join-Path $RepoServerDir '.env'

if ($Disable) {
  Update-EnvFile $cfgEnvPath @{ HOST = '127.0.0.1'; PORT = "$Port"; ALLOW_LAN_BIND = 'false' }
  Update-EnvFile $repoEnvPath @{ HOST = '127.0.0.1'; PORT = "$Port"; ALLOW_LAN_BIND = 'false' }
  & (Join-Path $PSScriptRoot 'setup-firewall.ps1') -Port $Port -Disable
  Write-Host "[anchor-lan] LAN access disabled. Server reverted to loopback-only (127.0.0.1:$Port)." -ForegroundColor Yellow
  exit 0
}

if (-not $LanIp) {
  $privProfile = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Private' } | Select-Object -First 1
  if ($privProfile) {
    $cand = Get-NetIPAddress -InterfaceIndex $privProfile.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { Test-PrivateIpv4 $_.IPAddress } |
      Select-Object -First 1
    if ($cand) { $LanIp = $cand.IPAddress }
  }
}

if (-not $LanIp -or -not (Test-PrivateIpv4 $LanIp)) {
  throw "Could not find a valid Private RFC1918 LAN IPv4 address. Ensure the network is set to Private or pass -LanIp explicitly."
}

Update-EnvFile $cfgEnvPath @{ HOST = $LanIp; PORT = "$Port"; ALLOW_LAN_BIND = 'true' }
Update-EnvFile $repoEnvPath @{ HOST = $LanIp; PORT = "$Port"; ALLOW_LAN_BIND = 'true' }
& (Join-Path $PSScriptRoot 'setup-firewall.ps1') -Port $Port

Write-Host "[anchor-lan] LAN access enabled on $LanIp`:$Port (LocalSubnet firewall restricted)." -ForegroundColor Green
Write-Host "  Captain Tablet URL : http://$LanIp`:$Port/captain" -ForegroundColor Cyan
Write-Host "  POS / Admin URL    : http://$LanIp`:$Port/app" -ForegroundColor Cyan
Write-Host "  Printers Admin URL : http://$LanIp`:$Port/printers" -ForegroundColor Cyan
