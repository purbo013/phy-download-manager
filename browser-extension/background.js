const APEX_API = "http://127.0.0.1:9614";

// Per-tab sniffed media URLs (m3u8, mpd, mp4, webm) + request headers (Referer)
const tabSniffedMedia = new Map(); // tabId -> Array<MediaItem>
const requestRefererMap = new Map(); // requestId -> referer

function isSniffableMediaUrl(url, contentType = "") {
  if (!url || !url.startsWith("http")) return false;
  const lower = url.toLowerCase().split("?")[0];
  const ct = (contentType || "").toLowerCase();

  // Skip segments, keys, images, and static assets
  if (lower.endsWith(".ts") || lower.endsWith(".m4s") || lower.endsWith(".key") || lower.endsWith(".vtt") || lower.endsWith(".srt")) {
    return false;
  }
  if (url.includes("bytestart=") || url.includes("byteend=")) return false;
  if (ct.startsWith("image/") || ct.startsWith("text/html") || ct.includes("javascript") || ct.includes("json")) {
    return false;
  }

  if (lower.endsWith(".m3u8") || lower.endsWith(".mpd") || lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".m4v") || lower.endsWith(".flv")) {
    return true;
  }
  if (
    ct.includes("application/vnd.apple.mpegurl") ||
    ct.includes("application/x-mpegurl") ||
    ct.includes("audio/mpegurl") ||
    ct.includes("application/dash+xml") ||
    ct.startsWith("video/")
  ) {
    return true;
  }
  return false;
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
        // Find next non-empty, non-comment line as variant URL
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
      // Sort variants highest resolution/bitrate first
      variants.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));
      for (const v of variants) {
        const idx = list.findIndex(item => item.url === v.url);
        if (idx !== -1) list.splice(idx, 1);
      }
      // Insert parsed variants right after or replacing master if needed
      list = [...variants, ...list.filter(item => item.url !== masterUrl)];
      if (list.length > 25) list.length = 25;
      tabSniffedMedia.set(tabId, list);
      updateTabBadge(tabId);
    }
  } catch (e) {
    // Ignore CORS/fetch failures; masterUrl remains in the list
  }
}

function recordSniffedMedia(tabId, url, contentType = "", sizeBytes = 0, referer = "") {
  if (tabId < 0) return;

  const lower = url.toLowerCase().split("?")[0];
  const isPlaylist = lower.endsWith(".m3u8") || lower.endsWith(".mpd") || contentType.includes("mpegurl") || contentType.includes("dash+xml");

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

  const kind = lower.endsWith(".m3u8") || contentType.includes("mpegurl")
    ? "HLS (.m3u8)"
    : lower.endsWith(".mpd") || contentType.includes("dash+xml")
    ? "DASH (.mpd)"
    : "MP4";

  const entry = {
    url,
    kind,
    title: (existing && existing.title) || "",
    resolution: (existing && existing.resolution) || "",
    bitrateKbps: (existing && existing.bitrateKbps) || 0,
    sizeBytes: sizeBytes || (existing && existing.sizeBytes) || 0,
    referer: referer || (existing && existing.referer) || "",
    ts: Date.now()
  };

  list.unshift(entry);
  if (list.length > 25) list.length = 25;

  // Attach tab title asynchronously
  chrome.tabs.get(tabId).then((tab) => {
    if (tab && tab.title && !entry.title) {
      entry.title = tab.title;
    }
    if (kind === "HLS (.m3u8)") {
      parseM3U8Variants(url, tabId, entry.title || (tab && tab.title) || "Video", entry.referer);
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
    let sizeBytes = 0;
    if (details.responseHeaders) {
      for (const hdr of details.responseHeaders) {
        const name = (hdr.name || "").toLowerCase();
        if (name === "content-type" && hdr.value) ct = hdr.value;
        if (name === "content-length" && hdr.value) {
          const parsed = parseInt(hdr.value, 10);
          if (!isNaN(parsed)) sizeBytes = Math.max(sizeBytes, parsed);
        }
        if (name === "content-range" && hdr.value && hdr.value.includes("/")) {
          const totalPart = hdr.value.split("/").pop().trim();
          const parsed = parseInt(totalPart, 10);
          if (!isNaN(parsed)) sizeBytes = Math.max(sizeBytes, parsed);
        }
      }
    }
    const referer = requestRefererMap.get(details.requestId) || details.initiator || "";
    requestRefererMap.delete(details.requestId);

    if (isSniffableMediaUrl(details.url, ct)) {
      recordSniffedMedia(details.tabId, details.url, ct, sizeBytes, referer);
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

const MONITORED_EXTENSIONS = [
  "zip", "rar", "7z", "iso", "tar", "gz", "exe", "msi", "apk", "dmg",
  "mp4", "mkv", "avi", "mov", "mp3", "flac", "wav", "pdf", "docx", "xlsx"
];

// Check if file should be intercepted
function shouldIntercept(filename) {
  if (!filename) return false;
  const parts = filename.split(".");
  if (parts.length < 2) return false;
  const ext = parts.pop().toLowerCase();
  return MONITORED_EXTENSIONS.includes(ext);
}

// Download interception (use onDeterminingFilename so Chrome has resolved the real filename)
chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  const url = downloadItem.finalUrl || downloadItem.url;
  if (!url || url.startsWith("blob:") || url.startsWith("data:") || url.startsWith("chrome://")) {
    suggest();
    return;
  }

  const filename = downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : "";
  if (!shouldIntercept(filename) && !shouldIntercept(url.split("?")[0])) {
    suggest();
    return;
  }

  (async () => {
    try {
      const settings = await chrome.storage.local.get({ enabled: true });
      if (!settings.enabled) {
        suggest();
        return;
      }

      const health = await fetch(`${APEX_API}/api/version`, { method: "GET" });
      if (!health.ok) {
        suggest();
        return;
      }

      chrome.downloads.cancel(downloadItem.id, () => {
        chrome.downloads.erase({ id: downloadItem.id });
      });

      let cookieString = "";
      try {
        const cookies = await chrome.cookies.getAll({ url: url });
        cookieString = cookies.map(c => `${c.name}=${c.value}`).join("; ");
      } catch (e) {
        console.warn("Could not retrieve cookies", e);
      }

      await fetch(`${APEX_API}/add-download`, {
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
    } catch (err) {
      console.log("ApexGet desktop engine is offline, skipping interception.");
      suggest();
    }
  })();

  return true;
});

// Export browser cookies in Netscape format for yt-dlp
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

// Listener from content.js or popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "PROBE_MEDIA") {
    getNetscapeCookies(message.url).then(cookiesTxt =>
      fetch(`${APEX_API}/api/media/probe`, {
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
    getNetscapeCookies(message.url).then(cookiesTxt =>
      fetch(`${APEX_API}/api/media/download`, {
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
    chrome.cookies.getAll({ url: message.url }).then(cookies => {
      const cookieStr = (cookies || []).map(c => `${c.name}=${c.value}`).join("; ");
      return fetch(`${APEX_API}/api/downloads`, {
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
    fetch(`${APEX_API}/api/downloads`)
      .then(res => res.json())
      .then(items => {
        const item = items.find(d => d.id === message.download_id);
        sendResponse({ success: true, item: item || null });
      })
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "OPEN_FILE") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/open-file`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "OPEN_FOLDER") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/open-folder`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "PAUSE_DOWNLOAD") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/pause`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "RESUME_DOWNLOAD") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/resume`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "STOP_DOWNLOAD") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/delete?delete_file=true`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
