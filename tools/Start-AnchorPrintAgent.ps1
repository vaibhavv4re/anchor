param([int]$StartWaitSeconds = 12)
$ErrorActionPreference = "Stop"
$Host.UI.RawUI.WindowTitle = "Anchor Print Agent - Status and Recovery"
$logRoot = Join-Path $env:ProgramData "AnchorLAN\print-agent\logs"
New-Item -ItemType Directory -Path $logRoot -Force | Out-Null
$logPath = Join-Path $logRoot "desktop-recovery.log"
function Write-Status([string]$Message, [ConsoleColor]$Color = [ConsoleColor]::Gray) {
  Write-Host $Message -ForegroundColor $Color
  Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format s) $Message" -Encoding UTF8
}
function Get-AgentTask {
  $tasks = @(Get-ScheduledTask -ErrorAction Stop | Where-Object {
    ($_.Actions | Where-Object {
      (($_.Execute -match "powershell|pwsh") -and ($_.Arguments -match "print-agent\.ps1")) -or
      ($_.Execute -match "print-agent\.ps1")
    }).Count -gt 0
  })
  if ($tasks.Count -eq 0) { $tasks = @(Get-ScheduledTask -TaskName "AnchorPrintAgent" -ErrorAction SilentlyContinue) }
  if ($tasks.Count -eq 0) { throw "Could not find the existing scheduled task that launches print-agent.ps1. No task was changed." }
  if ($tasks.Count -gt 1) {
    $preferred = @($tasks | Where-Object { $_.TaskName -match "Anchor.*Print.*Agent" })
    if ($preferred.Count -eq 1) { return $preferred[0] }
    throw "Found multiple print-agent tasks: $($tasks.TaskName -join ', '). Ask an administrator to identify the correct task."
  }
  return $tasks[0]
}
function Get-ServerUrl($Task) {
  foreach ($action in $Task.Actions) {
    if ($action.Arguments -match '(?i)-ServerUrl\s+["'']?(https?://[^\s"'']+)') { return $Matches[1].TrimEnd("/") }
    if ($action.Arguments -match '(?i)-ServerUrl[:=](https?://[^\s"'']+)') { return $Matches[1].TrimEnd("/") }
  }
  return "http://AC-HALL:4100"
}
Clear-Host
Write-Host "ANCHOR PRINT AGENT - RECOVERY CHECK" -ForegroundColor Cyan
Write-Host "Computer: $env:COMPUTERNAME"
try {
  $task = Get-AgentTask
  $serverUrl = Get-ServerUrl $task
  Write-Status "Task found: $($task.TaskName)" Green
  Write-Status "Server: $serverUrl"
  if ($task.State -ne "Running") {
    Write-Status "Agent is stopped. Starting existing scheduled task..." Yellow
    Start-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath
    Start-Sleep -Seconds $StartWaitSeconds
    $task = Get-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath
  } else { Write-Status "Scheduled task state: Running" Green }
  $uri = [Uri]$serverUrl
  $port = if ($uri.IsDefaultPort) { if ($uri.Scheme -eq "https") {443} else {80} } else {$uri.Port}
  $serverReachable = $false
  try { $serverReachable = Test-NetConnection -ComputerName $uri.DnsSafeHost -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue } catch {}
  if ($serverReachable) { Write-Status "Anchor server reachable: $($uri.DnsSafeHost):$port" Green }
  else { Write-Status "ANCHOR SERVER UNREACHABLE: $($uri.DnsSafeHost):$port" Red }
  $agentProcesses = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match "print-agent\.ps1" })
  if ($agentProcesses.Count -gt 0) { Write-Status "PRINT AGENT PROCESS: RUNNING ($($agentProcesses.Count) process)" Green }
  else { Write-Status "PRINT AGENT PROCESS: NOT DETECTED" Red }
  try {
    $printers = @(Get-Printer -ErrorAction Stop)
    if ($printers.Count -eq 0) { Write-Status "No Windows printers are installed on this PC." Yellow }
    foreach ($printer in $printers) {
      $state = [string]$printer.PrinterStatus
      $color = if ($state -match "Normal|Idle|Printing") { [ConsoleColor]::Green } else { [ConsoleColor]::Yellow }
      Write-Status "Printer: $($printer.Name) | Status: $state | Port: $($printer.PortName)" $color
    }
  } catch { Write-Status "Could not read Windows printer status: $($_.Exception.Message)" Yellow }
  Write-Host ""
  if ($agentProcesses.Count -gt 0 -and $serverReachable) {
    Write-Host "LOCAL CHECK PASSED - agent process is running and server is reachable." -ForegroundColor Green
    Write-Host "This does not independently confirm a recent server-side agent heartbeat."
  } else { Write-Host "ACTION REQUIRED - see messages above." -ForegroundColor Red }
} catch { Write-Status "RECOVERY CHECK FAILED: $($_.Exception.Message)" Red }
Write-Host ""
Write-Host "Diagnostic log: $logPath"
Write-Host "Press any key to close..."
$null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
