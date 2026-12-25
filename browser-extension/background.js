const PHY_API = "http://127.0.0.1:9614";

// Per-tab sniffed media URLs (m3u8, mpd, mp4, webm, mkv, audio) + request headers (Referer)
const tabSniffedMedia = new Map(); // tabId -> Array<MediaItem>
const requestRefererMap = new Map(); // requestId -> referer

const VIDEO_EXTS = [".m3u8", ".mpd", ".mp4", ".webm", ".m4v", ".flv", ".mov", ".mkv", ".avi"];
const AUDIO_EXTS = [".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".wav"];
const SKIP_EXTS = [".ts", ".m4s", ".cmfv", ".cmfa", ".key", ".vtt", ".srt", ".ass", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".css", ".js", ".woff", ".woff2"];

function getFilenameFromDisposition(disp = "") {
  if (!disp) return "";
  const m = disp.match(/filename\*?=(?:UTF-8'')?["']?([^";\r\n]+)["']?/i);
  return m ? decodeURIComponent(m[1].trim().replace(/['"]/g, "")) : "";
}

function isSniffableMediaUrl(url, contentType = "", contentDisposition = "", hasContentRange = false) {
  if (!url || !url.startsWith("http")) return false;
  const lower = url.toLowerCase().split("?")[0];
  const fullLower = url.toLowerCase();
  const ct = (contentType || "").toLowerCase();
  const dispName = getFilenameFromDisposition(contentDisposition).toLowerCase();

  // Skip segments, init chunks, keys, subtitles, images, and static web assets
  if (SKIP_EXTS.some(ext => lower.endsWith(ext))) return false;
  const filenamePart = lower.split("/").pop() || "";
  if (
    filenamePart.startsWith("init-") ||
    filenamePart === "init.mp4" ||
    filenamePart.startsWith("seg-") ||
    filenamePart.startsWith("segment-") ||
    filenamePart.startsWith("chunk-") ||
    filenamePart.startsWith("frag-")
  ) {
    return false;
  }
  if (fullLower.includes("bytestart=") || fullLower.includes("byteend=") || fullLower.includes("range=")) return false;
  if (ct.startsWith("image/") || ct.startsWith("text/") || ct.includes("javascript") || ct.includes("json") || ct.includes("font")) {
    return false;
  }

  // 1. Direct extension match on URL or Content-Disposition filename
  if (VIDEO_EXTS.some(ext => lower.endsWith(ext) || dispName.endsWith(ext))) return true;
  if (AUDIO_EXTS.some(ext => lower.endsWith(ext) || dispName.endsWith(ext))) return true;

  // 2. Content-Type match (HLS, DASH, video/*, audio/*)
  if (
    ct.includes("application/vnd.apple.mpegurl") ||
    ct.includes("application/x-mpegurl") ||
    ct.includes("audio/mpegurl") ||
    ct.includes("application/dash+xml") ||
    ct.startsWith("video/") ||
    ct.startsWith("audio/")
  ) {
    return true;
  }

  // 3. Query hints used by CDNs (mime=video/mp4, type=video, etc.)
  if (fullLower.includes("mime=video") || fullLower.includes("mime%3dvideo")) {
    return true;
  }

  // 4. Streaming CDNs serving MP4/MKV as application/octet-stream with Content-Range
  if (ct.includes("octet-stream") && hasContentRange) {
    return true;
  }

  return false;
}

function detectKind(url, contentType = "", contentDisposition = "") {
  const lower = url.toLowerCase().split("?")[0];
  const ct = (contentType || "").toLowerCase();
  const disp = getFilenameFromDisposition(contentDisposition).toLowerCase();

  if (lower.endsWith(".m3u8") || ct.includes("mpegurl")) return "HLS (.m3u8)";
  if (lower.endsWith(".mpd") || ct.includes("dash+xml")) return "DASH (.mpd)";
  if (AUDIO_EXTS.some(ext => lower.endsWith(ext) || disp.endsWith(ext)) || ct.startsWith("audio/")) return "Audio";
  if (lower.endsWith(".webm") || disp.endsWith(".webm") || ct.includes("webm")) return "WebM";
  if (lower.endsWith(".mkv") || disp.endsWith(".mkv")) return "MKV";
  return "MP4";
}

function updateTabBadge(tabId) {
  if (tabId < 0) return;
  const list = tabSniffedMedia.get(tabId) || [];
  const count = list.length;
  chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" }).catch(() => {});
  if (count > 0) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#0284c7" }).catch(() => {});
  }
}

async function parseM3U8Variants(masterUrl, tabId, baseTitle, referer) {
  try {
    const res = await fetch(masterUrl, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();
    if (!text.includes("#EXT-X-STREAM-INF")) return;

    const lines = text.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("#EXT-X-STREAM-INF:")) {
        const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        let nextLine = "";
        for (let j = i + 1; j < lines.length; j++) {
          const cand = lines[j].trim();
          if (cand && !cand.startsWith("#")) {
            nextLine = cand;
            break;
          }
        }
        if (nextLine) {
          const variantUrl = new URL(nextLine, masterUrl).href;
          variants.push({
            url: variantUrl,
            kind: "HLS (.m3u8)",
            title: baseTitle,
            resolution: resMatch ? resMatch[1] : "",
            bitrateKbps: bwMatch ? Math.round(parseInt(bwMatch[1], 10) / 1000) : 0,
            sizeBytes: 0,
            referer: referer || "",
            ts: Date.now()
          });
        }
      }
    }

    if (variants.length > 0) {
      let list = tabSniffedMedia.get(tabId) || [];
      variants.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));
      for (const v of variants) {
        const idx = list.findIndex(item => item.url === v.url);
        if (idx !== -1) list.splice(idx, 1);
      }
      list = [...variants, ...list.filter(item => item.url !== masterUrl)];
      if (list.length > 30) list.length = 30;
      tabSniffedMedia.set(tabId, list);
      updateTabBadge(tabId);
    }
  } catch (e) {}
}

async function parseMPDVariants(mpdUrl, tabId, baseTitle, referer) {
  try {
    const res = await fetch(mpdUrl, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();
    if (!text.includes("<Representation")) return;

    const reps = [...text.matchAll(/<Representation\b([^>]+)>/gi)];
    const seenRes = new Set();
    const variants = [];
    for (const m of reps) {
      const attrs = m[1];
      const wMatch = attrs.match(/\bwidth=["'](\d+)["']/i);
      const hMatch = attrs.match(/\bheight=["'](\d+)["']/i);
      const bwMatch = attrs.match(/\bbandwidth=["'](\d+)["']/i);
      if (wMatch && hMatch) {
        const resolution = `${wMatch[1]}x${hMatch[1]}`;
        if (seenRes.has(resolution)) continue;
        seenRes.add(resolution);
        variants.push({
          url: mpdUrl,
          kind: "DASH (.mpd)",
          title: baseTitle,
          resolution,
          bitrateKbps: bwMatch ? Math.round(parseInt(bwMatch[1], 10) / 1000) : 0,
          sizeBytes: 0,
          referer: referer || "",
          ts: Date.now()
        });
      }
    }

    if (variants.length > 0) {
      let list = tabSniffedMedia.get(tabId) || [];
      variants.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));
      list = [...variants, ...list.filter(item => item.url !== mpdUrl)];
      if (list.length > 30) list.length = 30;
      tabSniffedMedia.set(tabId, list);
      updateTabBadge(tabId);
    }
  } catch (e) {}
}

function recordSniffedMedia(tabId, url, contentType = "", sizeBytes = 0, referer = "", contentDisposition = "", customTitle = "") {
  if (tabId < 0 || !url) return;

  const kind = detectKind(url, contentType, contentDisposition);
  const isPlaylist = kind === "HLS (.m3u8)" || kind === "DASH (.mpd)";

  // Skip tiny non-playlist files (< 80 KB) like ad pixels or tiny thumbnails
  if (!isPlaylist && sizeBytes > 0 && sizeBytes < 80 * 1024) {
    return;
  }

  let list = tabSniffedMedia.get(tabId);
  if (!list) {
    list = [];
    tabSniffedMedia.set(tabId, list);
  }

  const existingIdx = list.findIndex(item => item.url === url);
  const existing = existingIdx !== -1 ? list[existingIdx] : null;
  if (existingIdx !== -1) list.splice(existingIdx, 1);

  const dispTitle = getFilenameFromDisposition(contentDisposition);
  const entry = {
    url,
    kind,
    title: customTitle || dispTitle || (existing && existing.title) || "",
    resolution: (existing && existing.resolution) || "",
    bitrateKbps: (existing && existing.bitrateKbps) || 0,
    sizeBytes: sizeBytes || (existing && existing.sizeBytes) || 0,
    referer: referer || (existing && existing.referer) || "",
    ts: Date.now()
  };

  list.unshift(entry);
  if (list.length > 30) list.length = 30;

  chrome.tabs.get(tabId).then((tab) => {
    if (tab && tab.title && !entry.title) {
      entry.title = tab.title;
    }
    if (kind === "HLS (.m3u8)" && !entry.resolution) {
      parseM3U8Variants(url, tabId, entry.title || (tab && tab.title) || "Video", entry.referer);
    } else if (kind === "DASH (.mpd)" && !entry.resolution) {
      parseMPDVariants(url, tabId, entry.title || (tab && tab.title) || "Video", entry.referer);
    }
  }).catch(() => {});

  updateTabBadge(tabId);
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !details.requestHeaders) return;
    const refHdr = details.requestHeaders.find(h => h.name && h.name.toLowerCase() === "referer");
    if (refHdr && refHdr.value) {
      requestRefererMap.set(details.requestId, refHdr.value);
      if (requestRefererMap.size > 500) {
        const firstKey = requestRefererMap.keys().next().value;
        requestRefererMap.delete(firstKey);
      }
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    let ct = "";
    let disp = "";
    let sizeBytes = 0;
    let hasContentRange = false;
    if (details.responseHeaders) {
      for (const hdr of details.responseHeaders) {
        const name = (hdr.name || "").toLowerCase();
        if (name === "content-type" && hdr.value) ct = hdr.value;
        if (name === "content-disposition" && hdr.value) disp = hdr.value;
        if (name === "content-length" && hdr.value) {
          const parsed = parseInt(hdr.value, 10);
          if (!isNaN(parsed)) sizeBytes = Math.max(sizeBytes, parsed);
        }
        if (name === "content-range" && hdr.value && hdr.value.includes("/")) {
          hasContentRange = true;
          const totalPart = hdr.value.split("/").pop().trim();
          const parsed = parseInt(totalPart, 10);
          if (!isNaN(parsed)) sizeBytes = Math.max(sizeBytes, parsed);
        }
      }
    }
    const referer = requestRefererMap.get(details.requestId) || details.initiator || "";
    requestRefererMap.delete(details.requestId);

    if (isSniffableMediaUrl(details.url, ct, disp, hasContentRange)) {
      recordSniffedMedia(details.tabId, details.url, ct, sizeBytes, referer, disp);
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSniffedMedia.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && changeInfo.status === "loading") {
    tabSniffedMedia.delete(tabId);
    updateTabBadge(tabId);
  }
});

// Context Menu ("Download with Phy Downloader")
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "phydl-download-link",
      title: "Download with Phy Download Manager",
      contexts: ["link", "video", "audio"]
    });
    chrome.contextMenus.create({
      id: "phydl-grab-page",
      title: "Grab Video / Media di Halaman Ini (Phy Download Manager)",
      contexts: ["page"]
    });
  });
}

