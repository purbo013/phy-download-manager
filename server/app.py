import asyncio

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from core.database import db
from core.deps import ensure_and_autoupdate_on_startup
from core.logger import log_error
from server.routes import (
    bridge_router,
    downloads_router,
    media_router,
    popup_router,
    settings_router,
)
from server.runtime import (
    BASE_DIR,
    BUNDLE_DIR,
    DEFAULT_DOWNLOAD_DIR,
    broadcast_ws,
    connected_websockets,
    queue_mgr,
)

app = FastAPI(title="Phy Download Manager", version="1.0.1")


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    log_error("FastAPI", f"Unhandled error on {request.method} {request.url.path}: {exc}", exc=exc)
    return JSONResponse(status_code=500, content={"detail": f"Internal error: {exc}"})


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def startup_event():
    await db.init_db()
    await queue_mgr.initialize()
    asyncio.create_task(ensure_and_autoupdate_on_startup())


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    connected_websockets.append(websocket)
    try:
        while True:
            await websocket.receive_text()
    except (WebSocketDisconnect, Exception):
        if websocket in connected_websockets:
            connected_websockets.remove(websocket)


app.include_router(downloads_router)
app.include_router(media_router)
app.include_router(bridge_router)
app.include_router(settings_router)
app.include_router(popup_router)

UI_DIR = BUNDLE_DIR / "ui"
if UI_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(UI_DIR)), name="static")


@app.get("/")
async def serve_index():
    index_file = UI_DIR / "index.html"
    if index_file.exists():
        return FileResponse(str(index_file))
    return JSONResponse({"status": "Phy Download Manager Server Running", "port": 9614})
