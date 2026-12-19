@echo off
title Build Phy Download Manager (.exe Standalone)
cd /d "%~dp0"

echo ===================================================
echo   Building Phy Download Manager Standalone (.exe)
echo ===================================================

python -c "import PIL, PyInstaller, webview, pystray" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo [INFO] Menginstall dependensi build...
    python -m pip install pyinstaller pywebview pystray pillow websockets
)

echo [1/3] Membuat ikon aplikasi...
python -c "from PIL import Image, ImageDraw; img=Image.new('RGBA',(256,256),(0,0,0,0)); d=ImageDraw.Draw(img); d.rounded_rectangle([16,16,240,240],radius=56,fill=(37,99,235,255)); d.rectangle([108,60,148,144],fill=(255,255,255,255)); d.polygon([(68,132),(188,132),(128,200)],fill=(255,255,255,255)); img.save('phy_icon.ico',format='ICO',sizes=[(256,256),(64,64),(32,32),(16,16)])"

echo [2/3] Menjalankan PyInstaller...
python -m PyInstaller --noconfirm --clean --windowed --onedir ^
    --name "PhyDownloadManager" ^
    --icon "phy_icon.ico" ^
    --add-data "ui;ui" ^
    --add-data "browser-extension;browser-extension" ^
    --add-data "version.json;." ^
    --collect-submodules uvicorn ^
    --collect-submodules fastapi ^
    --collect-submodules starlette ^
    --collect-submodules aiosqlite ^
    --collect-submodules httpx ^
    --collect-submodules pystray ^
    --collect-submodules webview ^
    --hidden-import websockets ^
    --hidden-import winreg ^
    main.py

if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Build gagal!
    exit /b 1
)

echo [3/3] Menyalin yt-dlp dan ffmpeg portable ke dist\PhyDownloadManager\bin\ ...
if not exist "dist\PhyDownloadManager\bin" mkdir "dist\PhyDownloadManager\bin"
for /f "delims=" %%i in ('where yt-dlp.exe 2^>nul') do (
    copy /Y "%%i" "dist\PhyDownloadManager\bin\yt-dlp.exe" >nul
    goto :got_ytdlp
)
:got_ytdlp
for /f "delims=" %%i in ('where ffmpeg.exe 2^>nul') do (
    copy /Y "%%i" "dist\PhyDownloadManager\bin\ffmpeg.exe" >nul
    goto :got_ffmpeg
)
:got_ffmpeg
if not exist "dist\PhyDownloadManager\data" mkdir "dist\PhyDownloadManager\data"
if not exist "dist\PhyDownloadManager\downloads" mkdir "dist\PhyDownloadManager\downloads"

echo [4/4] Membuat Auto Installer (PhyDownloadManager_Setup.exe)...
python -c "import pathlib, zipfile; src=pathlib.Path('dist/PhyDownloadManager'); zf=zipfile.ZipFile('PhyDownloadManager_payload.zip','w',zipfile.ZIP_DEFLATED); [zf.write(p, p.relative_to(src)) for p in src.rglob('*') if p.is_file()]; zf.close()"
python -m PyInstaller --noconfirm --clean --windowed --onefile ^
    --name "PhyDownloadManager_Setup" ^
    --icon "phy_icon.ico" ^
    --add-data "PhyDownloadManager_payload.zip;." ^
    --add-data "version.json;." ^
    --hidden-import winreg ^
    installer.py
if exist "PhyDownloadManager_payload.zip" del /Q "PhyDownloadManager_payload.zip"
if exist "build" rmdir /s /q "build"

echo.
echo ===================================================
echo   BUILD SELESAI!
echo   Output App  : dist\PhyDownloadManager\PhyDownloadManager.exe
echo   Auto Setup  : dist\PhyDownloadManager_Setup.exe
echo ===================================================
