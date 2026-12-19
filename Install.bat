@echo off
title Auto Install - Phy Download Manager
cd /d "%~dp0"

if exist "dist\PhyDownloadManager_Setup.exe" (
    echo Menjalankan Auto Installer Phy Download Manager...
    start "" "dist\PhyDownloadManager_Setup.exe"
    exit /b 0
)

if exist "dist\PhyDownloadManager\PhyDownloadManager.exe" (
    echo Menginstall Phy Download Manager ke AppData\Local\Programs\PhyDownloadManager...
    python installer.py
    exit /b %ERRORLEVEL%
)

echo [INFO] Paket build belum ditemukan. Membangun aplikasi terlebih dahulu...
call Build_Exe.bat
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Build gagal!
    pause
    exit /b 1
)

if exist "dist\PhyDownloadManager_Setup.exe" (
    start "" "dist\PhyDownloadManager_Setup.exe"
) else (
    python installer.py
)
