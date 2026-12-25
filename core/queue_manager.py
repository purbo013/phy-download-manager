import asyncio
import os
import subprocess
import uuid
from urllib.parse import urlparse
from typing import Dict, Any, Optional, Callable, Set
from .database import db, detect_category
from .downloader import DownloadTask, StreamRedirectError
from .grabber import MediaGrabber, sanitize_filename, is_audio_format
from .logger import log_error

STREAM_HOSTS = {
    "youtube.com",
    "youtu.be",
    "tiktok.com",
    "instagram.com",
    "twitter.com",
    "x.com",
    "facebook.com",
    "fb.watch",
    "vimeo.com",
    "twitch.tv",
    "dailymotion.com",
    "pornhub.com",
    "xvideos.com",
    "xnxx.com",
    "reddit.com",
    "bilibili.com",
    "rumble.com",
    "kick.com",
    "soundcloud.com",
    "threads.net",
    "pinterest.com",
}


def is_stream_url(url: str) -> bool:
    lower_url = (url or "").lower()
    path = lower_url.split("?")[0]
    if path.endswith((".m3u8", ".mpd")):
        return True
    try:
        host = (urlparse(lower_url).hostname or "").lower()
    except Exception:
        host = ""
    if host in STREAM_HOSTS:
        return True
    if host.startswith(("www.", "m.", "rt.")) and "." in host:
        return host.split(".", 1)[1] in STREAM_HOSTS
    return False


