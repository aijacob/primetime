@echo off
rem Double-click to put primetime on primetime.oldport.ae through a free Cloudflare Tunnel.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-tunnel.ps1" %*
echo.
pause
