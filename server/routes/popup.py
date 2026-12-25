import asyncio
import os

from fastapi import APIRouter, Request

router = APIRouter()


@router.post("/api/popup/browse-folder")
async def popup_browse_folder(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    initial_dir = str(body.get("initial_dir") or "").strip()

    def _pick():
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(
            parent=root,
            title="Pilih Folder Simpan Unduhan",
            initialdir=initial_dir if initial_dir and os.path.isdir(initial_dir) else None,
        )
        root.destroy()
        return chosen or ""

    selected = await asyncio.to_thread(_pick)
    return {"success": bool(selected), "path": os.path.normpath(selected) if selected else ""}


@router.get("/api/popup/pending")
async def get_pending_popup(request: Request):
    return getattr(request.app.state, "pending_popup", None) or {}


@router.post("/api/popup/hide")
async def hide_popup_window_api(request: Request):
    request.app.state.pending_popup = {}
    hide_cb = getattr(request.app.state, "hide_popup_cb", None)
    if callable(hide_cb):
        try:
            hide_cb()
            return {"success": True}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}


@router.post("/api/window/show")
async def show_desktop_window(request: Request):
    show_cb = getattr(request.app.state, "show_window_cb", None)
    if callable(show_cb):
        try:
            show_cb()
            return {"success": True}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}


@router.post("/api/window/topmost")
async def set_desktop_window_topmost(request: Request):
    try:
        body = await request.json()
    except Exception:
        body = {}
    topmost = bool(body.get("topmost", False))
    if topmost:
        show_cb = getattr(request.app.state, "show_window_cb", None)
        if callable(show_cb):
            try:
                show_cb(keep_topmost=True)
                return {"success": True, "topmost": True}
            except TypeError:
                show_cb()
            except Exception:
                pass
    top_cb = getattr(request.app.state, "set_topmost_cb", None)
    if callable(top_cb):
        try:
            top_cb(topmost)
            return {"success": True, "topmost": topmost}
        except Exception as e:
            return {"success": False, "error": str(e)}
    return {"success": False}
