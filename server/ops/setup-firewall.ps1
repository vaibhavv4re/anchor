<#
.SYNOPSIS
  Opens Windows Firewall inbound TCP port 4100 for Anchor LAN API on Private networks.
  Must be run from an elevated (Administrator) PowerShell prompt.
#>
param(
  [int]$Port = 4100,
  [string]$RuleName = "Anchor LAN API (TCP 4100)"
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

New-NetFirewallRule `
  -DisplayName $RuleName `
  -Direction Inbound `
  -Protocol TCP `
  -LocalPort $Port `
  -Action Allow `
  -Profile Private | Out-Null

Write-Host "Firewall rule '$RuleName' enabled for Private network on TCP $Port." -ForegroundColor Green
