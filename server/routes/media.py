import asyncio
import os
import re
import uuid
from html.parser import HTMLParser
from typing import List
from urllib.parse import unquote, urljoin, urlparse

import httpx
from fastapi import APIRouter, HTTPException, Request

from core.database import db, detect_category
from core.grabber import is_audio_format, sanitize_filename
from server.runtime import broadcast_ws, queue_mgr, trigger_popup, validate_url
from server.schemas import MediaDownloadReq, MediaProbeReq, SiteGrabReq

router = APIRouter()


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
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg",
}


@router.post("/api/site-grabber/scan")
async def scan_site_links(req: SiteGrabReq):
    url = validate_url(req.url)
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
            "category": cat,
        })

    return {"success": True, "count": len(items), "items": items[:300]}


@router.post("/api/media/probe")
async def probe_media(req: MediaProbeReq):
    url = validate_url(req.url)
    if not queue_mgr.media_grabber:
        raise HTTPException(status_code=500, detail="Media grabber belum siap")
    return await queue_mgr.media_grabber.get_media_info(
        url,
        cookies_txt=req.cookies_txt or "",
        user_agent=req.user_agent or "",
        referer=req.referer or "",
        proxy=req.proxy or "",
    )


@router.post("/api/media/playlist")
async def probe_playlist(req: MediaProbeReq):
    url = validate_url(req.url)
    if not queue_mgr.media_grabber:
        raise HTTPException(status_code=500, detail="Media grabber belum siap")
    return await queue_mgr.media_grabber.get_playlist_info(
        url,
        cookies_txt=req.cookies_txt or "",
        user_agent=req.user_agent or "",
        referer=req.referer or "",
    )


@router.post("/api/media/download")
async def download_media(req: MediaDownloadReq, request: Request):
    url = validate_url(req.url)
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
        "format_id": req.format_id,
    }
    await db.add_download(record)
    await broadcast_ws({"type": "item_added", "item": record})

    asyncio.create_task(
        queue_mgr.media_grabber.download_stream(
            download_id=d_id,
            url=url,
            format_id=req.format_id,
            filename=clean_title,
            save_dir=save_directory,
            cookies_txt=req.cookies_txt or "",
            user_agent=req.user_agent or "",
            referer=req.referer or "",
            proxy=req.proxy or "",
        )
    )
    native_popup = trigger_popup(request.app, "progress", d_id, settings)
    return {"success": True, "download_id": d_id, "native_popup": native_popup}
