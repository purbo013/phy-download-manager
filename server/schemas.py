from typing import List, Optional
from pydantic import BaseModel


class AddDownloadReq(BaseModel):
    url: str
    filename: Optional[str] = None
    save_dir: Optional[str] = None
    segments: Optional[int] = 8
    cookies: Optional[str] = ""
    user_agent: Optional[str] = ""
    referrer: Optional[str] = ""
    proxy: Optional[str] = ""
    auto_start: Optional[bool] = True


class BrowserAddReq(BaseModel):
    url: str
    filename: Optional[str] = None
    cookies: Optional[str] = ""
    userAgent: Optional[str] = ""
    pageUrl: Optional[str] = ""
    referrer: Optional[str] = ""
    proxy: Optional[str] = ""


class MediaProbeReq(BaseModel):
    url: str
    cookies_txt: Optional[str] = ""
    user_agent: Optional[str] = ""
    referer: Optional[str] = ""
    proxy: Optional[str] = ""


class MediaDownloadReq(BaseModel):
    url: str
    format_id: str
    title: str
    save_dir: Optional[str] = None
    cookies_txt: Optional[str] = ""
    user_agent: Optional[str] = ""
    referer: Optional[str] = ""
    proxy: Optional[str] = ""


class BatchDownloadReq(BaseModel):
    urls: List[str]
    segments: Optional[int] = 8
    auto_start: Optional[bool] = True


class BridgeInitReq(BaseModel):
    url: str
    filename: Optional[str] = "video.mp4"
    total_bytes: Optional[int] = 0
    is_hls: Optional[bool] = False


class SiteGrabReq(BaseModel):
    url: str


class AutoStartReq(BaseModel):
    enabled: bool


class BrowserInjectReq(BaseModel):
    browser_id: str
    mode: Optional[str] = "launch_with_ext"


class MoveRenameReq(BaseModel):
    new_filename: Optional[str] = None
    new_dir: Optional[str] = None


class RefreshUrlReq(BaseModel):
    new_url: str


class QueueToggleReq(BaseModel):
    in_queue: bool


class ClientLogReq(BaseModel):
    source: Optional[str] = "UI"
    message: str
