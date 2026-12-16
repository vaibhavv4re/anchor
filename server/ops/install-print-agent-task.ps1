<#
.SYNOPSIS
  Registers Anchor Print Agent as an auto-starting Windows Scheduled Task with restart-on-failure.
  Stores the dedicated device credential encrypted with Windows DPAPI; never places PINs or secrets
  in Scheduled Task arguments or process command lines.
#>
param(
  [Parameter(Mandatory = $true)][string]$ServerUrl,
  [string]$DeviceId = $env:COMPUTERNAME,
  [string]$AgentId = '',
  [string]$DeviceSecret = '',
  [string]$CredPath = "$env:ProgramData\AnchorLAN\print-agent\device-cred.json",
  [string]$TaskName = "AnchorPrintAgent"
)

$ErrorActionPreference = 'Stop'
if (-not $AgentId) { $AgentId = $DeviceId }

if ($DeviceSecret) {
  $secureSecret = ConvertTo-SecureString -String $DeviceSecret -AsPlainText -Force
} else {
  $secureSecret = Read-Host "Enter provisioned Device Secret for Print Agent '$DeviceId'" -AsSecureString
}

$credDir = Split-Path -Parent $CredPath
if (-not (Test-Path $credDir)) {
  New-Item -ItemType Directory -Path $credDir -Force | Out-Null
}

# DPAPI-encrypted secret (bound to current Windows user + machine)
$protectedSecret = ConvertFrom-SecureString -SecureString $secureSecret
$credPayload = @{
  deviceId = $DeviceId
  agentId = $AgentId
  protectedSecret = $protectedSecret
  updatedAt = (Get-Date).ToString('o')
} | ConvertTo-Json -Compress

Set-Content -Path $CredPath -Value $credPayload -Encoding UTF8 -Force

# Restrict credential file ACLs to the installing Windows user (+ SYSTEM / Administrators)
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$acl = Get-Acl -Path $CredPath
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRule($rule) | Out-Null }
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUser, "FullControl", "Allow")))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("NT AUTHORITY\SYSTEM", "FullControl", "Allow")))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("BUILTIN\Administrators", "FullControl", "Allow")))
Set-Acl -Path $CredPath -AclObject $acl

$agentScript = (Resolve-Path (Join-Path $PSScriptRoot "..\agent\print-agent.ps1")).Path
$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$agentScript`" -ServerUrl `"$ServerUrl`" -DeviceId `"$DeviceId`" -CredPath `"$CredPath`""

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Scheduled Task '$TaskName' registered for DeviceId='$DeviceId' (DPAPI-protected) -> $ServerUrl" -ForegroundColor Green
Write-Host "Start it now with: Start-ScheduledTask -TaskName '$TaskName'" -ForegroundColor Cyan
