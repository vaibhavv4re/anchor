@echo off
setlocal EnableDelayedExpansion
title Anchor RestaurantOS - Print Agent Setup

:: Self-elevate to Administrator if not already running elevated
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting Administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo.
echo ========================================================
echo   Anchor RestaurantOS - Print Agent Setup
echo ========================================================
echo.
echo Run this on each PC that has a TVS printer plugged in
echo (Kitchen PC, Bar PC, or Cashier PC).
echo.

set "ROOT=%~dp0"
if exist "%ROOT%server\ops\install-print-agent-task.ps1" (
  set "SCRIPT=%ROOT%server\ops\install-print-agent-task.ps1"
) else (
  set "SCRIPT=%~dp0install-print-agent-task.ps1"
)

set /p "SERVER_URL=Enter Main Server URL (example: http://192.168.1.50:4100): "
if "%SERVER_URL%"=="" (
  echo [ERROR] Server URL is required.
  pause
  exit /b 1
)

set /p "DEVICE_ID=Enter this PC's Printer Name (example: KITCHEN-PC, BAR-PC, CASHIER-PC) [%COMPUTERNAME%]: "
if "%DEVICE_ID%"=="" set "DEVICE_ID=%COMPUTERNAME%"

echo.
echo Next, you will be asked for the Device Secret you copied from:
echo   %SERVER_URL%/printers
echo (Typing is hidden for security — right-click to paste, then press Enter.)
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -ServerUrl "%SERVER_URL%" -DeviceId "%DEVICE_ID%"
if %errorlevel% neq 0 (
  echo.
  echo [ERROR] Print Agent setup failed. Check the message above.
  pause
  exit /b 1
)

echo.
echo Disabling sleep and hibernate on AC power so printing stays online...
powercfg /change standby-timeout-ac 0 >nul 2>&1
powercfg /change hibernate-timeout-ac 0 >nul 2>&1

echo.
echo ========================================================
echo   PRINT AGENT INSTALLED!
echo ========================================================
echo Open %SERVER_URL%/printers on your Main PC to confirm
echo '%DEVICE_ID%' shows ONLINE, then map its printer queue.
echo.
pause
