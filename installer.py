import json
import os
import shutil
import subprocess
import sys
import threading
import time
import winreg
import zipfile
from pathlib import Path

APP_NAME = "Phy Download Manager"
APP_ID = "PhyDownloadManager"
DEFAULT_INSTALL_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "Programs" / APP_ID
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
PAYLOAD_ZIP = BUNDLE_DIR / "PhyDownloadManager_payload.zip"
FALLBACK_DIST_DIR = Path(__file__).resolve().parent / "dist" / APP_ID


def _read_version() -> str:
    vfile = BUNDLE_DIR / "version.json"
    if not vfile.exists():
        vfile = Path(__file__).resolve().parent / "version.json"
    if vfile.exists():
        try:
            return json.loads(vfile.read_text(encoding="utf-8")).get("version", "1.0.0")
        except Exception:
            pass
    return "1.0.0"


def _run_hidden(cmd: list[str]) -> int:
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    return subprocess.call(
        cmd,
        startupinfo=si,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def _stop_running_app():
    _run_hidden(["taskkill", "/F", "/IM", f"{APP_ID}.exe"])
    time.sleep(0.5)


def _create_shortcut(lnk_path: Path, target_path: Path, args: str = "", icon_path: Path | None = None, work_dir: Path | None = None):
    lnk_path.parent.mkdir(parents=True, exist_ok=True)
    icon = str(icon_path or target_path)
    cwd = str(work_dir or target_path.parent)
    ps_script = (
        "$s = New-Object -ComObject WScript.Shell; "
        f"$sc = $s.CreateShortcut('{str(lnk_path).replace(chr(39), chr(39)*2)}'); "
        f"$sc.TargetPath = '{str(target_path).replace(chr(39), chr(39)*2)}'; "
        f"$sc.Arguments = '{args.replace(chr(39), chr(39)*2)}'; "
        f"$sc.WorkingDirectory = '{cwd.replace(chr(39), chr(39)*2)}'; "
        f"$sc.IconLocation = '{icon.replace(chr(39), chr(39)*2)}'; "
        "$sc.Save()"
    )
    _run_hidden(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script])


def _get_desktop_dir() -> Path:
    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
        ) as key:
            val, _ = winreg.QueryValueEx(key, "Desktop")
            return Path(os.path.expandvars(val))
    except Exception:
        return Path.home() / "Desktop"


def _get_start_menu_dir() -> Path:
    appdata = os.environ.get("APPDATA", str(Path.home() / "AppData" / "Roaming"))
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / APP_NAME


def _register_windows_metadata(install_dir: Path, exe_path: Path, uninstaller_cmd: str, version: str):
    uninstall_key_path = rf"Software\Microsoft\Windows\CurrentVersion\Uninstall\{APP_ID}"
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, uninstall_key_path) as key:
        winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, APP_NAME)
        winreg.SetValueEx(key, "DisplayVersion", 0, winreg.REG_SZ, version)
        winreg.SetValueEx(key, "Publisher", 0, winreg.REG_SZ, "Phy")
        winreg.SetValueEx(key, "InstallLocation", 0, winreg.REG_SZ, str(install_dir))
        winreg.SetValueEx(key, "DisplayIcon", 0, winreg.REG_SZ, str(exe_path))
        winreg.SetValueEx(key, "UninstallString", 0, winreg.REG_SZ, uninstaller_cmd)
        winreg.SetValueEx(key, "NoModify", 0, winreg.REG_DWORD, 1)
        winreg.SetValueEx(key, "NoRepair", 0, winreg.REG_DWORD, 1)

    run_key_path = r"Software\Microsoft\Windows\CurrentVersion\Run"
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, run_key_path) as key:
        try:
            winreg.DeleteValue(key, "PhyDownloader")
        except FileNotFoundError:
            pass
        winreg.SetValueEx(key, APP_ID, 0, winreg.REG_SZ, f'"{exe_path}" --tray')


