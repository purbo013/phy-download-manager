import asyncio
import os
import re
import json
import subprocess
from typing import Dict, Any, List, Optional, Callable
from pathlib import Path
from .database import db, detect_category

class MediaGrabber:
    def __init__(self, output_dir: str, event_cb: Optional[Callable] = None):
        self.output_dir = output_dir
        self.event_cb = event_cb
        self.active_processes: Dict[str, asyncio.subprocess.Process] = {}

    async def get_media_info(self, url: str) -> Dict[str, Any]:
        """Uses yt-dlp to extract video metadata and available qualities."""
        cmd = [
            "yt-dlp",
            "--dump-single-json",
            "--no-warnings",
            "--no-playlist",
            url
        ]

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=25.0)

            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore")
                return {"success": False, "error": err_text or "Failed to inspect media"}

            data = json.loads(stdout.decode("utf-8", errors="ignore"))

            title = data.get("title", "Video")
            clean_title = re.sub(r'[\\/*?:"<>|]', '_', title)
            thumbnail = data.get("thumbnail", "")
            duration = data.get("duration", 0)

            # Extract available video resolutions
            formats = data.get("formats", [])
            resolutions_seen = set()
            available_options = []

            # Check common resolutions
            common_heights = [1080, 720, 480, 360]
            for h in common_heights:
                # check if format with this height exists
                has_fmt = any(f.get("height") == h for f in formats if f.get("vcodec") != "none")
                if has_fmt:
                    available_options.append({
                        "label": f"{h}p (MP4 HD)",
                        "format_id": f"bestvideo[height<={h}]+bestaudio/best[height<={h}]",
                        "ext": "mp4",
                        "type": "video"
                    })

            # Always add Best Video and Audio Only
            available_options.insert(0, {
                "label": "Kualitas Terbaik (Best Video + Audio)",
                "format_id": "bestvideo+bestaudio/best",
                "ext": "mp4",
                "type": "video"
            })

            available_options.append({
                "label": "Audio Saja (MP3 / Audio Only)",
                "format_id": "bestaudio/best",
                "ext": "mp3",
                "type": "audio"
            })

            return {
                "success": True,
                "url": url,
                "title": clean_title,
                "thumbnail": thumbnail,
                "duration": duration,
                "options": available_options
            }

        except asyncio.TimeoutError:
            return {"success": False, "error": "Waktu pemeriksaan media habis (Timeout)"}
        except Exception as e:
            return {"success": False, "error": str(e)}

    async def download_stream(self, download_id: str, url: str, format_id: str, filename: str, save_dir: str):
        """Downloads stream via yt-dlp + ffmpeg and reports real-time progress."""
        Path(save_dir).mkdir(parents=True, exist_ok=True)
        out_template = os.path.join(save_dir, f"{filename}.%(ext)s")

        cmd = [
            "yt-dlp",
            "--newline",
            "--progress",
            "-f", format_id,
            "--merge-output-format", "mp4" if not filename.endswith(".mp3") else "mp3",
            "-o", out_template,
            url
        ]

        if filename.endswith(".mp3"):
            cmd.extend(["-x", "--audio-format", "mp3"])

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT
            )
            self.active_processes[download_id] = proc

            percent_regex = re.compile(r'\[download\]\s+([0-9.]+)%')
            speed_regex = re.compile(r'at\s+([0-9.]+\w+/s)')

            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                line = line_bytes.decode("utf-8", errors="ignore").strip()

                pct_match = percent_regex.search(line)
                speed_match = speed_regex.search(line)

                if pct_match and self.event_cb:
                    pct = float(pct_match.group(1))
                    speed_str = speed_match.group(1) if speed_match else "0 KiB/s"
                    await self.event_cb({
                        "type": "media_progress",
                        "download_id": download_id,
                        "progress": pct,
                        "speed_str": speed_str,
                        "status": "downloading"
                    })

            await proc.wait()
            if proc.returncode == 0:
                await db.update_download(download_id, {"status": "completed"})
                if self.event_cb:
                    await self.event_cb({
                        "type": "completed",
                        "download_id": download_id
                    })
            else:
                await db.update_download(download_id, {"status": "error", "error_message": "Stream download failed"})

        except asyncio.CancelledError:
            if download_id in self.active_processes:
                try:
                    self.active_processes[download_id].terminate()
                except Exception:
                    pass
            await db.update_download(download_id, {"status": "paused"})
        finally:
            self.active_processes.pop(download_id, None)
