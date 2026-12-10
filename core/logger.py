import os
import logging
from logging.handlers import RotatingFileHandler
import sys
import threading
import traceback
from pathlib import Path
from typing import Optional, List

BASE_DIR = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
if getattr(sys, "frozen", False) and not (BASE_DIR / "portable.flag").exists():
    if os.name == "nt":
        _local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        LOG_DIR = Path(_local_app) / "PhyDownloadManager" / "data" / "logs"
    else:
        LOG_DIR = Path.home() / ".local" / "share" / "PhyDownloadManager" / "data" / "logs"
else:
    LOG_DIR = BASE_DIR / "data" / "logs"
LOG_DIR.mkdir(parents=True, exist_ok=True)
LOG_FILE = LOG_DIR / "phy_error.log"

_logger = logging.getLogger("PhyDownloader")
_logger.setLevel(logging.INFO)

if not _logger.handlers:
    _handler = RotatingFileHandler(
        str(LOG_FILE),
        maxBytes=2 * 1024 * 1024,
        backupCount=3,
        encoding="utf-8"
    )
    _formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", datefmt="%Y-%m-%d %H:%M:%S")
    _handler.setFormatter(_formatter)
    _logger.addHandler(_handler)


def log_error(source: str, message: str, exc: Optional[BaseException] = None):
    text = f"[{source}] {message}"
    if exc is not None:
        tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)).strip()
        _logger.error("%s\n%s", text, tb)
    else:
        _logger.error("%s", text)


def log_info(source: str, message: str):
    _logger.info("[%s] %s", source, message)


def read_recent_logs(limit: int = 250) -> List[str]:
    if not LOG_FILE.exists():
        return []
    try:
        lines = LOG_FILE.read_text(encoding="utf-8", errors="ignore").splitlines()
        return lines[-limit:]
    except Exception:
        return []


def clear_logs():
    try:
        if LOG_FILE.exists():
            LOG_FILE.write_text("", encoding="utf-8")
    except Exception:
        pass


def install_global_exception_hooks():
    def _sys_hook(exc_type, exc_value, exc_tb):
        if issubclass(exc_type, KeyboardInterrupt):
            sys.__excepthook__(exc_type, exc_value, exc_tb)
            return
        tb = "".join(traceback.format_exception(exc_type, exc_value, exc_tb)).strip()
        _logger.error("[UncaughtException]\n%s", tb)

    def _thread_hook(args):
        if issubclass(args.exc_type, SystemExit):
            return
        tb = "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback)).strip()
        _logger.error("[ThreadException:%s]\n%s", getattr(args.thread, "name", "unknown"), tb)

    sys.excepthook = _sys_hook
    if hasattr(threading, "excepthook"):
        threading.excepthook = _thread_hook
