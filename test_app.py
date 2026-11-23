import asyncio
import os
import sys
from pathlib import Path

# Add project root to path
PROJECT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(PROJECT_DIR))

from core.database import db
from core.downloader import DownloadTask
from core.updater import Updater
from httpx import AsyncClient, ASGITransport
from server.app import app

async def run_tests():
    print("--- [1] Testing Database Initialization ---")
    await db.init_db()
    settings = await db.get_settings()
    print("Settings loaded successfully:", settings["listen_port"])
    assert settings["listen_port"] == "9614"

    print("\n--- [2] Testing Download Record Creation ---")
    d_id = await db.add_download({
        "id": "test001",
        "url": "https://speed.cloudflare.com/__down?bytes=1048576", # 1MB test file
        "filename": "test_1mb.bin",
        "save_directory": str(PROJECT_DIR / "downloads"),
        "segments_count": 4
    })
    rec = await db.get_download("test001")
    assert rec is not None
    print(f"Record created: {rec['filename']}, status: {rec['status']}")

    print("\n--- [3] Testing Downloader Probing & Multi-Segment Download ---")
    task = DownloadTask(rec)
    probe_info = await task.probe()
    print("Probe info:", probe_info)
    assert probe_info["can_resume"] is True
    assert probe_info["total_bytes"] == 1048576

    print("Running download task...")
    await task.start()
    print("Download task finished with status:", task.status)
    assert task.status == "completed"

    target_file = PROJECT_DIR / "downloads" / "test_1mb.bin"
    assert target_file.exists()
    assert target_file.stat().st_size == 1048576
    print(f"File verified on disk! Size: {target_file.stat().st_size} bytes.")

    print("\n--- [4] Testing FastAPI Server Endpoints ---")
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        r1 = await ac.get("/api/version")
        assert r1.status_code == 200
        print("Version API:", r1.json())

        r2 = await ac.get("/api/downloads")
        assert r2.status_code == 200
        print(f"Downloads API: {len(r2.json())} item(s) found.")

        r3 = await ac.get("/api/updater/check")
        assert r3.status_code == 200
        print("Updater check API:", r3.json())

        r4 = await ac.get("/")
        assert r4.status_code == 200
        print("Web UI index served successfully.")

    print("\n>>> ALL TESTS PASSED SUCCESSFULLY! <<<")

if __name__ == "__main__":
    asyncio.run(run_tests())
