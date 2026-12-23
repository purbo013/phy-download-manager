import aiosqlite
import os
import sys
import json
from datetime import datetime
from pathlib import Path
from typing import Optional, List, Dict, Any

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
BIN_DIR = BASE_DIR / "bin"
if BIN_DIR.exists():
    os.environ["PATH"] = str(BIN_DIR) + os.pathsep + os.environ.get("PATH", "")

def _resolve_data_dir() -> Path:
    if getattr(sys, "frozen", False) and not (BASE_DIR / "portable.flag").exists():
        if os.name == "nt":
            local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
            return Path(local_app) / "PhyDownloadManager" / "data"
        return Path.home() / ".local" / "share" / "PhyDownloadManager" / "data"
    return BASE_DIR / "data"

DATA_DIR = _resolve_data_dir()
DATA_DIR.mkdir(parents=True, exist_ok=True)
DB_PATH = DATA_DIR / "downloads.db"

def _resolve_default_download_dir() -> Path:
    if getattr(sys, "frozen", False) and not (BASE_DIR / "portable.flag").exists():
        return Path.home() / "Downloads" / "PhyDownloads"
    return BASE_DIR / "downloads"

CATEGORIES = {
    "Compressed": [".zip", ".rar", ".7z", ".tar", ".gz", ".iso", ".bz2", ".xz"],
    "Documents": [".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".csv", ".epub"],
    "Music": [".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a", ".wma", ".opus"],
    "Programs": [".exe", ".msi", ".dmg", ".pkg", ".deb", ".apk", ".appimage", ".bat", ".cmd"],
    "Videos": [".mp4", ".mkv", ".avi", ".mov", ".webm", ".flv", ".ts", ".m4v"]
}

def detect_category(filename: str) -> str:
    ext = os.path.splitext(filename)[1].lower()
    for cat, exts in CATEGORIES.items():
        if ext in exts:
            return cat
    return "Miscellaneous"

DEFAULT_SETTINGS = {
    "default_download_dir": str(_resolve_default_download_dir()),
    "max_concurrent_downloads": "3",
    "default_segments": "8",
    "speed_limit_kbps": "0",
    "auto_categorize": "true",
    "action_on_complete": "none", # none, shutdown, sleep, exit
    "notify_on_complete": "true",
    "show_progress_window": "true",
    "notify_mode": "dialog",
    "listen_port": "9614"
}

class Database:
    def __init__(self, db_path: Path = DB_PATH):
        self.db_path = str(db_path)

    async def init_db(self):
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute("PRAGMA journal_mode=WAL;")
            await db.execute("PRAGMA synchronous=NORMAL;")
            await db.execute("""
            CREATE TABLE IF NOT EXISTS downloads (
                id TEXT PRIMARY KEY,
                url TEXT NOT NULL,
                page_url TEXT,
                filename TEXT NOT NULL,
                save_directory TEXT NOT NULL,
                category TEXT NOT NULL,
                total_bytes INTEGER DEFAULT 0,
                downloaded_bytes INTEGER DEFAULT 0,
                status TEXT NOT NULL, -- 'queued', 'downloading', 'paused', 'completed', 'error'
                can_resume BOOLEAN DEFAULT 0,
                etag TEXT,
                last_modified TEXT,
                cookies TEXT,
                user_agent TEXT,
                referrer TEXT,
                speed_limit_kbps INTEGER DEFAULT 0,
                segments_count INTEGER DEFAULT 8,
                is_media INTEGER DEFAULT 0,
                format_id TEXT,
                error_message TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                completed_at DATETIME
            );
            """)

            # Ensure columns exist on upgrade
            try:
                await db.execute("ALTER TABLE downloads ADD COLUMN is_media INTEGER DEFAULT 0;")
            except Exception:
                pass
            try:
                await db.execute("ALTER TABLE downloads ADD COLUMN format_id TEXT;")
            except Exception:
                pass
            try:
                await db.execute("ALTER TABLE downloads ADD COLUMN referrer TEXT;")
            except Exception:
                pass

            await db.execute("""
            CREATE TABLE IF NOT EXISTS segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                download_id TEXT NOT NULL,
                segment_number INTEGER NOT NULL,
                start_offset INTEGER NOT NULL,
                current_offset INTEGER NOT NULL,
                end_offset INTEGER NOT NULL,
                is_finished BOOLEAN DEFAULT 0,
                FOREIGN KEY (download_id) REFERENCES downloads(id) ON DELETE CASCADE
            );
            """)

            await db.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """)

            # Seed default settings if not exists
            for k, v in DEFAULT_SETTINGS.items():
                await db.execute(
                    "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?);",
                    (k, v)
                )

            await db.commit()

    async def get_settings(self) -> Dict[str, str]:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute("SELECT key, value FROM settings")
            rows = await cursor.fetchall()
            settings = dict(DEFAULT_SETTINGS)
            for r in rows:
                settings[r["key"]] = r["value"]
            return settings

    async def update_settings(self, new_settings: Dict[str, str]):
        async with aiosqlite.connect(self.db_path) as db:
            for k, v in new_settings.items():
                await db.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (k, str(v))
                )
            await db.commit()

    async def add_download(self, d: Dict[str, Any]) -> str:
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute("""
                INSERT OR REPLACE INTO downloads (
                    id, url, page_url, filename, save_directory, category,
                    total_bytes, downloaded_bytes, status, can_resume, etag,
                    last_modified, cookies, user_agent, referrer, speed_limit_kbps,
                    segments_count, is_media, format_id, error_message, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                d["id"], d["url"], d.get("page_url", ""), d["filename"],
                d["save_directory"], d.get("category", detect_category(d["filename"])),
                d.get("total_bytes", 0), d.get("downloaded_bytes", 0),
                d.get("status", "queued"), 1 if d.get("can_resume", True) else 0,
                d.get("etag", ""), d.get("last_modified", ""),
                d.get("cookies", ""), d.get("user_agent", ""), d.get("referrer", ""),
                d.get("speed_limit_kbps", 0), d.get("segments_count", 8),
                d.get("is_media", 0), d.get("format_id", ""),
                d.get("error_message", None),
                datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            ))
            await db.commit()
            return d["id"]

    async def update_download(self, download_id: str, fields: Dict[str, Any]):
        keys = list(fields.keys())
        values = list(fields.values())
        set_clause = ", ".join([f"{k} = ?" for k in keys])
        values.append(download_id)

        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(f"UPDATE downloads SET {set_clause} WHERE id = ?", values)
            await db.commit()

    async def save_segments(self, download_id: str, segments: List[Dict[str, Any]]):
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute("DELETE FROM segments WHERE download_id = ?", (download_id,))
            for s in segments:
                await db.execute("""
                    INSERT INTO segments (download_id, segment_number, start_offset, current_offset, end_offset, is_finished)
                    VALUES (?, ?, ?, ?, ?, ?)
                """, (
                    download_id, s["segment_number"], s["start_offset"],
                    s["current_offset"], s["end_offset"], 1 if s.get("is_finished", False) else 0
                ))
            await db.commit()

    async def get_segments(self, download_id: str) -> List[Dict[str, Any]]:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute(
                "SELECT * FROM segments WHERE download_id = ? ORDER BY segment_number ASC",
                (download_id,)
            )
            rows = await cursor.fetchall()
            return [dict(r) for r in rows]

    async def get_download(self, download_id: str) -> Optional[Dict[str, Any]]:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute("SELECT * FROM downloads WHERE id = ?", (download_id,))
            row = await cursor.fetchone()
            return dict(row) if row else None

    async def get_all_downloads(self) -> List[Dict[str, Any]]:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = aiosqlite.Row
            cursor = await db.execute("SELECT * FROM downloads ORDER BY created_at DESC")
            rows = await cursor.fetchall()
            return [dict(r) for r in rows]

    async def delete_download(self, download_id: str):
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute("DELETE FROM segments WHERE download_id = ?", (download_id,))
            await db.execute("DELETE FROM downloads WHERE id = ?", (download_id,))
            await db.commit()

db = Database()