class QueueManager:
    def __init__(self, broadcast_cb: Optional[Callable] = None):
        self.broadcast_cb = broadcast_cb
        self.active_tasks: Dict[str, DownloadTask] = {}
        self.running_task_handles: Dict[str, asyncio.Task] = {}
        self.starting_ids: Set[str] = set()
        self.task_proxies: Dict[str, str] = {}
        self.media_grabber: Optional[MediaGrabber] = None
        self.is_running = True
        self.scheduler_task: Optional[asyncio.Task] = None

    async def initialize(self):
        settings = await db.get_settings()
        default_dir = settings.get("default_download_dir", os.path.abspath("downloads"))
        self.media_grabber = MediaGrabber(default_dir, self.handle_task_event)

        # Reset any stale 'downloading' records from a previous crash/restart to 'paused'
        all_downloads = await db.get_all_downloads()
        for d in all_downloads:
            if d["status"] == "downloading":
                await db.update_download(d["id"], {"status": "paused"})

        self.scheduler_task = asyncio.create_task(self._process_queue_loop())

    async def handle_task_event(self, event: Dict[str, Any]):
        if self.broadcast_cb:
            await self.broadcast_cb(event)

        ev_type = event.get("type")
        if ev_type in ("completed", "error"):
            download_id = event.get("download_id")
            if download_id:
                self.active_tasks.pop(download_id, None)
                self.running_task_handles.pop(download_id, None)
                self.starting_ids.discard(download_id)

            # Trigger next queued download
            await self._check_queue()
            await self._maybe_run_after_complete()

    def update_speed_limit(self, limit_kbps: int):
        for task in self.active_tasks.values():
            task.speed_limit_kbps = limit_kbps
            task.speed_limiter.update_limit(limit_kbps)

    async def _maybe_run_after_complete(self):
        all_downloads = await db.get_all_downloads()
        still_active = any(d["status"] in ("downloading", "queued") for d in all_downloads)
        if still_active:
            return

        settings = await db.get_settings()
        action = (settings.get("action_on_complete") or "none").lower()
        if action == "none":
            return

        async def _delayed_action():
            await asyncio.sleep(2.5)
            if action == "exit":
                os._exit(0)
            elif action == "sleep":
                subprocess.Popen(["rundll32.exe", "powrprof.dll,SetSuspendState", "0,1,0"])
            elif action == "shutdown":
                subprocess.Popen(["shutdown", "/s", "/t", "15"])

        asyncio.create_task(_delayed_action())

    async def _process_queue_loop(self):
        while self.is_running:
            try:
                await self._check_queue()
            except Exception as e:
                log_error("QueueManager", f"Queue loop error: {e}", exc=e)
                print(f"[QueueManager] Error in queue loop: {e}")
            await asyncio.sleep(2)

    def _get_active_count(self) -> int:
        http_active = sum(1 for t in self.active_tasks.values() if t.status == "downloading")
        media_active = len(self.media_grabber.active_processes) if self.media_grabber else 0
        return http_active + media_active

    async def _check_queue(self):
        settings = await db.get_settings()
        max_concurrent = max(1, int(settings.get("max_concurrent_downloads", 3)))

        active_count = self._get_active_count()
        if active_count >= max_concurrent:
            return

        all_downloads = await db.get_all_downloads()
        queued = [
            d for d in all_downloads
            if d["status"] == "queued" and d["id"] not in self.starting_ids
        ]

        slots_available = max_concurrent - active_count
        for d in queued[:slots_available]:
            await self.start_download(d["id"])

    async def add_download(self, url: str, filename: Optional[str] = None,
                           save_dir: Optional[str] = None, segments: int = 8,
                           cookies: str = "", user_agent: str = "",
                           referrer: str = "", auto_start: bool = True,
                           proxy: str = "") -> str:
        settings = await db.get_settings()
        default_dir = settings.get("default_download_dir", os.path.abspath("downloads"))
        speed_limit = int(settings.get("speed_limit_kbps", 0) or 0)

        download_id = str(uuid.uuid4())[:8]
        target_dir = save_dir or default_dir

        stream_flag = 1 if is_stream_url(url) else 0
        initial_name = filename or f"file_{download_id}"
        category = "Videos" if stream_flag else detect_category(initial_name)

        sort_enabled = settings.get("sort_by_file_type", settings.get("auto_categorize", "true")) == "true"
        if sort_enabled and not save_dir:
            folder_name = "Video" if category == "Videos" else category
            target_dir = os.path.join(target_dir, folder_name)

        record = {
            "id": download_id,
            "url": url,
            "filename": initial_name,
            "save_directory": target_dir,
            "category": category,
            "total_bytes": 0,
            "downloaded_bytes": 0,
            "status": "queued" if auto_start else "paused",
            "segments_count": max(1, min(32, int(segments or 8))),
            "cookies": cookies,
            "user_agent": user_agent,
            "referrer": referrer,
            "speed_limit_kbps": speed_limit,
            "can_resume": 0 if stream_flag else 1,
            "is_media": stream_flag,
            "format_id": "bestvideo+bestaudio/b/best" if stream_flag else ""
        }

        await db.add_download(record)
        if proxy and proxy.strip():
            self.task_proxies[download_id] = proxy.strip()

        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "item_added",
                "item": record
            })

        if auto_start:
            asyncio.create_task(self._check_queue())

        return download_id

    async def start_download(self, download_id: str):
        if download_id in self.starting_ids:
            return
        if download_id in self.active_tasks and self.active_tasks[download_id].status == "downloading":
            return
        if self.media_grabber and download_id in self.media_grabber.active_processes:
            return

        d_record = await db.get_download(download_id)
        if not d_record:
            return

        self.starting_ids.add(download_id)

        try:
            is_stream = bool(d_record.get("is_media")) or is_stream_url(d_record["url"])

            if is_stream:
                if not self.media_grabber:
                    self.starting_ids.discard(download_id)
                    return

                fmt = d_record.get("format_id") or "bestvideo+bestaudio/b/best"
                base_name = os.path.splitext(d_record["filename"])[0]
                save_dir = d_record["save_directory"]

                await db.update_download(download_id, {
                    "status": "downloading",
                    "is_media": 1,
                    "format_id": fmt,
                    "error_message": None
                })

                async def _run_stream():
                    try:
                        nonlocal base_name, save_dir
                        # If added via plain URL without probing title first, probe title now
                        task_proxy = self.task_proxies.get(download_id, "")
                        if base_name == f"file_{download_id}" or not base_name:
                            info = await self.media_grabber.get_media_info(d_record["url"], proxy=task_proxy)
                            if info.get("success") and info.get("title"):
                                base_name = sanitize_filename(info["title"])
                                ext = "mp3" if is_audio_format(fmt) else "mp4"
                                await db.update_download(download_id, {
                                    "filename": f"{base_name}.{ext}"
                                })

                        await self.media_grabber.download_stream(
                            download_id=download_id,
                            url=d_record["url"],
                            format_id=fmt,
                            filename=base_name,
                            save_dir=save_dir,
                            proxy=task_proxy
                        )
                    finally:
                        self.starting_ids.discard(download_id)
                        self.running_task_handles.pop(download_id, None)

                h = asyncio.create_task(_run_stream())
                self.running_task_handles[download_id] = h
                return

            if download_id in self.task_proxies:
                d_record["proxy"] = self.task_proxies[download_id]
            task = DownloadTask(d_record, event_cb=self.handle_task_event)
            self.active_tasks[download_id] = task

            async def _run_http():
                try:
                    await task.start()
                except StreamRedirectError:
                    self.active_tasks.pop(download_id, None)
                    self.starting_ids.discard(download_id)
                    self.running_task_handles.pop(download_id, None)
                    await db.update_download(download_id, {
                        "is_media": 1,
                        "can_resume": 0,
                        "category": "Videos",
                        "format_id": d_record.get("format_id") or "bestvideo+bestaudio/b/best",
                    })
                    await self._start_download_task(download_id)
                    return
                except Exception as e:
                    log_error("QueueManager", f"Error running task {download_id}: {e}", exc=e)
                    print(f"[QueueManager] Error running task {download_id}: {e}")
                finally:
                    self.starting_ids.discard(download_id)
                    self.running_task_handles.pop(download_id, None)

            h = asyncio.create_task(_run_http())
            self.running_task_handles[download_id] = h
        except Exception:
            self.starting_ids.discard(download_id)
            raise

    async def pause_download(self, download_id: str):
        self.starting_ids.discard(download_id)

        if self.media_grabber and download_id in self.media_grabber.active_processes:
            await self.media_grabber.pause(download_id)
            if download_id in self.running_task_handles:
                self.running_task_handles.pop(download_id, None)
        elif download_id in self.active_tasks:
            await self.active_tasks[download_id].pause()
            handle = self.running_task_handles.pop(download_id, None)
            if handle and not handle.done():
                handle.cancel()
        else:
            handle = self.running_task_handles.pop(download_id, None)
            if handle and not handle.done():
                handle.cancel()
            await db.update_download(download_id, {"status": "paused"})

        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "paused",
                "download_id": download_id
            })

    async def pause_all(self):
        ids_to_pause = set(self.active_tasks.keys())
        if self.media_grabber:
            ids_to_pause.update(self.media_grabber.active_processes.keys())
        for task_id in list(ids_to_pause):
            await self.pause_download(task_id)

    async def resume_download(self, download_id: str):
        await db.update_download(download_id, {"status": "queued", "error_message": None})
        await self.start_download(download_id)

    async def delete_download(self, download_id: str, delete_file: bool = False):
        await self.pause_download(download_id)
        d_record = await db.get_download(download_id)
        if d_record and delete_file:
            path = os.path.join(d_record["save_directory"], d_record["filename"])
            for p in (
                path,
                path + ".apexget",
                path + ".part",
                f"{path}.{download_id}.apexget",
                f"{path}.{download_id}.phydl",
                f"{path}.{download_id}.hls.ts.phydl",
            ):
                if os.path.exists(p):
                    try:
                        os.remove(p)
                    except Exception:
                        pass
        await db.delete_download(download_id)
        self.active_tasks.pop(download_id, None)
        self.running_task_handles.pop(download_id, None)
        self.starting_ids.discard(download_id)
        if self.media_grabber:
            self.media_grabber.active_streams.pop(download_id, None)
            self.media_grabber.paused_ids.discard(download_id)
        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "item_deleted",
                "download_id": download_id
            })
