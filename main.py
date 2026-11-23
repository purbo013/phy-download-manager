import os
import sys
import time
import socket
import urllib.request
import webbrowser
import subprocess
import uvicorn
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE_DIR))

def open_desktop_window(url: str):
    """Opens modern desktop window using Edge/Chrome App mode or default browser."""
    # Try Microsoft Edge App Mode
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

    # Try Google Chrome App Mode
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

    # Fallback to default browser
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

if __name__ == "__main__":
    port = 9614
    url = f"http://127.0.0.1:{port}"

    # If already running, simply focus/open the UI window instead of erroring with Errno 10048
    if is_port_in_use(port):
        if check_apexget_running(url):
            print(f"=====================================================")
            print(f"  ApexGet sudah berjalan di latar belakang.")
            print(f"  Membuka jendela antarmuka: {url}")
            print(f"=====================================================")
            open_desktop_window(url)
            sys.exit(0)
        else:
            print(f"[PERINGATAN] Port {port} sedang digunakan oleh proses lain.")

    print(f"=====================================================")
    print(f"  ApexGet - Portable Download Manager (IDM Alternative)")
    print(f"  Listening on: {url}")
    print(f"=====================================================")

    # Open app window slightly after server startup
    import threading
    def _delayed_open():
        time.sleep(1.2)
        open_desktop_window(url)
    threading.Thread(target=_delayed_open, daemon=True).start()

    uvicorn.run("server.app:app", host="127.0.0.1", port=port, log_level="info")
