import os
import re
import asyncio
import time
import httpx
from urllib.parse import urlparse, unquote
from typing import Dict, Any, Optional, Callable, List
from pathlib import Path
from .database import db, detect_category

CHUNK_SIZE = 64 * 1024 # 64 KB

class SegmentWorker:
    def __init__(self, download_id: str, segment_num: int, start: int, current: int, end: int,
                 target_file: str, url: str, headers: Dict[str, str],
                 progress_cb: Callable, speed_limiter: Optional[Any] = None):
        self.download_id = download_id
        self.segment_num = segment_num
        self.start = start
        self.current = current
        self.end = end
        self.target_file = target_file
        self.url = url
        self.headers = headers
        self.progress_cb = progress_cb
        self.speed_limiter = speed_limiter
        self.is_finished = (self.current >= self.end)
        self.is_paused = False

    async def run(self, client: httpx.AsyncClient, file_lock: asyncio.Lock):
        if self.is_finished:
            return

        range_hdr = f"bytes={self.current}-{self.end}"
        req_headers = dict(self.headers)
        req_headers["Range"] = range_hdr

        try:
            async with client.stream("GET", self.url, headers=req_headers, timeout=30.0) as resp:
                if resp.status_code not in (200, 206):
                    raise Exception(f"HTTP status {resp.status_code} on segment {self.segment_num}")

                async for chunk in resp.aiter_bytes(chunk_size=CHUNK_SIZE):
                    if self.is_paused:
                        break

                    chunk_len = len(chunk)
                    if chunk_len == 0:
                        continue

                    # Write chunk to exact offset
                    async with file_lock:
                        def _write():
                            with open(self.target_file, "r+b") as f:
                                f.seek(self.current)
                                f.write(chunk)
                                f.flush()
                        await asyncio.to_thread(_write)

                    self.current += chunk_len
                    await self.progress_cb(self.segment_num, chunk_len, self.current)

                    if self.speed_limiter:
                        await self.speed_limiter.throttle(chunk_len)

                    if self.current > self.end:
                        break

            if self.current >= self.end:
                self.is_finished = True
        except asyncio.CancelledError:
            self.is_paused = True
            raise
        except Exception as e:
            if not self.is_paused:
                raise e

class SpeedLimiter:
    def __init__(self, limit_kbps: int):
        self.limit_kbps = limit_kbps # in KB/s (0 = unlimited)
        self.last_check = time.time()
        self.bytes_in_window = 0

    def update_limit(self, limit_kbps: int):
        self.limit_kbps = limit_kbps

    async def throttle(self, chunk_len: int):
        if self.limit_kbps <= 0:
            return

        self.bytes_in_window += chunk_len
        limit_bytes_per_sec = self.limit_kbps * 1024
        now = time.time()
        elapsed = now - self.last_check

        if elapsed >= 0.5:
            current_rate = self.bytes_in_window / elapsed
            if current_rate > limit_bytes_per_sec:
                sleep_needed = (self.bytes_in_window / limit_bytes_per_sec) - elapsed
                if sleep_needed > 0:
                    await asyncio.sleep(min(sleep_needed, 1.0))
            self.last_check = time.time()
            self.bytes_in_window = 0

