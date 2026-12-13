import asyncio
import json
import os
import platform
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from typing import Any, Dict, Optional

import httpx

from .database import BASE_DIR, DATA_DIR
from .logger import log_error

_NO_WINDOW_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0

YTDLP_UPDATE_INTERVAL = 24 * 3600       # Check yt-dlp updates every 24 hours
FFMPEG_UPDATE_INTERVAL = 30 * 24 * 3600  # Check ffmpeg updates every 30 days


def _is_dir_writable(path: Path) -> bool:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except Exception:
        return False


def _resolve_bin_dir() -> Path:
    primary = BASE_DIR / "bin"
    if _is_dir_writable(primary):
        return primary
    fallback = DATA_DIR / "bin"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


BIN_DIR = _resolve_bin_dir()


def _prepend_bin_to_path(bin_dir: Path = BIN_DIR) -> None:
    bin_str = str(bin_dir)
    current_path = os.environ.get("PATH", "")
    parts = current_path.split(os.pathsep) if current_path else []
    if bin_str not in parts:
        os.environ["PATH"] = bin_str + (os.pathsep + current_path if current_path else "")


_prepend_bin_to_path(BIN_DIR)

STATE_FILE = BIN_DIR / ".deps_state.json"

_ytdlp_lock = asyncio.Lock()
_ffmpeg_lock = asyncio.Lock()
_update_lock = asyncio.Lock()

_status_flags: Dict[str, bool] = {
    "ytdlp_busy": False,
    "ffmpeg_busy": False,
}


def _exe_name(base: str) -> str:
    return f"{base}.exe" if os.name == "nt" else base


def find_binary(name: str) -> Optional[str]:
    """Finds binary in managed BIN_DIR first, then DATA_DIR/bin, then system PATH."""
    exe = _exe_name(name)
    for candidate_dir in (BIN_DIR, BASE_DIR / "bin", DATA_DIR / "bin"):
        candidate = candidate_dir / exe
        try:
            if candidate.is_file() and candidate.stat().st_size > 0:
                return str(candidate)
        except Exception:
            pass
    return shutil.which(name) or shutil.which(exe)


def _load_state() -> Dict[str, Any]:
    try:
        if STATE_FILE.exists():
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _save_state(state: Dict[str, Any]) -> None:
    try:
        BIN_DIR.mkdir(parents=True, exist_ok=True)
        STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    except Exception:
        pass


def _get_ytdlp_download_url() -> str:
    if os.name == "nt":
        is_64 = platform.machine().endswith("64") or sys.maxsize > 2**32
        filename = "yt-dlp.exe" if is_64 else "yt-dlp_x86.exe"
        return f"https://github.com/yt-dlp/yt-dlp/releases/latest/download/{filename}"
    if sys.platform == "darwin":
        return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos"
    return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"


def _get_ffmpeg_download_url() -> Optional[str]:
    if os.name == "nt":
        return "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
    return None


async def _download_file(url: str, dest: Path, timeout_sec: float = 120.0) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest.with_suffix(dest.suffix + ".tmp")
    try:
        timeout = httpx.Timeout(timeout_sec, connect=20.0)
        async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
            async with client.stream("GET", url) as resp:
                resp.raise_for_status()
                with open(tmp_path, "wb") as f:
                    async for chunk in resp.aiter_bytes(chunk_size=65536):
                        if chunk:
                            f.write(chunk)
        if not tmp_path.exists() or tmp_path.stat().st_size < 100_000:
            raise RuntimeError("File unduhan tidak lengkap atau korup.")
        if os.name != "nt":
            os.chmod(tmp_path, 0o755)
        os.replace(tmp_path, dest)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass
        raise


async def ensure_ytdlp() -> str:
    """Ensures yt-dlp is available, auto-downloading into BIN_DIR if missing. Returns executable path."""
    existing = find_binary("yt-dlp")
    if existing:
        return existing

    async with _ytdlp_lock:
        existing = find_binary("yt-dlp")
        if existing:
            return existing

        _status_flags["ytdlp_busy"] = True
        try:
            target = BIN_DIR / _exe_name("yt-dlp")
            url = _get_ytdlp_download_url()
            print(f"[Deps] Mengunduh yt-dlp otomatis ke {target}...")
            await _download_file(url, target, timeout_sec=120.0)
            _prepend_bin_to_path(BIN_DIR)
            state = _load_state()
            state["ytdlp_last_check"] = time.time()
            _save_state(state)
            print(f"[Deps] yt-dlp berhasil diunduh: {target}")
            return str(target)
        except Exception as e:
            log_error("Deps", f"Gagal mengunduh yt-dlp otomatis: {e}", exc=e)
            raise RuntimeError(f"yt-dlp tidak ditemukan dan gagal diunduh otomatis: {e}") from e
        finally:
            _status_flags["ytdlp_busy"] = False


