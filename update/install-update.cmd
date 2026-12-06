@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-update.ps1" %*
echo.
pause
