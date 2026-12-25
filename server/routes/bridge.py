import asyncio
import os
import subprocess
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Request

from core.database import db, detect_category
from core.deps import ensure_ffmpeg
from core.grabber import sanitize_filename
from server.runtime import broadcast_ws, trigger_popup, validate_url
from server.schemas import BridgeInitReq

router = APIRouter()


@router.post("/api/bridge/init")
async def bridge_init(req: BridgeInitReq, request: Request):
    url = validate_url(req.url)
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
    with open(temp_path, "wb"):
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
    native_popup = trigger_popup(request.app, "progress", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}


@router.post("/api/bridge/chunk/{download_id}")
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
    prog_hdr = request.headers.get("x-bridge-progress")
    payload = {
        "type": "progress",
        "download_id": download_id,
        "filename": rec["filename"],
        "downloaded_bytes": new_bytes,
        "total_bytes": total_bytes,
        "speed_bps": len(chunk),
        "segments": [],
        "status": "downloading",
    }
    if prog_hdr and prog_hdr.isdigit():
        payload["progress_percent"] = min(99, max(0, int(prog_hdr)))
    await broadcast_ws(payload)
    return {"success": True, "downloaded_bytes": new_bytes}


@router.post("/api/bridge/complete/{download_id}")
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
        ffmpeg_bin = await ensure_ffmpeg() or "ffmpeg"
        proc = await asyncio.create_subprocess_exec(
            ffmpeg_bin, "-y", "-i", hls_temp, "-c", "copy", "-movflags", "+faststart", target_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0,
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
    })
    await broadcast_ws({
        "type": "completed",
        "download_id": download_id,
        "filename": final_filename,
        "size": final_size,
    })
    return {"success": True}


@router.post("/api/bridge/fail/{download_id}")
async def bridge_fail(download_id: str, error: str = Body("Browser-Bridge gagal", embed=True)):
    await db.update_download(download_id, {"status": "error", "error_message": error})
    await broadcast_ws({"type": "error", "download_id": download_id, "error": error})
    return {"success": True}
