import os
import re
import ssl
import asyncio
import time
import httpx
from urllib.parse import urlparse, unquote
from typing import Dict, Any, Optional, Callable, List
from pathlib import Path
from .database import db, detect_category
from .logger import log_error

CHUNK_SIZE = 64 * 1024  # 64 KB


class StreamRedirectError(Exception):
    """Raised when an HTTP probe reveals an HTML page or HLS/DASH stream rather than a direct binary."""
    pass
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)


class RangeNotSupportedError(Exception):
    """Raised when a server ignores the Range header and returns HTTP 200."""


class SegmentWorker:
    def __init__(self, download_id: str, segment_num: int, start: int, current: int, end: int,
                 target_file: str, url: str, headers: Dict[str, str],
                 progress_cb: Callable, speed_limiter: Optional[Any] = None,
                 max_retries: int = 3, steal_cb: Optional[Callable] = None):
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
        self.max_retries = max_retries
        self.steal_cb = steal_cb
        self.is_finished = (self.current > self.end)
        self.is_paused = False

    async def run(self, client: httpx.AsyncClient, file_handle, file_lock: asyncio.Lock):
        while True:
            if self.is_finished:
                if self.steal_cb and not self.is_paused and self.steal_cb(self):
                    continue
                return

            attempt = 0
            while not self.is_finished and not self.is_paused:
                range_hdr = f"bytes={self.current}-{self.end}"
                req_headers = dict(self.headers)
                req_headers["Range"] = range_hdr

                try:
                    async with client.stream("GET", self.url, headers=req_headers, timeout=30.0) as resp:
                        if resp.status_code == 200:
                            # Server ignored Range header; do not corrupt file
                            raise RangeNotSupportedError(
                                f"Server returned HTTP 200 instead of 206 for segment {self.segment_num}"
                            )
                        if resp.status_code in (429, 503):
                            # CDN rate-limited parallel connections -> fall back to single-stream
                            raise RangeNotSupportedError(
                                f"Server membatasi koneksi paralel (HTTP {resp.status_code}) pada segmen {self.segment_num}"
                            )
                        if resp.status_code != 206:
                            raise Exception(f"HTTP status {resp.status_code} on segment {self.segment_num}")

                        async for chunk in resp.aiter_bytes(chunk_size=CHUNK_SIZE):
                            if self.is_paused:
                                return

                            if not chunk:
                                continue

                            # Clamp chunk so we never write past self.end
                            remaining = (self.end - self.current) + 1
                            if remaining <= 0:
                                break
                            if len(chunk) > remaining:
                                chunk = chunk[:remaining]

                            chunk_len = len(chunk)
                            write_offset = self.current

                            async with file_lock:
                                def _write(offset=write_offset, data=chunk):
                                    file_handle.seek(offset)
                                    file_handle.write(data)
                                await asyncio.to_thread(_write)

                            self.current += chunk_len
                            await self.progress_cb(self.segment_num, chunk_len, self.current)

                            if self.speed_limiter:
                                await self.speed_limiter.throttle(chunk_len)

                            if self.current > self.end:
                                break

                    if self.current > self.end:
                        self.is_finished = True
                        break
                    elif not self.is_paused:
                        # Stream ended early before segment completed -> retry
                        attempt += 1
                        if attempt > self.max_retries:
                            raise Exception(
                                f"Segmen {self.segment_num} terputus sebelum selesai ({self.current}/{self.end})"
                            )
                        await asyncio.sleep(min(2 * attempt, 5))

                except asyncio.CancelledError:
                    self.is_paused = True
                    raise
                except RangeNotSupportedError:
                    raise
                except (httpx.TransportError, httpx.TimeoutException) as e:
                    if self.is_paused:
                        return
                    attempt += 1
                    if attempt > self.max_retries:
                        raise Exception(f"Koneksi segmen {self.segment_num} gagal: {e}")
                    await asyncio.sleep(min(2 * attempt, 5))
                except Exception as e:
                    if not self.is_paused:
                        raise e
                    return


class SpeedLimiter:
    def __init__(self, limit_kbps: int):
        self.limit_kbps = limit_kbps  # in KB/s (0 = unlimited)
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


