import asyncio
import os
import sys
from typing import Dict

from fastapi import APIRouter, Body, HTTPException, Request

from core.browser_integrator import detect_browsers, ensure_extension_dir, inject_extension_to_browser
from core.database import db
from core.deps import get_deps_status, update_ffmpeg, update_ytdlp
from core.logger import LOG_FILE, clear_logs, log_error, read_recent_logs
from core.updater import Updater
from server.runtime import BASE_DIR, queue_mgr
from server.schemas import AutoStartReq, BrowserInjectReq, ClientLogReq

router = APIRouter()


@router.get("/api/settings")
async def get_settings():
    return await db.get_settings()


@router.post("/api/settings")
async def save_settings(settings: Dict[str, str] = Body(...)):
    await db.update_settings({k: str(v) for k, v in settings.items()})
    if "speed_limit_kbps" in settings:
        queue_mgr.update_speed_limit(int(settings["speed_limit_kbps"] or 0))
    if "max_concurrent_downloads" in settings:
        asyncio.create_task(queue_mgr._check_queue())
    return {"success": True}


@router.get("/api/settings/autostart")
async def get_autostart_status():
    if os.name != "nt":
        return {"supported": False, "enabled": False}
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_READ) as key:
            for name in ("PhyDownloadManager", "PhyDownloader"):
                try:
                    val, _ = winreg.QueryValueEx(key, name)
                    if val:
                        return {"supported": True, "enabled": True}
                except FileNotFoundError:
                    continue
            return {"supported": True, "enabled": False}
    except Exception:
        return {"supported": True, "enabled": False}


@router.post("/api/settings/autostart")
async def set_autostart_status(req: AutoStartReq):
    if os.name != "nt":
        return {"success": False, "message": "Hanya didukung di Windows."}
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE) as key:
            try:
                winreg.DeleteValue(key, "PhyDownloader")
            except FileNotFoundError:
                pass
            if req.enabled:
                if getattr(sys, "frozen", False):
                    cmd = f'"{sys.executable}" --tray'
                else:
                    py_exe = sys.executable
                    pyw_exe = py_exe.replace("python.exe", "pythonw.exe")
                    runner = pyw_exe if os.path.exists(pyw_exe) else py_exe
                    cmd = f'"{runner}" "{BASE_DIR / "main.py"}" --tray'
                winreg.SetValueEx(key, "PhyDownloadManager", 0, winreg.REG_SZ, cmd)
            else:
                try:
                    winreg.DeleteValue(key, "PhyDownloadManager")
                except FileNotFoundError:
                    pass
        return {"success": True, "enabled": req.enabled}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/api/browsers")
async def list_browsers():
    ext_dir = ensure_extension_dir()
    return {
        "extension_path": str(ext_dir),
        "browsers": detect_browsers(),
    }


@router.post("/api/browsers/inject")
async def inject_browser_extension(req: BrowserInjectReq):
    return inject_extension_to_browser(req.browser_id, mode=req.mode or "launch_with_ext")


@router.post("/api/browsers/open-ext-folder")
async def open_extension_folder():
    ext_dir = ensure_extension_dir()
    if os.name == "nt" and ext_dir.exists():
        import ctypes
        ctypes.windll.shell32.ShellExecuteW(None, "open", str(ext_dir), None, None, 1)
        return {"success": True, "path": str(ext_dir)}
    return {"success": False, "message": "Folder ekstensi tidak ditemukan."}


@router.get("/api/logs")
async def get_error_logs(limit: int = 250):
    lines = read_recent_logs(limit=limit)
    return {"success": True, "log_file": str(LOG_FILE), "lines": lines}


@router.post("/api/logs/clear")
async def clear_error_logs():
    clear_logs()
    return {"success": True}


@router.post("/api/logs/client")
async def add_client_log(req: ClientLogReq):
    log_error(req.source or "UI", req.message)
    return {"success": True}


@router.get("/api/version")
async def get_version(request: Request):
    info = dict(Updater.get_current_version())
    info["native_popup"] = callable(getattr(request.app.state, "show_popup_cb", None))
    return info


@router.get("/api/updater/check")
async def check_updates():
    return await Updater.check_for_updates()


@router.post("/api/updater/apply")
async def apply_update():
    return await Updater.apply_update()


@router.get("/api/deps/status")
async def deps_status():
    return await get_deps_status()


@router.post("/api/deps/update")
async def deps_update():
    yt_res = await update_ytdlp(force=True)
    ff_res = await update_ffmpeg(force=True)
    status = await get_deps_status()
    return {
        "success": True,
        "ytdlp": yt_res,
        "ffmpeg": ff_res,
        "status": status,
    }
