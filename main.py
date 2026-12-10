import os
import sys
import time
import socket
import threading
import urllib.request
import webbrowser
import subprocess
import uvicorn
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE_DIR))


def open_desktop_window(url: str):
    """Opens modern desktop window using Edge/Chrome App mode or default browser."""
    edge_paths = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for ep in edge_paths:
        if os.path.exists(ep):
            try:
                subprocess.Popen([ep, f"--app={url}", "--window-size=1120,720"])
                return
            except Exception:
                pass

    chrome_paths = [
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe"),
    ]
    for cp in chrome_paths:
        if os.path.exists(cp):
            try:
                subprocess.Popen([cp, f"--app={url}", "--window-size=1120,720"])
                return
            except Exception:
                pass

    webbrowser.open(url)


def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(('127.0.0.1', port)) == 0


def check_apexget_running(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/api/version", timeout=1.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def _post_api(url: str, path: str):
    try:
        req = urllib.request.Request(f"{url}{path}", method="POST")
        urllib.request.urlopen(req, timeout=3.0).read()
    except Exception:
        pass


def _create_tray_image():
    from PIL import Image, ImageDraw
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([4, 4, 60, 60], radius=14, fill=(37, 99, 235, 255))
    # White download arrow
    draw.rectangle([27, 15, 37, 36], fill=(255, 255, 255, 255))
    draw.polygon([(17, 33), (47, 33), (32, 50)], fill=(255, 255, 255, 255))
    return img


def run_with_system_tray(url: str, port: int):
    try:
        import pystray
        from pystray import MenuItem as Item
    except ImportError:
        uvicorn.run("server.app:app", host="127.0.0.1", port=port, log_level="info")
        return

    server_thread = threading.Thread(
        target=lambda: uvicorn.run("server.app:app", host="127.0.0.1", port=port, log_level="info"),
        daemon=True
    )
    server_thread.start()

    def _delayed_open():
        time.sleep(1.2)
        open_desktop_window(url)
    threading.Thread(target=_delayed_open, daemon=True).start()

    def on_open(icon, item):
        open_desktop_window(url)

    def on_pause_all(icon, item):
        _post_api(url, "/api/pause-all")

    def on_resume_all(icon, item):
        _post_api(url, "/api/resume-all")

    def on_exit(icon, item):
        icon.stop()
        os._exit(0)

    menu = pystray.Menu(
        Item("Buka Dashboard Phy Download Manager", on_open, default=True),
        Item("Jeda Semua Unduhan", on_pause_all),
        Item("Lanjutkan Semua", on_resume_all),
        Item("Keluar", on_exit),
    )
    tray_icon = pystray.Icon("PhyDownloadManager", _create_tray_image(), "Phy Download Manager", menu)
    tray_icon.run()


if __name__ == "__main__":
    port = 9614
    url = f"http://127.0.0.1:{port}"

    if is_port_in_use(port):
        if check_apexget_running(url):
            print("=====================================================")
            print("  Phy Download Manager sudah berjalan di latar belakang.")
            print(f"  Membuka jendela antarmuka: {url}")
            print("=====================================================")
            open_desktop_window(url)
            sys.exit(0)
        else:
            print(f"[PERINGATAN] Port {port} sedang digunakan oleh proses lain.")

    print("=====================================================")
    print("  Phy Download Manager - Portable (System Tray)")
    print(f"  Listening on: {url}")
    print("=====================================================")

    run_with_system_tray(url, port)