def _extract_filename_from_headers(resp: httpx.Response) -> str:
    content_disp = resp.headers.get("content-disposition", "")
    filename = ""
    if content_disp:
        # Prefer RFC 5987 filename*=UTF-8''...
        m_ext = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;\r\n]+)", content_disp)
        if m_ext:
            filename = unquote(m_ext.group(1).strip().strip("'\""))
        else:
            m_quoted = re.search(r'filename\s*=\s*"([^"]+)"', content_disp, re.IGNORECASE)
            if m_quoted:
                filename = unquote(m_quoted.group(1).strip())
            else:
                m_plain = re.search(r'filename\s*=\s*([^;\r\n]+)', content_disp, re.IGNORECASE)
                if m_plain:
                    filename = unquote(m_plain.group(1).strip().strip("'\""))

    if not filename:
        parsed = urlparse(str(resp.url))
        base = os.path.basename(unquote(parsed.path))
        if base and "." in base:
            filename = base
        elif base:
            filename = base

    if not filename:
        filename = "downloaded_file.bin"

    # Clean filename from illegal Windows characters
    filename = re.sub(r'[\\/*?:"<>|]', '_', filename).strip('. ')
    return filename or "downloaded_file.bin"


def _is_placeholder_filename(name: str, download_id: str) -> bool:
    if not name:
        return True
    return name in ("download", f"file_{download_id}")


def _get_unique_path(path: str) -> str:
    """Returns a non-colliding file path like 'name (2).ext' if path already exists."""
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    counter = 2
    while os.path.exists(f"{base} ({counter}){ext}"):
        counter += 1
    return f"{base} ({counter}){ext}"


