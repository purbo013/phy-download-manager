// Phy Download Manager Classic IDM Floating Grabber & Real-Time Progress Popup v1.0.1
console.log("[Phy Download Manager] IDM Floating Grabber v1.0.1 loaded.");

let cachedProbeResults = {};
let activePopupDownloadId = null;
let popupInterval = null;

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

// ============================================
// --- In-Page IDM Download Progress Popup (Multi-Download) ---
// ============================================
const activeDownloadDialogs = new Map(); // downloadId -> { minimizeToTray, closePopup }

function getTrayStack() {
  let stack = document.getElementById("phydl-tray-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "phydl-tray-stack";
    stack.className = "idm-tray-stack";
    document.body.appendChild(stack);
  }
  return stack;
}

function showDownloadProgressPopup(downloadId, title, qualityLabel, fallbackBridgeUrl = null, bridgeTried = false, waitConfirm = false, sourceUrl = "", headlessWatchOnly = false) {
  if (headlessWatchOnly) {
    let watchInterval = setInterval(() => {
      try {
        chrome.runtime.sendMessage({ type: "GET_DOWNLOAD_STATUS", download_id: downloadId }, (resp) => {
          if (!resp || !resp.success || !resp.item) return;
          const item = resp.item;
          if (item.status === "completed") {
            const downloadedSize = item.total_bytes || item.downloaded_bytes || 0;
            if (fallbackBridgeUrl && !bridgeTried && /^https?:\/\//i.test(fallbackBridgeUrl) && downloadedSize > 0 && downloadedSize < 32 * 1024) {
              clearInterval(watchInterval);
              const cleanName = (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4";
              chrome.runtime.sendMessage({ type: "BRIDGE_DOWNLOAD", url: fallbackBridgeUrl, filename: cleanName, referrer: window.location.href }, (brResp) => {
                if (brResp && brResp.success && brResp.data && brResp.data.download_id) {
                  chrome.runtime.sendMessage({ type: "STOP_DOWNLOAD", download_id: downloadId });
                  showDownloadProgressPopup(brResp.data.download_id, title, qualityLabel + " (Bridge)", fallbackBridgeUrl, true, false, "", Boolean(brResp.data.native_popup));
                }
              });
              return;
            }
            clearInterval(watchInterval);
          } else if (item.status === "error") {
            const errMsg = item.error_message || "";
            const lowerErr = errMsg.toLowerCase();
            const shouldBridge =
              lowerErr.includes("403") || lowerErr.includes("472") || lowerErr.includes("401") ||
              lowerErr.includes("forbidden") || lowerErr.includes("browser bridge") || lowerErr.includes("certificate") ||
              lowerErr.includes("getaddrinfo") || lowerErr.includes("failed to resolve") ||
              lowerErr.includes("timed out") || lowerErr.includes("timeout") ||
              lowerErr.includes("remotedisconnected") || lowerErr.includes("connection aborted") ||
              lowerErr.includes("transporterror") || lowerErr.includes("unable to download webpage");
            if (fallbackBridgeUrl && !bridgeTried && /^https?:\/\//i.test(fallbackBridgeUrl) && shouldBridge) {
              clearInterval(watchInterval);
              const cleanName = (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4";
              chrome.runtime.sendMessage({ type: "BRIDGE_DOWNLOAD", url: fallbackBridgeUrl, filename: cleanName, referrer: window.location.href }, (brResp) => {
                if (brResp && brResp.success && brResp.data && brResp.data.download_id) {
                  chrome.runtime.sendMessage({ type: "STOP_DOWNLOAD", download_id: downloadId });
                  showDownloadProgressPopup(brResp.data.download_id, title, qualityLabel + " (Bridge)", fallbackBridgeUrl, true, false, "", Boolean(brResp.data.native_popup));
                }
              });
              return;
            }
            clearInterval(watchInterval);
          }
        });
      } catch (e) {
        clearInterval(watchInterval);
      }
    }, 900);
    return;
  }

  // If this exact downloadId already has a dialog, replace it; otherwise minimize any open dialog to tray
  if (activeDownloadDialogs.has(downloadId)) {
    activeDownloadDialogs.get(downloadId).closePopup();
  } else {
    for (const dlg of activeDownloadDialogs.values()) {
      dlg.minimizeToTray();
    }
  }

  activePopupDownloadId = downloadId;
  let isPaused = false;
  let localInterval = null;
  let awaitingConfirm = Boolean(waitConfirm);

  const popup = document.createElement("div");
  popup.className = "idm-popup-overlay";
  const safeTitle = escapeHtml(title || "Video");
  const safeQuality = escapeHtml(qualityLabel || "");
  const safeSource = escapeHtml(sourceUrl || "");
  popup.innerHTML = `
    <div class="idm-popup-header">
      <div class="idm-popup-title">
        <img src="${chrome.runtime.getURL("icons/icon32.png")}" width="16" height="16" alt="" style="display:block;flex-shrink:0;object-fit:contain;">
        <span class="idm-popup-header-label">${awaitingConfirm ? "Phy Download Manager - Konfirmasi Unduhan" : "Phy Download Manager - Progress"}</span>
      </div>
      <div class="idm-popup-header-btns">
        <button class="idm-popup-min" title="Minimize ke Tray">&minus;</button>
        <button class="idm-popup-close" title="Tutup Dialog">&times;</button>
      </div>
    </div>
    <div class="idm-popup-body">
      <div class="idm-popup-fileinfo">
        <div class="idm-popup-filename" title="${safeTitle}" style="${awaitingConfirm ? "display:none;" : ""}">${safeTitle}</div>
        <div class="idm-confirm-box" style="${awaitingConfirm ? "display:flex;flex-direction:column;gap:6px;margin-bottom:6px;" : "display:none;"}">
          <input type="text" class="idm-confirm-filename" value="${safeTitle}" style="width:100%;padding:6px 8px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#f8fafc;font-size:12px;box-sizing:border-box;">
          ${safeSource ? `<div style="font-size:10.5px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${safeSource}">${safeSource}</div>` : ""}
        </div>
        <div class="idm-popup-statusline">
          <span class="idm-popup-status">${awaitingConfirm ? "Menunggu klik Mulai Unduh..." : "Menghubungkan..."}</span>
          <span class="idm-popup-percent" style="font-weight: 700; color: #2563eb;">0%</span>
        </div>
      </div>
      <div class="idm-popup-progressbar-bg">
        <div class="idm-popup-progressbar-fill"></div>
      </div>
      <div class="idm-popup-metrics">
        <div class="idm-metric-item">
          <span class="idm-metric-label">Ukuran / Terunduh:</span>
          <span class="idm-metric-val idm-val-size">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Kecepatan Transfer:</span>
          <span class="idm-metric-val idm-val-speed" style="color: #0284c7;">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Sisa Waktu (ETA):</span>
          <span class="idm-metric-val idm-val-eta">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Kualitas:</span>
          <span class="idm-metric-val">${safeQuality}</span>
        </div>
      </div>
    </div>
    <div class="idm-popup-footer">
      <button class="idm-btn primary idm-btn-start-confirm" style="${awaitingConfirm ? "display:inline-block;" : "display:none;"}">⬇ Mulai Unduh</button>
      <button class="idm-btn danger idm-btn-cancel-confirm" style="${awaitingConfirm ? "display:inline-block;" : "display:none;"}">Batal</button>
      <button class="idm-btn warning idm-btn-pause" style="${awaitingConfirm ? "display:none;" : ""}">Pause</button>
      <button class="idm-btn danger idm-btn-stop" style="${awaitingConfirm ? "display:none;" : ""}">Stop</button>
      <button class="idm-btn idm-btn-play" style="display: none;">▶ Jalankan / Buka</button>
      <button class="idm-btn idm-btn-folder" style="display: none;">📂 Buka Folder</button>
      <button class="idm-btn primary idm-btn-close" style="${awaitingConfirm ? "display:none;" : ""}">Tutup</button>
    </div>
  `;

  // Mini tray pill (shown when minimized)
  const tray = document.createElement("div");
  tray.className = "idm-tray-pill";
  tray.style.setProperty("display", "none", "important");
  tray.title = "Klik untuk membuka kembali progres unduhan";
  tray.innerHTML = `
    <img src="${chrome.runtime.getURL("icons/icon32.png")}" width="16" height="16" alt="" style="display:block;flex-shrink:0;object-fit:contain;">
    <div class="idm-tray-info">
      <div class="idm-tray-top">
        <span class="idm-tray-title">${safeTitle}</span>
        <span class="idm-tray-percent">0%</span>
      </div>
      <div class="idm-tray-bar-bg">
        <div class="idm-tray-bar-fill"></div>
      </div>
    </div>
  `;

  document.body.appendChild(popup);
  getTrayStack().appendChild(tray);

  const btnMin = popup.querySelector(".idm-popup-min");
  const btnClose = popup.querySelector(".idm-popup-close");
  const btnCloseFooter = popup.querySelector(".idm-btn-close");
  const btnPause = popup.querySelector(".idm-btn-pause");
  const btnStop = popup.querySelector(".idm-btn-stop");
  const btnStartConfirm = popup.querySelector(".idm-btn-start-confirm");
  const btnCancelConfirm = popup.querySelector(".idm-btn-cancel-confirm");
  const confirmBox = popup.querySelector(".idm-confirm-box");
  const confirmFilenameInput = popup.querySelector(".idm-confirm-filename");
  const headerLabelEl = popup.querySelector(".idm-popup-header-label");
  const filenameDisplayEl = popup.querySelector(".idm-popup-filename");
  const btnPlayFile = popup.querySelector(".idm-btn-play");
  const btnOpenFolder = popup.querySelector(".idm-btn-folder");
  const popupHeader = popup.querySelector(".idm-popup-header");

  // Make progress dialog draggable by its header
  if (popupHeader) {
    let dlgDrag = null;
    popupHeader.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      const r = popup.getBoundingClientRect();
      dlgDrag = { sx: e.clientX, sy: e.clientY, left: r.left, top: r.top };
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!dlgDrag) return;
      const nx = Math.max(8, Math.min(window.innerWidth - popup.offsetWidth - 8, dlgDrag.left + (e.clientX - dlgDrag.sx)));
      const ny = Math.max(8, Math.min(window.innerHeight - 50, dlgDrag.top + (e.clientY - dlgDrag.sy)));
      popup.style.setProperty("left", `${Math.round(nx)}px`, "important");
      popup.style.setProperty("top", `${Math.round(ny)}px`, "important");
      popup.style.setProperty("right", "auto", "important");
      popup.style.setProperty("bottom", "auto", "important");
    });
    window.addEventListener("mouseup", () => { dlgDrag = null; });
  }

  const statusEl = popup.querySelector(".idm-popup-status");
  const pctEl = popup.querySelector(".idm-popup-percent");
  const fillEl = popup.querySelector(".idm-popup-progressbar-fill");
  const sizeEl = popup.querySelector(".idm-val-size");
  const speedEl = popup.querySelector(".idm-val-speed");
  const etaEl = popup.querySelector(".idm-val-eta");
  const trayPct = tray.querySelector(".idm-tray-percent");
  const trayFill = tray.querySelector(".idm-tray-bar-fill");

  function closePopup() {
    if (localInterval) clearInterval(localInterval);
    popup.remove();
    tray.remove();
    activeDownloadDialogs.delete(downloadId);
  }

  function minimizeToTray() {
    popup.style.setProperty("display", "none", "important");
    tray.style.setProperty("display", "flex", "important");
  }

  function restoreFromTray() {
    for (const [otherId, dlg] of activeDownloadDialogs.entries()) {
      if (otherId !== downloadId) dlg.minimizeToTray();
    }
    tray.style.setProperty("display", "none", "important");
    popup.style.setProperty("display", "flex", "important");
  }

  activeDownloadDialogs.set(downloadId, { minimizeToTray, closePopup });

  btnMin.onclick = (e) => { e.stopPropagation(); minimizeToTray(); };
  tray.onclick = (e) => { e.stopPropagation(); restoreFromTray(); };
  btnClose.onclick = (e) => {
    e.stopPropagation();
    if (awaitingConfirm) {
      chrome.runtime.sendMessage({ type: "STOP_DOWNLOAD", download_id: downloadId }, () => closePopup());
    } else {
      closePopup();
    }
  };
  btnCloseFooter.onclick = (e) => { e.stopPropagation(); closePopup(); };

  if (btnCancelConfirm) {
    btnCancelConfirm.onclick = (e) => {
      e.stopPropagation();
      btnCancelConfirm.disabled = true;
      chrome.runtime.sendMessage({ type: "STOP_DOWNLOAD", download_id: downloadId }, () => closePopup());
    };
  }

  if (btnStartConfirm) {
    btnStartConfirm.onclick = (e) => {
      e.stopPropagation();
      btnStartConfirm.disabled = true;
      if (btnCancelConfirm) btnCancelConfirm.disabled = true;
      const chosenName = confirmFilenameInput ? confirmFilenameInput.value.trim() : "";
      chrome.runtime.sendMessage({
        type: "RESUME_DOWNLOAD",
        download_id: downloadId,
        filename: chosenName
      }, () => {
        awaitingConfirm = false;
        if (headerLabelEl) headerLabelEl.textContent = "Phy Download Manager - Progress";
        if (confirmBox) confirmBox.style.display = "none";
        if (filenameDisplayEl) {
          if (chosenName) filenameDisplayEl.textContent = chosenName;
          filenameDisplayEl.style.display = "block";
        }
        btnStartConfirm.style.display = "none";
        if (btnCancelConfirm) btnCancelConfirm.style.display = "none";
        if (btnPause) btnPause.style.display = "inline-block";
        if (btnStop) btnStop.style.display = "inline-block";
        if (btnCloseFooter) btnCloseFooter.style.display = "inline-block";
        if (statusEl) statusEl.textContent = "Memulai unduhan...";
        startPolling();
      });
    };
  }

  btnPause.onclick = (e) => {
    e.stopPropagation();
    if (!isPaused) {
      btnPause.disabled = true;
      chrome.runtime.sendMessage({ type: "PAUSE_DOWNLOAD", download_id: downloadId }, () => {
        isPaused = true;
        btnPause.disabled = false;
        btnPause.textContent = "Lanjutkan";
        if (statusEl) statusEl.textContent = "Dijeda (Paused)";
        if (fillEl) fillEl.classList.add("paused");
        if (trayFill) trayFill.classList.add("paused");
      });
    } else {
      btnPause.disabled = true;
      chrome.runtime.sendMessage({ type: "RESUME_DOWNLOAD", download_id: downloadId }, () => {
        isPaused = false;
        btnPause.disabled = false;
        btnPause.textContent = "Pause";
        if (statusEl) {
          statusEl.textContent = "Melanjutkan unduhan...";
          statusEl.style.color = "#64748b";
        }
        if (fillEl) fillEl.classList.remove("paused");
        if (trayFill) trayFill.classList.remove("paused");
        if (!awaitingConfirm) {
    startPolling();
  }
      });
    }
  };

  btnStop.onclick = (e) => {
    e.stopPropagation();
    if (!confirm("Hentikan dan batalkan unduhan ini?")) return;
    btnStop.disabled = true;
    btnPause.disabled = true;
    chrome.runtime.sendMessage({ type: "STOP_DOWNLOAD", download_id: downloadId }, () => {
      closePopup();
    });
  };

  btnPlayFile.onclick = (e) => {
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: "OPEN_FILE", download_id: downloadId });
    } catch (err) {}
  };

  if (btnOpenFolder) {
    btnOpenFolder.onclick = (e) => {
      e.stopPropagation();
      try {
        chrome.runtime.sendMessage({ type: "OPEN_FOLDER", download_id: downloadId });
      } catch (err) {}
    };
  }

  // Poll progress every 800ms
  function startPolling() {
    if (localInterval) clearInterval(localInterval);
    localInterval = setInterval(() => {
    try {
      chrome.runtime.sendMessage({
        type: "GET_DOWNLOAD_STATUS",
        download_id: downloadId
      }, (resp) => {
        if (!resp || !resp.success || !resp.item) return;
        const item = resp.item;

        let pct = item.progress_percent !== undefined ? Math.floor(item.progress_percent) : 0;
        if (item.total_bytes > 0 && item.downloaded_bytes > 0) {
          pct = Math.max(pct, Math.floor((item.downloaded_bytes / item.total_bytes) * 100));
        }

        if (fillEl) fillEl.style.setProperty("width", pct + "%", "important");
        if (pctEl) pctEl.textContent = pct + "%";
        if (trayFill) trayFill.style.setProperty("width", pct + "%", "important");
        if (trayPct) trayPct.textContent = pct + "%";

        if (speedEl) {
          if (item.status === "paused") {
            speedEl.textContent = "0 KB/s";
          } else if (item.speed_str) {
            speedEl.textContent = item.speed_str;
          } else if (item.speed_bps > 0) {
            speedEl.textContent = formatBytes(item.speed_bps) + "/s";
          }
        }
        if (etaEl) {
          if (item.status === "paused") {
            etaEl.textContent = "-";
          } else if (item.eta_str && item.eta_str !== "-") {
            etaEl.textContent = item.eta_str;
          } else if (item.total_bytes > 0 && item.speed_bps > 0 && item.downloaded_bytes < item.total_bytes) {
            const sec = Math.floor((item.total_bytes - item.downloaded_bytes) / item.speed_bps);
            etaEl.textContent = sec < 60 ? `${sec}d` : `${Math.floor(sec / 60)}m ${sec % 60}d`;
          }
        }

        if (item.downloaded_bytes > 0 && sizeEl) {
          const totalStr = item.total_bytes > 0 ? formatBytes(item.total_bytes) : "Unknown";
          sizeEl.textContent = `${formatBytes(item.downloaded_bytes)} / ${totalStr}`;
        }

        if (item.status === "completed") {
          const downloadedSize = item.total_bytes || item.downloaded_bytes || 0;
          if (
            fallbackBridgeUrl &&
            !bridgeTried &&
            /^https?:\/\//i.test(fallbackBridgeUrl) &&
            downloadedSize > 0 &&
            downloadedSize < 32 * 1024
          ) {
            clearInterval(localInterval);
            if (statusEl) {
              statusEl.textContent = "File terlalu kecil — beralih ke Browser Bridge...";
              statusEl.style.color = "#d97706";
            }
            const cleanName = (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4";
            chrome.runtime.sendMessage({
              type: "BRIDGE_DOWNLOAD",
              url: fallbackBridgeUrl,
              filename: cleanName
            }, (brResp) => {
              if (brResp && brResp.success && brResp.data && brResp.data.download_id) {
                closePopup();
                showDownloadProgressPopup(brResp.data.download_id, title, qualityLabel + " (Bridge)", fallbackBridgeUrl, true, false, "", brResp.data.native_popup !== false);
              }
            });
            return;
          }
          if (fillEl) {
            fillEl.style.setProperty("width", "100%", "important");
            fillEl.classList.remove("paused");
            fillEl.classList.add("completed");
          }
          if (trayFill) {
            trayFill.style.setProperty("width", "100%", "important");
            trayFill.classList.remove("paused");
            trayFill.classList.add("completed");
          }
          if (pctEl) pctEl.textContent = "100%";
          if (trayPct) trayPct.textContent = "Selesai";
          if (statusEl) {
            statusEl.textContent = "Download Selesai (100%)";
            statusEl.style.color = "#16a34a";
            statusEl.style.fontWeight = "700";
          }
          if (btnPause) btnPause.style.display = "none";
          if (btnStop) btnStop.style.display = "none";
          if (btnPlayFile) btnPlayFile.style.display = "inline-block";
          if (btnOpenFolder) btnOpenFolder.style.display = "inline-block";
          clearInterval(localInterval);
        } else if (item.status === "paused") {
          isPaused = true;
          if (btnPause) btnPause.textContent = "Lanjutkan";
          if (statusEl) statusEl.textContent = "Dijeda (Paused)";
          if (fillEl) fillEl.classList.add("paused");
          if (trayFill) trayFill.classList.add("paused");
        } else if (item.status === "downloading") {
          isPaused = false;
          if (btnPause) btnPause.textContent = "Pause";
          if (fillEl) fillEl.classList.remove("paused");
          if (trayFill) trayFill.classList.remove("paused");
          if (statusEl) statusEl.textContent = pct >= 100 ? "Menggabungkan video & audio..." : "Sedang Mengunduh...";
        } else if (item.status === "error") {
          const errMsg = item.error_message || "Terjadi kesalahan";
          const lowerErr = errMsg.toLowerCase();
          const shouldBridgeFallback =
            lowerErr.includes("403") ||
            lowerErr.includes("472") ||
            lowerErr.includes("401") ||
            lowerErr.includes("forbidden") ||
            lowerErr.includes("browser bridge") ||
            lowerErr.includes("certificate") ||
            lowerErr.includes("getaddrinfo") ||
            lowerErr.includes("failed to resolve") ||
            lowerErr.includes("timed out") ||
            lowerErr.includes("timeout") ||
            lowerErr.includes("remotedisconnected") ||
            lowerErr.includes("connection aborted") ||
            lowerErr.includes("transporterror") ||
            lowerErr.includes("unable to download webpage");
          if (
            fallbackBridgeUrl &&
            !bridgeTried &&
            /^https?:\/\//i.test(fallbackBridgeUrl) &&
            shouldBridgeFallback
          ) {
            clearInterval(localInterval);
            if (statusEl) {
              statusEl.textContent = "Akses langsung diblokir — beralih ke Browser Bridge...";
              statusEl.style.color = "#d97706";
            }
            const cleanName = (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4";
            chrome.runtime.sendMessage({
              type: "BRIDGE_DOWNLOAD",
              url: fallbackBridgeUrl,
              filename: cleanName,
              referrer: window.location.href
            }, (brResp) => {
              if (brResp && brResp.success && brResp.data && brResp.data.download_id) {
                closePopup();
                showDownloadProgressPopup(brResp.data.download_id, title, qualityLabel + " (Bridge)", fallbackBridgeUrl, true, false, "", brResp.data.native_popup !== false);
              } else if (statusEl) {
                statusEl.textContent = "Gagal: " + errMsg;
                statusEl.style.color = "#dc2626";
              }
            });
            return;
          }
          if (statusEl) {
            statusEl.textContent = "Gagal: " + errMsg;
            statusEl.style.color = "#dc2626";
          }
          if (btnPause) btnPause.textContent = "Coba Lagi";
          isPaused = true;
          clearInterval(localInterval);
        }
      });
    } catch (e) {
      clearInterval(localInterval);
    }
  }, 800);
  }
  if (!awaitingConfirm) {
    startPolling();
  }
}

// ============================================
// --- Floating IDM Grabber Panel Component (Multi-Video) ---
// ============================================
const videoPanels = new Map(); // videoEl -> panelEl
const dismissedVideos = new WeakSet();

function isInstagramPermalinkPath(pathname) {
  return /\/(p|reel|reels|tv)\/[^/?#]+/.test(pathname) || /\/stories\/[^/?#]+\/\d+/.test(pathname);
}

function normalizeInstagramUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("instagram.com")) {
      u.pathname = u.pathname.replace(/^\/reels\/([^/?#]+)/, "/reel/$1");
      return u.origin + u.pathname;
    }
  } catch (e) {}
  return rawUrl;
}

function parseInstagramCdnItem(item) {
  try {
    const u = new URL(item.url);
    const isIgCdn = u.hostname.includes("cdninstagram.com") || u.hostname.includes("fbcdn.net");
    if (!isIgCdn) return null;

    // Strip DASH byte-range query params so chunks collapse into one clean full-track URL
    u.searchParams.delete("bytestart");
    u.searchParams.delete("byteend");
    const cleanUrl = u.toString();
    const dedupKey = u.origin + u.pathname;

    let res = item.resolution || "";
    let isAudio = false;
    let isProgressive = false;
    let isDash = false;
    let codec = "";

    const efg = u.searchParams.get("efg");
    if (efg) {
      try {
        const decoded = JSON.parse(atob(efg.replace(/-/g, "+").replace(/_/g, "/")));
        const tag = String(decoded.vencode_tag || "");
        const tagLower = tag.toLowerCase();
        if (tagLower.includes("audio") || tagLower.includes("heaac") || tagLower.includes("_aac")) {
          isAudio = true;
        }
        if (tagLower.includes("dash")) isDash = true;
        if (tagLower.includes("progressive") && !isDash) isProgressive = true;

        const resMatch = tag.match(/(?:_|^|\.)(2160|1440|1080|720|540|480|360|240)[pP]?(?:_|$|\.)/);
        if (resMatch && !isAudio) {
          res = `${resMatch[1]}p`;
        }
        if (tagLower.includes("av1")) codec = "AV1";
        else if (tagLower.includes("vp9")) codec = "VP9";
        else if (tagLower.includes("h264") || tagLower.includes("avc")) codec = "H.264";
      } catch (e) {}
    }

    return {
      ...item,
      url: cleanUrl,
      dedupKey,
      resolution: res,
      isAudio,
      isProgressive,
      isDash,
      codec
    };
  } catch (e) {
    return null;
  }
}

function resolveVideoUrl(videoEl) {
  const href = window.location.href;
  const host = window.location.hostname;

  if (!videoEl) return href;

  // On YouTube Home/Search/Channel preview, find the card's /watch?v= or /shorts/ permalink
  if (host.includes("youtube.com") && !/\/(watch|shorts)/.test(window.location.pathname)) {
    const ytCard = videoEl.closest("ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytd-compact-video-renderer");
    if (ytCard) {
      const link = ytCard.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
      if (link && link.href) return link.href;
    }
  }

  // On Instagram feed/reels/profile, find the specific post/reel permalink around THIS video only
  if (host.includes("instagram.com")) {
    if (isInstagramPermalinkPath(window.location.pathname)) {
      return normalizeInstagramUrl(href);
    }
    let el = videoEl.closest("article") || videoEl.closest("div[role='presentation']") || videoEl.parentElement;
    for (let depth = 0; el && depth < 16; depth++) {
      if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
      const links = el.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"], a[href*="/tv/"], a[href*="/stories/"]');
      for (const link of links) {
        try {
          if (link.href && isInstagramPermalinkPath(new URL(link.href).pathname)) {
            return normalizeInstagramUrl(link.href);
          }
        } catch (e) {}
      }
      el = el.parentElement;
    }
  }

  // On X / Twitter feed, find the specific tweet status link
  if (host.includes("x.com") || host.includes("twitter.com")) {
    const tweet = videoEl.closest("article[data-testid='tweet']");
    if (tweet) {
      const link = tweet.querySelector('a[href*="/status/"]');
      if (link && link.href) return link.href;
    }
  }

  // On TikTok feed/profile, find the specific video link or xgwrapper video ID ONLY within this single video's card
  if (host.includes("tiktok.com") && !window.location.pathname.includes("/video/")) {
    let el = videoEl.closest('[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article') || videoEl.parentElement;
    let foundAuthor = "";
    let foundVideoId = "";
    for (let depth = 0; el && depth < 8; depth++) {
      if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
      const link = el.querySelector('a[href*="/video/"]');
      if (link && link.href) return link.href;

      if (!foundVideoId && el.id) {
        const idMatch = el.id.match(/(\d{18,20})/);
        if (idMatch) foundVideoId = idMatch[1];
      }
      if (!foundAuthor) {
        const aLink = el.querySelector('a[href^="/@"]');
        if (aLink) {
          const m = aLink.getAttribute("href").match(/^\/@([^/?#]+)/);
          if (m) foundAuthor = m[1];
        }
      }
      el = el.parentElement;
    }
    if (foundVideoId && foundAuthor) {
      return `https://www.tiktok.com/@${foundAuthor}/video/${foundVideoId}`;
    }
  }

  return href;
}

function resolveVideoTitle(videoEl) {
  const host = window.location.hostname;

  if (videoEl) {
    // 1. Check direct video attributes
    const directLabel = videoEl.getAttribute("title") || videoEl.getAttribute("aria-label") || "";

    // 2. TikTok: walk up within this single video's card only (stop before body or multi-video containers)
    if (host.includes("tiktok.com")) {
      let el = videoEl.parentElement;
      for (let depth = 0; el && depth < 10; depth++) {
        if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
        const authorEl = el.querySelector(
          '[data-e2e="video-author-uniqueid"], [data-e2e="browse-username"], [data-e2e="feed-card-author-name"], h3[data-e2e], a[href^="/@"]'
        );
        const descEl = el.querySelector(
          '[data-e2e="video-desc"], [data-e2e="new-desc-span"], [data-e2e="browse-video-desc"], h1[data-e2e]'
        );
        const author = authorEl ? authorEl.textContent.trim().replace(/^@/, "").split("\n")[0] : "";
        const desc = descEl ? descEl.textContent.trim().replace(/\s+/g, " ").slice(0, 70) : "";
        if (desc || author) {
          return [author ? `@${author}` : "", desc].filter(Boolean).join(" - ");
        }
        el = el.parentElement;
      }
    }

    // 3. Instagram: look inside article or parent card
    if (host.includes("instagram.com")) {
      const card = videoEl.closest("article") || videoEl.closest("div[role='presentation']");
      if (card) {
        const userEl = card.querySelector("header a, a[href^='/']:not([href*='/reel/']):not([href*='/reels/']):not([href*='/p/']):not([href*='/tv/'])");
        const capEl = card.querySelector("h1, ul span[dir='auto'], div > span[dir='auto']");
        const user = userEl ? userEl.textContent.trim().split("\n")[0].replace(/^@/, "") : "";
        let cap = capEl ? capEl.textContent.trim().replace(/\s+/g, " ").slice(0, 70) : "";
        if (user && cap && cap.replace(/^@/, "").toLowerCase() === user.toLowerCase()) {
          cap = "";
        }
        if (cap || user) {
          return [user ? `@${user}` : "", cap].filter(Boolean).join(" - ");
        }
      }
    }

    // 4. YouTube / Shorts
    if (host.includes("youtube.com")) {
      const ytTitle = document.querySelector("ytd-reel-video-renderer[is-active] h2, ytd-watch-metadata h1, #title h1");
      if (ytTitle && ytTitle.textContent.trim()) {
        return ytTitle.textContent.trim().slice(0, 90);
      }
    }

    // 5. X / Twitter
    if (host.includes("x.com") || host.includes("twitter.com")) {
      const tweet = videoEl.closest("article[data-testid='tweet']");
      if (tweet) {
        const txt = tweet.querySelector("[data-testid='tweetText']");
        if (txt && txt.textContent.trim()) return txt.textContent.trim().replace(/\s+/g, " ").slice(0, 80);
      }
    }

    if (directLabel.trim()) return directLabel.trim().slice(0, 80);
  }

  // Fallback: og:title or cleaned document.title (strip leading "(16)" notification counts)
  const ogTitle = document.querySelector('meta[property="og:title"]');
  const rawTitle = (ogTitle && ogTitle.getAttribute("content")) || document.title || "Video";
  return rawTitle.replace(/^\(\d+\)\s*/, "").trim() || "Video";
}

function isFeedWithoutPermalink(targetUrl) {
  try {
    const u = new URL(targetUrl);
    if (u.hostname.includes("tiktok.com") && !u.pathname.includes("/video/")) return true;
    if (u.hostname.includes("instagram.com") && !isInstagramPermalinkPath(u.pathname)) return true;
  } catch (e) {}
  return false;
}

function closeAllQualityMenus(exceptPanel = null) {
  for (const p of videoPanels.values()) {
    if (p !== exceptPanel) {
      const m = p.querySelector(".idm-quality-menu");
      if (m) m.classList.remove("show");
    }
  }
}

function createIDMPanel(videoEl) {
  const panel = document.createElement("div");
  panel.className = "idm-video-panel";
  panel.style.display = "none";

  panel.innerHTML = `
    <div class="idm-panel-drag" title="Geser posisi tombol">
      <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
        <circle cx="2.5" cy="2.5" r="1.2"/><circle cx="7.5" cy="2.5" r="1.2"/>
        <circle cx="2.5" cy="7" r="1.2"/><circle cx="7.5" cy="7" r="1.2"/>
        <circle cx="2.5" cy="11.5" r="1.2"/><circle cx="7.5" cy="11.5" r="1.2"/>
      </svg>
    </div>
    <div class="idm-panel-main" title="Unduh video ini dengan Phy Download Manager">
      <div class="idm-panel-icon">
        <img src="${chrome.runtime.getURL("icons/icon48.png")}" alt="Download">
      </div>
      <span class="idm-panel-text">Download</span>
    </div>
    <div class="idm-panel-divider"></div>
    <button class="idm-panel-btn help" title="Bantuan / Informasi">?</button>
    <button class="idm-panel-btn close" title="Tutup panel ini">&times;</button>
    <div class="idm-quality-menu">
      <div class="idm-quality-header">
        <span>Resolusi Video:</span>
        <span style="font-size: 9.5px; color: #64748b; font-weight: normal;">(Phy DM)</span>
      </div>
      <div class="idm-quality-filename"></div>
      <div class="idm-quality-list">
        <div class="idm-quality-loading">
          <span>Memeriksa resolusi...</span>
        </div>
      </div>
    </div>
  `;

  const mainBtn = panel.querySelector(".idm-panel-main");
  const dragHandle = panel.querySelector(".idm-panel-drag");
  const menu = panel.querySelector(".idm-quality-menu");
  const qualityFilename = panel.querySelector(".idm-quality-filename");
  const qualityList = panel.querySelector(".idm-quality-list");
  const btnClose = panel.querySelector(".idm-panel-btn.close");
  const btnHelp = panel.querySelector(".idm-panel-btn.help");

  // Prevent site click/pointer hijacking + enable dragging the floating pill
  ["click", "mousedown", "mouseup", "pointerdown", "pointerup"].forEach((evt) => {
    panel.addEventListener(evt, (e) => {
      e.stopPropagation();
    });
  });

  let dragState = null;
  let justDragged = false;
  const finishDrag = () => {
    if (!dragState) return;
    if (dragState.moved) {
      justDragged = true;
      setTimeout(() => { justDragged = false; }, 120);
    }
    dragState = null;
  };
  dragHandle.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const rect = panel.getBoundingClientRect();
    dragState = {
      startX: e.clientX,
      startY: e.clientY,
      origLeft: rect.left,
      origTop: rect.top,
      moved: false
    };
  });
  dragHandle.addEventListener("mouseup", finishDrag);
  window.addEventListener("mousemove", (e) => {
    if (!dragState) return;
    if (e.buttons === 0) {
      finishDrag();
      return;
    }
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) > 4) {
      dragState.moved = true;
    }
    if (dragState.moved) {
      const panelW = panel.offsetWidth || 130;
      const nx = Math.max(8, Math.min(window.innerWidth - panelW - 8, dragState.origLeft + dx));
      const ny = Math.max(8, Math.min(window.innerHeight - 40, dragState.origTop + dy));
      panel.style.left = `${Math.round(nx)}px`;
      panel.style.top = `${Math.round(ny)}px`;
      const vRect = videoEl.getBoundingClientRect();
      panel.dataset.dragOffX = String(Math.round(nx - vRect.left));
      panel.dataset.dragOffY = String(Math.round(ny - vRect.top));
    }
  }, true);
  window.addEventListener("mouseup", finishDrag, true);
  window.addEventListener("pointerup", finishDrag, true);
  window.addEventListener("blur", finishDrag);

  function populateOptions(options, title, targetUrl) {
    if (qualityFilename) {
      const cleanName = (title || "video").replace(/[\\/*?:"<>|]/g, "_").replace(/\s+/g, " ").trim();
      const shortName = cleanName.length > 28 ? cleanName.slice(0, 28).trim() + "..." : cleanName;
      const firstExt = (options[0] && options[0].ext) ? options[0].ext : "mp4";
      qualityFilename.textContent = `${shortName}.${firstExt}`;
      qualityFilename.title = `${cleanName}.${firstExt}`;
      qualityFilename.style.display = "block";
    }
    qualityList.innerHTML = "";

    // Pick best recommended non-bridge video option (prefer 1080p or highest available resolution)
    let bestIdx = -1;
    let bestScore = -1;
    options.forEach((opt, idx) => {
      if (opt.bridge_url || opt.type === "audio") return;
      const hMatch = String(opt.height || opt.label || "").match(/(\d{3,4})p?/i);
      const resNum = hMatch ? parseInt(hMatch[1], 10) : 0;
      let score = resNum > 0 ? (resNum === 1080 ? 5000 : resNum) : 100;
      if (opt.direct_url) score += 50;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    });

    options.forEach((opt, idx) => {
      const item = document.createElement("div");
      item.className = "idm-quality-item";
      item.dataset.fmt = opt.format_id;
      item.dataset.label = opt.label;

      let recTagHtml = "";
      let subHintHtml = "";
      if (idx === bestIdx) {
        recTagHtml = `<span class="idm-rec-tag best">★ Rekomendasi</span>`;
      } else if (opt.bridge_url) {
        recTagHtml = `<span class="idm-rec-tag shield">🛡 Anti-Blokir</span>`;
        subHintHtml = `<span class="idm-rec-sub">Pakai jika unduhan langsung gagal / 403</span>`;
      } else if (opt.type === "audio") {
        recTagHtml = `<span class="idm-rec-tag audio">🎵 Audio</span>`;
      }

      item.innerHTML = `
        <div style="display:flex;flex-direction:column;min-width:0;flex:1;">
          <div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;">
            <span>${opt.label}</span>${recTagHtml}
          </div>
          ${subHintHtml}
        </div>
        <span class="idm-quality-badge">${opt.height || (opt.type === "audio" ? "MP3" : "MP4")}</span>
      `;

      let lastClickTs = 0;
      item.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        const now = Date.now();
        if (now - lastClickTs < 1500) return;
        lastClickTs = now;
        menu.classList.remove("show");

        const chosenUrl = opt.bridge_url || opt.direct_url || opt.stream_url || "";
        const needsBrowserBridgeCdn = /(xvideos-cdn\.com|phncdn\.com|ypncdn\.com|r66nv9ed\.com|playcdn\.de|plontrix\.xyz)/i.test(chosenUrl);
        const useBridgeNow = Boolean(opt.bridge_url || (needsBrowserBridgeCdn && chosenUrl));
        const msgPayload = useBridgeNow
          ? {
              type: "BRIDGE_DOWNLOAD",
              url: chosenUrl,
              filename: (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4",
              referrer: opt.referer || window.location.href,
              is_hls: /\.m3u8(\?|$)/i.test(chosenUrl)
            }
          : opt.direct_url
          ? {
              type: "DIRECT_VIDEO_DOWNLOAD",
              url: opt.direct_url,
              filename: (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4",
              referrer: opt.referer || window.location.href
            }
          : {
              type: "GRAB_MEDIA",
              url: opt.stream_url || targetUrl,
              title: title || document.title || "Video",
              format_id: opt.format_id,
              referer: opt.referer || window.location.href
            };

        try {
          const bridgeFallback = useBridgeNow ? null : (opt.direct_url || opt.stream_url || null);
          chrome.runtime.sendMessage(msgPayload, (resp) => {
            if (resp && resp.success && resp.data && resp.data.download_id) {
              showDownloadProgressPopup(
                resp.data.download_id,
                title || document.title,
                opt.label,
                bridgeFallback,
                useBridgeNow,
                false,
                "",
                resp.data.native_popup !== false
              );
            } else if (resp && resp.offline) {
              alert("Phy Download Manager belum berjalan (port 9614 offline).\nSilakan jalankan Run.bat terlebih dahulu lalu coba lagi.");
            } else {
              alert("Gagal memulai unduhan: " + ((resp && resp.error) || "Pastikan Phy Download Manager aktif di latar belakang."));
            }
          });
        } catch (err) {
          alert("Silakan refresh halaman web ini (tekan F5) agar ekstensi Phy Download Manager dapat tersambung kembali.");
        }
      };

      qualityList.appendChild(item);
    });
  }

  async function extractPageMediaDefinitions() {
    const results = [];
    const seen = new Set();
    const pushItem = (url, qualityVal, formatStr) => {
      if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
      seen.add(url);
      const fmt = String(formatStr || "").toLowerCase();
      const isHls = fmt === "hls" || /\.m3u8(\?|$)/i.test(url);
      const qStr = Array.isArray(qualityVal) ? "" : String(qualityVal || "").replace(/p$/i, "").trim();
      const qNum = /^\d{3,4}$/.test(qStr) ? parseInt(qStr, 10) : 0;
      results.push({
        url,
        kind: isHls ? "HLS (.m3u8)" : "MP4",
        resolution: qNum > 0 ? `${qNum}p` : "",
        qualityNum: qNum,
        title: resolveVideoTitle(videoEl),
        referer: window.location.href
      });
    };

    try {
      const remoteEndpoints = [];
      const scripts = document.querySelectorAll("script");
      for (const sc of scripts) {
        const txt = sc.textContent || "";
        if (!txt.includes("mediaDefinitions") && !txt.includes("videoUrl")) continue;

        const mdMatch = txt.match(/"mediaDefinitions"\s*:\s*(\[[\s\S]*?\])\s*[,}]/);
        if (mdMatch) {
          try {
            const defs = JSON.parse(mdMatch[1]);
            for (const d of defs) {
              const rawUrl = (d && d.videoUrl) ? String(d.videoUrl).replace(/\\\//g, "/") : "";
              if (!rawUrl) continue;
              if (rawUrl.includes("/video/get_media") || d.remote === true) {
                remoteEndpoints.push(rawUrl);
              } else {
                pushItem(rawUrl, d.quality, d.format);
              }
            }
          } catch (e) {}
        }
      }

      for (const ep of remoteEndpoints.slice(0, 3)) {
        try {
          const resp = await fetch(ep, { credentials: "include" });
          if (resp.ok) {
            const data = await resp.json();
            if (Array.isArray(data)) {
              for (const d of data) {
                const rawUrl = (d && d.videoUrl) ? String(d.videoUrl).replace(/\\\//g, "/") : "";
                if (rawUrl) pushItem(rawUrl, d.quality, d.format);
              }
            }
          }
        } catch (e) {}
      }
    } catch (e) {}

    return results;
  }

  function isSegmentOrInitUrl(u) {
    const clean = String(u || "").toLowerCase().split("?")[0];
    const file = clean.split("/").pop() || "";
    return (
      file.startsWith("init-") ||
      file === "init.mp4" ||
      file.startsWith("seg-") ||
      file.startsWith("segment-") ||
      file.startsWith("chunk-") ||
      file.startsWith("frag-")
    );
  }

  function getDirectVideoUrls() {
    const found = [];
    const seen = new Set();
    const add = (u, kind) => {
      if (u && /^https?:\/\//i.test(u) && !isSegmentOrInitUrl(u) && !seen.has(u)) {
        seen.add(u);
        found.push({ url: u, kind });
      }
    };
    if (videoEl) {
      add(videoEl.currentSrc, "MP4");
      add(videoEl.src, "MP4");
      videoEl.querySelectorAll("source").forEach(s => add(s.src, "MP4"));
    }
    try {
      const entries = performance.getEntriesByType("resource") || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const u = entries[i].name;
        const clean = u.toLowerCase().split("?")[0];
        if (clean.endsWith(".m3u8")) add(u, "HLS (.m3u8)");
        else if (clean.endsWith(".mpd")) add(u, "DASH (.mpd)");
        else if (clean.endsWith(".mp4") || clean.endsWith(".webm")) add(u, "MP4");
      }
    } catch (e) {}
    return found;
  }

  function showSniffedFallback(reason) {
    // 1. Always prioritize THIS specific <video> element's own direct https:// src!
    const ownDirect = [];
    if (videoEl) {
      const candidates = [videoEl.currentSrc, videoEl.src];
      videoEl.querySelectorAll("source").forEach(s => candidates.push(s.src));
      for (const u of candidates) {
        if (u && /^https?:\/\//i.test(u) && !ownDirect.some(x => x.url === u)) {
          ownDirect.push({ url: u, kind: "MP4", title: resolveVideoTitle(videoEl), referer: window.location.href });
        }
      }
    }

    chrome.runtime.sendMessage({ type: "GET_SNIFFED_MEDIA" }, async (sniffResp) => {
      const tabMedia = (sniffResp && sniffResp.items) ? sniffResp.items : [];
      let combined = [];

      const isFeedPage = isFeedWithoutPermalink(window.location.href);
      if (ownDirect.length > 0 && isFeedPage) {
        // On TikTok/IG feeds, use ONLY this video element's own URL so adjacent feed videos don't mix
        combined = ownDirect.map(item => {
          const match = tabMedia.find(t => t.url === item.url);
          return match ? { ...match, title: item.title || match.title } : item;
        });
      } else {
        // Merge page-embedded definitions (e.g. 720p/480p/240p) + ownDirect + performance + tab-wide sniffed media
        const pageDefs = await extractPageMediaDefinitions();
        const localMedia = getDirectVideoUrls();
        const seen = new Set();
        const enrichedOwn = ownDirect.map(item => {
          const match = tabMedia.find(t => t.url === item.url);
          return match ? { ...match, title: item.title || match.title } : item;
        });
        for (const item of [...pageDefs, ...enrichedOwn, ...localMedia, ...tabMedia]) {
          if (item.url && !isSegmentOrInitUrl(item.url) && !seen.has(item.url)) {
            seen.add(item.url);
            combined.push(item);
          }
        }
        const getResScore = (it) => {
          if (it.qualityNum) return it.qualityNum;
          const m = String(it.resolution || it.url || "").match(/(?:^|[\/_\-.=x])(2160|1440|1080|720|480|360|240|144)[pP]?(?:[\/_\-.?&]|$)/);
          return m ? parseInt(m[1], 10) : 0;
        };
        combined.sort((a, b) => getResScore(b) - getResScore(a));
      }

      if (combined.length > 0) {
        // Instagram-specific deduplication & metadata cleanup so DASH byte-range chunks
        // don't flood the menu with unlabeled "Video #1..#6 (Direct MP4)" entries
        if (window.location.hostname.includes("instagram.com")) {
          const igDedup = new Map();
          for (const item of combined) {
            const parsed = parseInstagramCdnItem(item);
            if (!parsed) continue;
            if (!igDedup.has(parsed.dedupKey)) {
              igDedup.set(parsed.dedupKey, parsed);
            }
          }
          const igItems = Array.from(igDedup.values());
          if (igItems.length > 0) {
            const videoItems = igItems.filter(x => !x.isAudio);
            const audioItems = igItems.filter(x => x.isAudio);

            // Sort progressive (muxed) first, then highest resolution
            const resNum = (r) => parseInt(String(r || "").replace(/\D/g, ""), 10) || 0;
            videoItems.sort((a, b) => {
              if (a.isProgressive !== b.isProgressive) return a.isProgressive ? -1 : 1;
              return resNum(b.resolution) - resNum(a.resolution);
            });

            // Keep at most 1 entry per distinct resolution (or top 3 if resolution unknown)
            const pickedVideos = [];
            const seenRes = new Set();
            let unknownCount = 0;
            for (const v of videoItems) {
              if (v.resolution) {
                const key = `${v.isProgressive ? "P" : "D"}:${v.resolution}`;
                if (seenRes.has(key)) continue;
                seenRes.add(key);
                pickedVideos.push(v);
              } else if (unknownCount < 2) {
                unknownCount++;
                pickedVideos.push(v);
              }
              if (pickedVideos.length >= 4) break;
            }

            const igOpts = [];
            const bestTitle = resolveVideoTitle(videoEl) || (igItems[0] && igItems[0].title) || "Instagram Video";
            const targetPermalink = resolveVideoUrl(videoEl);
            if (isInstagramPermalinkPath(new URL(targetPermalink).pathname)) {
              igOpts.push({
                label: "Kualitas Terbaik + Audio (yt-dlp)",
                height: "Auto",
                format_id: "bestvideo+bestaudio/b/best",
                stream_url: targetPermalink,
                referer: window.location.href,
                ext: "mp4",
                type: "video"
              });
            }

            pickedVideos.forEach((v, idx) => {
              const resLabel = v.resolution || `Stream #${idx + 1}`;
              const tagParts = [v.codec, v.isDash && !v.isProgressive ? "Video Track" : "MP4"].filter(Boolean).join(" • ");
              igOpts.push({
                label: `${resLabel} (${tagParts})`,
                height: v.resolution || "MP4",
                format_id: "direct",
                direct_url: v.url,
                referer: v.referer || window.location.href,
                ext: "mp4",
                type: "video"
              });
              if (idx === 0) {
                igOpts.push({
                  label: "Browser Bridge (Anti-403)",
                  height: "BRIDGE",
                  format_id: "bridge",
                  bridge_url: v.url,
                  ext: "mp4",
                  type: "video"
                });
              }
            });

            if (audioItems.length > 0) {
              igOpts.push({
                label: "Audio Track (M4A/MP4)",
                height: "AUDIO",
                format_id: "direct",
                direct_url: audioItems[0].url,
                referer: audioItems[0].referer || window.location.href,
                ext: "mp4",
                type: "audio"
              });
            }

            if (igOpts.length > 0) {
              populateOptions(igOpts, bestTitle, targetPermalink);
              return;
            }
          }
        }

        // If we have a sniffed .m3u8 master playlist and page probe failed, probe the .m3u8 directly for all resolutions
        const hlsItem = combined.find(m => m.kind && m.kind.includes("HLS") && m.url && !cachedProbeResults[m.url] && !m._probedHls);
        if (hlsItem && !isFeedPage) {
          hlsItem._probedHls = true;
          chrome.runtime.sendMessage({
            type: "PROBE_MEDIA",
            url: hlsItem.url,
            referer: hlsItem.referer || window.location.href
          }, (hlsResp) => {
            if (hlsResp && hlsResp.success && hlsResp.data && hlsResp.data.success && Array.isArray(hlsResp.data.options) && hlsResp.data.options.length > 1) {
              cachedProbeResults[hlsItem.url] = hlsResp.data;
              const bestTitle = resolveVideoTitle(videoEl) || hlsResp.data.title || "Video";
              populateOptions(hlsResp.data.options, bestTitle, hlsItem.url);
              return;
            }
            renderSniffedList(combined);
          });
          return;
        }
        renderSniffedList(combined);
        return;
      }

      function renderSniffedList(items) {
        const formatSize = (b) => {
          if (!b || b <= 0) return "";
          if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + " MB";
          return Math.round(b / 1024) + " KB";
        };
        const guessResFromUrl = (u) => {
          const m = String(u || "").match(/(?:^|[\/_\-.=])(2160|1440|1080|720|480|360|240|144)[pP](?:[\/_\-.?&]|$)/);
          if (m) return `${m[1]}p`;
          const m2 = String(u || "").match(/[\/_](2160|1440|1080|720|480|360|240|144)[_\/]/);
          return m2 ? `${m2[1]}p` : "";
        };
        const opts = [];
        items.slice(0, 12).forEach((m, idx) => {
          const isStream = m.kind && (m.kind.includes("HLS") || m.kind.includes("DASH"));
          const resPart = m.resolution ? m.resolution : guessResFromUrl(m.url);
          const ratePart = m.bitrateKbps ? `${m.bitrateKbps} kbps` : formatSize(m.sizeBytes);
          const meta = [resPart, ratePart].filter(Boolean).join(" • ");
          const badge = m.resolution
            ? m.resolution.split("x")[1] + "p"
            : (resPart || (isStream ? (m.kind.includes("HLS") ? "HLS" : "DASH") : "MP4"));

          if (isStream) {
            opts.push({
              label: meta ? `${meta} (${m.kind})` : `Stream #${idx + 1} (${m.kind})`,
              height: badge,
              format_id: "bestvideo+bestaudio/b/best",
              stream_url: m.url,
              referer: m.referer || window.location.href,
              type: "video"
            });
            if (idx === 0 && m.kind.includes("HLS")) {
              opts.push({
                label: `HLS via Browser Bridge (Anti-403)`,
                height: "BRIDGE",
                format_id: "bridge",
                bridge_url: m.url,
                type: "video"
              });
            }
          } else {
            opts.push({
              label: meta ? `MP4 (${meta})` : `Video #${idx + 1} (Direct MP4)`,
              height: badge,
              format_id: "direct",
              direct_url: m.url,
              referer: m.referer || window.location.href,
              type: "video"
            });
            if (idx === 0) {
              opts.push({
                label: `Browser Bridge (Anti-403)`,
                height: "BRIDGE",
                format_id: "bridge",
                bridge_url: m.url,
                type: "video"
              });
            }
          }
        });
        const bestTitle = resolveVideoTitle(videoEl) || (items[0] && items[0].title) || "Video";
        populateOptions(opts, bestTitle, items[0].url);
      }

      const targetUrl = resolveVideoUrl(videoEl);
      qualityList.innerHTML = `
        <div class="idm-quality-loading" style="flex-direction: column; gap: 6px; padding: 10px; text-align: center; color: #dc2626;">
          <span style="font-size: 11px; line-height: 1.3;">${reason}</span>
          <button class="idm-btn-retry" style="padding: 4px 10px; font-size: 11px; border: 1px solid #cbd5e1; border-radius: 4px; background: #fff; color: #1e293b; cursor: pointer;">Coba Lagi</button>
        </div>
      `;
      const retryBtn = qualityList.querySelector(".idm-btn-retry");
      if (retryBtn) {
        retryBtn.onclick = (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          delete cachedProbeResults[targetUrl];
          fetchQualities();
        };
      }
    });
  }

  function fetchQualities() {
    const targetUrl = resolveVideoUrl(videoEl);
    if (isFeedWithoutPermalink(targetUrl)) {
      // On TikTok/IG feeds without a specific post permalink, use this <video>'s own stream directly
      showSniffedFallback("Gunakan stream langsung dari video ini");
      return;
    }
    if (cachedProbeResults[targetUrl]) {
      populateOptions(cachedProbeResults[targetUrl].options, cachedProbeResults[targetUrl].title, targetUrl);
      return;
    }

    qualityList.innerHTML = `<div class="idm-quality-loading"><span>Memeriksa resolusi yang tersedia...</span></div>`;

    try {
      chrome.runtime.sendMessage({
        type: "PROBE_MEDIA",
        url: targetUrl,
        referer: window.location.href
      }, (resp) => {
        if (resp && resp.success && resp.data && resp.data.success && Array.isArray(resp.data.options) && resp.data.options.length > 0) {
          cachedProbeResults[targetUrl] = resp.data;
          populateOptions(resp.data.options, resp.data.title, targetUrl);
        } else {
          const reason = (resp && resp.offline)
            ? "Phy Download Manager tidak aktif (jalankan Run.bat)"
            : ((resp && resp.data && resp.data.error) || (resp && resp.error) || "Gagal memuat resolusi yang tersedia");
          showSniffedFallback(reason);
        }
      });
    } catch (err) {
      alert("Silakan refresh halaman web ini (tekan F5) untuk memuat ekstensi yang baru diperbarui.");
    }
  }

  // Toggle quality menu (skip if user just finished dragging)
  mainBtn.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (justDragged) return;
    const isShowing = menu.classList.contains("show");
    if (!isShowing) {
      closeAllQualityMenus(panel);
      menu.classList.add("show");
      fetchQualities();
    } else {
      menu.classList.remove("show");
    }
  };

  // Close menu when clicking outside
  document.addEventListener("click", (e) => {
    if (!panel.contains(e.target)) {
      menu.classList.remove("show");
    }
  });

  // Close button hides panel for this specific video
  btnClose.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    menu.classList.remove("show");
    dismissedVideos.add(videoEl);
    panel.style.display = "none";
  };

  // Help button
  btnHelp.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    alert("Phy Download Manager Video Grabber:\nKlik tombol ini untuk melihat resolusi yang tersedia dan unduh langsung dengan dialog progres real-time.");
  };

  return panel;
}

function collectAllVideos(root = document, found = []) {
  if (!root) return found;
  try {
    root.querySelectorAll("video").forEach(v => found.push(v));
    root.querySelectorAll("*").forEach(el => {
      if (el.shadowRoot) {
        collectAllVideos(el.shadowRoot, found);
      }
    });
  } catch (e) {}
  return found;
}

const registeredDomUrls = new Set();

function scanDomForMedia() {
  const discovered = [];
  const seen = new Set();
  const pageTitle = document.title || "Video";
  const pageUrl = window.location.href;

  const addUrl = (rawUrl, titleHint = "") => {
    if (!rawUrl || typeof rawUrl !== "string") return;
    let absUrl = rawUrl.trim();
    if (absUrl.startsWith("//")) absUrl = window.location.protocol + absUrl;
    if (!/^https?:\/\//i.test(absUrl)) return;
    if (seen.has(absUrl)) return;
    seen.add(absUrl);
    discovered.push({
      url: absUrl,
      title: titleHint || pageTitle,
      referer: pageUrl
    });
  };

  // 1. All <video> (including Shadow DOM) and <source> tags
  for (const v of collectAllVideos()) {
    addUrl(v.currentSrc);
    addUrl(v.src);
    addUrl(v.dataset && (v.dataset.src || v.dataset.videoUrl || v.dataset.stream));
    v.querySelectorAll("source").forEach(s => {
      addUrl(s.src);
      addUrl(s.dataset && s.dataset.src);
    });
  }

  // 2. OpenGraph & Twitter meta video tags
  document.querySelectorAll(
    'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]'
  ).forEach(m => addUrl(m.getAttribute("content")));

  // 3. JSON-LD structured data contentUrl
  document.querySelectorAll('script[type="application/ld+json"]').forEach(sc => {
    try {
      const txt = sc.textContent || "";
      const matches = txt.matchAll(/"contentUrl"\s*:\s*"(https?:[^"]+)"/gi);
      for (const m of matches) {
        addUrl(m[1].replace(/\\\//g, "/"));
      }
    } catch (e) {}
  });

  // 4. Links / data attributes pointing directly to .m3u8, .mpd, .mp4, .webm, .mkv
  document.querySelectorAll("a[href], [data-src], [data-video], [data-url]").forEach(el => {
    const cand = el.getAttribute("href") || el.getAttribute("data-src") || el.getAttribute("data-video") || el.getAttribute("data-url") || "";
    const clean = cand.toLowerCase().split("?")[0];
    if (/\.(m3u8|mpd|mp4|webm|mkv|mov)$/.test(clean)) {
      addUrl(cand);
    }
  });

  // 5. Inline scripts containing .m3u8 / .mpd / .mp4 URLs
  // Skip on Instagram because Relay JSON embeds dozens of DASH/other-feed .mp4 URLs
  if (!window.location.hostname.includes("instagram.com")) {
    document.querySelectorAll("script:not([src])").forEach(sc => {
      const txt = sc.textContent || "";
      if (txt.length > 200000 || (!txt.includes(".m3u8") && !txt.includes(".mpd") && !txt.includes(".mp4"))) return;
      const matches = txt.matchAll(/https?:\\?\/\\?\/[^\s"'<>\\)]+\.(?:m3u8|mpd|mp4)(?:\?[^\s"'<>\\)]*)?/gi);
      for (const m of matches) {
        addUrl(m[0].replace(/\\\//g, "/"));
      }
    });
  }

  const newItems = discovered.filter(item => !registeredDomUrls.has(item.url));
  if (newItems.length > 0) {
    newItems.forEach(item => registeredDomUrls.add(item.url));
    try {
      chrome.runtime.sendMessage({ type: "REGISTER_DOM_MEDIA", items: newItems });
    } catch (e) {}
  }
  return discovered;
}

function isVideoVisible(v, vw, vh) {
  if (dismissedVideos.has(v)) return false;
  if (v.dataset && v.dataset.noGrabber === "true") return false;
  const st = window.getComputedStyle(v);
  if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) < 0.1) {
    return false;
  }
  const rect = v.getBoundingClientRect();
  if (rect.width < 160 || rect.height < 100) return false;

  const visW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
  const visH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
  const visArea = visW * visH;
  const totalArea = rect.width * rect.height;
  if (visArea < Math.min(160 * 100 * 0.25, totalArea * 0.2)) return false;

  // Ensure another <video> isn't stacked on top of this one at its center
  const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2));
  const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2));
  try {
    const stack = document.elementsFromPoint(cx, cy);
    for (const el of stack) {
      if (el === v) break;
      if (el.tagName === "VIDEO" && el !== v) {
        return false;
      }
    }
  } catch (e) {}

  return true;
}

function positionFloatingPanels() {
  // Remove any legacy badges
  document.querySelectorAll(".apexget-video-badge").forEach(el => el.remove());

  const mountRoot = document.fullscreenElement || document.body;
  if (!mountRoot) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const videos = collectAllVideos();
  const activeSet = new Set();

  for (const v of videos) {
    let panel = videoPanels.get(v);
    const menu = panel ? panel.querySelector(".idm-quality-menu") : null;
    const isMenuOpen = menu && menu.classList.contains("show");

    if (!isMenuOpen && !isVideoVisible(v, vw, vh)) {
      if (panel) panel.style.display = "none";
      continue;
    }

    activeSet.add(v);
    if (!panel) {
      panel = createIDMPanel(v);
      videoPanels.set(v, panel);
    }
    if (panel.parentElement !== mountRoot) {
      mountRoot.appendChild(panel);
    }

    // Reset menu if this <video> element swapped its src while scrolling (virtual scroller)
    const curVideoSrc = v.currentSrc || v.src || "";
    if (panel.dataset.lastVideoSrc !== undefined && panel.dataset.lastVideoSrc !== curVideoSrc) {
      if (menu) menu.classList.remove("show");
    }
    panel.dataset.lastVideoSrc = curVideoSrc;

    const rect = v.getBoundingClientRect();
    panel.style.display = "inline-flex";

    const panelW = panel.offsetWidth || 130;
    const hasCustomPos = panel.dataset.dragOffX !== undefined && panel.dataset.dragOffY !== undefined;
    const rawTop = hasCustomPos ? rect.top + parseFloat(panel.dataset.dragOffY) : rect.top + 10;
    const rawLeft = hasCustomPos ? rect.left + parseFloat(panel.dataset.dragOffX) : rect.right - panelW - 10;
    const top = Math.max(8, Math.min(vh - 40, rawTop));
    const left = Math.max(8, Math.min(vw - panelW - 8, rawLeft));

    panel.style.top = `${Math.round(top)}px`;
    panel.style.left = `${Math.round(left)}px`;
  }

  // Clean up panels for videos removed from DOM or no longer visible
  for (const [v, panel] of videoPanels.entries()) {
    if (!document.contains(v)) {
      panel.remove();
      videoPanels.delete(v);
    } else if (!activeSet.has(v)) {
      panel.style.display = "none";
    }
  }
}

// Re-position on scroll, resize, fullscreen change, and DOM updates
let repositionScheduled = false;
function scheduleReposition() {
  if (repositionScheduled) return;
  repositionScheduled = true;
  requestAnimationFrame(() => {
    repositionScheduled = false;
    positionFloatingPanels();
  });
}

window.addEventListener("scroll", scheduleReposition, true);
window.addEventListener("resize", scheduleReposition);
document.addEventListener("fullscreenchange", scheduleReposition);
window.addEventListener("yt-navigate-finish", () => setTimeout(scheduleReposition, 400));

const observer = new MutationObserver(scheduleReposition);
observer.observe(document.body, { childList: true, subtree: true });

// Periodic lightweight check for video layout shifts & DOM media
setInterval(() => {
  positionFloatingPanels();
  scanDomForMedia();
}, 1200);
positionFloatingPanels();
scanDomForMedia();

// Allow popup/background to trigger a manual page scan or download progress popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "SCAN_PAGE_MEDIA") {
    const items = scanDomForMedia();
    sendResponse({ success: true, count: items.length });
    return false;
  }
  if (message.type === "SHOW_DOWNLOAD_PROGRESS" && message.download_id) {
    showDownloadProgressPopup(
      message.download_id,
      message.title || document.title || "File Download",
      message.quality || "Direct",
      null,
      false,
      Boolean(message.wait_confirm),
      message.source_url || ""
    );
    sendResponse({ success: true });
    return false;
  }
});
