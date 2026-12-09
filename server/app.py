import os
import sys
import uuid
import asyncio
import subprocess
from pathlib import Path
from typing import List, Dict, Any, Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException, Body
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))

from core.database import db
from core.queue_manager import QueueManager
from core.grabber import sanitize_filename, is_audio_format
from core.updater import Updater

app = FastAPI(title="ApexGet Download Manager", version="1.0.1")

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


@app.post("/api/downloads")
async def add_download(req: AddDownloadReq):
    url = _validate_url(req.url)
    d_id = await queue_mgr.add_download(
        url=url,
        filename=req.filename,
        save_dir=req.save_dir,
        segments=req.segments or 8,
        cookies=req.cookies or "",
        user_agent=req.user_agent or "",
        referrer=req.referrer or "",
        auto_start=req.auto_start if req.auto_start is not None else True
    )
    return {"success": True, "download_id": d_id}


# Standard browser extension endpoint
@app.post("/add-download")
async def add_download_from_browser(req: BrowserAddReq):
    url = _validate_url(req.url)
    d_id = await queue_mgr.add_download(
        url=url,
        filename=req.filename,
        cookies=req.cookies or "",
        user_agent=req.userAgent or "",
        referrer=req.referrer or req.pageUrl or "",
        auto_start=True
    )
    return {"status": "success", "id": d_id}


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


@app.post("/api/downloads/{download_id}/open-file")
async def open_download_file(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if os.path.exists(file_path):
        os.startfile(file_path)
        return {"success": True}
    return {"success": False, "message": "File tidak ditemukan"}


@app.post("/api/downloads/{download_id}/open-folder")
async def open_download_folder(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    save_dir = rec["save_directory"]
    file_path = os.path.join(save_dir, rec["filename"])
    if os.path.exists(file_path):
        subprocess.Popen(["explorer.exe", f"/select,{os.path.normpath(file_path)}"])
        return {"success": True}
    if os.path.exists(save_dir):
        subprocess.Popen(["explorer.exe", os.path.normpath(save_dir)])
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
    return {"success": True}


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
    return {"success": True, "download_id": d_id}


# Updater Endpoints
@app.get("/api/version")
async def get_version():
    return Updater.get_current_version()


@app.get("/api/updater/check")
async def check_updates():
    return await Updater.check_for_updates()


@app.post("/api/updater/apply")
async def apply_update():
    return await Updater.apply_update()


# Serve UI
UI_DIR = BASE_DIR / "ui"
if UI_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(UI_DIR)), name="static")


@app.get("/")
async def serve_index():
    index_file = UI_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return JSONResponse({"status": "ApexGet Server Running", "port": 9614})
