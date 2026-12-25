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

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))
sys.path.insert(0, str(BUNDLE_DIR))

BIN_DIR = BASE_DIR / "bin"
if BIN_DIR.exists():
    os.environ["PATH"] = str(BIN_DIR) + os.pathsep + os.environ.get("PATH", "")

from server.app import app as fastapi_app
from core.logger import install_global_exception_hooks, log_error

install_global_exception_hooks()

# PyInstaller --noconsole sets sys.stdout/sys.stderr to None, which crashes uvicorn's formatter
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")


def open_browser_fallback(url: str):
    """Fallback launcher if pywebview/WebView2 is unavailable."""
    edge_paths = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for ep in edge_paths:
        if os.path.exists(ep):
            try:
                subprocess.Popen([ep, f"--app={url}", "--window-size=1140,740"])
                return
            except Exception:
                pass
    webbrowser.open(url)


def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def check_phy_running(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/api/version", timeout=1.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def wait_for_server(url: str, timeout_sec: float = 10.0) -> bool:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        if check_phy_running(url):
            return True
        time.sleep(0.15)
    return False


def _post_api(url: str, path: str):
    try:
        req = urllib.request.Request(f"{url}{path}", method="POST")
        urllib.request.urlopen(req, timeout=3.0).read()
    except Exception:
        pass


def _create_tray_image():
    from PIL import Image, ImageDraw
    for candidate in (
        BUNDLE_DIR / "ui" / "icon.png",
        BASE_DIR / "ui" / "icon.png",
        BUNDLE_DIR / "phy_icon.ico",
        BASE_DIR / "phy_icon.ico",
    ):
        if candidate.exists():
            try:
                return Image.open(candidate).convert("RGBA").resize((64, 64), Image.Resampling.LANCZOS)
            except Exception:
                pass
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([4, 4, 60, 60], radius=14, fill=(37, 99, 235, 255))
    draw.rectangle([27, 15, 37, 36], fill=(255, 255, 255, 255))
    draw.polygon([(17, 33), (47, 33), (32, 50)], fill=(255, 255, 255, 255))
    return img


def run_standalone_desktop(url: str, port: int):
    def _start_uvicorn():
        try:
            uvicorn.run(fastapi_app, host="127.0.0.1", port=port, log_config=None)
        except Exception as e:
            log_error("Uvicorn", f"Gagal menjalankan server lokal di port {port}: {e}", exc=e)

    server_thread = threading.Thread(target=_start_uvicorn, daemon=True)
    server_thread.start()
    wait_for_server(url, timeout_sec=10.0)

    is_quitting = False
    window_ref = {"win": None}
    tray_ref = {"icon": None}

    def _apply_window_icon():
        if os.name != "nt":
            return
        try:
            import ctypes
            from ctypes import wintypes

            user32 = ctypes.windll.user32
            ico_path = None
            for cand in (BUNDLE_DIR / "phy_icon.ico", BASE_DIR / "phy_icon.ico"):
                if cand.exists():
                    ico_path = str(cand)
                    break
            if not ico_path:
                return

            IMAGE_ICON = 1
            LR_LOADFROMFILE = 0x0010
            WM_SETICON = 0x0080
            GCLP_HICON = -14
            GCLP_HICONSM = -34

            user32.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT]
            user32.LoadImageW.restype = ctypes.c_void_p
            user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, ctypes.c_void_p]
            user32.SendMessageW.restype = ctypes.c_void_p

            h_small = user32.LoadImageW(None, ico_path, IMAGE_ICON, 16, 16, LR_LOADFROMFILE)
            h_big = user32.LoadImageW(None, ico_path, IMAGE_ICON, 64, 64, LR_LOADFROMFILE)
            if not h_small and not h_big:
                return

            current_pid = os.getpid()
            matched_hwnds = []

            @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            def _enum_cb(hwnd, lparam):
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value == current_pid:
                    matched_hwnds.append(hwnd)
                return True

            user32.EnumWindows(_enum_cb, 0)
            if not matched_hwnds:
                fallback = user32.FindWindowW(None, "Phy Download Manager")
                if fallback:
                    matched_hwnds.append(fallback)

            set_cls = getattr(user32, "SetClassLongPtrW", None) or getattr(user32, "SetClassLongW", None)
            if set_cls:
                set_cls.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_void_p]
                set_cls.restype = ctypes.c_void_p

            for hwnd in matched_hwnds:
                if h_small:
                    user32.SendMessageW(hwnd, WM_SETICON, 0, h_small)
                    if set_cls:
                        set_cls(hwnd, GCLP_HICONSM, h_small)
                if h_big:
                    user32.SendMessageW(hwnd, WM_SETICON, 1, h_big)
                    if set_cls:
                        set_cls(hwnd, GCLP_HICON, h_big)
        except Exception:
            pass

    def _schedule_window_icon():
        def _worker():
            for delay in (0.2, 0.8, 2.0):
                time.sleep(delay)
                _apply_window_icon()
        threading.Thread(target=_worker, daemon=True).start()

    def _get_main_hwnd():
        if os.name != "nt":
            return None
        try:
            import ctypes
            from ctypes import wintypes
            user32 = ctypes.windll.user32
            current_pid = os.getpid()
            found = []

            @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            def _cb(hwnd, lparam):
                pid = wintypes.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if pid.value == current_pid and user32.GetWindowTextLengthW(hwnd) > 0:
                    found.append(hwnd)
                return True

            user32.EnumWindows(_cb, 0)
            if found:
                return found[0]
            return user32.FindWindowW(None, "Phy Download Manager")
        except Exception:
            return None

    def set_window_topmost(topmost: bool):
        win = window_ref.get("win")
        if win is not None:
            try:
                win.on_top = bool(topmost)
            except Exception:
                pass
        if os.name == "nt":
            try:
                import ctypes
                user32 = ctypes.windll.user32
                hwnd = _get_main_hwnd()
                if hwnd:
                    insert_after = -1 if topmost else -2  # HWND_TOPMOST : HWND_NOTOPMOST
                    flags = 0x0001 | 0x0002 | (0x0040 if topmost else 0x0010)  # SWP_NOSIZE | SWP_NOMOVE | (SWP_SHOWWINDOW : SWP_NOACTIVATE)
                    user32.SetWindowPos(hwnd, insert_after, 0, 0, 0, 0, flags)
            except Exception:
                pass

    popup_ref = {"win": None}

    def _position_popup_bottom_right(hwnd, keep_topmost: bool = True, show_now: bool = True):
        if not hwnd or os.name != "nt":
            return
        try:
            import ctypes
            from ctypes import wintypes
            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32

            class MONITORINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("rcMonitor", wintypes.RECT),
                    ("rcWork", wintypes.RECT),
                    ("dwFlags", wintypes.DWORD),
                ]

            rect = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(rect))
            win_w = max(100, rect.right - rect.left)
            win_h = max(100, rect.bottom - rect.top)

            hmon = user32.MonitorFromWindow(hwnd, 2)  # MONITOR_DEFAULTTONEAREST
            mi = MONITORINFO()
            mi.cbSize = ctypes.sizeof(MONITORINFO)
            if hmon and user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                work = mi.rcWork
            else:
                work = wintypes.RECT()
                user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(work), 0)  # SPI_GETWORKAREA

            px = max(work.left, work.right - win_w - 16)
            py = max(work.top, work.bottom - win_h - 16)

            fg_hwnd = user32.GetForegroundWindow()
            fg_tid = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
            cur_tid = kernel32.GetCurrentThreadId()
            attached = False
            if fg_tid and fg_tid != cur_tid:
                attached = bool(user32.AttachThreadInput(fg_tid, cur_tid, True))
            try:
                insert_after = -1 if keep_topmost else -2
                flags = 0x0001  # SWP_NOSIZE
                if show_now:
                    user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                    flags |= 0x0040  # SWP_SHOWWINDOW
                else:
                    flags |= 0x0010  # SWP_NOACTIVATE
                user32.SetWindowPos(hwnd, insert_after, px, py, 0, 0, flags)
                if show_now:
                    user32.SetForegroundWindow(hwnd)
                    user32.BringWindowToTop(hwnd)
            finally:
                if attached:
                    user32.AttachThreadInput(fg_tid, cur_tid, False)
        except Exception:
            pass

    def show_popup_window(mode: str, download_id: str):
        pwin = popup_ref.get("win")
        if pwin is None:
            return
        try:
            import json as _json
            if os.name == "nt":
                import ctypes
                hwnd = ctypes.windll.user32.FindWindowW(None, "Phy Download Popup")
                if hwnd:
                    _position_popup_bottom_right(hwnd, keep_topmost=True, show_now=False)
            try:
                pwin.evaluate_js(f"window.openPopupMode({_json.dumps(mode)}, {_json.dumps(download_id)})")
            except Exception:
                pass
            pwin.show()
            pwin.on_top = True
            if os.name == "nt":
                import ctypes
                hwnd = ctypes.windll.user32.FindWindowW(None, "Phy Download Popup")
                _position_popup_bottom_right(hwnd, keep_topmost=True, show_now=True)
        except Exception as e:
            log_error("Main", f"show_popup_window error: {e}", exc=e)

    def hide_popup_window():
        pwin = popup_ref.get("win")
        if pwin is not None:
            try:
                pwin.hide()
            except Exception:
                pass

    def show_main_window(keep_topmost: bool = False):
        win = window_ref.get("win")
        if win is not None:
            try:
                win.show()
                win.restore()
                _apply_window_icon()
                win.on_top = True
                if os.name == "nt":
                    import ctypes
                    user32 = ctypes.windll.user32
                    kernel32 = ctypes.windll.kernel32
                    hwnd = _get_main_hwnd()
                    if hwnd:
                        fg_hwnd = user32.GetForegroundWindow()
                        fg_tid = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
                        cur_tid = kernel32.GetCurrentThreadId()
                        attached = False
                        if fg_tid and fg_tid != cur_tid:
                            attached = bool(user32.AttachThreadInput(fg_tid, cur_tid, True))
                        try:
                            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                            user32.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040)  # HWND_TOPMOST | SWP_SHOWWINDOW
                            user32.SetForegroundWindow(hwnd)
                            user32.BringWindowToTop(hwnd)
                        finally:
                            if attached:
                                user32.AttachThreadInput(fg_tid, cur_tid, False)

                if not keep_topmost:
                    def _release_topmost():
                        time.sleep(0.35)
                        set_window_topmost(False)

                    threading.Thread(target=_release_topmost, daemon=True).start()
            except Exception as e:
                log_error("Main", f"show_main_window error: {e}", exc=e)
        else:
            open_browser_fallback(url)

    # Start Windows System Tray icon (detached so pywebview owns main thread)
    try:
        import pystray
        from pystray import MenuItem as Item

        def on_open(icon, item):
            show_main_window()

        def on_pause_all(icon, item):
            _post_api(url, "/api/pause-all")

        def on_resume_all(icon, item):
            _post_api(url, "/api/resume-all")

        def on_exit(icon, item):
            nonlocal is_quitting
            is_quitting = True
            try:
                icon.stop()
            except Exception:
                pass
            pwin = popup_ref.get("win")
            if pwin is not None:
                try:
                    pwin.destroy()
                except Exception:
                    pass
            win = window_ref.get("win")
            if win is not None:
                try:
                    win.destroy()
                except Exception:
                    pass
            os._exit(0)

        menu = pystray.Menu(
            Item("Buka Phy Download Manager", on_open, default=True),
            Item("Jeda Semua Unduhan", on_pause_all),
            Item("Lanjutkan Semua", on_resume_all),
            Item("Keluar", on_exit),
        )
        tray_icon = pystray.Icon("PhyDownloadManager", _create_tray_image(), "Phy Download Manager", menu)
        tray_ref["icon"] = tray_icon
        tray_icon.run_detached()
    except Exception:
        pass

    # Launch native standalone WebView2 desktop window (independent from Chrome/Edge browser)
    try:
        import webview

        start_in_tray = ("--tray" in sys.argv or "--minimized" in sys.argv) and tray_ref.get("icon") is not None
        win = webview.create_window(
            "Phy Download Manager",
            url,
            width=1160,
            height=740,
            min_size=(900, 580),
            background_color="#0f172a",
            hidden=start_in_tray
        )
        window_ref["win"] = win
        fastapi_app.state.show_window_cb = show_main_window
        fastapi_app.state.set_topmost_cb = set_window_topmost
        fastapi_app.state.show_popup_cb = show_popup_window
        fastapi_app.state.hide_popup_cb = hide_popup_window

        popup_win = webview.create_window(
            "Phy Download Popup",
            f"{url}/static/popup.html",
            width=540,
            height=495,
            resizable=False,
            frameless=True,
            easy_drag=True,
            on_top=True,
            hidden=True,
            background_color="#0f172a"
        )
        popup_ref["win"] = popup_win

        def on_popup_closing():
            if not is_quitting:
                popup_win.hide()
                return False
            return True

        popup_win.events.closing += on_popup_closing

        def on_closing():
            if not is_quitting and tray_ref.get("icon") is not None:
                # Hide to Windows System Tray instead of killing active downloads
                win.hide()
                return False
            return True

        win.events.closing += on_closing
        win.events.shown += _apply_window_icon
        _schedule_window_icon()

        def _on_webview_ready():
            if os.name == "nt":
                try:
                    import ctypes
                    hwnd = ctypes.windll.user32.FindWindowW(None, "Phy Download Popup")
                    if hwnd:
                        _position_popup_bottom_right(hwnd, keep_topmost=True, show_now=False)
                except Exception:
                    pass
            if start_in_tray:
                try:
                    win.hide()
                except Exception:
                    pass

        ico_arg = next((str(c) for c in (BUNDLE_DIR / "phy_icon.ico", BASE_DIR / "phy_icon.ico") if c.exists()), None)
        try:
            webview.start(_on_webview_ready, icon=ico_arg) if ico_arg else webview.start(_on_webview_ready)
        except TypeError:
            webview.start(_on_webview_ready)
        return
    except Exception as e:
        log_error("Main", f"WebView2 fallback ke browser: {e}", exc=e)
        print(f"[Phy] WebView2 fallback ke browser: {e}")

    open_browser_fallback(url)
    while True:
        time.sleep(1)


