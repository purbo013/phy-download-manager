import asyncio
import os
import re
import json
import time
import glob
import shutil
import subprocess
import tempfile

_NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
from typing import Dict, Any, List, Optional, Callable, Set
from pathlib import Path
from .database import db
from .deps import ensure_ytdlp, ensure_ffmpeg, find_binary
from .logger import log_error


def sanitize_filename(name: str) -> str:
    """Removes invalid Windows filename characters: \\ / : * ? \" < > |"""
    clean = re.sub(r'[\\/*?:"<>|]', '_', name)
    clean = re.sub(r'\s+', ' ', clean).strip('. ')
    return clean[:120] if clean else "Video_Stream"


def is_audio_format(format_id: str, filename: str = "") -> bool:
    """Returns True only for audio-only formats (never for bestvideo+bestaudio)."""
    fmt = (format_id or "").lower().strip()
    if filename.lower().endswith(".mp3"):
        return True
    if not fmt:
        return False
    if "video" in fmt or "bv" in fmt:
        return False
    return fmt.startswith("bestaudio") or fmt == "audio" or "audio" in fmt


def _build_ytdlp_base_cmd(ytdlp_path: Optional[str] = None, ffmpeg_path: Optional[str] = None) -> List[str]:
    cmd = [ytdlp_path or find_binary("yt-dlp") or "yt-dlp"]
    ff = ffmpeg_path or find_binary("ffmpeg")
    if ff:
        cmd.extend(["--ffmpeg-location", ff])
    if shutil.which("node"):
        cmd.extend(["--js-runtimes", "node"])
    return cmd


def _clean_ytdlp_error(err_text: str) -> str:
    """Strips harmless deprecation notices and returns the core ERROR line(s)."""
    lines = [ln.strip() for ln in (err_text or "").splitlines() if ln.strip()]
    err_lines = [ln for ln in lines if ln.startswith("ERROR:") or "ERROR:" in ln]
    if err_lines:
        return err_lines[-1]
    filtered = [ln for ln in lines if not ln.startswith("Deprecated Feature:")]
    return filtered[-1] if filtered else (err_text.strip() or "Gagal memeriksa media")


def _write_temp_cookies(cookies_txt: str) -> Optional[str]:
    if not cookies_txt or not cookies_txt.strip():
        return None
    tmp = tempfile.NamedTemporaryFile(mode="w", suffix="_cookies.txt", delete=False, encoding="utf-8")
    try:
        tmp.write(cookies_txt)
        tmp.flush()
        return tmp.name
    finally:
        tmp.close()


