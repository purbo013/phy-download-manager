import os
import re
import sys
import time
import uuid
import hashlib
import asyncio
import subprocess
from html.parser import HTMLParser
from pathlib import Path
from typing import List, Dict, Any, Optional
from urllib.parse import urljoin, urlparse, unquote

import httpx

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Body, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))
sys.path.insert(0, str(BUNDLE_DIR))

from core.database import db, detect_category, DEFAULT_SETTINGS
DEFAULT_DOWNLOAD_DIR = DEFAULT_SETTINGS["default_download_dir"]
from core.queue_manager import QueueManager
from core.grabber import sanitize_filename, is_audio_format
from core.updater import Updater
from core.deps import (
    ensure_and_autoupdate_on_startup,
    ensure_ffmpeg,
    get_deps_status,
    update_ytdlp,
    update_ffmpeg,
)
from core.browser_integrator import detect_browsers, inject_extension_to_browser, ensure_extension_dir
from core.logger import log_error, read_recent_logs, clear_logs, LOG_FILE

app = FastAPI(title="Phy Download Manager", version="1.0.1")


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    log_error("FastAPI", f"Unhandled error on {request.method} {request.url.path}: {exc}", exc=exc)
    return JSONResponse(status_code=500, content={"detail": f"Internal error: {exc}"})

# Enable wide CORS for browser extension and local client
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Active WebSocket connections
connected_websockets: List[WebSocket] = []


async def broadcast_ws(message: Dict[str, Any]):
    if not connected_websockets:
        return
    dead_sockets = []
    for ws in list(connected_websockets):
        try:
            await ws.send_json(message)
        except Exception:
            dead_sockets.append(ws)
    for ws in dead_sockets:
        if ws in connected_websockets:
            connected_websockets.remove(ws)


# Initialize QueueManager with broadcast callback
queue_mgr = QueueManager(broadcast_cb=broadcast_ws)


@app.on_event("startup")
async def startup_event():
    await db.init_db()
    await queue_mgr.initialize()
    asyncio.create_task(ensure_and_autoupdate_on_startup())


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    connected_websockets.append(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        if websocket in connected_websockets:
            connected_websockets.remove(websocket)
    except Exception:
        if websocket in connected_websockets:
            connected_websockets.remove(websocket)


def _validate_url(url: str) -> str:
    clean = (url or "").strip()
    if not clean.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="URL tidak valid. Harus diawali dengan http:// atau https://")
    return clean


# --- Pydantic Request Models ---
class AddDownloadReq(BaseModel):
    url: str
    filename: Optional[str] = None
    save_dir: Optional[str] = None
    segments: Optional[int] = 8
    cookies: Optional[str] = ""
    user_agent: Optional[str] = ""
    referrer: Optional[str] = ""
    auto_start: Optional[bool] = True


class BrowserAddReq(BaseModel):
    url: str
    filename: Optional[str] = None
    cookies: Optional[str] = ""
    userAgent: Optional[str] = ""
    pageUrl: Optional[str] = ""
    referrer: Optional[str] = ""


class MediaProbeReq(BaseModel):
    url: str
    cookies_txt: Optional[str] = ""
    user_agent: Optional[str] = ""
    referer: Optional[str] = ""


class MediaDownloadReq(BaseModel):
    url: str
    format_id: str
    title: str
    save_dir: Optional[str] = None
    cookies_txt: Optional[str] = ""
    user_agent: Optional[str] = ""
    referer: Optional[str] = ""


class BatchDownloadReq(BaseModel):
    urls: List[str]
    segments: Optional[int] = 8
    auto_start: Optional[bool] = True


class BridgeInitReq(BaseModel):
    url: str
    filename: Optional[str] = "video.mp4"
    total_bytes: Optional[int] = 0
    is_hls: Optional[bool] = False


class SiteGrabReq(BaseModel):
    url: str


class AutoStartReq(BaseModel):
    enabled: bool


class BrowserInjectReq(BaseModel):
    browser_id: str
    mode: Optional[str] = "launch_with_ext"


class MoveRenameReq(BaseModel):
    new_filename: Optional[str] = None
    new_dir: Optional[str] = None


class RefreshUrlReq(BaseModel):
    new_url: str