chrome.runtime.onInstalled.addListener(setupContextMenus);
chrome.runtime.onStartup.addListener(setupContextMenus);

function notifyTabDownloadProgress(tabId, downloadId, title, quality, waitConfirm = false, sourceUrl = "") {
  if (!downloadId) return;
  const payload = {
    type: "SHOW_DOWNLOAD_PROGRESS",
    download_id: downloadId,
    title: title || "File Download",
    quality: quality || "Direct",
    wait_confirm: Boolean(waitConfirm),
    source_url: sourceUrl || ""
  };
  if (typeof tabId === "number" && tabId >= 0) {
    chrome.tabs.sendMessage(tabId, payload).catch(() => {});
    return;
  }
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    if (tabs && tabs[0] && tabs[0].id >= 0) {
      chrome.tabs.sendMessage(tabs[0].id, payload).catch(() => {});
    }
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "phydl-download-link") {
    const targetUrl = info.linkUrl || info.srcUrl;
    if (!targetUrl || !targetUrl.startsWith("http")) return;
    let cookieString = "";
    try {
      const cookies = await chrome.cookies.getAll({ url: targetUrl });
      cookieString = cookies.map(c => `${c.name}=${c.value}`).join("; ");
    } catch (e) {}
    fetch(`${PHY_API}/add-download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: targetUrl,
        cookies: cookieString,
        userAgent: navigator.userAgent,
        referrer: info.pageUrl || ""
      })
    })
      .then(r => r.json().catch(() => ({})))
      .then(data => {
        if (data && data.download_id && data.native_popup === false) {
          notifyTabDownloadProgress(
            tab && tab.id,
            data.download_id,
            data.filename || targetUrl.split("/").pop(),
            "Direct",
            data.auto_started === false,
            targetUrl
          );
        }
      })
      .catch(() => {});
  } else if (info.menuItemId === "phydl-grab-page") {
    const pageUrl = info.pageUrl || (tab && tab.url);
    if (!pageUrl || !pageUrl.startsWith("http")) return;
    const cookiesTxt = await getNetscapeCookies(pageUrl);
    fetch(`${PHY_API}/api/media/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: pageUrl,
        format_id: "bestvideo+bestaudio/b/best",
        title: (tab && tab.title) || "Web Video",
        cookies_txt: cookiesTxt,
        user_agent: navigator.userAgent,
        referer: pageUrl
      })
    })
      .then(r => r.json().catch(() => ({})))
      .then(data => {
        if (data && data.download_id && data.native_popup === false) {
          notifyTabDownloadProgress(tab && tab.id, data.download_id, (tab && tab.title) || "Web Video", "Best Quality");
        }
      })
      .catch(() => {});
  }
});

