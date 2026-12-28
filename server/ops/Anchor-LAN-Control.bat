@echo off
setlocal
title Anchor LAN Control
set "SCRIPT=C:\AnchorLAN\app\current\server\ops\Anchor-LAN-Control.ps1"
if not exist "%SCRIPT%" (
  echo Anchor LAN Control script not found: %SCRIPT%
  echo Install the release containing Anchor LAN Control first.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%"
