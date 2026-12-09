// ApexGet Classic IDM Floating Grabber & Real-Time Progress Popup v1.0.1
console.log("[ApexGet] IDM Floating Grabber v1.0.1 loaded.");

let cachedProbeResults = {};
let activePopupDownloadId = null;
let popupInterval = null;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

// ============================================
// --- In-Page IDM Download Progress Popup ---
// ============================================
function showDownloadProgressPopup(downloadId, title, qualityLabel) {
  const existing = document.getElementById("apexget-download-popup");
  if (existing) existing.remove();
  const existingTray = document.getElementById("apexget-download-tray");
  if (existingTray) existingTray.remove();
  if (popupInterval) clearInterval(popupInterval);

  activePopupDownloadId = downloadId;
  let isPaused = false;
  let isMinimized = false;

  const popup = document.createElement("div");
  popup.id = "apexget-download-popup";
  popup.className = "idm-popup-overlay";
  popup.innerHTML = `
    <div class="idm-popup-header">
      <div class="idm-popup-title">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
          <polygon points="3,2 14,8 3,14" fill="#16a34a" />
        </svg>
        <span>ApexGet - Download Progress</span>
      </div>
      <div class="idm-popup-header-btns">
        <button class="idm-popup-min" title="Minimize ke Tray">&minus;</button>
        <button class="idm-popup-close" title="Tutup Dialog">&times;</button>
      </div>
    </div>
    <div class="idm-popup-body">
      <div class="idm-popup-fileinfo">
        <div class="idm-popup-filename" title="${title}">${title}</div>
        <div class="idm-popup-statusline">
          <span id="idmPopupStatus">Menghubungkan...</span>
          <span id="idmPopupPercent" style="font-weight: 700; color: #2563eb;">0%</span>
        </div>
      </div>
      <div class="idm-popup-progressbar-bg">
        <div id="idmPopupProgressFill" class="idm-popup-progressbar-fill"></div>
      </div>
      <div class="idm-popup-metrics">
        <div class="idm-metric-item">
          <span class="idm-metric-label">Ukuran / Terunduh:</span>
          <span class="idm-metric-val" id="idmPopupSize">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Kecepatan Transfer:</span>
          <span class="idm-metric-val" id="idmPopupSpeed" style="color: #0284c7;">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Sisa Waktu (ETA):</span>
          <span class="idm-metric-val" id="idmPopupETA">-</span>
        </div>
        <div class="idm-metric-item">
          <span class="idm-metric-label">Kualitas:</span>
          <span class="idm-metric-val">${qualityLabel}</span>
        </div>
      </div>
    </div>
    <div class="idm-popup-footer">
      <button class="idm-btn warning" id="idmBtnPause">Pause</button>
      <button class="idm-btn danger" id="idmBtnStop">Stop</button>
      <button class="idm-btn" id="idmBtnOpenFolder" style="display: none;">Buka Folder</button>
      <button class="idm-btn primary" id="idmBtnClosePopup">Tutup</button>
    </div>
  `;

  // Mini tray pill (shown when minimized)
  const tray = document.createElement("div");
  tray.id = "apexget-download-tray";
  tray.className = "idm-tray-pill";
  tray.style.setProperty("display", "none", "important");
  tray.title = "Klik untuk membuka kembali progres unduhan";
  tray.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style="flex-shrink:0;">
      <polygon points="3,2 14,8 3,14" fill="#16a34a" />
    </svg>
    <div class="idm-tray-info">
      <div class="idm-tray-top">
        <span class="idm-tray-title">${title}</span>
        <span id="idmTrayPercent">0%</span>
      </div>
      <div class="idm-tray-bar-bg">
        <div id="idmTrayBarFill" class="idm-tray-bar-fill"></div>
      </div>
    </div>
  `;

  document.body.appendChild(popup);
  document.body.appendChild(tray);

  const btnMin = popup.querySelector(".idm-popup-min");
  const btnClose = popup.querySelector(".idm-popup-close");
  const btnCloseFooter = popup.querySelector("#idmBtnClosePopup");
  const btnPause = popup.querySelector("#idmBtnPause");
  const btnStop = popup.querySelector("#idmBtnStop");
  const btnOpenFolder = popup.querySelector("#idmBtnOpenFolder");

  function closePopup() {
    if (popupInterval) clearInterval(popupInterval);
    popup.remove();
    tray.remove();
  }

  function minimizeToTray() {
    isMinimized = true;
    popup.style.setProperty("display", "none", "important");
    tray.style.setProperty("display", "flex", "important");
  }

  function restoreFromTray() {
    isMinimized = false;
    tray.style.setProperty("display", "none", "important");
    popup.style.setProperty("display", "flex", "important");
  }

  btnMin.onclick = (e) => { e.stopPropagation(); minimizeToTray(); };
  tray.onclick = (e) => { e.stopPropagation(); restoreFromTray(); };
  btnClose.onclick = (e) => { e.stopPropagation(); closePopup(); };
  btnCloseFooter.onclick = (e) => { e.stopPropagation(); closePopup(); };

  btnPause.onclick = (e) => {
    e.stopPropagation();
    const statusEl = document.getElementById("idmPopupStatus");
    const fillEl = document.getElementById("idmPopupProgressFill");
    const trayFill = document.getElementById("idmTrayBarFill");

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
        startPolling();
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

  btnOpenFolder.onclick = (e) => {
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: "OPEN_FOLDER", download_id: downloadId });
    } catch (err) {}
  };

  // Poll progress every 800ms
  function startPolling() {
    if (popupInterval) clearInterval(popupInterval);
    popupInterval = setInterval(() => {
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

        const statusEl = document.getElementById("idmPopupStatus");
        const pctEl = document.getElementById("idmPopupPercent");
        const fillEl = document.getElementById("idmPopupProgressFill");
        const sizeEl = document.getElementById("idmPopupSize");
        const speedEl = document.getElementById("idmPopupSpeed");
        const etaEl = document.getElementById("idmPopupETA");
        const trayPct = document.getElementById("idmTrayPercent");
        const trayFill = document.getElementById("idmTrayBarFill");

        if (fillEl) fillEl.style.setProperty("width", pct + "%", "important");
        if (pctEl) pctEl.textContent = pct + "%";
        if (trayFill) trayFill.style.setProperty("width", pct + "%", "important");
        if (trayPct) trayPct.textContent = pct + "%";

        if (item.speed_str && speedEl) {
          speedEl.textContent = item.status === "paused" ? "0 KB/s" : item.speed_str;
        }
        if (item.eta_str && etaEl) {
          etaEl.textContent = item.status === "paused" ? "-" : item.eta_str;
        }

        if (item.downloaded_bytes > 0 && sizeEl) {
          const totalStr = item.total_bytes > 0 ? formatBytes(item.total_bytes) : "Unknown";
          sizeEl.textContent = `${formatBytes(item.downloaded_bytes)} / ${totalStr}`;
        }

        if (item.status === "completed") {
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
          if (btnOpenFolder) btnOpenFolder.style.display = "inline-block";
          clearInterval(popupInterval);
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
          if (statusEl) {
            statusEl.textContent = "Gagal: " + (item.error_message || "Terjadi kesalahan");
            statusEl.style.color = "#dc2626";
          }
          if (btnPause) btnPause.textContent = "Coba Lagi";
          isPaused = true;
          clearInterval(popupInterval);
        }
      });
    } catch (e) {
      clearInterval(popupInterval);
    }
  }, 800);
  }
  startPolling();
}

// ============================================
// --- Floating IDM Grabber Panel Component ---
// ============================================
let floatingPanel = null;
let currentVideoEl = null;
let dismissedVideos = new WeakSet();

function resolveVideoUrl(videoEl) {
  const href = window.location.href;
  const host = window.location.hostname;

  // On Instagram feed/profile, try to find the specific post/reel permalink around the video
  if (host.includes("instagram.com") && !/\/(p|reel|reels|tv)\//.test(window.location.pathname)) {
    const container = videoEl ? (videoEl.closest("article") || videoEl.closest("div[role='presentation']") || videoEl.parentElement) : null;
    if (container) {
      const link = container.querySelector('a[href*="/reel/"], a[href*="/p/"], a[href*="/tv/"]');
      if (link && link.href) {
        return link.href;
      }
    }
  }
  return href;
}

function createIDMPanel() {
  const panel = document.createElement("div");
  panel.className = "idm-video-panel";
  panel.style.display = "none";

  panel.innerHTML = `
    <div class="idm-panel-main" title="Unduh video ini dengan ApexGet Download Manager">
      <div class="idm-panel-icon">
        <svg viewBox="0 0 16 16" fill="none">
          <defs>
            <linearGradient id="idmGreenGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#4ade80" />
              <stop offset="100%" stop-color="#16a34a" />
            </linearGradient>
          </defs>
          <polygon points="3,2 14,8 3,14" fill="url(#idmGreenGrad)" stroke="#15803d" stroke-width="1.2" stroke-linejoin="round" />
        </svg>
      </div>
      <span class="idm-panel-text">Download this video</span>
    </div>
    <div class="idm-panel-divider"></div>
    <button class="idm-panel-btn help" title="Bantuan / Informasi">?</button>
    <button class="idm-panel-btn close" title="Tutup panel ini">&times;</button>
    <div class="idm-quality-menu">
      <div class="idm-quality-header">
        <span>Resolusi Video:</span>
        <span style="font-size: 9.5px; color: #64748b; font-weight: normal;">(ApexGet)</span>
      </div>
      <div class="idm-quality-list">
        <div class="idm-quality-loading">
          <span>Memeriksa resolusi...</span>
        </div>
      </div>
    </div>
  `;

  const mainBtn = panel.querySelector(".idm-panel-main");
  const menu = panel.querySelector(".idm-quality-menu");
  const qualityList = panel.querySelector(".idm-quality-list");
  const btnClose = panel.querySelector(".idm-panel-btn.close");
  const btnHelp = panel.querySelector(".idm-panel-btn.help");

  // Prevent site click/pointer hijacking
  ["click", "mousedown", "mouseup", "pointerdown", "pointerup"].forEach((evt) => {
    panel.addEventListener(evt, (e) => {
      e.stopPropagation();
    });
  });

  function populateOptions(options, title, targetUrl) {
    qualityList.innerHTML = "";
    options.forEach(opt => {
      const item = document.createElement("div");
      item.className = "idm-quality-item";
      item.dataset.fmt = opt.format_id;
      item.dataset.label = opt.label;
      item.innerHTML = `
        <span>${opt.label}</span>
        <span class="idm-quality-badge">${opt.height || (opt.type === "audio" ? "MP3" : "MP4")}</span>
      `;

      item.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        menu.classList.remove("show");

        const msgPayload = opt.direct_url
          ? {
              type: "DIRECT_VIDEO_DOWNLOAD",
              url: opt.direct_url,
              filename: (title || "video").replace(/[\\/*?:"<>|]/g, "_").slice(0, 80) + ".mp4",
              referrer: window.location.href
            }
          : {
              type: "GRAB_MEDIA",
              url: targetUrl,
              title: title || document.title || "Video",
              format_id: opt.format_id
            };

        try {
          chrome.runtime.sendMessage(msgPayload, (resp) => {
            if (resp && resp.success && resp.data && resp.data.download_id) {
              showDownloadProgressPopup(resp.data.download_id, title || document.title, opt.label);
            } else if (resp && resp.offline) {
              alert("ApexGet Desktop belum berjalan (port 9614 offline).\nSilakan jalankan Run.bat terlebih dahulu lalu coba lagi.");
            } else {
              alert("Gagal memulai unduhan: " + ((resp && resp.error) || "Pastikan ApexGet Desktop aktif di latar belakang."));
            }
          });
        } catch (err) {
          alert("Silakan refresh halaman web ini (tekan F5) agar ekstensi ApexGet dapat tersambung kembali.");
        }
      };

      qualityList.appendChild(item);
    });
  }

  function fetchQualities() {
    const targetUrl = resolveVideoUrl(currentVideoEl);
    if (cachedProbeResults[targetUrl]) {
      populateOptions(cachedProbeResults[targetUrl].options, cachedProbeResults[targetUrl].title, targetUrl);
      return;
    }

    qualityList.innerHTML = `<div class="idm-quality-loading"><span>Memeriksa resolusi yang tersedia...</span></div>`;

    try {
      chrome.runtime.sendMessage({
        type: "PROBE_MEDIA",
        url: targetUrl
      }, (resp) => {
        if (resp && resp.success && resp.data && resp.data.success && Array.isArray(resp.data.options) && resp.data.options.length > 0) {
          cachedProbeResults[targetUrl] = resp.data;
          populateOptions(resp.data.options, resp.data.title, targetUrl);
        } else {
          // If the <video> element itself has a direct https:// src, offer it as fallback!
          const directSrc = currentVideoEl && (currentVideoEl.currentSrc || currentVideoEl.src);
          if (directSrc && /^https?:\/\//i.test(directSrc)) {
            const directOpts = [{
              label: "Video Langsung (Direct MP4)",
              height: "MP4",
              format_id: "direct",
              direct_url: directSrc,
              type: "video"
            }];
            populateOptions(directOpts, document.title || "Video", targetUrl);
            return;
          }

          const reason = (resp && resp.offline)
            ? "ApexGet Desktop tidak aktif (jalankan Run.bat)"
            : ((resp && resp.data && resp.data.error) || (resp && resp.error) || "Gagal memuat resolusi yang tersedia");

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
        }
      });
    } catch (err) {
      alert("Silakan refresh halaman web ini (tekan F5) untuk memuat ekstensi yang baru diperbarui.");
    }
  }

  // Toggle quality menu
  mainBtn.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    const isShowing = menu.classList.contains("show");
    if (!isShowing) {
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

  // Close button hides panel for current video
  btnClose.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    menu.classList.remove("show");
    if (currentVideoEl) {
      dismissedVideos.add(currentVideoEl);
    }
    panel.style.display = "none";
  };

  // Help button
  btnHelp.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    alert("ApexGet Video Grabber:\nKlik tombol ini untuk melihat resolusi yang tersedia dan unduh langsung dengan dialog progres real-time.");
  };

  return panel;
}

function getBestVisibleVideo() {
  const videos = Array.from(document.querySelectorAll("video"));
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let best = null;
  let bestScore = 0;

  for (const v of videos) {
    if (dismissedVideos.has(v)) continue;
    const rect = v.getBoundingClientRect();
    if (rect.width < 180 || rect.height < 120) continue;

    // Calculate visible intersection area with viewport
    const visW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const visArea = visW * visH;
    if (visArea < 180 * 120 * 0.25) continue;

    // Prefer playing videos over paused ones
    const playingBoost = (!v.paused && !v.ended && v.readyState >= 2) ? 2.0 : 1.0;
    const score = visArea * playingBoost;
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

function positionFloatingPanel() {
  // Remove any legacy inline panels
  document.querySelectorAll(".apexget-video-badge").forEach(el => el.remove());

  const mountRoot = document.fullscreenElement || document.body;
  if (!mountRoot) return;

  if (!floatingPanel) {
    floatingPanel = createIDMPanel();
  }
  if (floatingPanel.parentElement !== mountRoot) {
    mountRoot.appendChild(floatingPanel);
  }

  const menu = floatingPanel.querySelector(".idm-quality-menu");
  const isMenuOpen = menu && menu.classList.contains("show");

  // Keep tracking current video while dropdown menu is open
  let targetVideo = isMenuOpen && currentVideoEl && document.contains(currentVideoEl)
    ? currentVideoEl
    : getBestVisibleVideo();

  if (!targetVideo) {
    if (!isMenuOpen) {
      floatingPanel.style.display = "none";
      currentVideoEl = null;
    }
    return;
  }

  currentVideoEl = targetVideo;
  const rect = targetVideo.getBoundingClientRect();
  floatingPanel.style.display = "inline-flex";

  const panelW = floatingPanel.offsetWidth || 185;
  const top = Math.max(8, Math.min(window.innerHeight - 40, rect.top + 12));
  const left = Math.max(8, Math.min(window.innerWidth - panelW - 8, rect.right - panelW - 12));

  floatingPanel.style.top = `${Math.round(top)}px`;
  floatingPanel.style.left = `${Math.round(left)}px`;
}

// Re-position on scroll, resize, fullscreen change, and DOM updates
let repositionScheduled = false;
function scheduleReposition() {
  if (repositionScheduled) return;
  repositionScheduled = true;
  requestAnimationFrame(() => {
    repositionScheduled = false;
    positionFloatingPanel();
  });
}

window.addEventListener("scroll", scheduleReposition, true);
window.addEventListener("resize", scheduleReposition);
document.addEventListener("fullscreenchange", scheduleReposition);
window.addEventListener("yt-navigate-finish", () => setTimeout(scheduleReposition, 400));

const observer = new MutationObserver(scheduleReposition);
observer.observe(document.body, { childList: true, subtree: true });

// Periodic lightweight check for video play/layout shifts (e.g. Instagram Reels / YouTube SPA)
setInterval(positionFloatingPanel, 600);
positionFloatingPanel();
