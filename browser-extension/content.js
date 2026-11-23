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
  if (popupInterval) clearInterval(popupInterval);

  activePopupDownloadId = downloadId;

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
      <button class="idm-popup-close" title="Tutup Dialog">&times;</button>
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
      <button class="idm-btn" id="idmBtnOpenFolder" style="display: none;">Buka Folder</button>
      <button class="idm-btn primary" id="idmBtnClosePopup">Tutup</button>
    </div>
  `;

  document.body.appendChild(popup);

  const btnClose = popup.querySelector(".idm-popup-close");
  const btnCloseFooter = popup.querySelector("#idmBtnClosePopup");
  const btnOpenFolder = popup.querySelector("#idmBtnOpenFolder");

  function closePopup() {
    if (popupInterval) clearInterval(popupInterval);
    popup.remove();
  }

  btnClose.onclick = (e) => { e.stopPropagation(); closePopup(); };
  btnCloseFooter.onclick = (e) => { e.stopPropagation(); closePopup(); };
  btnOpenFolder.onclick = (e) => {
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: "OPEN_FOLDER", download_id: downloadId });
    } catch (err) {}
  };

  // Poll progress every 800ms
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

        if (fillEl) fillEl.style.width = pct + "%";
        if (pctEl) pctEl.textContent = pct + "%";

        if (item.speed_str && speedEl) {
          speedEl.textContent = item.speed_str;
        }

        if (item.downloaded_bytes > 0 && sizeEl) {
          const totalStr = item.total_bytes > 0 ? formatBytes(item.total_bytes) : "Unknown";
          sizeEl.textContent = `${formatBytes(item.downloaded_bytes)} / ${totalStr}`;
        }

        if (item.status === "completed" || pct >= 100) {
          if (statusEl) {
            statusEl.textContent = "Download Selesai (100%)";
            statusEl.style.color = "#16a34a";
            statusEl.style.fontWeight = "700";
          }
          if (fillEl) fillEl.classList.add("completed");
          if (btnOpenFolder) btnOpenFolder.style.display = "inline-block";
          clearInterval(popupInterval);
        } else if (item.status === "downloading") {
          if (statusEl) statusEl.textContent = "Sedang Mengunduh...";
        } else if (item.status === "error") {
          if (statusEl) {
            statusEl.textContent = "Gagal: " + (item.error_message || "Terjadi kesalahan");
            statusEl.style.color = "#dc2626";
          }
          clearInterval(popupInterval);
        }
      });
    } catch (e) {
      clearInterval(popupInterval);
    }
  }, 800);
}

// ============================================
// --- Floating IDM Grabber Panel Component ---
// ============================================
function createIDMPanel(targetContainer) {
  const panel = document.createElement("div");
  panel.className = "idm-video-panel";
  panel.title = "Unduh video ini dengan ApexGet Download Manager";

  panel.innerHTML = `
    <div class="idm-panel-main">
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

  // Prevent parent click hijacking without stopping child events
  panel.addEventListener('click', (e) => {
    e.stopPropagation();
  });
  panel.addEventListener('mousedown', (e) => {
    e.stopPropagation();
  });

  function populateOptions(options, title) {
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

        try {
          chrome.runtime.sendMessage({
            type: "GRAB_MEDIA",
            url: window.location.href,
            title: title || document.title || "Video",
            format_id: opt.format_id
          }, (resp) => {
            if (resp && resp.success && resp.data && resp.data.download_id) {
              showDownloadProgressPopup(resp.data.download_id, title || document.title, opt.label);
            } else {
              alert("Gagal memulai unduhan. Pastikan ApexGet Desktop aktif di latar belakang.");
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
    const currentUrl = window.location.href;
    if (cachedProbeResults[currentUrl]) {
      populateOptions(cachedProbeResults[currentUrl].options, cachedProbeResults[currentUrl].title);
      return;
    }

    qualityList.innerHTML = `<div class="idm-quality-loading"><span>Memeriksa resolusi yang tersedia...</span></div>`;

    try {
      chrome.runtime.sendMessage({
        type: "PROBE_MEDIA",
        url: currentUrl
      }, (resp) => {
        if (resp && resp.success && resp.data && resp.data.options) {
          cachedProbeResults[currentUrl] = resp.data;
          populateOptions(resp.data.options, resp.data.title);
        } else {
          // Fallback default options if offline or error
          const defaultOptions = [
            { label: "Kualitas Terbaik (Full HD / Auto)", height: "Auto", format_id: "bestvideo+bestaudio/b/best" },
            { label: "1080p (MP4 Full HD)", height: "1080p", format_id: "bestvideo[height<=1080]+bestaudio/best[height<=1080]/b/best" },
            { label: "720p (MP4 HD)", height: "720p", format_id: "bestvideo[height<=720]+bestaudio/best[height<=720]/b/best" },
            { label: "480p (MP4 SD)", height: "480p", format_id: "bestvideo[height<=480]+bestaudio/best[height<=480]/b/best" },
            { label: "360p (MP4 SD)", height: "360p", format_id: "bestvideo[height<=360]+bestaudio/best[height<=360]/b/best" },
            { label: "Audio Saja (MP3)", height: "MP3", format_id: "bestaudio/best" }
          ];
          populateOptions(defaultOptions, document.title);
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
  document.addEventListener("click", () => {
    menu.classList.remove("show");
  });

  // Close button hides panel
  btnClose.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    panel.style.display = "none";
  };

  // Help button
  btnHelp.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    alert("ApexGet Video Grabber:\nKlik tombol ini untuk melihat resolusi yang tersedia (1080p, 720p, 480p, 360p, MP3) dan unduh langsung dengan dialog progres real-time.");
  };

  return panel;
}

// Injects the grabber on the top stacking level of the player
function attachGrabber() {
  // Remove any legacy blue badge elements if present
  document.querySelectorAll(".apexget-video-badge").forEach(el => el.remove());

  // Check for YouTube player
  const ytPlayer = document.getElementById("movie_player") || document.querySelector(".html5-video-player");
  if (ytPlayer) {
    if (!ytPlayer.querySelector(".idm-video-panel")) {
      const panel = createIDMPanel(ytPlayer);
      ytPlayer.appendChild(panel);
    }
    return;
  }

  // Generic HTML5 video players
  const videos = document.querySelectorAll("video");
  videos.forEach((video) => {
    if (video.dataset.apexGrabberInjected) return;
    video.dataset.apexGrabberInjected = "true";

    let host = video.closest(".player-container, .video-player, .vjs-player") || video.parentElement;
    if (host) {
      const pos = window.getComputedStyle(host).position;
      if (pos === "static") {
        host.style.position = "relative";
      }
      if (!host.querySelector(".idm-video-panel")) {
        const panel = createIDMPanel(host);
        host.appendChild(panel);
      }
    }
  });
}

// Observe DOM for dynamic page navigation
const observer = new MutationObserver(() => {
  attachGrabber();
});
observer.observe(document.body, { childList: true, subtree: true });

// Listen for YouTube SPA navigation events
window.addEventListener("yt-navigate-finish", () => {
  setTimeout(attachGrabber, 500);
});

attachGrabber();