def _unregister_windows_metadata():
    for path in (rf"Software\Microsoft\Windows\CurrentVersion\Uninstall\{APP_ID}",):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, path)
        except FileNotFoundError:
            pass
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE) as key:
            winreg.DeleteValue(key, APP_ID)
    except FileNotFoundError:
        pass


def perform_install(install_dir: Path = DEFAULT_INSTALL_DIR, progress_cb=None, launch_after: bool = True):
    def report(pct: int, msg: str):
        if progress_cb:
            progress_cb(pct, msg)

    report(10, "Menghentikan proses yang sedang berjalan...")
    _stop_running_app()

    install_dir.mkdir(parents=True, exist_ok=True)

    # Preserve existing user data if upgrading
    preserved_dirs = ("data", "downloads")
    report(25, "Menyalin file aplikasi ke folder instalasi...")

    if PAYLOAD_ZIP.exists():
        with zipfile.ZipFile(PAYLOAD_ZIP, "r") as zf:
            members = zf.infolist()
            total = max(len(members), 1)
            for idx, member in enumerate(members, start=1):
                rel = Path(member.filename)
                if rel.parts and rel.parts[0] in preserved_dirs and (install_dir / rel).exists():
                    continue
                zf.extract(member, install_dir)
                if idx % 25 == 0 or idx == total:
                    pct = 25 + int((idx / total) * 45)
                    report(pct, f"Mengekstrak file ({idx}/{total})...")
    elif FALLBACK_DIST_DIR.exists():
        for item in FALLBACK_DIST_DIR.iterdir():
            dest = install_dir / item.name
            if item.name in preserved_dirs and dest.exists():
                continue
            if item.is_dir():
                shutil.copytree(item, dest, dirs_exist_ok=True)
            else:
                shutil.copy2(item, dest)
        report(70, "File aplikasi berhasil disalin...")
    else:
        raise FileNotFoundError("Paket instalasi PhyDownloadManager tidak ditemukan.")

    exe_path = install_dir / f"{APP_ID}.exe"
    if not exe_path.exists():
        raise FileNotFoundError(f"Executable tidak ditemukan setelah ekstraksi: {exe_path}")

    bundled_ext = install_dir / "_internal" / "browser-extension"
    target_ext = install_dir / "browser-extension"
    if bundled_ext.exists():
        shutil.copytree(bundled_ext, target_ext, dirs_exist_ok=True)

    # Write clean uninstaller batch + create shortcuts
    report(78, "Membuat shortcut Desktop & Start Menu...")
    desktop_lnk = _get_desktop_dir() / f"{APP_NAME}.lnk"
    start_menu_dir = _get_start_menu_dir()
    start_lnk = start_menu_dir / f"{APP_NAME}.lnk"
    uninstall_lnk = start_menu_dir / f"Uninstall {APP_NAME}.lnk"

    uninstall_bat = install_dir / "Uninstall.bat"
    uninstall_bat.write_text(
        "@echo off\n"
        "taskkill /F /IM PhyDownloadManager.exe >nul 2>&1\n"
        "timeout /t 1 /nobreak >nul\n"
        "reg delete \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\" /v PhyDownloadManager /f >nul 2>&1\n"
        "reg delete \"HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PhyDownloadManager\" /f >nul 2>&1\n"
        f'del /Q "{desktop_lnk}" >nul 2>&1\n'
        f'rmdir /S /Q "{start_menu_dir}" >nul 2>&1\n'
        'cd /d "%TEMP%"\n'
        f'start "" cmd /c "timeout /t 2 /nobreak >nul && rmdir /S /Q ""{install_dir}"""\n',
        encoding="utf-8",
    )

    _create_shortcut(desktop_lnk, exe_path, icon_path=exe_path, work_dir=install_dir)
    _create_shortcut(start_lnk, exe_path, icon_path=exe_path, work_dir=install_dir)
    _create_shortcut(uninstall_lnk, uninstall_bat, icon_path=exe_path, work_dir=install_dir)

    report(90, "Mendaftarkan aplikasi & auto-start Windows...")
    _register_windows_metadata(install_dir, exe_path, f'cmd /c "{uninstall_bat}"', _read_version())

    if launch_after:
        report(96, "Menjalankan Phy Download Manager...")
        clean_env = os.environ.copy()
        clean_env.pop("_MEIPASS", None)
        clean_env.pop("_MEIPASS2", None)
        subprocess.Popen(
            [str(exe_path)],
            cwd=str(install_dir),
            env=clean_env,
            close_fds=True,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS,
        )

    report(100, "Instalasi selesai!")