class DownloadTask:
    def __init__(self, download_data: Dict[str, Any], event_cb: Optional[Callable] = None):
        self.id = download_data["id"]
        self.url = download_data["url"]
        self.filename = download_data["filename"]
        self.save_dir = download_data["save_directory"]
        self.total_bytes = int(download_data.get("total_bytes") or 0)
        self.downloaded_bytes = int(download_data.get("downloaded_bytes") or 0)
        self.status = download_data.get("status", "queued")
        self.can_resume = bool(download_data.get("can_resume", 1))
        self.segments_count = max(1, min(32, int(download_data.get("segments_count") or 8)))
        self.etag = download_data.get("etag") or ""
        self.last_modified = download_data.get("last_modified") or ""
        self.speed_limit_kbps = int(download_data.get("speed_limit_kbps") or 0)
        self.cookies = download_data.get("cookies") or ""
        self.user_agent = download_data.get("user_agent") or DEFAULT_USER_AGENT
        self.referrer = download_data.get("referrer") or ""
        self.proxy = (download_data.get("proxy") or "").strip() or None

        self.event_cb = event_cb
        self.segments: List[Dict[str, Any]] = []
        self.workers: List[SegmentWorker] = []
        self.worker_tasks: List[asyncio.Task] = []
        self.speed_limiter = SpeedLimiter(self.speed_limit_kbps)
        self.file_lock = asyncio.Lock()
        self.target_path = os.path.join(self.save_dir, self.filename)
        self.temp_path = f"{self.target_path}.{self.id}.phydl"

        # Speed metrics
        self.speed_bps = 0
        self.last_bytes = self.downloaded_bytes
        self.last_time = time.time()
        self.speed_history: List[int] = []
        self._stop_event = asyncio.Event()

    def get_headers(self) -> Dict[str, str]:
        headers = {
            "User-Agent": self.user_agent or DEFAULT_USER_AGENT,
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Connection": "keep-alive"
        }
        if self.cookies:
            headers["Cookie"] = self.cookies
        if self.referrer:
            headers["Referer"] = self.referrer
        return headers

    def _parse_probe_response(self, resp: httpx.Response) -> Dict[str, Any]:
        content_length = 0
        raw_cl = resp.headers.get("content-length", "")
        if raw_cl.isdigit():
            content_length = int(raw_cl)

        content_range = resp.headers.get("content-range", "")
        if content_range and "/" in content_range:
            total_part = content_range.split("/")[-1].strip()
            if total_part.isdigit():
                content_length = int(total_part)
            elif resp.status_code == 206:
                # bytes 0-0/* means unknown total size, don't mistake 1 byte for total
                content_length = 0

        accept_ranges = (
            resp.headers.get("accept-ranges", "").lower() == "bytes"
            or resp.status_code == 206
        )
        etag = resp.headers.get("etag", "")
        last_modified = resp.headers.get("last-modified", "")
        detected_name = _extract_filename_from_headers(resp)
        content_type = resp.headers.get("content-type", "").lower().split(";")[0].strip()

        return {
            "status_code": resp.status_code,
            "total_bytes": content_length,
            "accept_ranges": accept_ranges,
            "etag": etag,
            "last_modified": last_modified,
            "filename": detected_name,
            "content_type": content_type,
        }

    async def probe(self) -> Dict[str, Any]:
        """Probes the URL for file size, resume capability, and filename without downloading the body."""
        headers = self.get_headers()
        info: Optional[Dict[str, Any]] = None

        verify_attempts = [False] if not getattr(self, "verify_ssl", True) else [True, False]
        for idx, verify_flag in enumerate(verify_attempts):
            try:
                async with httpx.AsyncClient(follow_redirects=True, timeout=20.0, verify=verify_flag, proxy=self.proxy) as client:
                    # 1. Try HEAD first
                    try:
                        head_resp = await client.head(self.url, headers=headers)
                        if head_resp.status_code < 400:
                            parsed = self._parse_probe_response(head_resp)
                            if parsed["total_bytes"] > 0 and parsed["accept_ranges"]:
                                info = parsed
                            elif parsed["total_bytes"] > 0:
                                info = parsed
                    except Exception as head_err:
                        if verify_flag and ("CERTIFICATE_VERIFY_FAILED" in str(head_err) or "Hostname mismatch" in str(head_err) or isinstance(head_err, ssl.SSLError)):
                            raise head_err

                    # 2. Fallback or verify Range support using streamed GET with Range: bytes=0-0
                    if info is None or not info["accept_ranges"]:
                        range_headers = dict(headers)
                        range_headers["Range"] = "bytes=0-0"
                        try:
                            async with client.stream("GET", self.url, headers=range_headers) as resp:
                                if resp.status_code < 400:
                                    parsed = self._parse_probe_response(resp)
                                    if info is None or parsed["total_bytes"] > 0 or parsed["accept_ranges"]:
                                        info = parsed
                                elif resp.status_code == 416:
                                    pass
                                elif info is None:
                                    raise Exception(f"Server menolak permintaan (HTTP {resp.status_code})")
                        except Exception as e:
                            if verify_flag and ("CERTIFICATE_VERIFY_FAILED" in str(e) or "Hostname mismatch" in str(e) or isinstance(e, ssl.SSLError)):
                                raise e
                            if info is None:
                                async with client.stream("GET", self.url, headers=headers) as resp:
                                    if resp.status_code >= 400:
                                        raise Exception(f"Server menolak permintaan (HTTP {resp.status_code})")
                                    info = self._parse_probe_response(resp)

                    if info is None:
                        async with client.stream("GET", self.url, headers=headers) as resp:
                            if resp.status_code >= 400:
                                raise Exception(f"Server menolak permintaan (HTTP {resp.status_code})")
                            info = self._parse_probe_response(resp)
                self.verify_ssl = verify_flag
                break
            except Exception as probe_err:
                if idx == 0 and verify_flag and ("CERTIFICATE_VERIFY_FAILED" in str(probe_err) or "Hostname mismatch" in str(probe_err) or isinstance(probe_err, ssl.SSLError)):
                    self.verify_ssl = False
                    info = None
                    continue
                raise

        self.total_bytes = info["total_bytes"]
        self.can_resume = bool(info["accept_ranges"] and self.total_bytes > 0)
        self.etag = info["etag"]
        self.last_modified = info["last_modified"]
        self.content_type = info.get("content_type", "")

        if _is_placeholder_filename(self.filename, self.id):
            self.filename = info["filename"]

        # Update save_dir category folder if it was auto-placed in Miscellaneous
        new_category = detect_category(self.filename)
        if os.path.basename(os.path.normpath(self.save_dir)) == "Miscellaneous" and new_category != "Miscellaneous":
            parent_dir = os.path.dirname(os.path.normpath(self.save_dir))
            self.save_dir = os.path.join(parent_dir, new_category)

        self.target_path = os.path.join(self.save_dir, self.filename)
        self.temp_path = f"{self.target_path}.{self.id}.phydl"

        return {
            "total_bytes": self.total_bytes,
            "can_resume": self.can_resume,
            "filename": self.filename,
            "save_directory": self.save_dir,
            "category": new_category,
            "etag": self.etag,
            "last_modified": self.last_modified,
        }

    def _try_steal_segment(self, idle_worker: SegmentWorker) -> bool:
        """Dynamic segment stealing: idle worker splits the largest remaining active segment."""
        if self._stop_event.is_set() or idle_worker.is_paused:
            return False

        best_victim: Optional[SegmentWorker] = None
        best_remaining = 0
        min_steal_threshold = 512 * 1024  # 512 KB

        for w in self.workers:
            if w is idle_worker or w.is_finished or w.is_paused:
                continue
            rem = (w.end - w.current) + 1
            if rem > min_steal_threshold and rem > best_remaining:
                best_remaining = rem
                best_victim = w

        if not best_victim:
            return False

        mid = best_victim.current + (best_remaining // 2)
        if mid <= best_victim.current or mid > best_victim.end:
            return False

        old_end = best_victim.end
        best_victim.end = mid - 1

        idle_worker.start = mid
        idle_worker.current = mid
        idle_worker.end = old_end
        idle_worker.is_finished = False

        for s in self.segments:
            if s["segment_number"] == best_victim.segment_num:
                s["end_offset"] = best_victim.end
            elif s["segment_number"] == idle_worker.segment_num:
                s["start_offset"] = mid
                s["current_offset"] = mid
                s["end_offset"] = old_end
                s["is_finished"] = 0

        return True

    async def _on_chunk_progress(self, segment_num: int, chunk_len: int, current_offset: int):
        self.downloaded_bytes += chunk_len
        for s in self.segments:
            if s["segment_number"] == segment_num:
                s["current_offset"] = current_offset
                if s["end_offset"] >= 0 and current_offset > s["end_offset"]:
                    s["is_finished"] = 1
                break

    async def _speed_monitor_loop(self):
        while not self._stop_event.is_set():
            await asyncio.sleep(0.5)
            if self._stop_event.is_set():
                break
            now = time.time()
            elapsed = now - self.last_time
            if elapsed >= 0.5:
                bytes_diff = max(0, self.downloaded_bytes - self.last_bytes)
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
                if self.can_resume and self.segments:
                    await db.save_segments(self.id, self.segments)

                if self.event_cb:
                    await self.event_cb({
                        "type": "progress",
                        "download_id": self.id,
                        "filename": self.filename,
                        "downloaded_bytes": self.downloaded_bytes,
                        "total_bytes": self.total_bytes,
                        "speed_bps": self.speed_bps,
                        "segments": self.segments,
                        "status": self.status
                    })

    async def _download_single_stream(self, client: httpx.AsyncClient):
        """Downloads using a single HTTP stream, safely handling non-resumable servers."""
        req_headers = self.get_headers()
        resume_from = 0
        if self.can_resume and self.downloaded_bytes > 0 and os.path.exists(self.temp_path):
            actual_size = os.path.getsize(self.temp_path)
            if actual_size >= self.downloaded_bytes:
                resume_from = self.downloaded_bytes
                req_headers["Range"] = f"bytes={resume_from}-"

        for attempt in range(3):
            async with client.stream("GET", self.url, headers=req_headers, timeout=60.0) as resp:
                if resp.status_code in (429, 503) and attempt < 2 and not self._stop_event.is_set():
                    await asyncio.sleep(1.5 * (attempt + 1))
                    continue
                if resp.status_code not in (200, 206):
                    raise Exception(f"HTTP status {resp.status_code}")

                # If we asked for resume but server returned 200, restart from 0 cleanly
                if resp.status_code == 200:
                    resume_from = 0
                    self.downloaded_bytes = 0
                    self.last_bytes = 0
                    if self.segments:
                        self.segments[0]["current_offset"] = 0
                        self.segments[0]["is_finished"] = 0

                # Update total_bytes if server provides it now
                if self.total_bytes <= 0:
                    raw_cl = resp.headers.get("content-length", "")
                    if raw_cl.isdigit():
                        self.total_bytes = int(raw_cl) + resume_from
                        if self.segments:
                            self.segments[0]["end_offset"] = max(0, self.total_bytes - 1)
                        await db.update_download(self.id, {"total_bytes": self.total_bytes})

                mode = "r+b" if (resume_from > 0 and os.path.exists(self.temp_path)) else "wb"
                file_handle = open(self.temp_path, mode)
                try:
                    if resume_from > 0:
                        file_handle.seek(resume_from)
                        file_handle.truncate(resume_from)

                    async for chunk in resp.aiter_bytes(chunk_size=CHUNK_SIZE):
                        if self._stop_event.is_set():
                            break
                        if not chunk:
                            continue
                        chunk_len = len(chunk)
                        await asyncio.to_thread(file_handle.write, chunk)
                        await self._on_chunk_progress(0, chunk_len, self.downloaded_bytes + chunk_len)
                        if self.speed_limiter:
                            await self.speed_limiter.throttle(chunk_len)
                    await asyncio.to_thread(file_handle.flush)
                finally:
                    file_handle.close()
                return

    async def start(self):
        self.status = "downloading"
        self._stop_event.clear()
        self.last_time = time.time()
        self.last_bytes = self.downloaded_bytes
        monitor_task: Optional[asyncio.Task] = None

        try:
            settings = await db.get_settings()
            self.verify_ssl = settings.get("ignore_cert_errors", "false") != "true"
            if not self.total_bytes or self.total_bytes <= 0 or _is_placeholder_filename(self.filename, self.id):
                await self.probe()

            ctype = getattr(self, "content_type", "")
            lower_name = (self.filename or "").lower()
            is_html_page = (ctype == "text/html" and not lower_name.endswith((".html", ".htm")))
            is_manifest = ("mpegurl" in ctype or "dash+xml" in ctype)
            if is_html_page or is_manifest:
                raise StreamRedirectError(f"Detected {ctype} stream/page")

            is_video_ext = lower_name.endswith((".mp4", ".mkv", ".webm", ".avi", ".mov", ".flv"))
            is_non_media_ctype = ctype.startswith("text/") or ctype in ("application/json", "application/xml", "text/xml")
            if is_video_ext and (is_non_media_ctype or (0 < self.total_bytes < 16 * 1024)):
                raise ValueError(f"File tidak valid ({self.total_bytes} B, {ctype or 'unknown'}) - gunakan Browser Bridge")

            Path(self.save_dir).mkdir(parents=True, exist_ok=True)

            # Update database with probed info and clear any old error_message
            await db.update_download(self.id, {
                "total_bytes": self.total_bytes,
                "filename": self.filename,
                "save_directory": self.save_dir,
                "can_resume": 1 if self.can_resume else 0,
                "status": "downloading",
                "category": detect_category(self.filename),
                "error_message": None
            })

            # Clamp segments for small files (< 128 KB -> 1 segment is faster & safer)
            effective_segments = self.segments_count
            if not self.can_resume or self.total_bytes < 128 * 1024:
                effective_segments = 1

            # Load existing segments if resuming an existing temp file
            existing_segs = await db.get_segments(self.id)
            use_existing = (
                self.can_resume
                and effective_segments > 1
                and existing_segs
                and len(existing_segs) == effective_segments
                and os.path.exists(self.temp_path)
                and os.path.getsize(self.temp_path) == self.total_bytes
            )

            if use_existing:
                self.segments = existing_segs
                # Recompute accurate downloaded_bytes from segments
                self.downloaded_bytes = sum(
                    max(0, min(s["current_offset"], s["end_offset"] + 1) - s["start_offset"])
                    for s in self.segments
                )
                self.last_bytes = self.downloaded_bytes
            else:
                self.segments = []
                if effective_segments <= 1:
                    self.segments.append({
                        "segment_number": 0,
                        "start_offset": 0,
                        "current_offset": self.downloaded_bytes if self.can_resume else 0,
                        "end_offset": max(0, self.total_bytes - 1) if self.total_bytes > 0 else -1,
                        "is_finished": 0
                    })
                else:
                    self.downloaded_bytes = 0
                    self.last_bytes = 0
                    seg_size = self.total_bytes // effective_segments
                    for i in range(effective_segments):
                        s_start = i * seg_size
                        s_end = (self.total_bytes - 1) if (i == effective_segments - 1) else ((i + 1) * seg_size - 1)
                        self.segments.append({
                            "segment_number": i,
                            "start_offset": s_start,
                            "current_offset": s_start,
                            "end_offset": s_end,
                            "is_finished": 0
                        })

                    # Pre-allocate file only for multi-segment random-access writes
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

            # Build HTTP client and execute download
            self.workers = []
            limits = httpx.Limits(
                max_keepalive_connections=effective_segments + 4,
                max_connections=effective_segments + 8
            )
            async with httpx.AsyncClient(follow_redirects=True, limits=limits, timeout=60.0, verify=getattr(self, "verify_ssl", True), proxy=self.proxy) as client:
                if self.can_resume and effective_segments > 1:
                    file_handle = open(self.temp_path, "r+b")
                    try:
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
                                speed_limiter=self.speed_limiter,
                                steal_cb=self._try_steal_segment
                            )
                            self.workers.append(w)
                            worker_coros.append(w.run(client, file_handle, self.file_lock))
                        tasks = [asyncio.create_task(c) for c in worker_coros]
                        try:
                            await asyncio.gather(*tasks)
                            await asyncio.to_thread(file_handle.flush)
                        except RangeNotSupportedError:
                            # Stop sibling segment workers before falling back to single stream
                            for w in self.workers:
                                w.is_paused = True
                            for t in tasks:
                                if not t.done():
                                    t.cancel()
                            await asyncio.gather(*tasks, return_exceptions=True)
                            file_handle.close()
                            file_handle = None
                            self.can_resume = False
                            self.downloaded_bytes = 0
                            self.last_bytes = 0
                            self.segments = [{
                                "segment_number": 0,
                                "start_offset": 0,
                                "current_offset": 0,
                                "end_offset": max(0, self.total_bytes - 1) if self.total_bytes > 0 else -1,
                                "is_finished": 0
                            }]
                            await db.update_download(self.id, {"can_resume": 0, "downloaded_bytes": 0})
                            await asyncio.sleep(0.8)
                            await self._download_single_stream(client)
                    finally:
                        if file_handle is not None:
                            file_handle.close()
                else:
                    await self._download_single_stream(client)

            # Finalize if not paused/stopped
            if not self._stop_event.is_set():
                if not os.path.exists(self.temp_path):
                    raise Exception("File sementara tidak ditemukan setelah unduhan selesai.")

                self.target_path = _get_unique_path(self.target_path)
                self.filename = os.path.basename(self.target_path)
                for _attempt in range(3):
                    try:
                        os.replace(self.temp_path, self.target_path)
                        break
                    except PermissionError:
                        if _attempt == 2:
                            # If temp or target is still locked, try a unique fallback name
                            base, ext = os.path.splitext(self.target_path)
                            self.target_path = _get_unique_path(f"{base}_{self.id}{ext}")
                            self.filename = os.path.basename(self.target_path)
                            os.replace(self.temp_path, self.target_path)
                            break
                        await asyncio.sleep(0.25)
                final_size = os.path.getsize(self.target_path)
                self.total_bytes = final_size
                self.downloaded_bytes = final_size
                self.status = "completed"
                now_str = time.strftime("%Y-%m-%d %H:%M:%S")
                await db.update_download(self.id, {
                    "status": "completed",
                    "filename": self.filename,
                    "total_bytes": final_size,
                    "downloaded_bytes": final_size,
                    "completed_at": now_str,
                    "error_message": None
                })
                if self.event_cb:
                    await self.event_cb({
                        "type": "completed",
                        "download_id": self.id,
                        "filename": self.filename,
                        "save_path": self.target_path
                    })
        except StreamRedirectError:
            raise
        except asyncio.CancelledError:
            self.status = "paused"
            await db.update_download(self.id, {"status": "paused", "downloaded_bytes": self.downloaded_bytes})
            if self.can_resume and self.segments:
                await db.save_segments(self.id, self.segments)
        except Exception as e:
            self.status = "error"
            log_error("Downloader", f"[{self.id}] {self.url} -> {e}", exc=e)
            await db.update_download(self.id, {"status": "error", "error_message": str(e)})
            if self.event_cb:
                await self.event_cb({
                    "type": "error",
                    "download_id": self.id,
                    "error": str(e)
                })
        finally:
            self._stop_event.set()
            if monitor_task is not None:
                monitor_task.cancel()

    async def pause(self):
        self.status = "paused"
        self._stop_event.set()
        for w in self.workers:
            w.is_paused = True
        await db.update_download(self.id, {"status": "paused", "downloaded_bytes": self.downloaded_bytes})
        if self.can_resume and self.segments:
            await db.save_segments(self.id, self.segments)
        if self.event_cb:
            await self.event_cb({
                "type": "paused",
                "download_id": self.id
            })
