<#
.SYNOPSIS
  Registers Anchor Print Agent as an auto-starting Windows Scheduled Task with restart-on-failure.
  Run on each Windows PC that has an 80mm USB thermal printer attached.
#>
param(
  [Parameter(Mandatory = $true)][string]$ServerUrl,
  [Parameter(Mandatory = $true)][string]$AgentId,
  [Parameter(Mandatory = $true)][string]$Pin,
  [string]$TaskName = "AnchorPrintAgent"
)

$agentScript = (Resolve-Path (Join-Path $PSScriptRoot "..\agent\print-agent.ps1")).Path
$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$agentScript`" -ServerUrl `"$ServerUrl`" -AgentId `"$AgentId`" -Pin `"$Pin`""

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Scheduled Task '$TaskName' registered for AgentId='$AgentId' -> $ServerUrl" -ForegroundColor Green
Write-Host "Start it now with: Start-ScheduledTask -TaskName '$TaskName'" -ForegroundColor Cyan