class QueueToggleReq(BaseModel):
    in_queue: bool


# --- API Endpoints ---

@app.get("/api/downloads")
async def get_all_downloads():
    items = await db.get_all_downloads()
    for item in items:
        d_id = item["id"]
        if d_id in queue_mgr.active_tasks:
            t = queue_mgr.active_tasks[d_id]
            item["speed_bps"] = t.speed_bps
            item["speed_history"] = t.speed_history
            item["downloaded_bytes"] = t.downloaded_bytes
            item["total_bytes"] = t.total_bytes
            item["status"] = t.status
            item["filename"] = t.filename
            item["segments"] = t.segments
        elif queue_mgr.media_grabber and d_id in queue_mgr.media_grabber.active_streams:
            s = queue_mgr.media_grabber.active_streams[d_id]
            item["progress_percent"] = s.get("progress_percent", 0)
            item["speed_str"] = s.get("speed_str", "0 KB/s")
            item["eta_str"] = s.get("eta_str", "-")
            item["status"] = s.get("status", item["status"])
            if s.get("downloaded_bytes", 0) > 0:
                item["downloaded_bytes"] = s.get("downloaded_bytes", 0)
            if s.get("total_bytes", 0) > 0:
                item["total_bytes"] = s.get("total_bytes", 0)
    return items


def _trigger_popup(mode: str, download_id: str, settings: dict) -> bool:
    show_popup = settings.get("show_progress_window", "true") == "true"
    if not show_popup and mode != "confirm":
        return False
    popup_cb = getattr(app.state, "show_popup_cb", None)
    if callable(popup_cb):
        try:
            app.state.pending_popup = {"mode": mode, "download_id": download_id}
            asyncio.create_task(broadcast_ws({"type": "popup_open", "mode": mode, "download_id": download_id}))
            popup_cb(mode, download_id)
            return True
        except Exception:
            pass
    return False


@app.post("/api/downloads")
async def add_download(req: AddDownloadReq):
    url = _validate_url(req.url)
    settings = await db.get_settings()
    auto_start = req.auto_start if req.auto_start is not None else (settings.get("start_immediately", "false") == "true")
    d_id = await queue_mgr.add_download(
        url=url,
        filename=req.filename,
        save_dir=req.save_dir,
        segments=req.segments or 8,
        cookies=req.cookies or "",
        user_agent=req.user_agent or "",
        referrer=req.referrer or "",
        auto_start=auto_start
    )
    native_popup = _trigger_popup("progress" if auto_start else "confirm", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}


# Standard browser extension endpoint
@app.post("/add-download")
async def add_download_from_browser(req: BrowserAddReq):
    url = _validate_url(req.url)
    settings = await db.get_settings()
    start_now = settings.get("start_immediately", "false") == "true"
    d_id = await queue_mgr.add_download(
        url=url,
        filename=req.filename,
        cookies=req.cookies or "",
        user_agent=req.userAgent or "",
        referrer=req.referrer or req.pageUrl or "",
        auto_start=start_now
    )
    rec = await db.get_download(d_id)
    native_popup = _trigger_popup("confirm" if not start_now else "progress", d_id, settings)
    return {
        "status": "success",
        "id": d_id,
        "download_id": d_id,
        "filename": (rec or {}).get("filename", req.filename or ""),
        "auto_started": start_now,
        "native_popup": native_popup
    }


@app.post("/api/downloads/{download_id}/pause")
async def pause_download(download_id: str):
    await queue_mgr.pause_download(download_id)
    return {"success": True}


@app.post("/api/downloads/{download_id}/resume")
async def resume_download(download_id: str):
    await queue_mgr.resume_download(download_id)
    return {"success": True}


@app.post("/api/downloads/{download_id}/delete")
async def delete_download(download_id: str, delete_file: bool = False):
    await queue_mgr.delete_download(download_id, delete_file=delete_file)
    return {"success": True}


