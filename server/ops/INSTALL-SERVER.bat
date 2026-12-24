@echo off
setlocal EnableDelayedExpansion
title Anchor RestaurantOS - Main Server Setup

:: Self-elevate to Administrator if not already running elevated
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo.
echo ========================================================
echo   Anchor RestaurantOS - Main LAN Server Setup
echo ========================================================
echo.
echo This wizard will set up this PC as your main Anchor server.
echo Keep this window open until it finishes.
echo.

set "ROOT=%~dp0"
if exist "%ROOT%server\ops\bootstrap-postgres.ps1" (
  set "OPS=%ROOT%server\ops"
) else (
  set "OPS=%~dp0"
)

:: 1. Check system-wide Node.js
where node >nul 2>&1
if %errorlevel% neq 0 (
  echo [ERROR] Node.js is NOT installed on this PC.
  echo Please install Node.js 22.21.1 LTS ^(Node 22.x, Windows Installer .msi, 64-bit^) from https://nodejs.org
  echo Keep the default install folder ^(C:\Program Files\nodejs\^), then double-click this file again.
  echo.
  pause
  exit /b 1
)

echo [1/6] Setting up local PostgreSQL database...
echo       ^(PostgreSQL 16.8 is downloaded and installed automatically if missing.^)
echo       ^(You may enter a database password, or press Enter to auto-generate one.^)
powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\bootstrap-postgres.ps1" -PromptSuperuserPassword
if %errorlevel% neq 0 (
  echo.
  echo [ERROR] Database setup failed. Please check the message above.
  pause
  exit /b 1
)

echo.
echo [2/6] Opening Windows Firewall for restaurant LAN devices (port 4100)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\setup-firewall.ps1"
if %errorlevel% neq 0 (
  echo [WARNING] Firewall rule setup reported an issue. You may need to allow port 4100 manually.
)

echo.
echo [3/6] Enabling LAN access so other PCs and tablets can connect...
powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\enable-lan-access.ps1"
if %errorlevel% neq 0 (
  echo [WARNING] enable-lan-access reported an issue. Check server\config\server.env if needed.
)

echo.
set /p "DO_RESTORE=[4/6] Do you have a backup file (.dump) to restore your menu/staff now? (Y/N): "
if /I "%DO_RESTORE%"=="Y" (
  set /p "DUMP_PATH=Drag and drop the .dump file here (or paste full path) and press Enter: "
  set "DUMP_PATH=!DUMP_PATH:"=!"
  if exist "!DUMP_PATH!" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\restore-postgres.ps1" -DumpFile "!DUMP_PATH!"
    if !errorlevel! neq 0 (
      echo [WARNING] Backup restore reported an error. Check the output above.
    )
  ) else (
    echo [WARNING] File not found: !DUMP_PATH! — skipping restore.
  )
) else (
  echo       Skipping backup restore (you can restore anytime later with restore-postgres.ps1).
)

echo.
echo [5/6] Installing auto-start services (server + daily backup)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\install-server-task.ps1"
if %errorlevel% neq 0 (
  echo [ERROR] Could not register AnchorLANServer auto-start task.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%OPS%\install-backup-task.ps1"
echo       Disabling sleep and hibernate on AC power so LAN devices stay connected...
powercfg /change standby-timeout-ac 0 >nul 2>&1
powercfg /change hibernate-timeout-ac 0 >nul 2>&1
if %errorlevel% neq 0 (
  echo [WARNING] Could not update power settings automatically. Set Sleep to Never in Windows Settings.
)
Start-ScheduledTask -TaskName "AnchorLANServer"

echo.
echo [6/6] Waiting for Anchor LAN Server to start...
powershell -NoProfile -Command "for ($i=0; $i -lt 20; $i++) { try { $r = Invoke-RestMethod 'http://127.0.0.1:4100/health/compatibility' -TimeoutSec 2; Write-Host ('  OK! Server v' + $r.serverVersion + ' schema=' + $r.schemaVersion) -ForegroundColor Green; exit 0 } catch { Start-Sleep -Seconds 1 } }; Write-Host '  Server did not answer yet — check C:\ProgramData\AnchorLAN\logs' -ForegroundColor Yellow"

echo.
echo ========================================================
echo   SETUP COMPLETE!
echo ========================================================
echo On this PC:        http://127.0.0.1:4100/app
echo Printer Setup:     http://127.0.0.1:4100/printers
echo Other PCs/Tablets: Use this PC's Wi-Fi/LAN IP address:
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /C:"IPv4"') do (
  set "IP=%%a"
  set "IP=!IP: =!"
  echo   Desktops: http://!IP!:4100/app
  echo   Tablets:  http://!IP!:4100/captain
)
echo.
start "" "http://127.0.0.1:4100/app"
pause
