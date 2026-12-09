const APEX_API = "http://127.0.0.1:9614";

// Per-tab sniffed media URLs (m3u8, mpd, mp4, webm) just like IDM
const tabSniffedMedia = new Map();

function isSniffableMediaUrl(url, contentType = "") {
  if (!url || !url.startsWith("http")) return false;
  const lower = url.toLowerCase().split("?")[0];
  const ct = (contentType || "").toLowerCase();

  // Skip small HLS/DASH segments & analytics
  if (lower.endsWith(".ts") || lower.endsWith(".m4s") || lower.endsWith(".key")) return false;
  if (url.includes("bytestart=") || url.includes("byteend=")) return false;

  if (lower.endsWith(".m3u8") || lower.endsWith(".mpd") || lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".m4v")) {
    return true;
  }
  if (
    ct.includes("application/vnd.apple.mpegurl") ||
    ct.includes("application/x-mpegurl") ||
    ct.includes("application/dash+xml") ||
    ct.startsWith("video/")
  ) {
    return true;
  }
  return false;
}

function recordSniffedMedia(tabId, url, contentType = "") {
  if (tabId < 0) return;
  let list = tabSniffedMedia.get(tabId);
  if (!list) {
    list = [];
    tabSniffedMedia.set(tabId, list);
  }
  const existingIdx = list.findIndex(item => item.url === url);
  if (existingIdx !== -1) list.splice(existingIdx, 1);

  const lower = url.toLowerCase().split("?")[0];
  const kind = lower.endsWith(".m3u8") || contentType.includes("mpegurl")
    ? "HLS (.m3u8)"
    : lower.endsWith(".mpd") || contentType.includes("dash+xml")
    ? "DASH (.mpd)"
    : "MP4";

  list.unshift({ url, kind, ts: Date.now() });
  if (list.length > 15) list.length = 15;
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    let ct = "";
    if (details.responseHeaders) {
      const h = details.responseHeaders.find(hdr => hdr.name && hdr.name.toLowerCase() === "content-type");
      if (h && h.value) ct = h.value;
    }
    if (isSniffableMediaUrl(details.url, ct)) {
      recordSniffedMedia(details.tabId, details.url, ct);
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSniffedMedia.delete(tabId);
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

      // ApexGet is running! Cancel standard browser download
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

// Export browser cookies in Netscape format for yt-dlp (fixes Instagram/TikTok/Facebook login-gated media)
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

  if (message.type === "GET_SNIFFED_MEDIA") {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    sendResponse({ success: true, items: tabSniffedMedia.get(tabId) || [] });
    return false;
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
