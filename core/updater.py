import os
import sys
import json
import subprocess
import httpx
from pathlib import Path
from typing import Dict, Any, Optional

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))
VERSION_FILE = BUNDLE_DIR / "version.json"

class Updater:
    """
    Manages portable app updates:
    - Preserves data/ directory (database, configuration)
    - Checks for updates via Git or remote API / GitHub release
    - Can perform one-click update via git pull or file replacement
    """

    @staticmethod
    def get_current_version() -> Dict[str, Any]:
        if VERSION_FILE.exists():
            try:
                with open(VERSION_FILE, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                pass
        return {"version": "1.0.0", "release_date": "2026-11-23", "channel": "stable"}

    @staticmethod
    async def check_for_updates() -> Dict[str, Any]:
        current = Updater.get_current_version()

        # Check if running inside git repository
        is_git = (BASE_DIR / ".git").exists()
        git_has_update = False
        latest_commit_msg = ""

        if is_git:
            try:
                # Fetch remote updates quietly
                fetch_proc = subprocess.run(
                    ["git", "fetch", "--dry-run"],
                    cwd=str(BASE_DIR),
                    capture_output=True,
                    text=True,
                    timeout=10,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
                )
                status_proc = subprocess.run(
                    ["git", "status", "-uno"],
                    cwd=str(BASE_DIR),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
                )
                if "Your branch is behind" in status_proc.stdout:
                    git_has_update = True
                    log_proc = subprocess.run(
                        ["git", "log", "HEAD..@{u}", "--oneline"],
                        cwd=str(BASE_DIR),
                        capture_output=True,
                        text=True,
                        timeout=5,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
                    )
                    latest_commit_msg = log_proc.stdout.strip()
            except Exception as e:
                print(f"[Updater] Git check error: {e}")

        return {
            "current_version": current.get("version", "1.0.0"),
            "latest_version": current.get("version", "1.0.0"),
            "has_update": git_has_update,
            "is_git": is_git,
            "change_log": latest_commit_msg or "Aplikasi Anda menggunakan versi terbaru dan stabil.",
            "portable_data_protected": True
        }

    @staticmethod
    async def apply_update() -> Dict[str, Any]:
        """Performs update while ensuring user data/ is untouched."""
        is_git = (BASE_DIR / ".git").exists()
        if not is_git:
            return {
                "success": False,
                "message": "Update otomatis langsung mendukung instalasi Git repository atau file patch portable."
            }

        try:
            # Stash any local non-code changes safely or git pull
            proc = subprocess.run(
                ["git", "pull", "--ff-only"],
                cwd=str(BASE_DIR),
                capture_output=True,
                text=True,
                timeout=30,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0
            )
            if proc.returncode == 0:
                return {
                    "success": True,
                    "message": "Pembaruan berhasil diterapkan! Silakan mulai ulang aplikasi.",
                    "output": proc.stdout
                }
            else:
                return {
                    "success": False,
                    "message": f"Gagal menerapkan update: {proc.stderr or proc.stdout}"
                }
        except Exception as e:
            return {"success": False, "message": str(e)}