def perform_uninstall(install_dir: Path = DEFAULT_INSTALL_DIR):
    _stop_running_app()
    _unregister_windows_metadata()
    for lnk in (
        _get_desktop_dir() / f"{APP_NAME}.lnk",
        _get_start_menu_dir() / f"{APP_NAME}.lnk",
        _get_start_menu_dir() / f"Uninstall {APP_NAME}.lnk",
    ):
        try:
            lnk.unlink(missing_ok=True)
        except Exception:
            pass
    try:
        start_dir = _get_start_menu_dir()
        if start_dir.exists() and not any(start_dir.iterdir()):
            start_dir.rmdir()
    except Exception:
        pass
    if install_dir.exists():
        shutil.rmtree(install_dir, ignore_errors=True)


def run_gui_installer():
    import tkinter as tk
    from tkinter import messagebox, ttk

    root = tk.Tk()
    root.title(f"Auto Installer - {APP_NAME}")
    root.geometry("460x210")
    root.resizable(False, False)
    root.configure(bg="#0f172a")

    # Center window
    root.update_idletasks()
    x = (root.winfo_screenwidth() - 460) // 2
    y = (root.winfo_screenheight() - 210) // 2
    root.geometry(f"460x210+{x}+{y}")

    style = ttk.Style(root)
    style.theme_use("clam")
    style.configure(
        "Phy.Horizontal.TProgressbar",
        troughcolor="#1e293b",
        background="#3b82f6",
        bordercolor="#1e293b",
        lightcolor="#60a5fa",
        darkcolor="#2563eb",
    )

    tk.Label(
        root,
        text=f"{APP_NAME} v{_read_version()}",
        font=("Segoe UI", 14, "bold"),
        fg="#f8fafc",
        bg="#0f172a",
    ).pack(anchor="w", padx=24, pady=(22, 4))

    tk.Label(
        root,
        text=f"Folder tujuan: {DEFAULT_INSTALL_DIR}",
        font=("Segoe UI", 9),
        fg="#94a3b8",
        bg="#0f172a",
    ).pack(anchor="w", padx=24, pady=(0, 18))

    status_var = tk.StringVar(value="Memulai instalasi otomatis...")
    tk.Label(
        root,
        textvariable=status_var,
        font=("Segoe UI", 10),
        fg="#e2e8f0",
        bg="#0f172a",
    ).pack(anchor="w", padx=24, pady=(0, 8))

    pbar = ttk.Progressbar(
        root,
        style="Phy.Horizontal.TProgressbar",
        orient="horizontal",
        length=412,
        mode="determinate",
        maximum=100,
    )
    pbar.pack(padx=24, pady=(0, 18))

    def on_progress(pct: int, msg: str):
        root.after(0, lambda: (pbar.configure(value=pct), status_var.set(msg)))

    def worker():
        try:
            perform_install(DEFAULT_INSTALL_DIR, progress_cb=on_progress, launch_after=True)
            root.after(1200, root.destroy)
        except Exception as exc:
            root.after(0, lambda: (messagebox.showerror("Gagal Menginstall", str(exc)), root.destroy()))

    threading.Thread(target=worker, daemon=True).start()
    root.mainloop()


if __name__ == "__main__":
    args = [a.lower() for a in sys.argv[1:]]
    if "--uninstall" in args or "/uninstall" in args:
        perform_uninstall()
        sys.exit(0)
    if "--silent" in args or "/s" in args:
        perform_install(DEFAULT_INSTALL_DIR, launch_after=True)
        sys.exit(0)
    run_gui_installer()
