@echo off
title ApexGet Portable Download Manager
cd /d "%~dp0"

echo ===================================================
echo   ApexGet Portable Download Manager
echo   Menjalankan aplikasi portable...
echo ===================================================

python --version >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Python tidak terdeteksi di sistem PATH!
    echo Silakan install Python 3.10+ atau gunakan Python portable.
    pause
    exit /b 1
)

python -c "import websockets, pystray, PIL" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [INFO] Menyiapkan modul websockets, pystray, pillow...
    python -m pip install websockets pystray pillow
)

python main.py
if %ERRORLEVEL% NEQ 0 (
    pause
)
