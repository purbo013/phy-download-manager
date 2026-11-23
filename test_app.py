import asyncio
import os
import sys
from pathlib import Path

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
    await db.delete_download("test_multi")
    await db.delete_download("test_single")
    for f in (PROJECT_DIR / "downloads" / "test_git_readme.md",
              PROJECT_DIR / "downloads" / "test_git_readme.md.apexget",
              PROJECT_DIR / "downloads" / "test_single.bin",
              PROJECT_DIR / "downloads" / "test_single.bin.apexget"):
        if f.exists():
            f.unlink()
    settings = await db.get_settings()
    print("Settings loaded successfully:", settings["listen_port"])
    assert settings["listen_port"] == "9614"

    print("\n--- [2] Testing Multi-Segment Download with Range Support ---")
    d_id = await db.add_download({
        "id": "test_multi",
        "url": "https://raw.githubusercontent.com/git/git/master/README.md",
        "filename": "test_git_readme.md",
        "save_directory": str(PROJECT_DIR / "downloads"),
        "segments_count": 4
    })
    rec = await db.get_download("test_multi")
    task = DownloadTask(rec)
    probe_info = await task.probe()
    print("Multi-segment probe info:", probe_info)
    assert probe_info["can_resume"] is True
    assert probe_info["total_bytes"] > 0

    print("Executing 4-segment parallel download...")
    await task.start()
    print("Task finished with status:", task.status)
    assert task.status == "completed"

    target_file = PROJECT_DIR / "downloads" / "test_git_readme.md"
    assert target_file.exists()
    assert target_file.stat().st_size == probe_info["total_bytes"]
    print(f"File verified! Size: {target_file.stat().st_size} bytes.")

    print("\n--- [3] Testing Single-Connection Fallback Mode ---")
    d_id_single = await db.add_download({
        "id": "test_single",
        "url": "https://speed.cloudflare.com/__down?bytes=102400", # 100KB test
        "filename": "test_single.bin",
        "save_directory": str(PROJECT_DIR / "downloads"),
        "segments_count": 4
    })
    rec_single = await db.get_download("test_single")
    task_single = DownloadTask(rec_single)
    probe_single = await task_single.probe()
    print("Fallback probe info:", probe_single)
    # Server does not support Range, so can_resume is False -> fallback to single connection
    assert probe_single["can_resume"] is False
    print("Executing single-connection fallback download...")
    await task_single.start()
    assert task_single.status == "completed"
    target_single = PROJECT_DIR / "downloads" / "test_single.bin"
    assert target_single.exists()
    assert target_single.stat().st_size == 102400
    print(f"Fallback download verified! Size: {target_single.stat().st_size} bytes.")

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

    # Clean up test downloads
    for f in (target_file, target_single):
        if f.exists():
            try:
                f.unlink()
            except Exception:
                pass
    await db.delete_download("test_multi")
    await db.delete_download("test_single")

    print("\n>>> ALL TESTS PASSED SUCCESSFULLY! <<<")

if __name__ == "__main__":
    asyncio.run(run_tests())
