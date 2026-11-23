@echo off
title Hentikan ApexGet Download Manager
cd /d "%~dp0"

echo ===================================================
echo   Menghentikan ApexGet Download Manager...
echo ===================================================

for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":9614" ^| findstr "LISTENING"') do (
    echo Menghentikan proses dengan PID: %%a...
    taskkill /f /pid %%a >nul 2>&1
)

echo.
echo ApexGet telah berhasil dihentikan.
timeout /t 2 >nul
