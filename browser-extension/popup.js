const PHY_API = "http://127.0.0.1:9614";

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return Math.round(bytes / 1024) + " KB";
}

document.addEventListener("DOMContentLoaded", async () => {
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");
  const checkIntercept = document.getElementById("checkIntercept");
  const checkForceAll = document.getElementById("checkForceAll");
  const mediaListEl = document.getElementById("mediaList");
  const mediaCountEl = document.getElementById("mediaCount");
  const btnScanPage = document.getElementById("btnScanPage");
  const btnClearList = document.getElementById("btnClearList");

  // Load preferences
  const settings = await chrome.storage.local.get({ enabled: true, forceAll: true });
  checkIntercept.checked = settings.enabled;
  if (checkForceAll) checkForceAll.checked = settings.forceAll;

  checkIntercept.onchange = () => {
    chrome.storage.local.set({ enabled: checkIntercept.checked });
  };
  if (checkForceAll) {
    checkForceAll.onchange = () => {
      chrome.storage.local.set({ forceAll: checkForceAll.checked });
    };
  }

  // Check health
  try {
    const res = await fetch(`${PHY_API}/api/version`);
    if (res.ok) {
      statusDot.classList.add("online");
      statusText.textContent = "Online";
      statusText.style.color = "#10b981";
    }
  } catch (e) {
    statusDot.classList.remove("online");
    statusText.textContent = "Offline";
    statusText.style.color = "#ef4444";
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

  function renderSniffedMedia(items) {
    mediaCountEl.textContent = items.length;
    mediaListEl.innerHTML = "";
    if (!items || items.length === 0) {
      mediaListEl.innerHTML = `<div class="media-empty">Putar video di halaman web untuk mendeteksi stream...</div>`;
      return;
    }

    items.forEach((m) => {
      const row = document.createElement("div");
      row.className = "media-item";

      const title = m.title || (activeTab && activeTab.title) || "Video";
      const metaParts = [];
      if (m.resolution) metaParts.push(m.resolution);
      if (m.bitrateKbps) metaParts.push(`${m.bitrateKbps} kbps`);
      const sz = formatSize(m.sizeBytes);
      if (sz) metaParts.push(sz);
      metaParts.push(m.kind || "MP4");

      const info = document.createElement("div");
      info.className = "media-info";
      info.innerHTML = `
        <div class="media-title" title="${title}">${title}</div>
        <div class="media-meta">${metaParts.join(" • ")}</div>
      `;

      const dlBtn = document.createElement("button");
      dlBtn.className = "dl-btn";
      dlBtn.textContent = "Unduh";
      dlBtn.onclick = () => {
        const isStream = m.kind && (m.kind.includes("HLS") || m.kind.includes("DASH"));
        dlBtn.disabled = true;
        dlBtn.textContent = "...";

        const msg = isStream
          ? {
              type: "GRAB_MEDIA",
              url: m.url,
              title: title,
              format_id: "bestvideo+bestaudio/b/best",
              referer: m.referer || (activeTab && activeTab.url) || ""
            }
          : {
              type: "DIRECT_VIDEO_DOWNLOAD",
              url: m.url,
              filename: title.replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4",
              referrer: m.referer || (activeTab && activeTab.url) || ""
            };

        chrome.runtime.sendMessage(msg, (resp) => {
          dlBtn.disabled = false;
          dlBtn.textContent = resp && resp.success ? "Terkirim" : "Gagal";
          setTimeout(() => { dlBtn.textContent = "Unduh"; }, 1500);
        });
      };

      row.appendChild(info);
      row.appendChild(dlBtn);
      mediaListEl.appendChild(row);
    });
  }

  function loadTabMedia() {
    if (!activeTab || activeTab.id < 0) return;
    chrome.runtime.sendMessage({ type: "GET_SNIFFED_MEDIA", tabId: activeTab.id }, (resp) => {
      if (resp && resp.success) {
        renderSniffedMedia(resp.items || []);
      }
    });
  }

  if (activeTab && activeTab.id >= 0) {
    loadTabMedia();

    btnScanPage.onclick = () => {
      btnScanPage.textContent = "Scanning...";
      btnScanPage.disabled = true;
      chrome.tabs.sendMessage(activeTab.id, { type: "SCAN_PAGE_MEDIA" }, () => {
        setTimeout(() => {
          loadTabMedia();
          btnScanPage.textContent = "Scan Halaman";
          btnScanPage.disabled = false;
        }, 400);
      });
    };

    btnClearList.onclick = () => {
      chrome.runtime.sendMessage({ type: "CLEAR_SNIFFED_MEDIA", tabId: activeTab.id }, () => {
        renderSniffedMedia([]);
      });
    };
  }

  // Open Dashboard
  document.getElementById("btnOpenApp").onclick = () => {
    chrome.tabs.create({ url: PHY_API });
  };

  // Grab Media on Current Tab
  document.getElementById("btnGrabCurrent").onclick = async () => {
    if (!activeTab || !activeTab.url) return;

    chrome.runtime.sendMessage({
      type: "GRAB_MEDIA",
      url: activeTab.url,
      title: activeTab.title || "Video",
      referer: activeTab.url
    }, (resp) => {
      if (resp && resp.success) {
        alert("Unduhan berhasil dikirim ke Phy Download Manager!");
      } else {
        alert("Gagal mengirim ke Phy Download Manager. Pastikan engine desktop sedang berjalan.");
      }
    });
  };
});