class MediaGrabber:
    def __init__(self, output_dir: str, event_cb: Optional[Callable] = None):
        self.output_dir = output_dir
        self.event_cb = event_cb
        self.active_processes: Dict[str, asyncio.subprocess.Process] = {}
        self.active_streams: Dict[str, Dict[str, Any]] = {}
        self.paused_ids: Set[str] = set()
        self.stream_cookies: Dict[str, str] = {}
        self.stream_proxies: Dict[str, str] = {}

    async def get_media_info(self, url: str, cookies_txt: str = "", user_agent: str = "", referer: str = "", proxy: str = "") -> Dict[str, Any]:
        """Uses yt-dlp to extract video metadata and available qualities."""
        try:
            ytdlp_path = await ensure_ytdlp()
        except Exception as e:
            return {"success": False, "error": str(e)}

        cookie_file = _write_temp_cookies(cookies_txt)
        cmd = _build_ytdlp_base_cmd(ytdlp_path=ytdlp_path) + [
            "--dump-single-json",
            "--no-warnings",
            "--no-playlist",
        ]
        if user_agent:
            cmd.extend(["--user-agent", user_agent])
        if referer:
            cmd.extend(["--referer", referer])
        if cookie_file:
            cmd.extend(["--cookies", cookie_file])
        if proxy and proxy.strip():
            cmd.extend(["--proxy", proxy.strip()])
        cmd.append(url)

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                creationflags=_NO_WINDOW_FLAGS
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=40.0)

            if proc.returncode != 0 and cookie_file:
                # Retry without browser cookies in case stale/bot-flagged cookies caused failure (e.g. YouTube)
                cmd_no_cookies = [c for i, c in enumerate(cmd) if c != "--cookies" and (i == 0 or cmd[i - 1] != "--cookies")]
                proc = await asyncio.create_subprocess_exec(
                    *cmd_no_cookies,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    creationflags=_NO_WINDOW_FLAGS
                )
                stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=40.0)

            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore").strip()
                if "CERTIFICATE_VERIFY_FAILED" in err_text or "Hostname mismatch" in err_text or "SSL" in err_text.upper():
                    cmd_nocheck = cmd + ["--no-check-certificates"]
                    proc = await asyncio.create_subprocess_exec(
                        *cmd_nocheck,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        creationflags=_NO_WINDOW_FLAGS
                    )
                    stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=40.0)

            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore").strip()
                return {"success": False, "error": _clean_ytdlp_error(err_text)}

            data = json.loads(stdout.decode("utf-8", errors="ignore"))

            title = data.get("title", "Video")
            clean_title = sanitize_filename(title)
            thumbnail = data.get("thumbnail", "")
            duration = int(data.get("duration") or 0)

            # Extract ONLY actual available video/audio streams from formats (exclude storyboards/mhtml)
            formats = data.get("formats", [])
            available_options = []

            video_formats = [
                f for f in formats
                if f.get("vcodec") not in (None, "none")
                and f.get("ext") != "mhtml"
                and f.get("protocol") != "mhtml"
                and f.get("height")
            ]
            has_audio = any(
                f.get("acodec") not in (None, "none")
                and f.get("ext") != "mhtml"
                for f in formats
            )

            # Group by actual short-side resolution (matches YouTube's 1080p/720p for both landscape & vertical)
            res_map: Dict[int, int] = {}  # display_res -> actual height for yt-dlp selector
            for f in video_formats:
                h = int(f.get("height") or 0)
                w = int(f.get("width") or 0)
                if h <= 0:
                    continue
                display_res = min(w, h) if (w > 0 and h > w) else h
                # Keep the entry if not yet seen or if this height is larger
                if display_res not in res_map or h > res_map[display_res]:
                    res_map[display_res] = h

            sorted_res = sorted(res_map.keys(), reverse=True)

            if sorted_res:
                best_res = sorted_res[0]
                available_options.append({
                    "label": f"Kualitas Terbaik ({best_res}p / Auto)",
                    "height": "Auto",
                    "format_id": "bestvideo+bestaudio/b/best",
                    "ext": "mp4",
                    "type": "video"
                })

                for disp_res in sorted_res:
                    actual_h = res_map[disp_res]
                    quality_tag = (
                        "4K" if disp_res >= 2160 else
                        ("2K" if disp_res >= 1440 else
                         ("Full HD" if disp_res >= 1080 else
                          ("HD" if disp_res >= 720 else "SD")))
                    )
                    available_options.append({
                        "label": f"{disp_res}p ({quality_tag})",
                        "height": f"{disp_res}p",
                        "format_id": f"bestvideo[height={actual_h}]+bestaudio/best[height={actual_h}]/bestvideo[height<={actual_h}]+bestaudio/b/best",
                        "ext": "mp4",
                        "type": "video"
                    })
            elif formats or data.get("url"):
                # Single-format direct video without height metadata
                available_options.append({
                    "label": "Video (Kualitas Asli)",
                    "height": "Auto",
                    "format_id": "bestvideo+bestaudio/b/best",
                    "ext": "mp4",
                    "type": "video"
                })

            # Add Audio MP3 only if audio stream exists
            if has_audio:
                available_options.append({
                    "label": "Audio Saja (MP3)",
                    "height": "MP3",
                    "format_id": "bestaudio/best",
                    "ext": "mp3",
                    "type": "audio"
                })

            if not available_options:
                return {"success": False, "error": "Tidak ada format video/audio yang tersedia untuk URL ini."}

            return {
                "success": True,
                "url": url,
                "title": clean_title,
                "thumbnail": thumbnail,
                "duration": duration,
                "options": available_options
            }

        except asyncio.TimeoutError:
            log_error("MediaGrabber", f"Probe timeout: {url}")
            return {"success": False, "error": "Waktu pemeriksaan media habis (Timeout)"}
        except Exception as e:
            log_error("MediaGrabber", f"Probe error for {url}: {e}", exc=e)
            return {"success": False, "error": str(e)}
        finally:
            if cookie_file and os.path.exists(cookie_file):
                try:
                    os.remove(cookie_file)
                except Exception:
                    pass

    async def get_playlist_info(self, url: str, cookies_txt: str = "", user_agent: str = "", referer: str = "") -> Dict[str, Any]:
        """Extracts playlist entries via yt-dlp --flat-playlist."""
        try:
            ytdlp_path = await ensure_ytdlp()
        except Exception as e:
            return {"success": False, "error": str(e)}

        cookie_file = _write_temp_cookies(cookies_txt)
        cmd = _build_ytdlp_base_cmd(ytdlp_path=ytdlp_path) + [
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
        ]
        if user_agent:
            cmd.extend(["--user-agent", user_agent])
        if referer:
            cmd.extend(["--referer", referer])
        if cookie_file:
            cmd.extend(["--cookies", cookie_file])
        cmd.append(url)

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                creationflags=_NO_WINDOW_FLAGS
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=45.0)
            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore").strip()
                if "CERTIFICATE_VERIFY_FAILED" in err_text or "Hostname mismatch" in err_text or "SSL" in err_text.upper():
                    cmd_nocheck = cmd + ["--no-check-certificates"]
                    proc = await asyncio.create_subprocess_exec(
                        *cmd_nocheck,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        creationflags=_NO_WINDOW_FLAGS
                    )
                    stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=40.0)

            if proc.returncode != 0:
                err_text = stderr.decode("utf-8", errors="ignore").strip()
                return {"success": False, "error": _clean_ytdlp_error(err_text)}

            data = json.loads(stdout.decode("utf-8", errors="ignore"))
            raw_entries = data.get("entries") or []
            entries = []
            for idx, ent in enumerate(raw_entries):
                if not ent:
                    continue
                ent_url = ent.get("webpage_url") or ent.get("url") or ""
                if ent_url and not ent_url.startswith("http"):
                    # YouTube flat-playlist sometimes returns bare video ID
                    if "youtube.com" in url or "youtu.be" in url:
                        ent_url = f"https://www.youtube.com/watch?v={ent_url}"
                if not ent_url.startswith("http"):
                    continue
                entries.append({
                    "index": idx + 1,
                    "title": sanitize_filename(ent.get("title") or f"Video_{idx + 1}"),
                    "url": ent_url,
                    "duration": int(ent.get("duration") or 0)
                })

            if not entries:
                return {"success": False, "error": "Tidak ada daftar video/playlist yang ditemukan pada URL ini."}

            return {
                "success": True,
                "title": sanitize_filename(data.get("title") or "Playlist"),
                "count": len(entries),
                "entries": entries
            }
        except asyncio.TimeoutError:
            return {"success": False, "error": "Waktu pemeriksaan playlist habis (Timeout)"}
        except Exception as e:
            return {"success": False, "error": str(e)}
        finally:
            if cookie_file and os.path.exists(cookie_file):
                try:
                    os.remove(cookie_file)
                except Exception:
                    pass

    async def pause(self, download_id: str):
        self.paused_ids.add(download_id)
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

    async def download_stream(self, download_id: str, url: str, format_id: str, filename: str, save_dir: str, cookies_txt: str = "", user_agent: str = "", referer: str = "", proxy: str = ""):
        """Downloads stream via yt-dlp + ffmpeg with sanitization and real-time progress."""
        self.paused_ids.discard(download_id)

        try:
            ytdlp_path = await ensure_ytdlp()
            ffmpeg_path = await ensure_ffmpeg()
        except Exception as e:
            err_msg = str(e)
            await db.update_download(download_id, {"status": "error", "error_message": err_msg})
            if self.event_cb:
                await self.event_cb({"type": "error", "download_id": download_id, "error": err_msg})
            return

        Path(save_dir).mkdir(parents=True, exist_ok=True)
        safe_filename = sanitize_filename(filename)
        out_template = os.path.join(save_dir, f"{safe_filename}.%(ext)s")

        is_audio = is_audio_format(format_id, safe_filename)
        target_ext = "mp3" if is_audio else "mp4"

        safe_format = format_id if "/" in format_id else f"{format_id}/b/bv*+ba/best"
        if cookies_txt:
            self.stream_cookies[download_id] = cookies_txt
        if proxy and proxy.strip():
            self.stream_proxies[download_id] = proxy.strip()
        effective_cookies = cookies_txt or self.stream_cookies.get(download_id, "")
        effective_proxy = (proxy or "").strip() or self.stream_proxies.get(download_id, "")
        cookie_file = _write_temp_cookies(effective_cookies)

        cmd = _build_ytdlp_base_cmd(ytdlp_path=ytdlp_path, ffmpeg_path=ffmpeg_path) + [
            "--newline",
            "--progress",
            "--continue",
            "--no-warnings",
            "--no-playlist",
            "--no-check-certificates",
            "-f", safe_format,
            "-o", out_template,
        ]
        if user_agent:
            cmd.extend(["--user-agent", user_agent])
        if referer:
            cmd.extend(["--referer", referer])
        if cookie_file:
            cmd.extend(["--cookies", cookie_file])
        if effective_proxy:
            cmd.extend(["--proxy", effective_proxy])

        if is_audio:
            cmd.extend(["-x", "--audio-format", "mp3"])
        else:
            cmd.extend(["--merge-output-format", "mp4"])

        cmd.append(url)

        self.active_streams[download_id] = {
            "progress_percent": 0,
            "speed_str": "0 KB/s",
            "eta_str": "-",
            "status": "downloading",
            "downloaded_bytes": 0,
            "total_bytes": 0
        }

        await db.update_download(download_id, {"status": "downloading", "error_message": None})

        recent_errors: List[str] = []

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                creationflags=_NO_WINDOW_FLAGS
            )
            self.active_processes[download_id] = proc

            percent_regex = re.compile(r'\[download\]\s+([0-9.]+)%')
            speed_regex = re.compile(r'at\s+([0-9.]+\w+/s)')
            eta_regex = re.compile(r'ETA\s+([0-9:]+)')
            size_regex = re.compile(r'of\s+~?([0-9.]+\w+)')

            last_db_update = 0.0

            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                line = line_bytes.decode("utf-8", errors="ignore").strip()
                if not line:
                    continue

                if line.startswith("ERROR:") or "ERROR:" in line:
                    recent_errors.append(line)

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

                    if size_str:
                        num_part = re.sub(r'[^0-9.]', '', size_str)
                        if num_part:
                            try:
                                val = float(num_part)
                                upper_sz = size_str.upper()
                                if "G" in upper_sz:
                                    total_b = int(val * 1024 * 1024 * 1024)
                                elif "M" in upper_sz:
                                    total_b = int(val * 1024 * 1024)
                                elif "K" in upper_sz:
                                    total_b = int(val * 1024)
                                else:
                                    total_b = int(val)
                                stream_info["total_bytes"] = total_b
                                stream_info["downloaded_bytes"] = int((pct / 100.0) * total_b)
                            except Exception:
                                pass

                    now = time.monotonic()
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
                            "eta_str": eta_str,
                            "downloaded_bytes": stream_info.get("downloaded_bytes", 0),
                            "total_bytes": stream_info.get("total_bytes", 0),
                            "status": "downloading"
                        })

            await proc.wait()

            # If paused by user, do not mark as error
            if download_id in self.paused_ids:
                await db.update_download(download_id, {"status": "paused"})
                if download_id in self.active_streams:
                    self.active_streams[download_id]["status"] = "paused"
                return

            if proc.returncode == 0:
                escaped_prefix = glob.escape(safe_filename)
                pattern = os.path.join(save_dir, f"{escaped_prefix}.*")
                matching_files = glob.glob(pattern)
                final_file = None
                final_size = 0

                # Prefer expected target extension first
                preferred_path = os.path.join(save_dir, f"{safe_filename}.{target_ext}")
                if os.path.exists(preferred_path):
                    final_file = preferred_path
                    final_size = os.path.getsize(preferred_path)
                else:
                    for f in matching_files:
                        if not f.endswith(".part") and not f.endswith(".ytdl") and not f.endswith(".temp"):
                            final_file = f
                            final_size = os.path.getsize(f)
                            break

                real_name = os.path.basename(final_file) if final_file else f"{safe_filename}.{target_ext}"
                now_str = time.strftime("%Y-%m-%d %H:%M:%S")

                await db.update_download(download_id, {
                    "status": "completed",
                    "filename": real_name,
                    "total_bytes": final_size,
                    "downloaded_bytes": final_size,
                    "completed_at": now_str,
                    "error_message": None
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
                err_msg = recent_errors[-1] if recent_errors else f"Proses unduhan yt-dlp gagal (kode {proc.returncode})"
                log_error("MediaGrabber", f"[{download_id}] {url} -> {err_msg}")
                await db.update_download(download_id, {"status": "error", "error_message": err_msg})
                if download_id in self.active_streams:
                    self.active_streams[download_id]["status"] = "error"
                if self.event_cb:
                    await self.event_cb({
                        "type": "error",
                        "download_id": download_id,
                        "error": err_msg
                    })

        except asyncio.CancelledError:
            await self.pause(download_id)
        except Exception as e:
            err_msg = str(e)
            log_error("MediaGrabber", f"[{download_id}] Stream exception for {url}: {err_msg}", exc=e)
            await db.update_download(download_id, {"status": "error", "error_message": err_msg})
            if download_id in self.active_streams:
                self.active_streams[download_id]["status"] = "error"
            if self.event_cb:
                await self.event_cb({
                    "type": "error",
                    "download_id": download_id,
                    "error": err_msg
                })
        finally:
            self.active_processes.pop(download_id, None)
            if cookie_file and os.path.exists(cookie_file):
                try:
                    os.remove(cookie_file)
                except Exception:
                    pass
