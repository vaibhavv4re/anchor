param()
$ErrorActionPreference = "Stop"
$source = Join-Path $PSScriptRoot "Start-AnchorPrintAgent.ps1"
if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing Start-AnchorPrintAgent.ps1 beside this installer." }
$targetDir = Join-Path $env:ProgramData "AnchorLAN\print-agent\tools"
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
$target = Join-Path $targetDir "Start-AnchorPrintAgent.ps1"
Copy-Item -LiteralPath $source -Destination $target -Force
$desktop = [Environment]::GetFolderPath("CommonDesktopDirectory")
if ([string]::IsNullOrWhiteSpace($desktop) -or !(Test-Path $desktop)) { $desktop = [Environment]::GetFolderPath("Desktop") }
$shortcutPath = Join-Path $desktop "Anchor Print Agent - Start and Status.lnk"
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$target`""
$shortcut.WorkingDirectory = $targetDir
$shortcut.Description = "Check Anchor Print Agent status and start the existing agent if stopped."
$shortcut.WindowStyle = 1
$shortcut.Save()
Write-Host "Installed desktop shortcut: $shortcutPath" -ForegroundColor Green
Write-Host "Script location: $target"
Write-Host "No scheduled task, agent credentials, printer settings or server configuration was changed."
