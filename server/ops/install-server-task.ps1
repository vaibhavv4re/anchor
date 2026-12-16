<#
.SYNOPSIS
  Idempotently registers AnchorLANServer as an auto-starting Windows Scheduled Task (AtStartup)
  with resolved node.exe path and restart-on-failure supervision. Must be run as Administrator.
#>
param(
  [string]$TaskName = "AnchorLANServer",
  [string]$DataRoot = "C:\ProgramData\AnchorLAN",
  [string]$NodeExe = "",
  [switch]$AllowUserProfileNode
)

$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Error "Run this script as Administrator."
  exit 1
}

if (-not $NodeExe) {
  $cmd = Get-Command node -ErrorAction Stop
  $NodeExe = $cmd.Source
}
if (-not (Test-Path $NodeExe)) {
  throw "Resolved node.exe does not exist: $NodeExe"
}
if ($env:USERPROFILE -and $NodeExe.StartsWith($env:USERPROFILE, [System.StringComparison]::OrdinalIgnoreCase) -and -not $AllowUserProfileNode) {
  throw "node.exe is installed inside a per-user profile ($NodeExe) which NT AUTHORITY\SYSTEM cannot reliably access. Install Node.js system-wide (C:\Program Files\nodejs\node.exe) or pass -AllowUserProfileNode."
}

$startScript = (Resolve-Path (Join-Path $PSScriptRoot "start-anchor-lan.ps1")).Path
$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`" -DataRoot `"$DataRoot`" -NodeExe `"$NodeExe`""

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Scheduled Task '$TaskName' registered (NodeExe='$NodeExe', AtStartup, RestartCount=999)." -ForegroundColor Green
