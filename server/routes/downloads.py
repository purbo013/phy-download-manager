import asyncio
import hashlib
import os
import subprocess
from pathlib import Path
from typing import Any, Dict
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from core.database import db, detect_category
from core.grabber import sanitize_filename
from server.runtime import DEFAULT_DOWNLOAD_DIR, broadcast_ws, queue_mgr, trigger_popup, validate_url
from server.schemas import (
    AddDownloadReq,
    BatchDownloadReq,
    BrowserAddReq,
    MoveRenameReq,
    QueueToggleReq,
    RefreshUrlReq,
)

router = APIRouter()


@router.get("/api/downloads")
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


@router.post("/api/downloads")
async def add_download(req: AddDownloadReq, request: Request):
    url = validate_url(req.url)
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
        auto_start=auto_start,
        proxy=req.proxy or "",
    )
    native_popup = trigger_popup(request.app, "progress" if auto_start else "confirm", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}


@router.post("/add-download")
async def add_download_from_browser(req: BrowserAddReq, request: Request):
    url = validate_url(req.url)
    settings = await db.get_settings()
    start_now = settings.get("start_immediately", "false") == "true"
    d_id = await queue_mgr.add_download(
        url=url,
        filename=req.filename,
        cookies=req.cookies or "",
        user_agent=req.userAgent or "",
        referrer=req.referrer or req.pageUrl or "",
        auto_start=start_now,
        proxy=req.proxy or "",
    )
    rec = await db.get_download(d_id)
    native_popup = trigger_popup(request.app, "confirm" if not start_now else "progress", d_id, settings)
    return {
        "status": "success",
        "id": d_id,
        "download_id": d_id,
        "filename": (rec or {}).get("filename", req.filename or ""),
        "auto_started": start_now,
        "native_popup": native_popup,
    }


@router.post("/api/downloads/batch")
async def add_batch_downloads(req: BatchDownloadReq):
    added_ids = []
    for raw_url in req.urls:
        clean = (raw_url or "").strip()
        if not clean.startswith(("http://", "https://")):
            continue
        d_id = await queue_mgr.add_download(
            url=clean,
            segments=req.segments or 8,
            auto_start=req.auto_start if req.auto_start is not None else True,
        )
        added_ids.append(d_id)
    if not added_ids:
        raise HTTPException(status_code=400, detail="Tidak ada URL valid yang ditemukan.")
    return {"success": True, "count": len(added_ids), "download_ids": added_ids}


@router.post("/api/downloads/{download_id}/pause")
async def pause_download(download_id: str):
    await queue_mgr.pause_download(download_id)
    return {"success": True}


@router.post("/api/downloads/{download_id}/resume")
async def resume_download(download_id: str):
    await queue_mgr.resume_download(download_id)
    return {"success": True}


@router.post("/api/downloads/{download_id}/delete")
async def delete_download(download_id: str, delete_file: bool = False):
    await queue_mgr.delete_download(download_id, delete_file=delete_file)
    return {"success": True}


@router.post("/api/downloads/{download_id}/open-with")
async def open_download_with(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.abspath(os.path.normpath(os.path.join(rec["save_directory"], rec["filename"])))
    if not os.path.exists(file_path):
        return {"success": False, "message": "File belum selesai atau tidak ditemukan"}
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 1
        subprocess.Popen(
            ["rundll32.exe", "shell32.dll,OpenAs_RunDLL", file_path],
            startupinfo=si,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
        )
        return {"success": True}
    return {"success": False, "message": "Hanya didukung di Windows"}


@router.post("/api/downloads/{download_id}/move-rename")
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
        "category": detect_category(new_name),
    })
    await broadcast_ws({"type": "item_added", "download_id": download_id})
    return {"success": True, "filename": new_name, "save_directory": new_dir}


@router.post("/api/downloads/{download_id}/redownload")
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
        "completed_at": None,
    })
    await queue_mgr.resume_download(download_id)
    return {"success": True}


@router.post("/api/downloads/{download_id}/refresh-url")
async def refresh_download_url(download_id: str, req: RefreshUrlReq):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    clean_url = validate_url(req.new_url)
    await db.update_download(download_id, {"url": clean_url, "error_message": None})
    await queue_mgr.resume_download(download_id)
    return {"success": True, "url": clean_url}


@router.post("/api/downloads/{download_id}/queue")
async def toggle_download_queue(download_id: str, req: QueueToggleReq):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    if req.in_queue:
        await db.update_download(download_id, {"status": "queued"})
        asyncio.create_task(queue_mgr._check_queue())
    else:
        await queue_mgr.pause_download(download_id)
    await broadcast_ws({"type": "item_added", "download_id": download_id})
    return {"success": True}


@router.api_route("/api/downloads/{download_id}/stream", methods=["GET", "HEAD"])
async def stream_download_file(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File tidak ditemukan")
    return FileResponse(file_path, filename=rec["filename"])


@router.post("/api/downloads/{download_id}/open-file")
async def open_download_file(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
    file_path = os.path.normpath(os.path.join(rec["save_directory"], rec["filename"]))
    if os.path.exists(file_path):
        if os.name == "nt":
            si = subprocess.STARTUPINFO()
            si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            si.wShowWindow = 1
            subprocess.Popen(
                ["cmd", "/c", "start", "", file_path],
                startupinfo=si,
                creationflags=subprocess.CREATE_NEW_CONSOLE,
            )
        else:
            os.startfile(file_path)
        return {"success": True}
    return {"success": False, "message": "File tidak ditemukan"}


@router.post("/api/downloads/{download_id}/play")
async def play_download_in_app(download_id: str):
    return await open_download_file(download_id)


@router.post("/api/downloads/{download_id}/open-folder")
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
            file_path = os.path.abspath(os.path.join(save_dir, rec["filename"]))
        else:
            os.makedirs(save_dir, exist_ok=True)

    if os.name == "nt":
        import ctypes
        if os.path.exists(file_path):
            ctypes.windll.shell32.ShellExecuteW(None, "open", "explorer.exe", f'/select,"{file_path}"', None, 1)
        else:
            ctypes.windll.shell32.ShellExecuteW(None, "open", "explorer.exe", f'"{save_dir}"', None, 1)
        return {"success": True, "path": save_dir}
    return {"success": False, "message": "Folder tidak ditemukan"}


@router.post("/api/pause-all")
async def pause_all():
    await queue_mgr.pause_all()
    return {"success": True}


@router.post("/api/resume-all")
async def resume_all():
    all_d = await db.get_all_downloads()
    for d in all_d:
        if d["status"] in ("paused", "error"):
            await queue_mgr.resume_download(d["id"])
    return {"success": True}


@router.get("/api/downloads/{download_id}/segments")
async def get_download_segments(download_id: str):
    if download_id in queue_mgr.active_tasks:
        t = queue_mgr.active_tasks[download_id]
        return {
            "segments": t.segments,
            "speed_history": t.speed_history,
            "speed_bps": t.speed_bps,
            "status": t.status,
        }
    segs = await db.get_segments(download_id)
    rec = await db.get_download(download_id)
    return {
        "segments": segs,
        "speed_history": [],
        "speed_bps": 0,
        "status": rec["status"] if rec else "unknown",
    }


@router.get("/api/downloads/{download_id}/checksum")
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


@router.get("/api/downloads/{download_id}/probe-info")
async def probe_download_info(download_id: str):
    rec = await db.get_download(download_id)
    if not rec:
        raise HTTPException(status_code=404, detail="Download not found")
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
