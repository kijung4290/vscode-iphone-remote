@echo off
rem Double-click to install. Runs install.ps1 with execution policy bypass for this run only.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
pause