const MONITORED_EXTENSIONS = [
  "zip", "rar", "7z", "iso", "tar", "gz", "xz", "bz2", "zst",
  "exe", "msi", "apk", "dmg", "deb", "rpm", "appimage", "bat",
  "mp4", "mkv", "avi", "mov", "webm", "flv", "m4v", "ts",
  "mp3", "m4a", "aac", "flac", "wav", "ogg", "opus",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "epub", "csv",
  "bin", "img", "torrent", "webp", "png", "jpg", "jpeg"
];

function shouldIntercept(filename) {
  if (!filename) return false;
  const parts = filename.split(".");
  if (parts.length < 2) return false;
  const ext = parts.pop().toLowerCase();
  return MONITORED_EXTENSIONS.includes(ext);
}

// Force all HTTP/HTTPS browser downloads into Phy Download Manager
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  const url = downloadItem.finalUrl || downloadItem.url;
  if (
    !url ||
    !/^https?:\/\//i.test(url) ||
    url.startsWith("http://127.0.0.1:9614") ||
    url.startsWith("http://localhost:9614")
  ) {
    suggest();
    return;
  }

  const filename = downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : "";

  (async () => {
    try {
      const settings = await chrome.storage.local.get({ enabled: true, forceAll: true });
      if (!settings.enabled) {
        suggest();
        return;
      }

      if (!settings.forceAll && !shouldIntercept(filename) && !shouldIntercept(url.split("?")[0])) {
        suggest();
        return;
      }

      const health = await fetch(`${PHY_API}/api/version`, { method: "GET" });
      if (!health.ok) {
        suggest();
        return;
      }

      chrome.downloads.cancel(downloadItem.id, () => {
        chrome.downloads.erase({ id: downloadItem.id });
      });
      try { suggest(); } catch (e) {}

      let cookieString = "";
      try {
        const cookies = await chrome.cookies.getAll({ url: url });
        cookieString = cookies.map(c => `${c.name}=${c.value}`).join("; ");
      } catch (e) {}

      const addRes = await fetch(`${PHY_API}/add-download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: url,
          filename: filename || null,
          cookies: cookieString,
          userAgent: navigator.userAgent,
          referrer: downloadItem.referrer || ""
        })
      });
      const addData = await addRes.json().catch(() => ({}));
      if (addRes.ok && addData && addData.download_id && addData.native_popup === false) {
        notifyTabDownloadProgress(
          downloadItem.tabId,
          addData.download_id,
          filename || addData.filename || "File Download",
          "Direct",
          addData.auto_started === false,
          url
        );
      }
    } catch (err) {
      suggest();
    }
  })();

  return true;
});

async function getNetscapeCookies(url) {
  try {
    const u = new URL(url);
    const parts = u.hostname.split(".");
    const baseDomain = parts.length >= 2 ? parts.slice(-2).join(".") : u.hostname;
    const [byUrl, byDomain] = await Promise.all([
      chrome.cookies.getAll({ url }).catch(() => []),
      chrome.cookies.getAll({ domain: baseDomain }).catch(() => [])
    ]);
    const merged = new Map();
    for (const c of [...byUrl, ...byDomain]) {
      merged.set(`${c.domain}|${c.path}|${c.name}`, c);
    }
    if (merged.size === 0) return "";
    const defaultExpiry = Math.floor(Date.now() / 1000) + 86400 * 30;
    const lines = ["# Netscape HTTP Cookie File"];
    for (const c of merged.values()) {
      const domain = c.domain.startsWith(".") ? c.domain : (c.hostOnly ? c.domain : "." + c.domain);
      const includeSub = domain.startsWith(".") ? "TRUE" : "FALSE";
      const path = c.path || "/";
      const secure = c.secure ? "TRUE" : "FALSE";
      const expiry = c.expirationDate ? Math.floor(c.expirationDate) : defaultExpiry;
      lines.push(`${domain}\t${includeSub}\t${path}\t${secure}\t${expiry}\t${c.name}\t${c.value}`);
    }
    return lines.join("\n") + "\n";
  } catch (e) {
    return "";
  }
}

const activeBridgeUrls = new Set();

async function handleBridgeDownload(url, filename, referrer, isHlsHint, sendResponse) {
  if (!url) {
    return sendResponse({ success: false, error: "URL kosong" });
  }
  if (activeBridgeUrls.has(url)) {
    return sendResponse({ success: false, error: "Unduhan untuk video ini sudah berjalan." });
  }
  activeBridgeUrls.add(url);
  let downloadId = null;
  try {
    const isHlsUrl = String(url || "").toLowerCase().split("?")[0].endsWith(".m3u8") || Boolean(isHlsHint);
    const fetchOpts = { credentials: "include" };
    if (referrer) {
      fetchOpts.referrer = referrer;
    }
    const resp = await fetch(url, fetchOpts);
    if (!resp.ok) {
      return sendResponse({ success: false, error: `Browser fetch HTTP ${resp.status}` });
    }

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const isHls = isHlsUrl || ct.includes("mpegurl");

    if (isHls) {
      let playlistText = await resp.text();
      let playlistUrl = resp.url || url;

      if (playlistText.includes("#EXT-X-STREAM-INF")) {
        const lines = playlistText.split(/\r?\n/);
        let bestBw = -1;
        let bestUrl = "";
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i].trim();
          if (ln.startsWith("#EXT-X-STREAM-INF:")) {
            const bw = parseInt((ln.match(/BANDWIDTH=(\d+)/i) || [])[1] || "0", 10);
            for (let j = i + 1; j < lines.length; j++) {
              const cand = lines[j].trim();
              if (cand && !cand.startsWith("#")) {
                if (bw >= bestBw) {
                  bestBw = bw;
                  bestUrl = new URL(cand, playlistUrl).href;
                }
                break;
              }
            }
          }
        }
        if (bestUrl) {
          const varResp = await fetch(bestUrl, { credentials: "include" });
          if (varResp.ok) {
            playlistText = await varResp.text();
            playlistUrl = bestUrl;
          }
        }
      }

      const segUrls = [];
      for (const rawLine of playlistText.split(/\r?\n/)) {
        const ln = rawLine.trim();
        if (!ln) continue;
        if (ln.startsWith("#EXT-X-MAP:")) {
          const m = ln.match(/URI="([^"]+)"/i);
          if (m) segUrls.push(new URL(m[1], playlistUrl).href);
        } else if (!ln.startsWith("#")) {
          segUrls.push(new URL(ln, playlistUrl).href);
        }
      }

      if (segUrls.length === 0) {
        return sendResponse({ success: false, error: "Playlist HLS kosong atau terenkripsi." });
      }

      const initRes = await fetch(`${PHY_API}/api/bridge/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: url,
          filename: filename || "video.mp4",
          total_bytes: 0,
          is_hls: true
        })
      });
      const initData = await initRes.json();
      if (!initRes.ok || !initData.download_id) {
        return sendResponse({ success: false, error: initData.detail || "Gagal inisialisasi HLS bridge" });
      }
      downloadId = initData.download_id;
      sendResponse({ success: true, data: { download_id: downloadId, native_popup: Boolean(initData.native_popup) } });

      for (let sIdx = 0; sIdx < segUrls.length; sIdx++) {
        const segResp = await fetch(segUrls[sIdx], { credentials: "include" });
        if (!segResp.ok) throw new Error(`Segmen HLS HTTP ${segResp.status}`);
        const buf = new Uint8Array(await segResp.arrayBuffer());
        const segPct = Math.min(99, Math.round(((sIdx + 1) / segUrls.length) * 100));
        await fetch(`${PHY_API}/api/bridge/chunk/${downloadId}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Bridge-Progress": String(segPct)
          },
          body: buf
        });
      }
      await fetch(`${PHY_API}/api/bridge/complete/${downloadId}`, { method: "POST" });
      return;
    }

    const totalBytes = parseInt(resp.headers.get("content-length") || "0", 10) || 0;
    const initRes = await fetch(`${PHY_API}/api/bridge/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: url,
        filename: filename || "video.mp4",
        total_bytes: totalBytes,
        is_hls: false
      })
    });
    const initData = await initRes.json();
    if (!initRes.ok || !initData.download_id) {
      return sendResponse({ success: false, error: initData.detail || "Gagal inisialisasi bridge" });
    }
    downloadId = initData.download_id;
    sendResponse({ success: true, data: { download_id: downloadId, native_popup: Boolean(initData.native_popup) } });

    const reader = resp.body.getReader();
    const CHUNK_TARGET = 1024 * 1024;
    let buffers = [];
    let bufferedLen = 0;

    const flushBuffer = async () => {
      if (bufferedLen === 0) return;
      const merged = new Uint8Array(bufferedLen);
      let offset = 0;
      for (const b of buffers) {
        merged.set(b, offset);
        offset += b.length;
      }
      buffers = [];
      bufferedLen = 0;
      await fetch(`${PHY_API}/api/bridge/chunk/${downloadId}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: merged
      });
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        buffers.push(value);
        bufferedLen += value.length;
        if (bufferedLen >= CHUNK_TARGET) {
          await flushBuffer();
        }
      }
    }
    await flushBuffer();
    await fetch(`${PHY_API}/api/bridge/complete/${downloadId}`, { method: "POST" });
  } catch (err) {
    if (downloadId) {
      fetch(`${PHY_API}/api/bridge/fail/${downloadId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: err.message || "Browser-Bridge gagal" })
      }).catch(() => {});
    } else {
      sendResponse({ success: false, offline: true, error: err.message });
    }
  } finally {
    activeBridgeUrls.delete(url);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "REGISTER_DOM_MEDIA") {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId >= 0 && Array.isArray(message.items)) {
      for (const item of message.items) {
        if (item && item.url && item.url.startsWith("http")) {
          recordSniffedMedia(tabId, item.url, "", 0, item.referer || "", "", item.title || "");
        }
      }
    }
    sendResponse({ success: true });
    return false;
  }

  if (message.type === "PROBE_MEDIA") {
    getNetscapeCookies(message.url).then(cookiesTxt =>
      fetch(`${PHY_API}/api/media/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: message.url,
          cookies_txt: cookiesTxt,
          user_agent: navigator.userAgent,
          referer: message.referer || ""
        })
      })
    )
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return sendResponse({ success: false, error: data.detail || `HTTP ${res.status}` });
        }
        sendResponse({ success: true, data });
      })
      .catch(err => sendResponse({ success: false, offline: true, error: err.message }));
    return true;
  }

  if (message.type === "GRAB_MEDIA") {
    if (/(xvideos-cdn\.com|phncdn\.com|ypncdn\.com|r66nv9ed\.com|playcdn\.de|plontrix\.xyz)/i.test(message.url || "")) {
      const safeName = (message.title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4";
      handleBridgeDownload(message.url, safeName, message.referer || "", /\.m3u8(\?|$)/i.test(message.url || ""), sendResponse);
      return true;
    }
    getNetscapeCookies(message.url).then(cookiesTxt =>
      fetch(`${PHY_API}/api/media/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: message.url,
          format_id: message.format_id || "bestvideo+bestaudio/b/best",
          title: message.title || "Web Video",
          cookies_txt: cookiesTxt,
          user_agent: navigator.userAgent,
          referer: message.referer || ""
        })
      })
    )
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return sendResponse({ success: false, error: data.detail || `HTTP ${res.status}` });
        }
        sendResponse({ success: true, data });
      })
      .catch(err => sendResponse({ success: false, offline: true, error: err.message }));
    return true;
  }

  if (message.type === "DIRECT_VIDEO_DOWNLOAD") {
    if (/(xvideos-cdn\.com|phncdn\.com|ypncdn\.com|r66nv9ed\.com|playcdn\.de|plontrix\.xyz)/i.test(message.url || "")) {
      handleBridgeDownload(message.url, message.filename || "video.mp4", message.referrer || "", /\.m3u8(\?|$)/i.test(message.url || ""), sendResponse);
      return true;
    }
    chrome.cookies.getAll({ url: message.url }).then(cookies => {
      const cookieStr = (cookies || []).map(c => `${c.name}=${c.value}`).join("; ");
      return fetch(`${PHY_API}/api/downloads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: message.url,
          filename: message.filename || null,
          cookies: cookieStr,
          user_agent: navigator.userAgent,
          referrer: message.referrer || "",
          auto_start: true
        })
      });
    })
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return sendResponse({ success: false, error: data.detail || `HTTP ${res.status}` });
        }
        sendResponse({ success: true, data });
      })
      .catch(err => sendResponse({ success: false, offline: true, error: err.message }));
    return true;
  }

  if (message.type === "BRIDGE_DOWNLOAD") {
    handleBridgeDownload(message.url, message.filename, message.referrer, message.is_hls, sendResponse);
    return true;
  }

  if (message.type === "GET_SNIFFED_MEDIA") {
    const tabId = message.tabId !== undefined ? message.tabId : (sender && sender.tab ? sender.tab.id : -1);
    sendResponse({ success: true, items: tabSniffedMedia.get(tabId) || [] });
    return false;
  }

  if (message.type === "CLEAR_SNIFFED_MEDIA") {
    const tabId = message.tabId !== undefined ? message.tabId : (sender && sender.tab ? sender.tab.id : -1);
    tabSniffedMedia.delete(tabId);
    updateTabBadge(tabId);
    sendResponse({ success: true });
    return false;
  }

  if (message.type === "GET_DOWNLOAD_STATUS") {
    fetch(`${PHY_API}/api/downloads`)
      .then(res => res.json())
      .then(items => {
        const item = items.find(d => d.id === message.download_id);
        sendResponse({ success: true, item: item || null });
      })
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "OPEN_FILE") {
    fetch(`${PHY_API}/api/downloads/${encodeURIComponent(message.download_id)}/play`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "OPEN_FOLDER") {
    fetch(`${PHY_API}/api/downloads/${message.download_id}/open-folder`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "PAUSE_DOWNLOAD") {
    fetch(`${PHY_API}/api/downloads/${message.download_id}/pause`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "RESUME_DOWNLOAD") {
    (async () => {
      try {
        if (message.filename && String(message.filename).trim()) {
          await fetch(`${PHY_API}/api/downloads/${message.download_id}/move-rename`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ new_filename: String(message.filename).trim() })
          }).catch(() => {});
        }
        const res = await fetch(`${PHY_API}/api/downloads/${message.download_id}/resume`, { method: "POST" });
        const data = await res.json();
        sendResponse({ success: true, data });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === "STOP_DOWNLOAD") {
    fetch(`${PHY_API}/api/downloads/${message.download_id}/delete?delete_file=true`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
