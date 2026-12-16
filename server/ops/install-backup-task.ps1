<#
.SYNOPSIS
  Registers daily automated PostgreSQL backup Scheduled Task (AnchorLANBackup).
  Must be run as Administrator.
#>
param(
  [string]$TaskName = "AnchorLANBackup",
  [string]$At = "03:30",
  [string]$DataRoot = "C:\ProgramData\AnchorLAN"
)

$ErrorActionPreference = 'Stop'
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Error "Run this script as Administrator."
  exit 1
}

$backupScript = (Resolve-Path (Join-Path $PSScriptRoot "backup-postgres.ps1")).Path
$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$backupScript`" -DataRoot `"$DataRoot`""

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Scheduled Task '$TaskName' registered (Daily at $At)." -ForegroundColor Green
