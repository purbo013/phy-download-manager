import os
import sys
import shutil
import subprocess
from pathlib import Path
from typing import List, Dict, Any

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))

BROWSERS_CATALOG = [
    {
        "id": "chrome",
        "name": "Google Chrome",
        "engine": "chromium",
        "extensions_url": "chrome://extensions/",
        "paths": [
            r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
            r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe",
            r"%LocalAppData%\Google\Chrome\Application\chrome.exe",
        ],
    },
    {
        "id": "edge",
        "name": "Microsoft Edge",
        "engine": "chromium",
        "extensions_url": "edge://extensions/",
        "paths": [
            r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe",
            r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe",
            r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe",
        ],
    },
    {
        "id": "brave",
        "name": "Brave Browser",
        "engine": "chromium",
        "extensions_url": "brave://extensions/",
        "paths": [
            r"%ProgramFiles%\BraveSoftware\Brave-Browser\Application\brave.exe",
            r"%ProgramFiles(x86)%\BraveSoftware\Brave-Browser\Application\brave.exe",
            r"%LocalAppData%\BraveSoftware\Brave-Browser\Application\brave.exe",
        ],
    },
    {
        "id": "opera",
        "name": "Opera / Opera GX",
        "engine": "chromium",
        "extensions_url": "opera://extensions/",
        "paths": [
            r"%LocalAppData%\Programs\Opera\opera.exe",
            r"%LocalAppData%\Programs\Opera GX\opera.exe",
            r"%ProgramFiles%\Opera\opera.exe",
        ],
    },
    {
        "id": "vivaldi",
        "name": "Vivaldi",
        "engine": "chromium",
        "extensions_url": "vivaldi://extensions/",
        "paths": [
            r"%LocalAppData%\Vivaldi\Application\vivaldi.exe",
            r"%ProgramFiles%\Vivaldi\Application\vivaldi.exe",
        ],
    },
    {
        "id": "firefox",
        "name": "Mozilla Firefox",
        "engine": "firefox",
        "extensions_url": "about:debugging#/runtime/this-firefox",
        "paths": [
            r"%ProgramFiles%\Mozilla Firefox\firefox.exe",
            r"%ProgramFiles(x86)%\Mozilla Firefox\firefox.exe",
            r"%LocalAppData%\Mozilla Firefox\firefox.exe",
        ],
    },
]


def ensure_extension_dir() -> Path:
    """Ensures browser-extension folder on disk next to the app stays synced with the bundle."""
    target_dir = BASE_DIR / "browser-extension"
    bundled_dir = BUNDLE_DIR / "browser-extension"
    if bundled_dir.exists() and bundled_dir.resolve() != target_dir.resolve():
        shutil.copytree(bundled_dir, target_dir, dirs_exist_ok=True)
    return target_dir


def detect_browsers() -> List[Dict[str, Any]]:
    results = []
    for b in BROWSERS_CATALOG:
        found_exe = ""
        for raw_p in b["paths"]:
            expanded = os.path.expandvars(raw_p)
            if os.path.exists(expanded):
                found_exe = expanded
                break
        results.append({
            "id": b["id"],
            "name": b["name"],
            "engine": b["engine"],
            "extensions_url": b["extensions_url"],
            "installed": bool(found_exe),
            "exe_path": found_exe,
        })
    return results


def _launch_visible(cmd: List[str]):
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 1  # SW_SHOWNORMAL
        subprocess.Popen(
            cmd,
            startupinfo=si,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP
        )
    else:
        subprocess.Popen(cmd)


def inject_extension_to_browser(browser_id: str, mode: str = "launch_with_ext") -> Dict[str, Any]:
    browsers = {b["id"]: b for b in detect_browsers()}
    target = browsers.get(browser_id)
    if not target:
        return {"success": False, "message": f"Browser '{browser_id}' tidak dikenali."}
    if not target["installed"]:
        return {"success": False, "message": f"{target['name']} tidak ditemukan di komputer ini."}

    ext_dir = ensure_extension_dir()
    if not ext_dir.exists():
        return {"success": False, "message": "Folder browser-extension tidak ditemukan."}

    exe = target["exe_path"]

    if mode == "launch_with_ext" and target["engine"] == "chromium":
        # Launch Chromium browser with extension loaded directly
        _launch_visible([exe, f"--load-extension={str(ext_dir)}", target["extensions_url"]])
        return {
            "success": True,
            "message": f"{target['name']} dibuka dengan ekstensi Phy Downloader aktif! (Jika browser sudah terbuka sebelumnya, tutup semua jendela {target['name']} lalu klik lagi, atau gunakan 'Load unpacked' ke folder: {ext_dir})",
            "extension_path": str(ext_dir)
        }

    # Open browser's extensions/debugging page + open extension folder in Explorer
    _launch_visible([exe, target["extensions_url"]])
    if os.name == "nt":
        import ctypes
        ctypes.windll.shell32.ShellExecuteW(None, "open", str(ext_dir), None, None, 1)

    hint = (
        "Aktifkan 'Developer mode' lalu klik 'Load unpacked' dan pilih folder browser-extension yang baru dibuka."
        if target["engine"] == "chromium"
        else "Klik 'Load Temporary Add-on...' lalu pilih manifest.json di folder browser-extension."
    )
    return {
        "success": True,
        "message": f"Halaman ekstensi {target['name']} dan folder ekstensi sudah dibuka. {hint}",
        "extension_path": str(ext_dir)
    }
