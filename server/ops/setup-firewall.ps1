<#
.SYNOPSIS
  Manages Windows Firewall inbound TCP port 4100 for Anchor LAN API on Private networks,
  restricted strictly to LocalSubnet. Must be run as Administrator.
#>
param(
  [int]$Port = 4100,
  [string]$RuleName = "Anchor LAN API (TCP 4100)",
  [switch]$Disable
)

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Error "Run this script as Administrator."
  exit 1
}

$existing = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
if ($existing) {
  Remove-NetFirewallRule -DisplayName $RuleName | Out-Null
}

if ($Disable) {
  Write-Host "Firewall rule '$RuleName' removed (loopback-only mode)." -ForegroundColor Yellow
  exit 0
}

New-NetFirewallRule `
  -DisplayName $RuleName `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort $Port `
  -RemoteAddress LocalSubnet `
  -Action Allow `
  -Profile Private | Out-Null

Write-Host "Firewall rule '$RuleName' enabled for Private network (LocalSubnet only) on TCP $Port." -ForegroundColor Green