@app.post("/api/downloads/{download_id}/open-with")
async def open_download_with(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if not os.path.exists(file_path):
        return {"success": False, "message": "File belum selesai atau tidak ditemukan"}
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 1
        subprocess.Popen(
            ["rundll32.exe", "shell32.dll,OpenAs_RunDLL", file_path],
            startupinfo=si,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP
        )
        return {"success": True}
    return {"success": False, "message": "Hanya didukung di Windows"}


@app.post("/api/downloads/{download_id}/move-rename")
async def move_or_rename_download(download_id: str, req: MoveRenameReq):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")

    old_dir = os.path.normpath(rec["save_directory"])
    old_name = rec["filename"]
    new_name = sanitize_filename(req.new_filename) if req.new_filename and req.new_filename.strip() else old_name
    if req.new_filename and "." in req.new_filename and "." not in new_name:
        ext = os.path.splitext(req.new_filename.strip())[1]
        new_name += ext
    elif "." not in new_name and "." in old_name:
        new_name += os.path.splitext(old_name)[1]

    new_dir = os.path.normpath(req.new_dir.strip()) if req.new_dir and req.new_dir.strip() else old_dir
    Path(new_dir).mkdir(parents=True, exist_ok=True)

    old_file = os.path.join(old_dir, old_name)
    new_file = os.path.join(new_dir, new_name)
    if os.path.exists(old_file) and os.path.normcase(old_file) != os.path.normcase(new_file):
        os.replace(old_file, new_file)

    await db.update_download(download_id, {
        "filename": new_name,
        "save_directory": new_dir,
        "category": detect_category(new_name)
    })
    await broadcast_ws({"type": "item_added", "download_id": download_id})
    return {"success": True, "filename": new_name, "save_directory": new_dir}


@app.post("/api/downloads/{download_id}/redownload")
async def redownload_item(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    await queue_mgr.pause_download(download_id)
    path = os.path.join(rec["save_directory"], rec["filename"])
    for p in (path, f"{path}.{download_id}.phydl", f"{path}.{download_id}.apexget", path + ".apexget"):
        if os.path.exists(p):
            try:
                os.remove(p)
            except Exception:
                pass
    await db.save_segments(download_id, [])
    await db.update_download(download_id, {
        "downloaded_bytes": 0,
        "status": "queued",
        "error_message": None,
        "completed_at": None
    })
    await queue_mgr.start_download(download_id)
    return {"success": True}


@app.post("/api/downloads/{download_id}/refresh-url")
async def refresh_download_url(download_id: str, req: RefreshUrlReq):
    new_url = _validate_url(req.new_url)
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    await db.update_download(download_id, {"url": new_url, "error_message": None})
    if download_id in queue_mgr.active_tasks:
        queue_mgr.active_tasks[download_id].url = new_url
    return {"success": True}


@app.post("/api/downloads/{download_id}/queue")
async def toggle_download_queue(download_id: str, req: QueueToggleReq):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    if req.in_queue:
        await db.update_download(download_id, {"status": "queued", "error_message": None})
        asyncio.create_task(queue_mgr._check_queue())
    else:
        await queue_mgr.pause_download(download_id)
    return {"success": True}


@app.api_route("/api/downloads/{download_id}/stream", methods=["GET", "HEAD"])
async def stream_download_file(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File tidak ditemukan")
    return FileResponse(file_path, filename=rec["filename"])


@app.post("/api/downloads/{download_id}/play")
async def play_download_in_app(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if not os.path.exists(file_path):
        return {"success": False, "message": "File tidak ditemukan"}

    show_cb = getattr(app.state, "show_window_cb", None)
    if connected_websockets or show_cb:
        await broadcast_ws({
            "type": "play_media",
            "download_id": download_id,
            "filename": rec["filename"]
        })
        if callable(show_cb):
            try:
                show_cb()
            except Exception:
                pass
        return {"success": True, "mode": "desktop_popup"}

    # Headless fallback: open in default Windows player visibly
    return await open_download_file(download_id)


@app.post("/api/downloads/{download_id}/open-file")
async def open_download_file(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if os.path.exists(file_path):
        if os.name == "nt":
            si = subprocess.STARTUPINFO()
            si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            si.wShowWindow = 1  # SW_SHOWNORMAL (never inherit SW_HIDE)
            subprocess.Popen(
                ["cmd", "/c", "start", "", file_path],
                startupinfo=si,
                creationflags=subprocess.CREATE_NEW_CONSOLE
            )
        else:
            os.startfile(file_path)
        return {"success": True}
    return {"success": False, "message": "File tidak ditemukan"}


@app.post("/api/downloads/{download_id}/open-folder")
async def open_download_folder(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    save_dir = os.path.abspath(os.path.normpath(rec["save_directory"] or DEFAULT_DOWNLOAD_DIR))
    file_path = os.path.abspath(os.path.normpath(os.path.join(save_dir, rec["filename"])))

    if not os.path.exists(save_dir):
        fallback_dir = os.path.join(DEFAULT_DOWNLOAD_DIR, rec.get("category") or "")
        if os.path.exists(fallback_dir):
            save_dir = os.path.abspath(fallback_dir)
            file_path = os.path.abspath(os.path.join(save_dir, rec["filename"]))
        elif os.path.exists(DEFAULT_DOWNLOAD_DIR):
            save_dir = os.path.abspath(DEFAULT_DOWNLOAD_DIR)

    if os.name == "nt":
        try:
            if os.path.exists(file_path):
                import ctypes
                shell32 = ctypes.windll.shell32
                ole32 = ctypes.windll.ole32
                ole32.CoInitialize(None)
                shell32.ILCreateFromPathW.restype = ctypes.c_void_p
                shell32.SHOpenFolderAndSelectItems.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_ulong]
                shell32.ILFree.argtypes = [ctypes.c_void_p]
                pidl = shell32.ILCreateFromPathW(file_path)
                if pidl:
                    res = shell32.SHOpenFolderAndSelectItems(ctypes.c_void_p(pidl), 0, None, 0)
                    shell32.ILFree(ctypes.c_void_p(pidl))
                    if res == 0:
                        return {"success": True}
            if os.path.exists(save_dir):
                os.startfile(save_dir)
                return {"success": True}
        except Exception as e:
            log_error("OpenFolder", f"Gagal membuka folder {save_dir}: {e}", exc=e)
            if os.path.exists(save_dir):
                subprocess.Popen(["explorer.exe", save_dir])
                return {"success": True}
    else:
        if os.path.exists(save_dir):
            subprocess.Popen(["xdg-open", save_dir])
            return {"success": True}
    return {"success": False, "message": "Folder tidak ditemukan"}


@app.post("/api/pause-all")
async def pause_all():
    await queue_mgr.pause_all()
    return {"success": True}


@app.post("/api/resume-all")
async def resume_all():
    downloads = await db.get_all_downloads()
    for d in downloads:
        if d["status"] in ("paused", "queued", "error"):
            await queue_mgr.resume_download(d["id"])
    return {"success": True}


@app.get("/api/downloads/{download_id}/segments")
async def get_download_segments(download_id: str):
    if download_id in queue_mgr.active_tasks:
        task = queue_mgr.active_tasks[download_id]
        return {
            "segments": task.segments,
            "speed_bps": task.speed_bps,
            "speed_history": task.speed_history,
            "downloaded_bytes": task.downloaded_bytes,
            "total_bytes": task.total_bytes
        }
    segments = await db.get_segments(download_id)
    rec = await db.get_download(download_id)
    return {
        "segments": segments,
        "speed_bps": 0,
        "speed_history": [],
        "downloaded_bytes": rec["downloaded_bytes"] if rec else 0,
        "total_bytes": rec["total_bytes"] if rec else 0
    }


@app.get("/api/settings")
async def get_settings():
    return await db.get_settings()


@app.post("/api/settings")
async def save_settings(settings: Dict[str, str] = Body(...)):
    await db.update_settings(settings)
    if "speed_limit_kbps" in settings:
        try:
            queue_mgr.update_speed_limit(max(0, int(settings["speed_limit_kbps"] or 0)))
        except ValueError:
            pass
    return {"success": True}


@app.post("/api/downloads/batch")
async def add_batch_downloads(req: BatchDownloadReq):
    added_ids = []
    for raw_url in req.urls:
        clean = (raw_url or "").strip()
        if not clean.startswith(("http://", "https://")):
            continue
        d_id = await queue_mgr.add_download(
            url=clean,
            segments=req.segments or 8,
            auto_start=req.auto_start if req.auto_start is not None else True
        )
        added_ids.append(d_id)
    if not added_ids:
        raise HTTPException(status_code=400, detail="Tidak ada URL valid (harus diawali http:// atau https://).")
    return {"success": True, "count": len(added_ids), "download_ids": added_ids}


# Browser-Bridge Anti-403 Endpoints (browser fetches protected stream and streams chunks to local engine)
@app.post("/api/bridge/init")
async def bridge_init(req: BridgeInitReq):
    url = _validate_url(req.url)
    settings = await db.get_settings()
    default_dir = settings.get("default_download_dir", os.path.abspath("downloads"))
    d_id = str(uuid.uuid4())[:8]
    clean_name = sanitize_filename(os.path.splitext(req.filename or "video")[0])
    ext = os.path.splitext(req.filename or "video.mp4")[1] or ".mp4"
    filename = f"{clean_name}{ext}"
    category = detect_category(filename)
    save_dir = os.path.join(default_dir, category) if settings.get("auto_categorize", "true") == "true" else default_dir
    Path(save_dir).mkdir(parents=True, exist_ok=True)

    base_path = os.path.join(save_dir, filename)
    temp_path = f"{base_path}.{d_id}.hls.ts.phydl" if req.is_hls else f"{base_path}.{d_id}.phydl"
    with open(temp_path, "wb") as f:
        pass

    record = {
        "id": d_id,
        "url": url,
        "filename": filename,
        "save_directory": save_dir,
        "category": category,
        "total_bytes": int(req.total_bytes or 0),
        "downloaded_bytes": 0,
        "status": "downloading",
        "segments_count": 1,
        "can_resume": 0,
        "is_media": 0,
    }
    await db.add_download(record)
    await broadcast_ws({"type": "item_added", "item": record})
    native_popup = _trigger_popup("progress", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}


@app.post("/api/bridge/chunk/{download_id}")
async def bridge_chunk(download_id: str, request: Request):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    chunk = await request.body()
    base_temp = os.path.join(rec["save_directory"], rec["filename"])
    hls_cand = f"{base_temp}.{download_id}.hls.ts.phydl"
    temp_path = hls_cand if os.path.exists(hls_cand) else f"{base_temp}.{download_id}.phydl"
    if chunk:
        def _append():
            with open(temp_path, "ab") as f:
                f.write(chunk)
        await asyncio.to_thread(_append)

    new_bytes = int(rec.get("downloaded_bytes") or 0) + len(chunk)
    total_bytes = int(rec.get("total_bytes") or 0)
    await db.update_download(download_id, {"downloaded_bytes": new_bytes, "status": "downloading"})
    await broadcast_ws({
        "type": "progress",
        "download_id": download_id,
        "filename": rec["filename"],
        "downloaded_bytes": new_bytes,
        "total_bytes": total_bytes,
        "speed_bps": len(chunk),
        "segments": [],
        "status": "downloading"
    })
    return {"success": True, "downloaded_bytes": new_bytes}


@app.post("/api/bridge/complete/{download_id}")
async def bridge_complete(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    target_path = os.path.join(rec["save_directory"], rec["filename"])
    if os.path.exists(target_path):
        base, ext = os.path.splitext(target_path)
        n = 2
        while os.path.exists(f"{base} ({n}){ext}"):
            n += 1
        target_path = f"{base} ({n}){ext}"
    final_filename = os.path.basename(target_path)
    hls_temp = os.path.join(rec["save_directory"], f"{rec['filename']}.{download_id}.hls.ts.phydl")
    temp_path = os.path.join(rec["save_directory"], f"{rec['filename']}.{download_id}.phydl")
    if os.path.exists(hls_temp):
        # Remux HLS TS stream to clean MP4 using ffmpeg
        ffmpeg_bin = await ensure_ffmpeg() or "ffmpeg"
        proc = await asyncio.create_subprocess_exec(
            ffmpeg_bin, "-y", "-i", hls_temp, "-c", "copy", "-movflags", "+faststart", target_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
        )
        await proc.wait()
        try:
            os.remove(hls_temp)
        except Exception:
            pass
        if proc.returncode != 0 or not os.path.exists(target_path):
            raise HTTPException(status_code=500, detail="FFmpeg gagal menggabungkan stream HLS")
    elif os.path.exists(temp_path):
        os.replace(temp_path, target_path)
    final_size = os.path.getsize(target_path) if os.path.exists(target_path) else int(rec.get("downloaded_bytes") or 0)
    now_str = time.strftime("%Y-%m-%d %H:%M:%S")
    await db.update_download(download_id, {
        "status": "completed",
        "filename": final_filename,
        "total_bytes": final_size,
        "downloaded_bytes": final_size,
        "completed_at": now_str,
        "error_message": None
    })
    await broadcast_ws({"type": "completed", "download_id": download_id, "filename": final_filename})
    await queue_mgr._maybe_run_after_complete()
    return {"success": True}


@app.post("/api/bridge/fail/{download_id}")
async def bridge_fail(download_id: str, error: str = Body("Browser-Bridge gagal", embed=True)):
    await db.update_download(download_id, {"status": "error", "error_message": error})
    await broadcast_ws({"type": "error", "download_id": download_id, "error": error})
    return {"success": True}


@app.get("/api/downloads/{download_id}/checksum")
async def get_download_checksum(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.join(rec["save_directory"], rec["filename"])
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File hasil unduhan belum tersedia atau sudah dipindahkan")

    def _compute():
        md5_h = hashlib.md5()
        sha_h = hashlib.sha256()
        total = 0
        with open(file_path, "rb") as f:
            while True:
                buf = f.read(1024 * 1024)
                if not buf:
                    break
                md5_h.update(buf)
                sha_h.update(buf)
                total += len(buf)
        return md5_h.hexdigest(), sha_h.hexdigest(), total

    md5_hex, sha256_hex, size_bytes = await asyncio.to_thread(_compute)
    return {"success": True, "md5": md5_hex, "sha256": sha256_hex, "size_bytes": size_bytes}


class _LinkExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links: List[str] = []

    def handle_starttag(self, tag, attrs):
        attr_dict = dict(attrs)
        for key in ("href", "src", "data-src"):
            val = attr_dict.get(key)
            if val:
                self.links.append(val)


SITE_GRAB_EXTS = {
    ".zip", ".rar", ".7z", ".tar", ".gz", ".iso", ".bz2", ".xz",
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".csv", ".epub",
    ".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a",
    ".exe", ".msi", ".dmg", ".apk", ".deb", ".appimage",
    ".mp4", ".mkv", ".avi", ".mov", ".webm", ".flv", ".m3u8", ".mpd",
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg"
}


@app.post("/api/site-grabber/scan")
async def scan_site_links(req: SiteGrabReq):
    url = _validate_url(req.url)
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=20.0) as client:
            resp = await client.get(url, headers=headers)
            if resp.status_code >= 400:
                return {"success": False, "error": f"Server menolak (HTTP {resp.status_code})"}
            html_text = resp.text
            final_base = str(resp.url)
    except Exception as e:
        return {"success": False, "error": str(e)}

    parser = _LinkExtractor()
    parser.feed(html_text)
    # Also scan inline URLs for media/archives
    extra_urls = re.findall(r'https?://[^\s"\'<>\\)]+', html_text)

    seen = set()
    items = []
    for raw in parser.links + extra_urls:
        abs_url = urljoin(final_base, raw.strip())
        if not abs_url.startswith(("http://", "https://")) or abs_url in seen:
            continue
        parsed = urlparse(abs_url)
        fname = os.path.basename(unquote(parsed.path))
        ext = os.path.splitext(fname)[1].lower()
        if ext not in SITE_GRAB_EXTS:
            continue
        seen.add(abs_url)
        cat = "Images" if ext in (".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg") else detect_category(fname)
        items.append({
            "url": abs_url,
            "filename": fname or "file" + ext,
            "ext": ext,
            "category": cat
        })

    return {"success": True, "count": len(items), "items": items[:300]}


@app.get("/api/settings/autostart")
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


@app.post("/api/settings/autostart")
async def set_autostart_status(req: AutoStartReq):
    if os.name != "nt":
        return {"success": False, "message": "Hanya didukung di Windows."}
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE) as key:
            # Always remove legacy duplicate key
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


# Media Sniffer / Grabber Endpoints
@app.post("/api/media/probe")
async def probe_media(req: MediaProbeReq):
    url = _validate_url(req.url)
    if not queue_mgr.media_grabber:
        raise HTTPException(status_code=500, detail="Media grabber belum siap")
    info = await queue_mgr.media_grabber.get_media_info(
        url,
        cookies_txt=req.cookies_txt or "",
        user_agent=req.user_agent or "",
        referer=req.referer or ""
    )
    return info


@app.post("/api/media/playlist")
async def probe_playlist(req: MediaProbeReq):
    url = _validate_url(req.url)
    if not queue_mgr.media_grabber:
        raise HTTPException(status_code=500, detail="Media grabber belum siap")
    return await queue_mgr.media_grabber.get_playlist_info(
        url,
        cookies_txt=req.cookies_txt or "",
        user_agent=req.user_agent or "",
        referer=req.referer or ""
    )


@app.post("/api/media/download")
async def download_media(req: MediaDownloadReq):
    url = _validate_url(req.url)
    if not queue_mgr.media_grabber:
        raise HTTPException(status_code=500, detail="Media grabber belum siap")

    settings = await db.get_settings()
    target_dir = req.save_dir or settings.get("default_download_dir", os.path.abspath("downloads"))

    d_id = str(uuid.uuid4())[:8]
    audio_only = is_audio_format(req.format_id)
    ext = "mp3" if audio_only else "mp4"
    clean_title = sanitize_filename(req.title)
    filename = f"{clean_title}.{ext}"
    category = "Music" if audio_only else "Videos"
    save_directory = os.path.join(target_dir, category)

    record = {
        "id": d_id,
        "url": url,
        "filename": filename,
        "save_directory": save_directory,
        "category": category,
        "total_bytes": 0,
        "downloaded_bytes": 0,
        "status": "downloading",
        "segments_count": 1,
        "can_resume": 0,
        "is_media": 1,
        "format_id": req.format_id
    }
    await db.add_download(record)

    await broadcast_ws({
        "type": "item_added",
        "item": record
    })

    # Launch background task
    asyncio.create_task(
        queue_mgr.media_grabber.download_stream(
            download_id=d_id,
            url=url,
            format_id=req.format_id,
            filename=clean_title,
            save_dir=save_directory,
            cookies_txt=req.cookies_txt or "",
            user_agent=req.user_agent or "",
            referer=req.referer or ""
        )
    )
    native_popup = _trigger_popup("progress", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}


@app.get("/api/browsers")
async def list_browsers():
    ext_dir = ensure_extension_dir()
    return {
        "extension_path": str(ext_dir),
        "browsers": detect_browsers()
    }


@app.post("/api/browsers/inject")
async def inject_browser_extension(req: BrowserInjectReq):
    return inject_extension_to_browser(req.browser_id, mode=req.mode or "launch_with_ext")


@app.post("/api/browsers/open-ext-folder")
async def open_extension_folder():
    ext_dir = ensure_extension_dir()
    if os.name == "nt" and ext_dir.exists():
        import ctypes
        ctypes.windll.shell32.ShellExecuteW(None, "open", str(ext_dir), None, None, 1)
        return {"success": True, "path": str(ext_dir)}
    return {"success": False, "message": "Folder ekstensi tidak ditemukan."}


class ClientLogReq(BaseModel):
    source: Optional[str] = "UI"
    message: str


@app.get("/api/logs")
async def get_error_logs(limit: int = 250):
    lines = read_recent_logs(limit=limit)
    return {"success": True, "log_file": str(LOG_FILE), "lines": lines}


@app.post("/api/logs/clear")
async def clear_error_logs():
    clear_logs()
    return {"success": True}


@app.post("/api/logs/client")
async def add_client_log(req: ClientLogReq):
    log_error(req.source or "UI", req.message)
    return {"success": True}


# Updater Endpoints
@app.get("/api/downloads/{download_id}/probe-info")
async def probe_download_info(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    from urllib.parse import urlparse
    domain = urlparse(rec.get("url", "")).netloc or "-"
    if rec.get("is_media"):
        return {
            "success": True,
            "total_bytes": int(rec.get("total_bytes") or 0),
            "can_resume": bool(rec.get("can_resume", 0)),
            "content_type": "media/stream",
            "filename": rec.get("filename", ""),
            "category": rec.get("category", "Videos"),
            "segments_count": int(rec.get("segments_count") or 8),
            "domain": domain,
        }
    try:
        from core.downloader import DownloadTask, _is_placeholder_filename
        task = DownloadTask(rec)
        info = await asyncio.wait_for(task.probe(), timeout=12.0)
        updates: Dict[str, Any] = {
            "total_bytes": int(info.get("total_bytes") or 0),
            "can_resume": 1 if (info.get("accept_ranges") and int(info.get("total_bytes") or 0) > 0) else 0,
            "etag": info.get("etag", "") or "",
            "last_modified": info.get("last_modified", "") or "",
        }
        probed_name = info.get("filename") or ""
        if probed_name and _is_placeholder_filename(rec.get("filename", ""), download_id):
            updates["filename"] = sanitize_filename(probed_name)
            updates["category"] = detect_category(updates["filename"])
        await db.update_download(download_id, updates)
        return {
            "success": True,
            "total_bytes": updates["total_bytes"],
            "can_resume": bool(updates["can_resume"]),
            "content_type": info.get("content_type") or "-",
            "filename": updates.get("filename", rec.get("filename", "")),
            "category": updates.get("category", rec.get("category", "Other")),
            "segments_count": int(rec.get("segments_count") or 8),
            "domain": domain,
        }
    except Exception as e:
        return {
            "success": False,
            "total_bytes": int(rec.get("total_bytes") or 0),
            "can_resume": bool(rec.get("can_resume", 1)),
            "content_type": "-",
            "filename": rec.get("filename", ""),
            "category": rec.get("category", "Other"),
            "segments_count": int(rec.get("segments_count") or 8),
            "domain": domain,
            "error": str(e),
        }


@app.post("/api/popup/browse-folder")
async def popup_browse_folder(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    initial_dir = str(body.get("initial_dir") or "").strip()

    def _pick():
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(
            parent=root,
            title="Pilih Folder Simpan Unduhan",
            initialdir=initial_dir if initial_dir and os.path.isdir(initial_dir) else None,
        )
        root.destroy()
        return chosen or ""

    selected = await asyncio.to_thread(_pick)
    return {"success": bool(selected), "path": os.path.normpath(selected) if selected else ""}


@app.get("/api/popup/pending")
async def get_pending_popup():
    return getattr(app.state, "pending_popup", None) or {}


@app.post("/api/popup/hide")
async def hide_popup_window_api():
    app.state.pending_popup = {}
    hide_cb = getattr(app.state, "hide_popup_cb", None)
    if callable(hide_cb):
        try:
            hide_cb()
            return {"success": True}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}


@app.post("/api/window/show")
async def show_desktop_window():
    show_cb = getattr(app.state, "show_window_cb", None)
    if callable(show_cb):
        try:
            show_cb()
            return {"success": True}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}


@app.post("/api/window/topmost")
async def set_desktop_window_topmost(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    topmost = bool(body.get("topmost", False))
    if topmost:
        show_cb = getattr(app.state, "show_window_cb", None)
        if callable(show_cb):
            try:
                show_cb(keep_topmost=True)
                return {"success": True, "topmost": True}
            except TypeError:
                show_cb()
            except Exception:
                pass
    top_cb = getattr(app.state, "set_topmost_cb", None)
    if callable(top_cb):
        try:
            top_cb(topmost)
            return {"success": True, "topmost": topmost}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}


@app.get("/api/version")
async def get_version():
    info = dict(Updater.get_current_version())
    info["native_popup"] = callable(getattr(app.state, "show_popup_cb", None))
    return info


@app.get("/api/updater/check")
async def check_updates():
    return await Updater.check_for_updates()


@app.post("/api/updater/apply")
async def apply_update():
    return await Updater.apply_update()


@app.get("/api/deps/status")
async def deps_status():
    return await get_deps_status()


@app.post("/api/deps/update")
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


# Serve UI
UI_DIR = BUNDLE_DIR / "ui"
if UI_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(UI_DIR)), name="static")


@app.get("/")
async def serve_index():
    index_file = UI_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return JSONResponse({"status": "Phy Download Manager Server Running", "port": 9614})