def _acquire_single_instance_mutex():
    """Acquire a Windows named mutex to guarantee only one app instance runs."""
    if os.name != "nt":
        return None, True
    try:
        import ctypes
        kernel32 = ctypes.windll.kernel32
        mutex = kernel32.CreateMutexW(None, False, "Local\\PhyDownloadManager_SingleInstance")
        already_exists = kernel32.GetLastError() == 183  # ERROR_ALREADY_EXISTS
        return mutex, not already_exists
    except Exception:
        return None, True


def _focus_existing_window_native():
    if os.name != "nt":
        return
    try:
        import ctypes
        user32 = ctypes.windll.user32
        hwnd = user32.FindWindowW(None, "Phy Download Manager")
        if hwnd:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.SetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x0001 | 0x0002)
            user32.SetForegroundWindow(hwnd)
            user32.BringWindowToTop(hwnd)
            user32.SetWindowPos(hwnd, -2, 0, 0, 0, 0, 0x0001 | 0x0002)
    except Exception:
        pass


def _activate_existing_instance(url: str):
    if "--tray" in sys.argv or "--minimized" in sys.argv:
        return
    if wait_for_server(url, timeout_sec=5.0):
        _post_api(url, "/api/window/show")
    _focus_existing_window_native()


if __name__ == "__main__":
    port = 9614
    url = f"http://127.0.0.1:{port}"
    _instance_mutex, is_primary = _acquire_single_instance_mutex()

    if not is_primary or (is_port_in_use(port) and check_phy_running(url)):
        print("Phy Download Manager sudah berjalan. Membuka jendela yang sudah ada...")
        _activate_existing_instance(url)
        sys.exit(0)

    print("=====================================================")
    print("  Phy Download Manager - Standalone Desktop App")
    print(f"  Engine listening on: {url}")
    print("=====================================================")

    run_standalone_desktop(url, port)
