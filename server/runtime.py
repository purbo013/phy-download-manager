import asyncio
import sys
from pathlib import Path
from typing import Any, Dict, List

from fastapi import FastAPI, HTTPException, WebSocket

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))
if str(BUNDLE_DIR) not in sys.path:
    sys.path.insert(0, str(BUNDLE_DIR))

from core.database import DEFAULT_SETTINGS
from core.queue_manager import QueueManager

DEFAULT_DOWNLOAD_DIR = DEFAULT_SETTINGS["default_download_dir"]

connected_websockets: List[WebSocket] = []


async def broadcast_ws(message: Dict[str, Any]):
    if not connected_websockets:
        return
    dead_sockets = []
    for ws in list(connected_websockets):
        try:
            await ws.send_json(message)
        except Exception:
            dead_sockets.append(ws)
    for ws in dead_sockets:
        if ws in connected_websockets:
            connected_websockets.remove(ws)


queue_mgr = QueueManager(broadcast_cb=broadcast_ws)


def validate_url(url: str) -> str:
    clean = (url or "").strip()
    if not clean.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="URL tidak valid. Harus diawali dengan http:// atau https://")
    return clean


def trigger_popup(app: FastAPI, mode: str, download_id: str, settings: dict) -> bool:
    show_popup = settings.get("show_progress_window", "true") == "true"
    if not show_popup and mode != "confirm":
        return False
    popup_cb = getattr(app.state, "show_popup_cb", None)
    if callable(popup_cb):
        try:
            app.state.pending_popup = {"mode": mode, "download_id": download_id}
            asyncio.create_task(broadcast_ws({"type": "popup_open", "mode": mode, "download_id": download_id}))
            popup_cb(mode, download_id)
            return True
        except Exception:
            pass
    return False
