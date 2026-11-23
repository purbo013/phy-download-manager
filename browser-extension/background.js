const APEX_API = "http://127.0.0.1:9614";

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

// Download interception
chrome.downloads.onCreated.addListener(async (downloadItem) => {
  // Check user preference in storage
  const settings = await chrome.storage.local.get({ enabled: true });
  if (!settings.enabled) return;

  const url = downloadItem.url || downloadItem.finalUrl;
  if (!url || url.startsWith("blob:") || url.startsWith("data:") || url.startsWith("chrome://")) {
    return;
  }

  const filename = downloadItem.filename ? downloadItem.filename.split(/[\\/]/).pop() : "";
  if (!shouldIntercept(filename) && !shouldIntercept(url.split("?")[0])) {
    return;
  }

  // Probe if ApexGet is online
  try {
    const health = await fetch(`${APEX_API}/api/version`, { method: "GET" });
    if (!health.ok) return;

    // ApexGet is running! Cancel standard browser download
    chrome.downloads.cancel(downloadItem.id, () => {
      chrome.downloads.erase({ id: downloadItem.id });
    });

    // Extract cookies for this URL
    let cookieString = "";
    try {
      const cookies = await chrome.cookies.getAll({ url: url });
      cookieString = cookies.map(c => `${c.name}=${c.value}`).join("; ");
    } catch (e) {
      console.warn("Could not retrieve cookies", e);
    }

    // Send to ApexGet desktop application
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
    // Desktop engine is not running, let browser handle normally
    console.log("ApexGet desktop engine is offline, skipping interception.");
  }
});

// Listener from content.js or popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "PROBE_MEDIA") {
    fetch(`${APEX_API}/api/media/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: message.url })
    })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "GRAB_MEDIA") {
    fetch(`${APEX_API}/api/media/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: message.url,
        format_id: message.format_id || "bestvideo+bestaudio/b/best",
        title: message.title || "Web Video"
      })
    })
      .then(res => res.json())
      .then(data => sendResponse({ success: true, data }))
      .catch(err => sendResponse({ success: false, error: err.message }));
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

  if (message.type === "OPEN_FOLDER") {
    fetch(`${APEX_API}/api/downloads/${message.download_id}/open-folder`, { method: "POST" })
      .then(res => res.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }
});
