import asyncio
import os
import re
import json
import subprocess
import glob
from typing import Dict, Any, List, Optional, Callable
from pathlib import Path
from .database import db, detect_category

def sanitize_filename(name: str) -> str:
    """Removes invalid Windows filename characters: \ / : * ? " < > |"""
    clean = re.sub(r'[\\/*?:"<>|]', '_', name)
    clean = re.sub(r'\s+', ' ', clean).strip('. ')
    return clean[:120] if clean else "Video_Stream"

class MediaGrabber:
    def __init__(self, output_dir: str, event_cb: Optional[Callable] = None):
        self.output_dir = output_dir
        self.event_cb = event_cb
        self.active_processes: Dict[str, asyncio.subprocess.Process] = {}
        self.active_streams: Dict[str, Dict[str, Any]] = {}

    async def get_media_info(self, url: str) -> Dict[str, Any]:
        """Uses yt-dlp to extract video metadata and available qualities."""
        cmd = [
            "yt-dlp",
            "--js-runtimes", "node",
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
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=35.0)

            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore")
                return {"success": False, "error": err_text or "Failed to inspect media"}

            data = json.loads(stdout.decode("utf-8", errors="ignore"))

            title = data.get("title", "Video")
            clean_title = sanitize_filename(title)
            thumbnail = data.get("thumbnail", "")
            duration = data.get("duration", 0)

            # Extract actual available video resolutions from formats
            formats = data.get("formats", [])
            available_options = []

            # Check existing heights in formats
            available_heights = sorted(
                list({f.get("height") for f in formats if f.get("height") and f.get("vcodec") != "none"}),
                reverse=True
            )

            # Add Best Option first
            available_options.append({
                "label": "Kualitas Terbaik (Full HD / Auto)",
                "height": "Auto",
                "format_id": "bestvideo+bestaudio/b/best",
                "ext": "mp4",
                "type": "video"
            })

            # Add each specific available resolution (1080p, 720p, 480p, 360p, etc.)
            for h in available_heights:
                if h in [2160, 1440, 1080, 720, 480, 360, 240, 144]:
                    quality_tag = "4K" if h >= 2160 else ("2K" if h >= 1440 else ("HD" if h >= 720 else "SD"))
                    available_options.append({
                        "label": f"{h}p ({quality_tag})",
                        "height": f"{h}p",
                        "format_id": f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/b/best",
                        "ext": "mp4",
                        "type": "video"
                    })

            # If no heights detected, fallback to standard defaults
            if len(available_options) == 1:
                for h in [1080, 720, 480, 360]:
                    available_options.append({
                        "label": f"{h}p (MP4)",
                        "height": f"{h}p",
                        "format_id": f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/b/best",
                        "ext": "mp4",
                        "type": "video"
                    })

            # Add Audio MP3
            available_options.append({
                "label": "Audio Saja (MP3)",
                "height": "MP3",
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

    async def pause(self, download_id: str):
        if download_id in self.active_processes:
            try:
                proc = self.active_processes[download_id]
                proc.terminate()
            except Exception:
                pass
            self.active_processes.pop(download_id, None)
        if download_id in self.active_streams:
            self.active_streams[download_id]["status"] = "paused"
        await db.update_download(download_id, {"status": "paused"})

    async def download_stream(self, download_id: str, url: str, format_id: str, filename: str, save_dir: str):
        """Downloads stream via yt-dlp + ffmpeg with sanitization and real-time progress."""
        Path(save_dir).mkdir(parents=True, exist_ok=True)
        safe_filename = sanitize_filename(filename)
        out_template = os.path.join(save_dir, f"{safe_filename}.%(ext)s")

        is_audio = "audio" in format_id or safe_filename.endswith(".mp3")
        target_ext = "mp3" if is_audio else "mp4"

        # Safe fallback format selector
        safe_format = format_id if "/" in format_id else f"{format_id}/b/bv*+ba/best"

        cmd = [
            "yt-dlp",
            "--newline",
            "--progress",
            "--no-warnings",
            "--js-runtimes", "node",
            "-f", safe_format,
            "-o", out_template,
            url
        ]

        if is_audio:
            cmd.extend(["-x", "--audio-format", "mp3"])
        else:
            cmd.extend(["--merge-output-format", "mp4"])

        self.active_streams[download_id] = {
            "progress_percent": 0,
            "speed_str": "0 KB/s",
            "eta_str": "-",
            "status": "downloading",
            "downloaded_bytes": 0,
            "total_bytes": 0
        }

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT
            )
            self.active_processes[download_id] = proc

            percent_regex = re.compile(r'\[download\]\s+([0-9.]+)%')
            speed_regex = re.compile(r'at\s+([0-9.]+\w+/s)')
            eta_regex = re.compile(r'ETA\s+([0-9:]+)')
            size_regex = re.compile(r'of\s+~?([0-9.]+\w+)')

            last_db_update = 0

            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                line = line_bytes.decode("utf-8", errors="ignore").strip()

                pct_match = percent_regex.search(line)
                speed_match = speed_regex.search(line)
                eta_match = eta_regex.search(line)
                size_match = size_regex.search(line)

                if pct_match:
                    pct = float(pct_match.group(1))
                    speed_str = speed_match.group(1) if speed_match else "0 KiB/s"
                    eta_str = eta_match.group(1) if eta_match else "-"
                    size_str = size_match.group(1) if size_match else ""

                    stream_info = self.active_streams.get(download_id, {})
                    stream_info["progress_percent"] = pct
                    stream_info["speed_str"] = speed_str
                    stream_info["eta_str"] = eta_str
                    stream_info["status"] = "downloading"

                    # Convert size_str if present (e.g. 50.2MiB)
                    if size_str:
                        num_part = re.sub(r'[^0-9.]', '', size_str)
                        if num_part:
                            try:
                                val = float(num_part)
                                if "G" in size_str:
                                    total_b = int(val * 1024 * 1024 * 1024)
                                elif "M" in size_str:
                                    total_b = int(val * 1024 * 1024)
                                elif "K" in size_str:
                                    total_b = int(val * 1024)
                                else:
                                    total_b = int(val)
                                stream_info["total_bytes"] = total_b
                                stream_info["downloaded_bytes"] = int((pct / 100.0) * total_b)
                            except Exception:
                                pass

                    now = asyncio.get_event_loop().time()
                    if now - last_db_update >= 1.0:
                        last_db_update = now
                        await db.update_download(download_id, {
                            "status": "downloading",
                            "downloaded_bytes": stream_info.get("downloaded_bytes", 0),
                            "total_bytes": stream_info.get("total_bytes", 0)
                        })

                    if self.event_cb:
                        await self.event_cb({
                            "type": "media_progress",
                            "download_id": download_id,
                            "progress": pct,
                            "speed_str": speed_str,
                            "status": "downloading"
                        })

            await proc.wait()
            if proc.returncode == 0:
                # Find the final generated file
                pattern = os.path.join(save_dir, f"{safe_filename}.*")
                matching_files = glob.glob(pattern)
                final_file = None
                final_size = 0
                for f in matching_files:
                    if not f.endswith(".part") and not f.endswith(".ytdl"):
                        final_file = f
                        final_size = os.path.getsize(f)
                        break

                real_name = os.path.basename(final_file) if final_file else f"{safe_filename}.{target_ext}"

                await db.update_download(download_id, {
                    "status": "completed",
                    "filename": real_name,
                    "total_bytes": final_size,
                    "downloaded_bytes": final_size,
                    "completed_at": asyncio.get_event_loop().time()
                })

                if download_id in self.active_streams:
                    self.active_streams[download_id]["status"] = "completed"
                    self.active_streams[download_id]["progress_percent"] = 100

                if self.event_cb:
                    await self.event_cb({
                        "type": "completed",
                        "download_id": download_id,
                        "filename": real_name
                    })
            else:
                await db.update_download(download_id, {"status": "error", "error_message": "Proses unduhan yt-dlp gagal"})
                if download_id in self.active_streams:
                    self.active_streams[download_id]["status"] = "error"

        except asyncio.CancelledError:
            await self.pause(download_id)
        except Exception as e:
            await db.update_download(download_id, {"status": "error", "error_message": str(e)})
        finally:
            self.active_processes.pop(download_id, None)
