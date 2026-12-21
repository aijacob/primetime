@echo off
rem Double-click to install primetime on this PC (or run it again to repair or update).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
pause