async def ensure_ffmpeg() -> Optional[str]:
    """Ensures ffmpeg is available, auto-downloading portable build on Windows if missing."""
    existing = find_binary("ffmpeg")
    if existing:
        return existing

    url = _get_ffmpeg_download_url()
    if not url:
        return None

    async with _ffmpeg_lock:
        existing = find_binary("ffmpeg")
        if existing:
            return existing

        _status_flags["ffmpeg_busy"] = True
        zip_path = BIN_DIR / "ffmpeg-latest.zip"
        try:
            print(f"[Deps] Mengunduh FFmpeg portable otomatis ke {BIN_DIR}...")
            await _download_file(url, zip_path, timeout_sec=300.0)

            def _extract_ffmpeg():
                with zipfile.ZipFile(zip_path, "r") as zf:
                    extracted = []
                    for member in zf.namelist():
                        base = os.path.basename(member).lower()
                        if base in ("ffmpeg.exe", "ffprobe.exe"):
                            out_file = BIN_DIR / os.path.basename(member)
                            tmp_out = out_file.with_suffix(".exe.tmp")
                            with zf.open(member) as src, open(tmp_out, "wb") as dst:
                                shutil.copyfileobj(src, dst)
                            os.replace(tmp_out, out_file)
                            extracted.append(str(out_file))
                    return extracted

            extracted = await asyncio.to_thread(_extract_ffmpeg)
            if not extracted:
                raise RuntimeError("Arsip FFmpeg tidak berisi ffmpeg.exe.")
            _prepend_bin_to_path(BIN_DIR)
            state = _load_state()
            state["ffmpeg_last_check"] = time.time()
            _save_state(state)
            print(f"[Deps] FFmpeg portable berhasil dipasang di {BIN_DIR}")
            return find_binary("ffmpeg")
        except Exception as e:
            log_error("Deps", f"Gagal mengunduh FFmpeg otomatis: {e}", exc=e)
            return None
        finally:
            _status_flags["ffmpeg_busy"] = False
            if zip_path.exists():
                try:
                    zip_path.unlink()
                except Exception:
                    pass


async def _run_version_cmd(cmd: list[str], timeout: float = 5.0) -> Optional[str]:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=_NO_WINDOW_FLAGS,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        if proc.returncode == 0:
            text = stdout.decode("utf-8", errors="ignore").strip()
            return text.splitlines()[0] if text else None
    except Exception:
        pass
    return None


async def update_ytdlp(force: bool = False) -> Dict[str, Any]:
    """Checks and updates yt-dlp if interval elapsed or force=True."""
    state = _load_state()
    now = time.time()
    last_check = float(state.get("ytdlp_last_check") or 0)
    if not force and (now - last_check) < YTDLP_UPDATE_INTERVAL:
        return {"updated": False, "skipped": True, "message": "Belum waktunya pemeriksaan pembaruan yt-dlp."}

    async with _update_lock:
        _status_flags["ytdlp_busy"] = True
        try:
            ytdlp_path = find_binary("yt-dlp")
            if not ytdlp_path:
                ytdlp_path = await ensure_ytdlp()
                return {"updated": True, "message": f"yt-dlp berhasil diunduh ke {ytdlp_path}"}

            managed_path = BIN_DIR / _exe_name("yt-dlp")
            is_managed = os.path.abspath(ytdlp_path) == os.path.abspath(str(managed_path))

            proc = await asyncio.create_subprocess_exec(
                ytdlp_path, "-U",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                creationflags=_NO_WINDOW_FLAGS,
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=90.0)
            out_text = (stdout.decode("utf-8", errors="ignore") + "\n" + stderr.decode("utf-8", errors="ignore")).strip()

            if proc.returncode != 0 and not is_managed:
                # System yt-dlp might lack write permissions; install managed copy in BIN_DIR
                await _download_file(_get_ytdlp_download_url(), managed_path, timeout_sec=120.0)
                _prepend_bin_to_path(BIN_DIR)
                out_text = f"yt-dlp portabel dipasang di {managed_path}"
                proc_ok = True
            else:
                proc_ok = proc.returncode == 0

            state = _load_state()
            state["ytdlp_last_check"] = time.time()
            _save_state(state)

            updated = "Updating to" in out_text or "Updated yt-dlp" in out_text or "dipasang" in out_text
            return {
                "updated": updated,
                "success": proc_ok,
                "message": out_text.splitlines()[-1] if out_text else "yt-dlp sudah versi terbaru.",
            }
        except Exception as e:
            log_error("Deps", f"Gagal memperbarui yt-dlp: {e}", exc=e)
            return {"updated": False, "success": False, "message": f"Gagal update yt-dlp: {e}"}
        finally:
            _status_flags["ytdlp_busy"] = False


