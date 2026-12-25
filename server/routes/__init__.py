from .downloads import router as downloads_router
from .media import router as media_router
from .bridge import router as bridge_router
from .settings import router as settings_router
from .popup import router as popup_router

__all__ = [
    "downloads_router",
    "media_router",
    "bridge_router",
    "settings_router",
    "popup_router",
]
