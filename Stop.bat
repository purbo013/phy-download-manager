@echo off
title Hentikan Phy Download Manager
cd /d "%~dp0"

echo ===================================================
echo   Menghentikan Phy Download Manager...
echo ===================================================

for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":9614" ^| findstr "LISTENING"') do (
    echo Menghentikan proses dengan PID: %%a...
    taskkill /f /pid %%a >nul 2>&1
)

echo.
echo Phy Download Manager telah berhasil dihentikan.
timeout /t 2 >nul