async def update_ffmpeg(force: bool = False) -> Dict[str, Any]:
    """Checks and updates portable FFmpeg if interval elapsed or force=True."""
    url = _get_ffmpeg_download_url()
    if not url:
        return {"updated": False, "skipped": True, "message": "Auto-update FFmpeg hanya untuk Windows."}

    state = _load_state()
    now = time.time()
    last_check = float(state.get("ffmpeg_last_check") or 0)
    if not force and (now - last_check) < FFMPEG_UPDATE_INTERVAL:
        return {"updated": False, "skipped": True, "message": "FFmpeg masih dalam masa berlaku pemeriksaan."}

    existing = find_binary("ffmpeg")
    if not existing:
        path = await ensure_ffmpeg()
        return {"updated": bool(path), "success": bool(path), "message": "FFmpeg berhasil diunduh." if path else "Gagal mengunduh FFmpeg."}

    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=15.0) as client:
            head_resp = await client.head(url)
            remote_etag = head_resp.headers.get("etag") or head_resp.headers.get("content-length") or ""
        local_etag = state.get("ffmpeg_etag", "")

        state["ffmpeg_last_check"] = now
        if remote_etag and local_etag == remote_etag:
            _save_state(state)
            return {"updated": False, "success": True, "message": "FFmpeg sudah versi terbaru."}

        # Remove managed ffmpeg temporarily so ensure_ffmpeg fetches latest cleanly
        managed_ffmpeg = BIN_DIR / _exe_name("ffmpeg")
        if managed_ffmpeg.exists() and (force or (local_etag and remote_etag != local_etag)):
            backup = managed_ffmpeg.with_suffix(".exe.bak")
            os.replace(managed_ffmpeg, backup)
            new_path = await ensure_ffmpeg()
            if new_path:
                try:
                    backup.unlink()
                except Exception:
                    pass
                state = _load_state()
                state["ffmpeg_etag"] = remote_etag
                state["ffmpeg_last_check"] = time.time()
                _save_state(state)
                return {"updated": True, "success": True, "message": "FFmpeg berhasil diperbarui ke versi terbaru."}
            else:
                os.replace(backup, managed_ffmpeg)
                return {"updated": False, "success": False, "message": "Gagal mengunduh pembaruan FFmpeg."}

        state["ffmpeg_etag"] = remote_etag
        _save_state(state)
        return {"updated": False, "success": True, "message": "FFmpeg siap digunakan."}
    except Exception as e:
        log_error("Deps", f"Gagal memeriksa pembaruan FFmpeg: {e}", exc=e)
        return {"updated": False, "success": False, "message": f"Gagal memeriksa pembaruan FFmpeg: {e}"}


async def ensure_and_autoupdate_on_startup() -> None:
    """Background startup task: auto-download missing yt-dlp/ffmpeg and auto-update periodically."""
    try:
        if not find_binary("yt-dlp"):
            await ensure_ytdlp()
        else:
            await update_ytdlp(force=False)

        if not find_binary("ffmpeg"):
            await ensure_ffmpeg()
        else:
            await update_ffmpeg(force=False)
    except Exception as e:
        log_error("Deps", f"Startup dependency sync error: {e}", exc=e)


async def get_deps_status() -> Dict[str, Any]:
    """Returns current installation status and versions of yt-dlp and ffmpeg."""
    ytdlp_path = find_binary("yt-dlp")
    ffmpeg_path = find_binary("ffmpeg")

    ytdlp_ver = await _run_version_cmd([ytdlp_path, "--version"]) if ytdlp_path else None
    ffmpeg_ver_raw = await _run_version_cmd([ffmpeg_path, "-version"]) if ffmpeg_path else None
    ffmpeg_ver = None
    if ffmpeg_ver_raw:
        # e.g. "ffmpeg version N-12345-g... Copyright ..." -> keep concise
        parts = ffmpeg_ver_raw.split()
        ffmpeg_ver = parts[2] if len(parts) >= 3 else ffmpeg_ver_raw

    return {
        "bin_dir": str(BIN_DIR),
        "ytdlp": {
            "installed": bool(ytdlp_path),
            "path": ytdlp_path,
            "version": ytdlp_ver,
            "busy": _status_flags["ytdlp_busy"],
        },
        "ffmpeg": {
            "installed": bool(ffmpeg_path),
            "path": ffmpeg_path,
            "version": ffmpeg_ver,
            "busy": _status_flags["ffmpeg_busy"],
        },
    }