class DownloadTask:
    def __init__(self, download_data: Dict[str, Any], event_cb: Optional[Callable] = None):
        self.id = download_data["id"]
        self.url = download_data["url"]
        self.filename = download_data["filename"]
        self.save_dir = download_data["save_directory"]
        self.total_bytes = download_data.get("total_bytes", 0)
        self.downloaded_bytes = download_data.get("downloaded_bytes", 0)
        self.status = download_data.get("status", "queued")
        self.can_resume = bool(download_data.get("can_resume", 1))
        self.segments_count = int(download_data.get("segments_count", 8))
        self.etag = download_data.get("etag", "")
        self.last_modified = download_data.get("last_modified", "")
        self.speed_limit_kbps = int(download_data.get("speed_limit_kbps", 0))
        self.cookies = download_data.get("cookies", "")
        self.user_agent = download_data.get("user_agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ApexGet/1.0")

        self.event_cb = event_cb
        self.segments: List[Dict[str, Any]] = []
        self.workers: List[SegmentWorker] = []
        self.worker_tasks: List[asyncio.Task] = []
        self.speed_limiter = SpeedLimiter(self.speed_limit_kbps)
        self.file_lock = asyncio.Lock()
        self.target_path = os.path.join(self.save_dir, self.filename)
        self.temp_path = self.target_path + ".apexget"

        # Speed metrics
        self.speed_bps = 0
        self.last_bytes = self.downloaded_bytes
        self.last_time = time.time()
        self.speed_history = []
        self._stop_event = asyncio.Event()

    def get_headers(self) -> Dict[str, str]:
        headers = {
            "User-Agent": self.user_agent or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) ApexGet/1.0",
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Connection": "keep-alive"
        }
        if self.cookies:
            headers["Cookie"] = self.cookies
        return headers

    async def probe(self) -> Dict[str, Any]:
        """Probes the URL for file size, resume capability, and content disposition filename."""
        headers = self.get_headers()
        async with httpx.AsyncClient(follow_redirects=True, timeout=15.0) as client:
            resp = await client.head(self.url, headers=headers)
            if resp.status_code >= 400 or "content-length" not in resp.headers:
                # Fallback to GET stream with range 0-0
                range_headers = dict(headers)
                range_headers["Range"] = "bytes=0-0"
                resp = await client.get(self.url, headers=range_headers)

            content_length = int(resp.headers.get("content-length", 0))
            content_range = resp.headers.get("content-range", "")
            if content_range and "/" in content_range:
                try:
                    total = int(content_range.split("/")[-1])
                    if total > 0:
                        content_length = total
                except Exception:
                    pass

            accept_ranges = resp.headers.get("accept-ranges", "").lower() == "bytes" or resp.status_code == 206
            etag = resp.headers.get("etag", "")
            last_modified = resp.headers.get("last-modified", "")

            # Filename detection
            content_disp = resp.headers.get("content-disposition", "")
            filename = ""
            if content_disp:
                match = re.search(r'filename\*?=(?:UTF-8\'\')?["\']?([^";\r\n]*)["\']?', content_disp, re.IGNORECASE)
                if match:
                    filename = unquote(match.group(1).strip().strip("'\""))

            if not filename:
                parsed = urlparse(str(resp.url))
                filename = os.path.basename(unquote(parsed.path))
                if not filename or "." not in filename:
                    filename = "downloaded_file.bin"

            # Clean filename from illegal characters
            filename = re.sub(r'[\\/*?:"<>|]', '_', filename)

            self.total_bytes = content_length
            self.can_resume = accept_ranges and (content_length > 0)
            self.etag = etag
            self.last_modified = last_modified
            if not self.filename or self.filename == "download":
                self.filename = filename
            self.target_path = os.path.join(self.save_dir, self.filename)
            self.temp_path = self.target_path + ".apexget"

            return {
                "total_bytes": self.total_bytes,
                "can_resume": self.can_resume,
                "filename": self.filename,
                "etag": self.etag,
                "last_modified": self.last_modified
            }

    async def _on_chunk_progress(self, segment_num: int, chunk_len: int, current_offset: int):
        self.downloaded_bytes += chunk_len
        for s in self.segments:
            if s["segment_number"] == segment_num:
                s["current_offset"] = current_offset
                if current_offset >= s["end_offset"]:
                    s["is_finished"] = 1
                break

    async def _speed_monitor_loop(self):
        while not self._stop_event.is_set():
            await asyncio.sleep(0.5)
            now = time.time()
            elapsed = now - self.last_time
            if elapsed >= 0.5:
                bytes_diff = self.downloaded_bytes - self.last_bytes
                self.speed_bps = int(bytes_diff / elapsed)
                self.last_bytes = self.downloaded_bytes
                self.last_time = now

                # Keep speed history for graph (last 30 ticks)
                self.speed_history.append(self.speed_bps)
                if len(self.speed_history) > 30:
                    self.speed_history.pop(0)

                # Periodic update to database
                await db.update_download(self.id, {
                    "downloaded_bytes": self.downloaded_bytes,
                    "status": self.status
                })
                if self.can_resume:
                    await db.save_segments(self.id, self.segments)

                if self.event_cb:
                    await self.event_cb({
                        "type": "progress",
                        "download_id": self.id,
                        "downloaded_bytes": self.downloaded_bytes,
                        "total_bytes": self.total_bytes,
                        "speed_bps": self.speed_bps,
                        "segments": self.segments,
                        "status": self.status
                    })

    async def start(self):
        self.status = "downloading"
        self._stop_event.clear()
        self.last_time = time.time()
        self.last_bytes = self.downloaded_bytes

        Path(self.save_dir).mkdir(parents=True, exist_ok=True)

        if not self.total_bytes or self.total_bytes <= 0:
            await self.probe()

        # Update database with probed info
        await db.update_download(self.id, {
            "total_bytes": self.total_bytes,
            "filename": self.filename,
            "can_resume": 1 if self.can_resume else 0,
            "status": "downloading",
            "category": detect_category(self.filename)
        })

        # Load or create segments
        existing_segs = await db.get_segments(self.id)
        if existing_segs and len(existing_segs) > 0 and os.path.exists(self.temp_path):
            self.segments = existing_segs
        else:
            # Create segments
            self.segments = []
            if not self.can_resume or self.total_bytes <= 0 or self.segments_count <= 1:
                # Single connection mode
                self.segments_count = 1
                self.segments.append({
                    "segment_number": 0,
                    "start_offset": 0,
                    "current_offset": 0,
                    "end_offset": self.total_bytes - 1 if self.total_bytes > 0 else 0,
                    "is_finished": 0
                })
            else:
                seg_size = self.total_bytes // self.segments_count
                for i in range(self.segments_count):
                    s_start = i * seg_size
                    s_end = (self.total_bytes - 1) if (i == self.segments_count - 1) else ((i + 1) * seg_size - 1)
                    self.segments.append({
                        "segment_number": i,
                        "start_offset": s_start,
                        "current_offset": s_start,
                        "end_offset": s_end,
                        "is_finished": 0
                    })

            # Pre-allocate sparse file if total size known
            def _init_file():
                with open(self.temp_path, "wb") as f:
                    if self.total_bytes > 0:
                        f.seek(self.total_bytes - 1)
                        f.write(b"\0")
                    f.flush()
            await asyncio.to_thread(_init_file)
            await db.save_segments(self.id, self.segments)

        # Start speed monitor
        monitor_task = asyncio.create_task(self._speed_monitor_loop())

        try:
            # Build workers
            self.workers = []
            limits = httpx.Limits(max_keepalive_connections=self.segments_count + 4, max_connections=self.segments_count + 8)
            async with httpx.AsyncClient(follow_redirects=True, limits=limits, timeout=60.0) as client:
                if self.can_resume and self.segments_count > 1:
                    worker_coros = []
                    for s in self.segments:
                        w = SegmentWorker(
                            download_id=self.id,
                            segment_num=s["segment_number"],
                            start=s["start_offset"],
                            current=s["current_offset"],
                            end=s["end_offset"],
                            target_file=self.temp_path,
                            url=self.url,
                            headers=self.get_headers(),
                            progress_cb=self._on_chunk_progress,
                            speed_limiter=self.speed_limiter
                        )
                        self.workers.append(w)
                        worker_coros.append(w.run(client, self.file_lock))
                    await asyncio.gather(*worker_coros)
                else:
                    # Single stream download
                    async with client.stream("GET", self.url, headers=self.get_headers(), timeout=60.0) as resp:
                        if resp.status_code not in (200, 206):
                            raise Exception(f"HTTP status {resp.status_code}")
                        async with self.file_lock:
                            def _write_single():
                                mode = "ab" if self.downloaded_bytes > 0 else "wb"
                                with open(self.temp_path, mode) as f:
                                    pass
                            await asyncio.to_thread(_write_single)

                        async for chunk in resp.aiter_bytes(chunk_size=CHUNK_SIZE):
                            if self._stop_event.is_set():
                                break
                            chunk_len = len(chunk)
                            def _append(data):
                                with open(self.temp_path, "ab") as f:
                                    f.write(data)
                            await asyncio.to_thread(_append, chunk)
                            await self._on_chunk_progress(0, chunk_len, self.downloaded_bytes + chunk_len)
                            if self.speed_limiter:
                                await self.speed_limiter.throttle(chunk_len)

            # Check if all completed
            if not self._stop_event.is_set():
                # Final rename
                if os.path.exists(self.target_path):
                    try:
                        os.remove(self.target_path)
                    except Exception:
                        pass
                os.rename(self.temp_path, self.target_path)
                self.status = "completed"
                now_str = time.strftime("%Y-%m-%d %H:%M:%S")
                await db.update_download(self.id, {
                    "status": "completed",
                    "downloaded_bytes": self.total_bytes if self.total_bytes > 0 else self.downloaded_bytes,
                    "completed_at": now_str
                })
                if self.event_cb:
                    await self.event_cb({
                        "type": "completed",
                        "download_id": self.id,
                        "filename": self.filename,
                        "save_path": self.target_path
                    })
        except asyncio.CancelledError:
            self.status = "paused"
            await db.update_download(self.id, {"status": "paused", "downloaded_bytes": self.downloaded_bytes})
        except Exception as e:
            self.status = "error"
            await db.update_download(self.id, {"status": "error", "error_message": str(e)})
            if self.event_cb:
                await self.event_cb({
                    "type": "error",
                    "download_id": self.id,
                    "error": str(e)
                })
        finally:
            self._stop_event.set()
            monitor_task.cancel()

    async def pause(self):
        self.status = "paused"
        self._stop_event.set()
        for w in self.workers:
            w.is_paused = True
        await db.update_download(self.id, {"status": "paused", "downloaded_bytes": self.downloaded_bytes})
        if self.can_resume:
            await db.save_segments(self.id, self.segments)
        if self.event_cb:
            await self.event_cb({
                "type": "paused",
                "download_id": self.id
            })
