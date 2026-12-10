@echo off
title Phy Download Manager - Updater
cd /d "%~dp0"

echo ===================================================
echo   Phy Download Manager - Update Manager
echo ===================================================
echo Direktori data (riwayat unduhan dan konfigurasi)
echo akan selalu aman dan tidak akan terhapus.
echo ---------------------------------------------------

if exist ".git" (
    echo Memeriksa pembaruan dari Git repository...
    git fetch
    git status -uno
    echo.
    set /p CONFIRM="Terapkan pembaruan sekarang? (Y/N): "
    if /i "%CONFIRM%"=="Y" (
        echo Menerapkan update...
        git pull --ff-only
        echo.
        echo Pembaruan selesai! Silakan jalankan kembali Run.bat.
    ) else (
        echo Pembaruan dibatalkan.
    )
) else (
    echo [INFO] Aplikasi berjalan dalam mode folder portable mandiri.
    echo Anda dapat memperbarui file source code kapan saja
    echo tanpa khawatir kehilangan database 'data\downloads.db'.
    echo.
    echo Ingin menginisialisasi Git remote untuk auto-sync pembaruan?
    echo (Jalankan: git remote add origin ^<URL-REPO^>)
)

echo.
pause
