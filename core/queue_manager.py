import asyncio
import os
import uuid
import time
from typing import Dict, Any, List, Optional, Callable
from .database import db, detect_category
from .downloader import DownloadTask
from .grabber import MediaGrabber

class QueueManager:
    def __init__(self, broadcast_cb: Optional[Callable] = None):
        self.broadcast_cb = broadcast_cb
        self.active_tasks: Dict[str, DownloadTask] = {}
        self.running_task_handles: Dict[str, asyncio.Task] = {}
        self.media_grabber: Optional[MediaGrabber] = None
        self.is_running = True
        self.scheduler_task: Optional[asyncio.Task] = None

    async def initialize(self):
        settings = await db.get_settings()
        default_dir = settings.get("default_download_dir", os.path.abspath("downloads"))
        self.media_grabber = MediaGrabber(default_dir, self.handle_task_event)
        self.scheduler_task = asyncio.create_task(self._process_queue_loop())

    async def handle_task_event(self, event: Dict[str, Any]):
        if self.broadcast_cb:
            await self.broadcast_cb(event)

        # If completed, check for after-complete actions or auto-trigger next
        if event.get("type") == "completed":
            download_id = event.get("download_id")
            if download_id in self.active_tasks:
                del self.active_tasks[download_id]
            if download_id in self.running_task_handles:
                del self.running_task_handles[download_id]

            # Trigger next in queue
            await self._check_queue()

    async def _process_queue_loop(self):
        while self.is_running:
            try:
                await self._check_queue()
            except Exception as e:
                print(f"[QueueManager] Error in queue loop: {e}")
            await asyncio.sleep(2)

    async def _check_queue(self):
        settings = await db.get_settings()
        max_concurrent = int(settings.get("max_concurrent_downloads", 3))

        active_count = len([t for t in self.active_tasks.values() if t.status == "downloading"])
        if active_count >= max_concurrent:
            return

        all_downloads = await db.get_all_downloads()
        queued = [d for d in all_downloads if d["status"] == "queued"]

        slots_available = max_concurrent - active_count
        for d in queued[:slots_available]:
            await self.start_download(d["id"])

    async def add_download(self, url: str, filename: Optional[str] = None,
                           save_dir: Optional[str] = None, segments: int = 8,
                           cookies: str = "", user_agent: str = "",
                           auto_start: bool = True) -> str:
        settings = await db.get_settings()
        default_dir = settings.get("default_download_dir", os.path.abspath("downloads"))

        download_id = str(uuid.uuid4())[:8]
        target_dir = save_dir or default_dir

        # Temporary initial filename
        initial_name = filename or "file_" + download_id
        category = detect_category(initial_name)

        if settings.get("auto_categorize", "true") == "true":
            cat_dir = os.path.join(target_dir, category)
            target_dir = cat_dir

        record = {
            "id": download_id,
            "url": url,
            "filename": initial_name,
            "save_directory": target_dir,
            "category": category,
            "total_bytes": 0,
            "downloaded_bytes": 0,
            "status": "queued" if auto_start else "paused",
            "segments_count": segments,
            "cookies": cookies,
            "user_agent": user_agent,
            "can_resume": 1
        }

        await db.add_download(record)

        if auto_start:
            asyncio.create_task(self.start_download(download_id))

        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "item_added",
                "item": record
            })

        return download_id

    async def start_download(self, download_id: str):
        d_record = await db.get_download(download_id)
        if not d_record:
            return

        is_stream = d_record.get("is_media") or any(domain in d_record["url"] for domain in ["youtube.com", "youtu.be", "tiktok.com", "instagram.com", "twitter.com", "x.com"])

        if is_stream:
            if self.media_grabber:
                fmt = d_record.get("format_id") or "bestvideo+bestaudio/best"
                base_name = os.path.splitext(d_record["filename"])[0]
                await db.update_download(download_id, {"status": "downloading"})
                asyncio.create_task(
                    self.media_grabber.download_stream(
                        download_id=download_id,
                        url=d_record["url"],
                        format_id=fmt,
                        filename=base_name,
                        save_dir=d_record["save_directory"]
                    )
                )
            return

        if download_id in self.active_tasks and self.active_tasks[download_id].status == "downloading":
            return

        task = DownloadTask(d_record, event_cb=self.handle_task_event)
        self.active_tasks[download_id] = task

        async def _run():
            try:
                await task.start()
            except Exception as e:
                print(f"Error running task {download_id}: {e}")

        h = asyncio.create_task(_run())
        self.running_task_handles[download_id] = h

    async def pause_download(self, download_id: str):
        if self.media_grabber and download_id in self.media_grabber.active_processes:
            await self.media_grabber.pause(download_id)
        elif download_id in self.active_tasks:
            await self.active_tasks[download_id].pause()
            if download_id in self.running_task_handles:
                self.running_task_handles[download_id].cancel()
                del self.running_task_handles[download_id]
        else:
            await db.update_download(download_id, {"status": "paused"})

        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "paused",
                "download_id": download_id
            })

    async def pause_all(self):
        for task_id in list(self.active_tasks.keys()):
            await self.pause_download(task_id)

    async def resume_download(self, download_id: str):
        await db.update_download(download_id, {"status": "queued"})
        await self.start_download(download_id)

    async def delete_download(self, download_id: str, delete_file: bool = False):
        await self.pause_download(download_id)
        d_record = await db.get_download(download_id)
        if d_record and delete_file:
            path = os.path.join(d_record["save_directory"], d_record["filename"])
            temp = path + ".apexget"
            for p in (path, temp):
                if os.path.exists(p):
                    try:
                        os.remove(p)
                    except Exception:
                        pass
        await db.delete_download(download_id)
        if download_id in self.active_tasks:
            del self.active_tasks[download_id]
        if self.broadcast_cb:
            await self.broadcast_cb({
                "type": "item_deleted",
                "download_id": download_id
            })
