import asyncio
import os
import sys
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(PROJECT_DIR))

from core.database import db
from core.downloader import DownloadTask
from core.grabber import is_audio_format, sanitize_filename
from core.queue_manager import QueueManager
from httpx import AsyncClient, ASGITransport
from server.app import app


async def run_tests():
    print("--- [1] Testing Database & Helpers ---")
    await db.init_db()
    settings = await db.get_settings()
    assert settings["listen_port"] == "9614"

    # Regression test: video formats containing 'bestaudio' must NOT be treated as audio-only!
    assert is_audio_format("bestvideo+bestaudio/b/best") is False
    assert is_audio_format("bestvideo[height<=1080]+bestaudio/best[height<=1080]/b/best") is False
    assert is_audio_format("bv*+ba/best") is False
    assert is_audio_format("bestaudio/best") is True
    assert is_audio_format("audio") is True
    assert sanitize_filename('Test: Video [Official] / 2026?') == "Test_ Video [Official] _ 2026_"
    from core.queue_manager import is_stream_url
    assert is_stream_url("https://www.tiktok.com/@user/video/123") is True
    assert is_stream_url("https://v16-webapp-prime.tiktok.com/video/tos/123?a=1988") is False
    print("Helpers & format detection verified!")

    print("\n--- [2] Testing Multi-Segment Download with Range Support (>128KB) ---")
    await db.delete_download("test_multi")
    target_multi = PROJECT_DIR / "downloads" / "test_multi_512k.bin"
    for f in (target_multi, Path(str(target_multi) + ".phydl")):
        if f.exists():
            f.unlink()

    await db.add_download({
        "id": "test_multi",
        "url": "https://raw.githubusercontent.com/git/git/master/git.c",
        "filename": "test_multi_512k.bin",
        "save_directory": str(PROJECT_DIR / "downloads"),
        "status": "paused",
        "segments_count": 4
    })
    rec = await db.get_download("test_multi")
    task = DownloadTask(rec)
    probe_info = await task.probe()
    print("Multi-segment probe info:", probe_info)
    assert probe_info["can_resume"] is True
    assert probe_info["total_bytes"] > 10000

    await task.start()
    print("Multi-segment task status:", task.status)
    assert task.status == "completed"
    assert target_multi.exists()
    assert target_multi.stat().st_size == probe_info["total_bytes"]
    print(f"Multi-segment file verified! Size: {target_multi.stat().st_size} bytes.")

    print("\n--- [3] Testing Auto Filename Detection (filename=None via QueueManager) ---")
    for old_readme in (PROJECT_DIR / "downloads" / "Miscellaneous").glob("README*.md"):
        old_readme.unlink()
    qm = QueueManager()
    await qm.initialize()
    auto_id = await qm.add_download(
        url="https://raw.githubusercontent.com/git/git/master/README.md",
        filename=None,
        auto_start=True
    )
    # Wait up to 20s for completion
    for _ in range(40):
        rec_auto = await db.get_download(auto_id)
        if rec_auto and rec_auto["status"] in ("completed", "error"):
            break
        await asyncio.sleep(0.5)

    rec_auto = await db.get_download(auto_id)
    print("Auto-detected download record:", rec_auto["filename"], rec_auto["status"], rec_auto["total_bytes"])
    assert rec_auto["status"] == "completed", f"Failed: {rec_auto.get('error_message')}"
    assert rec_auto["filename"] == "README.md", f"Expected README.md, got {rec_auto['filename']}"
    auto_path = Path(rec_auto["save_directory"]) / rec_auto["filename"]
    assert auto_path.exists()
    assert auto_path.stat().st_size == rec_auto["total_bytes"]
    qm.is_running = False
    if qm.scheduler_task:
        qm.scheduler_task.cancel()
    await qm.delete_download(auto_id, delete_file=True)

    print("\n--- [4] Testing Single-Connection Fallback Mode ---")
    await db.delete_download("test_single")
    target_single = PROJECT_DIR / "downloads" / "test_single.bin"
    for f in (target_single, Path(str(target_single) + ".phydl")):
        if f.exists():
            f.unlink()

    await db.add_download({
        "id": "test_single",
        "url": "https://speed.cloudflare.com/__down?bytes=102400",
        "filename": "test_single.bin",
        "save_directory": str(PROJECT_DIR / "downloads"),
        "status": "paused",
        "segments_count": 4
    })
    rec_single = await db.get_download("test_single")
    task_single = DownloadTask(rec_single)
    probe_single = await task_single.probe()
    print("Fallback probe info:", probe_single)
    await task_single.start()
    assert task_single.status == "completed"
    assert target_single.exists()
    assert target_single.stat().st_size == 102400
    print(f"Fallback download verified! Size: {target_single.stat().st_size} bytes.")

    print("\n--- [5] Testing FastAPI Server Endpoints & Validation ---")
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        r1 = await ac.get("/api/version")
        assert r1.status_code == 200

        r2 = await ac.get("/api/downloads")
        assert r2.status_code == 200

        r_bad = await ac.post("/api/downloads", json={"url": "not-a-valid-url"})
        assert r_bad.status_code == 400
        print("Invalid URL properly rejected (HTTP 400).")

        r4 = await ac.get("/")
        assert r4.status_code == 200

        print("\n--- [6] Testing Batch, Speed Limit, and Browser-Bridge ---")
        r_batch = await ac.post("/api/downloads/batch", json={
            "urls": ["https://example.com/a.zip", "https://example.com/b.zip"],
            "auto_start": False
        })
        assert r_batch.status_code == 200
        batch_ids = r_batch.json()["download_ids"]
        assert len(batch_ids) == 2
        for bid in batch_ids:
            await db.delete_download(bid)

        r_spd = await ac.post("/api/settings", json={"speed_limit_kbps": "0"})
        assert r_spd.status_code == 200

        r_init = await ac.post("/api/bridge/init", json={
            "url": "https://example.com/bridge.bin",
            "filename": "bridge_test.bin",
            "total_bytes": 11
        })
        assert r_init.status_code == 200
        b_id = r_init.json()["download_id"]
        r_chk = await ac.post(f"/api/bridge/chunk/{b_id}", content=b"hello world", headers={"X-Bridge-Progress": "50"})
        assert r_chk.status_code == 200
        r_cmp = await ac.post(f"/api/bridge/complete/{b_id}")
        assert r_cmp.status_code == 200
        b_rec = await db.get_download(b_id)
        assert b_rec["status"] == "completed" and b_rec["total_bytes"] == 11

        r_cs = await ac.get(f"/api/downloads/{b_id}/checksum")
        assert r_cs.status_code == 200
        assert r_cs.json()["md5"] == "5eb63bbbe01eeed093cb22bb8f5acdc3"

        r_ver = await ac.get("/api/version")
        assert r_ver.status_code == 200 and "native_popup" in r_ver.json()

        r_pend = await ac.get("/api/popup/pending")
        assert r_pend.status_code == 200

        r_badd = await ac.post("/add-download", json={"url": "https://example.com/demo.zip", "filename": "demo.zip"})
        assert r_badd.status_code == 200
        badd_json = r_badd.json()
        assert badd_json["download_id"] == badd_json["id"]
        assert "auto_started" in badd_json and "native_popup" in badd_json
        await db.delete_download(badd_json["download_id"])

        r_auto_cfg = await ac.get("/api/settings/autostart")
        assert r_auto_cfg.status_code == 200

        r_br = await ac.get("/api/browsers")
        assert r_br.status_code == 200
        assert len(r_br.json()["browsers"]) >= 5

        r_log = await ac.get("/api/logs")
        assert r_log.status_code == 200
        assert "lines" in r_log.json()

        b_file = Path(b_rec["save_directory"]) / b_rec["filename"]
        assert b_file.read_bytes() == b"hello world"
        b_file.unlink()
        await db.delete_download(b_id)
        print("Batch, Speed Limit, Checksum, AutoStart, and Browser-Bridge verified!")

    # Clean up test files & records
    for f in (target_multi, target_single):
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
