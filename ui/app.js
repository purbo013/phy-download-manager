// State
let downloads = [];
let currentCategory = "all";
let selectedDownloadId = null;
let currentDetailId = null;
let ws = null;
let probeResultData = null;
let searchQuery = "";
let notifyOnComplete = true;
let notifyModeSetting = "notification";
let showProgressWindowSetting = true;
let hasNativePopup = false;
let doubleClickAction = localStorage.getItem("phy_dblclick") || "open";
let contextTargetId = null;
let dateFilterPeriod = "all"; // day | week | month | year | all
let dateFilterOffset = 0; // 0 = current, -1 = previous, etc.
let currentPage = 1;
let pageSize = 15;

function notifyDownloadComplete(filename) {
  if (!notifyOnComplete || !("Notification" in window)) return;
  if (Notification.permission === "granted") {
    new Notification("Phy Download Manager - Unduhan Selesai", { body: filename || "File berhasil diunduh" });
  } else if (Notification.permission !== "denied") {
    Notification.requestPermission().then((perm) => {
      if (perm === "granted") {
        new Notification("Phy Download Manager - Unduhan Selesai", { body: filename || "File berhasil diunduh" });
      }
    });
  }
}

// Helpers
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
  let i = Math.floor(Math.log(bytes) / Math.log(k));
  if (i === 2 && bytes >= 1000 * 1024 * 1024) i = 3;
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

function formatBytesHTML(bytes) {
  if (!bytes || bytes <= 0) return `<span class="size-val size-b">0 B</span>`;
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  let i = Math.floor(Math.log(bytes) / Math.log(k));
  if (i === 2 && bytes >= 1000 * 1024 * 1024) i = 3;
  const unit = sizes[i] || "B";
  const val = parseFloat((bytes / Math.pow(k, i)).toFixed(2));
  return `<span class="size-val size-${unit.toLowerCase()}">${val} ${unit}</span>`;
}

function extractVideoResolution(d) {
  if (!d || d.category !== "Videos") return "";
  const fmt = String(d.format_id || "");
  const hMatch = fmt.match(/height(?:<=|=)(\d{3,4})/i);
  if (hMatch) {
    const h = parseInt(hMatch[1], 10);
    if (h >= 2160) return `${h}p • 4K`;
    if (h >= 1440) return `${h}p • 2K`;
    if (h >= 1080) return `${h}p • Full HD`;
    if (h >= 720) return `${h}p • HD`;
    return `${h}p`;
  }
  const combined = `${d.filename || ""} ${d.url || ""}`;
  const urlMatch = combined.match(/(?:^|[\s_\-\[(.\/])(2160|1440|1080|720|480|360|240|144)[pP](?:[\s_\-\]).\/?]|$)/);
  if (urlMatch) {
    const h = parseInt(urlMatch[1], 10);
    if (h >= 2160) return `${h}p • 4K`;
    if (h >= 1080) return `${h}p • Full HD`;
    if (h >= 720) return `${h}p • HD`;
    return `${h}p`;
  }
  if (/4k|uhd/i.test(d.filename || "")) return "2160p • 4K";
  if (fmt.includes("bestvideo")) return "Auto HD";
  return "";
}

function getDateFilterRange(period, offset) {
  const now = new Date();
  const monthsShort = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const monthsFull = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

  if (period === "day") {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
    let label = `${String(start.getDate()).padStart(2, "0")} ${monthsShort[start.getMonth()]} ${start.getFullYear()}`;
    if (offset === 0) label = `Hari ini (${String(start.getDate()).padStart(2, "0")} ${monthsShort[start.getMonth()]})`;
    else if (offset === -1) label = `Kemarin (${String(start.getDate()).padStart(2, "0")} ${monthsShort[start.getMonth()]})`;
    return { start, end, label };
  }
  if (period === "week") {
    const dayOfWeek = (now.getDay() + 6) % 7; // Monday = 0
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOfWeek + offset * 7);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7);
    const lastDay = new Date(end.getTime() - 1);
    const label = offset === 0
      ? "Minggu ini"
      : `${String(start.getDate()).padStart(2, "0")} ${monthsShort[start.getMonth()]} - ${String(lastDay.getDate()).padStart(2, "0")} ${monthsShort[lastDay.getMonth()]}`;
    return { start, end, label };
  }
  if (period === "month") {
    const start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    const label = `${monthsFull[start.getMonth()]} ${start.getFullYear()}`;
    return { start, end, label };
  }
  if (period === "year") {
    const y = now.getFullYear() + offset;
    const start = new Date(y, 0, 1);
    const end = new Date(y + 1, 0, 1);
    return { start, end, label: `Tahun ${y}` };
  }
  return { start: null, end: null, label: "Semua Waktu" };
}

function matchesDateRange(createdAt, start, end) {
  if (!start || !end) return true;
  if (!createdAt) return false;
  const raw = String(createdAt).trim();
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) return false;
  return dt >= start && dt < end;
}

function formatSpeed(bps) {
  if (!bps || bps <= 0) return "0 KB/s";
  return formatBytes(bps) + "/s";
}

function formatETA(downloaded, total, speed) {
  if (!total || total <= 0 || !speed || speed <= 0) return "-";
  const remaining = total - downloaded;
  if (remaining <= 0) return "0s";
  const seconds = Math.floor(remaining / speed);
  if (seconds < 60) return seconds + "d";
  const minutes = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remSec}d`;
  const hours = Math.floor(minutes / 60);
  return `${hours}j ${minutes % 60}m`;
}

async function openPlayerModal(id, filename = "") {
  const streamUrl = `/api/downloads/${encodeURIComponent(id)}/stream`;
  try {
    const check = await fetch(streamUrl, { method: "HEAD" });
    if (check.status === 404) {
      alert("File tidak dapat diputar karena sudah tidak ada di folder penyimpanan (mungkin sudah dipindahkan atau dihapus).");
      return;
    }
    if (!check.ok && check.status !== 405) {
      alert("Gagal memuat file media (kode: " + check.status + ").");
      return;
    }
  } catch (e) {
    alert("Gagal memeriksa file media: " + e.message);
    return;
  }

  const player = document.getElementById("builtInPlayer");
  const unmuteBtn = document.getElementById("btnUnmutePlayer");
  const titleEl = document.getElementById("playerTitle");
  titleEl.textContent = filename || "Pemutar Media";
  unmuteBtn.style.display = "none";
  player.muted = false;
  player.onerror = null;
  player.src = streamUrl;
  openModal("modalPlayer");

  player.onerror = () => {
    closePlayerModal();
    alert("File media tidak dapat diputar atau format tidak didukung.");
  };

  if (!filename || filename === "Memutar Media...") {
    fetch("/api/downloads")
      .then((r) => r.json())
      .then((list) => {
        const match = list.find((d) => d.id === id);
        if (match && match.filename) titleEl.textContent = match.filename;
      })
      .catch(() => {});
  }

  const attemptPlay = () => {
    const p = player.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {
        // Fallback if browser blocks unmuted autoplay in a newly opened tab
        player.muted = true;
        unmuteBtn.style.display = "inline-block";
        player.play().catch(() => {});
      });
    }
  };
  player.onloadeddata = () => {
    player.onloadeddata = null;
    attemptPlay();
  };
  player.load();
  attemptPlay();

  unmuteBtn.onclick = () => {
    player.muted = false;
    unmuteBtn.style.display = "none";
  };
}

function closePlayerModal() {
  const player = document.getElementById("builtInPlayer");
  const unmuteBtn = document.getElementById("btnUnmutePlayer");
  player.onerror = null;
  player.onloadeddata = null;
  player.pause();
  player.removeAttribute("src");
  player.load();
  unmuteBtn.style.display = "none";
  closeModal("modalPlayer");
}

// Report uncaught frontend JS errors to persistent backend log
window.addEventListener("error", (e) => {
  fetch("/api/logs/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "WebUI",
      message: `${e.message || "JS Error"} (${e.filename || ""}:${e.lineno || 0})`
    })
  }).catch(() => {});
});
window.addEventListener("unhandledrejection", (e) => {
  fetch("/api/logs/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source: "WebUI-Promise",
      message: String(e.reason && (e.reason.stack || e.reason.message || e.reason) || "Unhandled rejection")
    })
  }).catch(() => {});
});

// Modal controls
function openModal(id) {
  document.getElementById(id).classList.add("open");
}
function closeModal(id) {
  document.getElementById(id).classList.remove("open");
  if (id === "modalDetail") {
    currentDetailId = null;
  }
}

// WebSocket setup with auto-fallback to HTTP polling
let pollingTimer = null;

function startFallbackPolling() {
  if (!pollingTimer) {
    pollingTimer = setInterval(loadDownloads, 1000);
  }
}

function stopFallbackPolling() {
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }
}

function setupWebSocket() {
  try {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      stopFallbackPolling();
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleWsMessage(msg);
      } catch (e) {
        console.error("WS Parse error", e);
      }
    };

    ws.onerror = () => {
      startFallbackPolling();
    };

    ws.onclose = () => {
      startFallbackPolling();
      setTimeout(setupWebSocket, 4000);
    };
  } catch (e) {
    startFallbackPolling();
  }
}

function handleWsMessage(msg) {
  if (msg.type === "progress") {
    const item = downloads.find((d) => d.id === msg.download_id);
    if (item) {
      if (msg.filename) item.filename = msg.filename;
      item.downloaded_bytes = msg.downloaded_bytes;
      item.total_bytes = msg.total_bytes;
      item.speed_bps = msg.speed_bps;
      item.status = msg.status;
      item.segments = msg.segments;
      updateTableRow(item);
      updateCounts();
      if (currentDetailId === item.id) {
        updateDetailModal(item);
      }
    }
  } else if (msg.type === "media_progress") {
    const item = downloads.find((d) => d.id === msg.download_id);
    if (item) {
      item.progress_percent = msg.progress;
      item.speed_str = msg.speed_str;
      if (msg.eta_str) item.eta_str = msg.eta_str;
      if (msg.downloaded_bytes > 0) item.downloaded_bytes = msg.downloaded_bytes;
      if (msg.total_bytes > 0) item.total_bytes = msg.total_bytes;
      item.status = msg.status;
      updateTableRow(item);
      updateCounts();
    }
  } else if (
    msg.type === "completed" ||
    msg.type === "paused" ||
    msg.type === "error" ||
    msg.type === "item_added" ||
    msg.type === "item_deleted"
  ) {
    if (msg.type === "completed") {
      notifyDownloadComplete(msg.filename);
    }
    const newItemId = msg.type === "item_added" ? (msg.download_id || (msg.item && msg.item.id)) : null;
    const completedId = msg.type === "completed" ? msg.download_id : null;
    loadDownloads().then(() => {
      if (!hasNativePopup && newItemId && showProgressWindowSetting && !document.hidden && !document.querySelector(".modal-overlay.open, .modal-overlay.show")) {
        const addedItem = downloads.find((d) => d.id === newItemId);
        if (addedItem && addedItem.status !== "paused") {
          openDetailModal(newItemId);
        }
      }
      if (completedId) {
        if (currentDetailId === completedId) {
          const doneItem = downloads.find((d) => d.id === completedId);
          if (doneItem) updateDetailModal(doneItem);
        }
        if (!hasNativePopup && notifyModeSetting === "dialog") {
          showCompleteDialog(completedId);
        }
      }
    });
  } else if (msg.type === "play_media") {
    openPlayerModal(msg.download_id, msg.filename || "");
  }
}

// API Calls
async function loadDownloads() {
  try {
    const res = await fetch("/api/downloads");
    downloads = await res.json();
    renderTable();
    updateCounts();
  } catch (err) {
    console.error("Error loading downloads:", err);
  }
}

function updateCounts() {
  document.getElementById("countAll").textContent = downloads.length;
  document.getElementById("countDownloading").textContent = downloads.filter((d) => d.status === "downloading").length;
  document.getElementById("countCompleted").textContent = downloads.filter((d) => d.status === "completed").length;
  document.getElementById("countPaused").textContent = downloads.filter((d) => d.status === "paused" || d.status === "queued" || d.status === "error").length;

  const categories = ["Videos", "Music", "Programs", "Documents", "Compressed"];
  categories.forEach((cat) => {
    const el = document.getElementById("count" + cat);
    if (el) {
      el.textContent = downloads.filter((d) => d.category === cat).length;
    }
  });
}

function renderTable() {
  const tbody = document.getElementById("downloadTableBody");
  tbody.innerHTML = "";

  const range = getDateFilterRange(dateFilterPeriod, dateFilterOffset);
  const dateLabelEl = document.getElementById("dateNavLabel");
  const btnDatePrev = document.getElementById("btnDatePrev");
  const btnDateNext = document.getElementById("btnDateNext");
  if (dateLabelEl) dateLabelEl.textContent = range.label;
  if (btnDatePrev) btnDatePrev.disabled = dateFilterPeriod === "all";
  if (btnDateNext) btnDateNext.disabled = dateFilterPeriod === "all" || dateFilterOffset >= 0;

  const filtered = downloads.filter((d) => {
    if (!matchesDateRange(d.created_at, range.start, range.end)) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const matchName = (d.filename || "").toLowerCase().includes(q);
      const matchUrl = (d.url || "").toLowerCase().includes(q);
      if (!matchName && !matchUrl) return false;
    }
    if (currentCategory === "all") return true;
    if (currentCategory === "downloading") return d.status === "downloading";
    if (currentCategory === "completed") return d.status === "completed";
    if (currentCategory === "paused") return d.status === "paused" || d.status === "queued" || d.status === "error";
    return d.category === currentCategory;
  });

  // Update footer totals
  const totalBytes = filtered.reduce((sum, d) => sum + (Number(d.total_bytes || d.downloaded_bytes) || 0), 0);
  const totalCountEl = document.getElementById("footerTotalCount");
  const totalSizeEl = document.getElementById("footerTotalSize");
  if (totalCountEl) totalCountEl.textContent = String(filtered.length);
  if (totalSizeEl) totalSizeEl.innerHTML = formatBytesHTML(totalBytes);

  // Pagination calculation
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (currentPage > totalPages) currentPage = totalPages;
  if (currentPage < 1) currentPage = 1;
  const startIdx = (currentPage - 1) * pageSize;
  const pageItems = filtered.slice(startIdx, startIdx + pageSize);

  const pageInfoEl = document.getElementById("pageInfoText");
  const btnPagePrev = document.getElementById("btnPagePrev");
  const btnPageNext = document.getElementById("btnPageNext");
  if (pageInfoEl) pageInfoEl.textContent = `Hal ${currentPage} / ${totalPages}`;
  if (btnPagePrev) btnPagePrev.disabled = currentPage <= 1;
  if (btnPageNext) btnPageNext.disabled = currentPage >= totalPages;

  const emptyState = document.getElementById("emptyState");
  if (filtered.length === 0) {
    emptyState.style.display = "flex";
  } else {
    emptyState.style.display = "none";
  }

  pageItems.forEach((d, index) => {
    const tr = document.createElement("tr");
    tr.id = `row-${d.id}`;
    if (selectedDownloadId === d.id) tr.classList.add("selected");

    tr.onclick = (e) => {
      if (e.target.closest("button")) return;
      document.querySelectorAll("tbody tr").forEach((r) => r.classList.remove("selected"));
      tr.classList.add("selected");
      selectedDownloadId = d.id;
    };

    tr.ondblclick = () => {
      if (doubleClickAction === "open") {
        actionOpenFile(d.id);
      } else if (doubleClickAction === "folder") {
        actionOpenFolder(d.id);
      } else {
        openDetailModal(d.id);
      }
    };

    tr.oncontextmenu = (e) => {
      e.preventDefault();
      document.querySelectorAll("tbody tr").forEach((r) => r.classList.remove("selected"));
      tr.classList.add("selected");
      selectedDownloadId = d.id;
      showRowContextMenu(e, d);
    };

    tr.innerHTML = getRowHTML(d, startIdx + index + 1);
    tbody.appendChild(tr);
  });
}

function getFileExtension(filename, category) {
  if (filename) {
    const clean = String(filename).trim();
    const match = clean.match(/\.([a-zA-Z0-9]{1,5})$/);
    if (match) return match[1].toUpperCase().slice(0, 4);
  }
  if (category === "Videos") return "MP4";
  if (category === "Music") return "MP3";
  return "FILE";
}

function getCategoryIconHTML(category, filename) {
  const ext = escapeHtml(getFileExtension(filename, category));
  const tag = `<span class="file-ext-tag">${ext}</span>`;
  if (category === "Videos") {
    return `<div class="file-icon-badge video"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2.5"></rect><polygon points="10 9 16 12 10 15 10 9" fill="currentColor" stroke="none"></polygon></svg>${tag}</div>`;
  }
  if (category === "Music") {
    return `<div class="file-icon-badge music"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>${tag}</div>`;
  }
  if (category === "Programs") {
    return `<div class="file-icon-badge program"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>${tag}</div>`;
  }
  if (category === "Compressed") {
    return `<div class="file-icon-badge archive"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"></path><rect x="1" y="3" width="22" height="5" rx="1"></rect><line x1="10" y1="12" x2="14" y2="12"></line></svg>${tag}</div>`;
  }
  if (category === "Documents") {
    return `<div class="file-icon-badge doc"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>${tag}</div>`;
  }
  return `<div class="file-icon-badge other"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>${tag}</div>`;
}

function formatDateShort(dateStr) {
  if (!dateStr) return "-";
  const raw = String(dateStr).trim();
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    return raw.replace("T", " ").slice(0, 16);
  }
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const timePart = `${hh}:${mm}`;

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
  const diffDays = Math.round((today - target) / 86400000);

  if (diffDays === 0) return `Hari ini, ${timePart}`;
  if (diffDays === 1) return `Kemarin, ${timePart}`;

  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const day = String(dt.getDate()).padStart(2, "0");
  const mon = months[dt.getMonth()];
  if (dt.getFullYear() === now.getFullYear()) {
    return `${day} ${mon}, ${timePart}`;
  }
  return `${day} ${mon} ${String(dt.getFullYear()).slice(-2)}, ${timePart}`;
}

function getRowHTML(d, rowNum) {
  let percent = 0;
  if (d.progress_percent !== undefined) {
    percent = d.progress_percent;
  } else if (d.total_bytes > 0) {
    percent = Math.min(100, Math.floor((d.downloaded_bytes / d.total_bytes) * 100));
  } else if (d.status === "completed") {
    percent = 100;
  }

  const speedText = d.speed_str ? d.speed_str : formatSpeed(d.speed_bps);
  const etaText = d.eta_str && d.eta_str !== "-" ? d.eta_str : formatETA(d.downloaded_bytes, d.total_bytes, d.speed_bps);
  const safeFilename = escapeHtml(d.filename);
  const safeError = escapeHtml(d.error_message || "");

  const videoRes = extractVideoResolution(d);
  const methodBadge = getDownloadMethodBadge(d);
  const errorHint = d.status === "error" ? getErrorRecommendation(d.error_message) : "";

  return `
    <td>${rowNum}</td>
    <td>
      <div class="file-name-cell" title="${safeFilename}">
        ${getCategoryIconHTML(d.category, d.filename)}
        <div class="file-title-wrap">
          <span class="file-title-text">${safeFilename}</span>
          <div class="file-sub-tags">
            ${videoRes ? `<span class="file-res-tag">${escapeHtml(videoRes)}</span>` : ""}
            ${methodBadge}
          </div>
        </div>
      </div>
    </td>
    <td>${formatBytesHTML(d.total_bytes || d.downloaded_bytes)}</td>
    <td>
      <div class="progress-container">
        ${d.status === "downloading" ? `<div class="progress-meta"><span>${escapeHtml(speedText)}</span><span>Sisa: ${escapeHtml(etaText)}</span></div>` : ""}
        <div class="progress-bar-bg">
          <div class="progress-bar-fill ${d.status}" style="width: ${percent}%;"></div>
        </div>
        <div class="progress-text">
          <span class="badge-status ${d.status}" title="${safeError}">${d.status}</span>
          <span>${Math.floor(percent)}%</span>
        </div>
        ${d.status === "error" && safeError ? `<div style="font-size: 0.68rem; color: var(--danger); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px;" title="${safeError}">${safeError}</div>` : ""}
        ${errorHint ? `<div class="error-hint-text" title="${escapeHtml(errorHint)}">💡 ${escapeHtml(errorHint)}</div>` : ""}
      </div>
    </td>
    <td><span class="category-pill">${escapeHtml(d.category || "Other")}</span></td>
    <td style="color: var(--text-muted); font-size: 0.74rem;" title="${escapeHtml(d.created_at || "")}">${escapeHtml(formatDateShort(d.created_at))}</td>
    <td>
      <div class="row-actions">
        ${
          d.status === "downloading"
            ? `<button class="btn-icon" title="Jeda" onclick="actionPause('${d.id}')">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>
              </button>`
            : d.status === "completed"
            ? `<button class="btn-icon" title="Buka Folder" onclick="actionOpenFolder('${d.id}')">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
              </button>`
            : `<button class="btn-icon" title="Lanjutkan / Coba Lagi" onclick="actionResume('${d.id}')">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              </button>`
        }
        <button class="btn-icon danger" title="Hapus Daftar" onclick="actionDelete('${d.id}')">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
        <button class="btn-icon danger-solid" title="Hapus Beserta File" onclick="actionDeleteWithFile('${d.id}')">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
        </button>
      </div>
    </td>
  `;
}

function updateTableRow(d) {
  const tr = document.getElementById(`row-${d.id}`);
  if (tr) {
    const rowNum = tr.children[0].textContent;
    tr.innerHTML = getRowHTML(d, rowNum);
  }
}

// Actions
async function actionPause(id) {
  await fetch(`/api/downloads/${id}/pause`, { method: "POST" });
  loadDownloads();
}
async function actionResume(id) {
  await fetch(`/api/downloads/${id}/resume`, { method: "POST" });
  loadDownloads();
}
async function actionOpenFolder(id) {
  const res = await fetch(`/api/downloads/${id}/open-folder`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    alert(data.message || "Folder unduhan tidak ditemukan.");
  }
}

async function actionOpenFile(id) {
  const item = downloads.find((d) => d.id === id);
  if (item && item.status !== "completed") {
    openDetailModal(id);
    return;
  }
  if (item && (item.category === "Videos" || item.category === "Music")) {
    openPlayerModal(item.id, item.filename);
    return;
  }
  const res = await fetch(`/api/downloads/${id}/open-file`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    alert(data.message || "File tidak dapat dibuka.");
  }
}

async function actionOpenWith(id) {
  const res = await fetch(`/api/downloads/${id}/open-with`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    alert(data.message || "Gagal membuka dialog Open with.");
  }
}

async function actionRedownload(id) {
  const res = await fetch(`/api/downloads/${id}/redownload`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    alert(data.detail || data.message || "Gagal mengunduh ulang.");
  } else {
    loadDownloads();
  }
}

async function actionQueueToggle(id, inQueue) {
  const res = await fetch(`/api/downloads/${id}/queue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ in_queue: inQueue }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    alert(data.detail || data.message || "Gagal memperbarui antrean.");
  } else {
    loadDownloads();
  }
}

function openMoveRenameModal(id) {
  const item = downloads.find((d) => d.id === id);
  if (!item) return;
  contextTargetId = id;
  document.getElementById("inputMoveFilename").value = item.filename || "";
  document.getElementById("inputMoveDir").value = item.save_directory || "";
  openModal("modalMoveRename");
}

function openRefreshUrlModal(id) {
  const item = downloads.find((d) => d.id === id);
  if (!item) return;
  contextTargetId = id;
  document.getElementById("inputRefreshUrl").value = item.url || "";
  openModal("modalRefreshUrl");
}

function hideRowContextMenu() {
  const menu = document.getElementById("rowContextMenu");
  if (menu) menu.classList.remove("open");
}

function showRowContextMenu(e, item) {
  const menu = document.getElementById("rowContextMenu");
  if (!menu) return;
  contextTargetId = item.id;

  const isCompleted = item.status === "completed";
  const isDownloading = item.status === "downloading";
  const isQueued = item.status === "queued";

  const setDisabled = (action, disabled) => {
    const el = menu.querySelector(`[data-action="${action}"]`);
    if (el) el.classList.toggle("disabled", Boolean(disabled));
  };

  setDisabled("open", !isCompleted);
  setDisabled("open-with", !isCompleted);
  setDisabled("resume", isDownloading || isCompleted);
  setDisabled("stop", !isDownloading && !isQueued);
  setDisabled("move-to-queue", isCompleted || isDownloading || isQueued);
  setDisabled("delete-from-queue", !isQueued);

  menu.querySelectorAll("[data-dbl]").forEach((el) => {
    const active = el.dataset.dbl === doubleClickAction;
    el.style.fontWeight = active ? "700" : "";
    el.style.color = active ? "var(--accent)" : "";
  });

  menu.classList.add("open");
  const rect = menu.getBoundingClientRect();
  const x = Math.min(e.clientX, window.innerWidth - rect.width - 8);
  const y = Math.min(e.clientY, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(4, x)}px`;
  menu.style.top = `${Math.max(4, y)}px`;
}
let pendingDeleteId = null;

function actionDelete(id) {
  pendingDeleteId = id;
  const item = downloads.find((d) => d.id === id);
  document.getElementById("deleteFilenameText").textContent = item ? item.filename : id;
  openModal("modalDelete");
}

async function confirmDeleteDownload(deleteFile) {
  if (!pendingDeleteId) return;
  const targetId = pendingDeleteId;
  pendingDeleteId = null;
  closeModal("modalDelete");
  await fetch(`/api/downloads/${encodeURIComponent(targetId)}/delete?delete_file=${deleteFile ? "true" : "false"}`, {
    method: "POST"
  });
  if (selectedDownloadId === targetId) selectedDownloadId = null;
  loadDownloads();
}

async function actionDeleteWithFile(id) {
  const item = downloads.find((d) => d.id === id);
  const name = item && item.filename ? item.filename : id;
  if (!confirm(`Yakin ingin menghapus "${name}" beserta file aslinya dari disk?`)) {
    return;
  }
  await fetch(`/api/downloads/${encodeURIComponent(id)}/delete?delete_file=true`, {
    method: "POST"
  });
  if (selectedDownloadId === id) selectedDownloadId = null;
  loadDownloads();
}

// Detail & Segment Visualizer (IDM Style)
async function openDetailModal(id) {
  currentDetailId = id;
  const item = downloads.find((d) => d.id === id);
  if (!item) return;

  document.getElementById("detailFilename").textContent = item.filename;
  document.getElementById("detailSize").textContent = formatBytes(item.total_bytes || item.downloaded_bytes);
  document.getElementById("detailSpeed").textContent = item.speed_str ? item.speed_str : formatSpeed(item.speed_bps);

  openModal("modalDetail");

  try {
    const res = await fetch(`/api/downloads/${id}/segments`);
    if (res.ok) {
      const segData = await res.json();
      item.segments = segData.segments || item.segments || [];
      if (segData.speed_history && segData.speed_history.length > 0) {
        item.speed_history = segData.speed_history;
      }
      if (segData.speed_bps !== undefined) {
        item.speed_bps = segData.speed_bps;
      }
    }
  } catch (e) {}

  updateDetailModal(item);
}

function updateDetailModal(item) {
  document.getElementById("detailSpeed").textContent = formatSpeed(item.speed_bps);
  const grid = document.getElementById("segmentsGrid");
  grid.innerHTML = "";

  const segs = item.segments || [];
  if (segs.length === 0) {
    grid.innerHTML = `<div style="grid-column: span 4; text-align: center; color: var(--text-muted); font-size: 0.8rem; padding: 10px;">Menggunakan koneksi standar atau segmen sedang disiapkan...</div>`;
  } else {
    segs.forEach((s) => {
      const segTotal = s.end_offset - s.start_offset + 1;
      const segDone = s.current_offset - s.start_offset;
      const pct = segTotal > 0 ? Math.min(100, Math.floor((segDone / segTotal) * 100)) : 0;
      const isFinished = s.is_finished || pct >= 100;

      const card = document.createElement("div");
      card.className = "segment-card";
      card.innerHTML = `
        <div class="segment-title">
          <span>Koneksi #${s.segment_number + 1}</span>
          <span>${pct}%</span>
        </div>
        <div class="segment-bar">
          <div class="segment-fill ${isFinished ? "done" : ""}" style="width: ${pct}%;"></div>
        </div>
        <div style="font-size: 0.62rem; color: var(--text-muted);">${formatBytes(segDone)} / ${formatBytes(segTotal)}</div>
      `;
      grid.appendChild(card);
    });
  }

  // Draw Speed Graph
  drawSpeedChart(item.speed_history || []);

  // Show Open/Run & Open Folder buttons in detail modal when completed
  const btnDetFile = document.getElementById("btnDetailOpenFile");
  const btnDetFolder = document.getElementById("btnDetailOpenFolder");
  if (btnDetFile && btnDetFolder) {
    const isDone = item.status === "completed";
    btnDetFile.style.display = isDone ? "inline-flex" : "none";
    btnDetFolder.style.display = isDone ? "inline-flex" : "none";
    if (isDone) {
      btnDetFile.onclick = () => actionOpenFile(item.id);
      btnDetFolder.onclick = () => actionOpenFolder(item.id);
    }
  }
}

function showCompleteDialog(id) {
  const item = downloads.find((d) => d.id === id);
  if (!item) return;
  const elName = document.getElementById("completeFilename");
  const elSize = document.getElementById("completeSize");
  const elPath = document.getElementById("completePath");
  const btnFile = document.getElementById("btnCompleteOpenFile");
  const btnFolder = document.getElementById("btnCompleteOpenFolder");
  if (!elName || !btnFile || !btnFolder) return;

  elName.textContent = item.filename || "-";
  elSize.textContent = formatBytes(item.total_bytes || item.downloaded_bytes || 0);
  elPath.textContent = item.save_directory ? `${item.save_directory}\\${item.filename}` : (item.filename || "-");

  btnFile.onclick = () => {
    closeModal("modalComplete");
    actionOpenFile(item.id);
  };
  btnFolder.onclick = () => {
    closeModal("modalComplete");
    actionOpenFolder(item.id);
  };
  openModal("modalComplete");
}

function showConfirmDownloadDialog(item) {
  const inputName = document.getElementById("confirmDownloadFilename");
  const elUrl = document.getElementById("confirmDownloadUrl");
  const elDir = document.getElementById("confirmDownloadDir");
  const btnStart = document.getElementById("btnConfirmStart");
  const btnCancel = document.getElementById("btnConfirmCancel");
  const btnCloseX = document.getElementById("btnConfirmCloseX");
  if (!inputName || !btnStart || !btnCancel) return;

  inputName.value = item.filename || "";
  if (elUrl) elUrl.textContent = item.url || "-";
  if (elDir) elDir.textContent = item.save_directory || "-";

  const cancelItem = async () => {
    closeModal("modalConfirmDownload");
    await fetch(`/api/downloads/${item.id}/delete?delete_file=true`, { method: "POST" }).catch(() => {});
    loadDownloads();
  };

  if (btnCloseX) btnCloseX.onclick = cancelItem;
  btnCancel.onclick = cancelItem;
  btnStart.onclick = async () => {
    const newName = inputName.value.trim();
    btnStart.disabled = true;
    try {
      if (newName && newName !== item.filename) {
        await fetch(`/api/downloads/${item.id}/move-rename`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ new_filename: newName })
        }).catch(() => {});
      }
      await fetch(`/api/downloads/${item.id}/resume`, { method: "POST" });
      closeModal("modalConfirmDownload");
      await loadDownloads();
      openDetailModal(item.id);
    } finally {
      btnStart.disabled = false;
    }
  };
  openModal("modalConfirmDownload");
}

function drawSpeedChart(history) {
  const canvas = document.getElementById("speedChart");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);
  if (history.length < 2) return;

  const maxSpeed = Math.max(...history, 1024 * 1024); // at least 1MB/s scale

  ctx.strokeStyle = "#3b82f6";
  ctx.lineWidth = 2;
  ctx.beginPath();

  const step = w / (history.length - 1);
  history.forEach((speed, i) => {
    const x = i * step;
    const y = h - (speed / maxSpeed) * (h - 15) - 5;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // Draw gradient fill
  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "rgba(59, 130, 246, 0.35)");
  grad.addColorStop(1, "rgba(59, 130, 246, 0.0)");
  ctx.fillStyle = grad;
  ctx.fill();
}

// Event Listeners
document.addEventListener("DOMContentLoaded", () => {
  setupWebSocket();
  loadDownloads();

  // Built-in Media Player controls + ?play=<id> URL support
  document.getElementById("btnClosePlayer").onclick = closePlayerModal;
  document.getElementById("btnClosePlayerX").onclick = closePlayerModal;
  const playId = new URLSearchParams(window.location.search).get("play");
  if (playId) {
    openPlayerModal(playId, "Memutar Media...");
  }

  // Load version & native popup capability
  fetch("/api/version")
    .then((r) => r.json())
    .then((v) => {
      document.getElementById("versionText").textContent = v.version;
      document.getElementById("currentVerText").textContent = v.version;
      hasNativePopup = Boolean(v.native_popup);
    })
    .catch(() => {});

  // Sidebar Category Filter
  document.querySelectorAll(".sidebar-menu .menu-item").forEach((item) => {
    item.addEventListener("click", () => {
      document.querySelectorAll(".sidebar-menu .menu-item").forEach((i) => i.classList.remove("active"));
      item.classList.add("active");
      currentCategory = item.dataset.category;
      currentPage = 1;
      renderTable();
    });
  });

  // Load initial notification & progress window preferences
  fetch("/api/settings")
    .then((r) => r.json())
    .then((cfg) => {
      showProgressWindowSetting = cfg.show_progress_window !== "false";
      const fallbackNotify = cfg.notify_on_complete === "false" ? "none" : "notification";
      notifyModeSetting = cfg.notify_mode || fallbackNotify;
      notifyOnComplete = notifyModeSetting !== "none";
    })
    .catch(() => {});

  // Search box
  document.getElementById("searchDownloads").addEventListener("input", (e) => {
    searchQuery = e.target.value.trim();
    currentPage = 1;
    renderTable();
  });

  // Date filter tabs & Prev/Next navigation
  document.querySelectorAll("#dateFilterTabs .date-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll("#dateFilterTabs .date-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      dateFilterPeriod = tab.dataset.period || "all";
      dateFilterOffset = 0;
      currentPage = 1;
      renderTable();
    });
  });
  document.getElementById("btnDatePrev").onclick = () => {
    if (dateFilterPeriod === "all") return;
    dateFilterOffset -= 1;
    currentPage = 1;
    renderTable();
  };
  document.getElementById("btnDateNext").onclick = () => {
    if (dateFilterPeriod === "all" || dateFilterOffset >= 0) return;
    dateFilterOffset += 1;
    currentPage = 1;
    renderTable();
  };

  // Pagination controls
  document.getElementById("btnPagePrev").onclick = () => {
    if (currentPage > 1) {
      currentPage -= 1;
      renderTable();
    }
  };
  document.getElementById("btnPageNext").onclick = () => {
    currentPage += 1;
    renderTable();
  };
  document.getElementById("pageSizeSelect").addEventListener("change", (e) => {
    pageSize = parseInt(e.target.value, 10) || 15;
    currentPage = 1;
    renderTable();
  });

  // Drag & Drop URL anywhere in app window
  const extractDroppedUrl = (dt) => {
    if (!dt) return "";
    const uriList = dt.getData("text/uri-list") || "";
    const firstUri = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"));
    if (firstUri && /^https?:\/\//i.test(firstUri)) return firstUri;

    const plain = (dt.getData("text/plain") || "").trim();
    const urlMatch = plain.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) return urlMatch[0];

    const html = dt.getData("text/html") || "";
    const hrefMatch = html.match(/href\s*=\s*["'](https?:\/\/[^"']+)["']/i);
    if (hrefMatch) return hrefMatch[1];

    return "";
  };

  document.addEventListener("dragenter", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    const dropped = extractDroppedUrl(e.dataTransfer);
    if (dropped) {
      document.getElementById("inputUrl").value = dropped;
      updateUrlRecommendationBox();
      openModal("modalAdd");
    }
  });

  const urlInputEl = document.getElementById("inputUrl");
  if (urlInputEl) {
    urlInputEl.addEventListener("input", updateUrlRecommendationBox);
  }

  // Top Toolbar Buttons
  document.getElementById("btnOpenAddModal").onclick = async () => {
    try {
      const res = await fetch("/api/settings");
      if (res.ok) {
        const cfg = await res.json();
        if (cfg.default_segments) {
          document.getElementById("inputSegments").value = cfg.default_segments;
        }
      }
    } catch (e) {}
    const urlInput = document.getElementById("inputUrl");
    if (!urlInput.value.trim() && navigator.clipboard && navigator.clipboard.readText) {
      try {
        const clip = (await navigator.clipboard.readText()).trim();
        if (/^https?:\/\//i.test(clip)) {
          urlInput.value = clip;
        }
      } catch (e) {}
    }
    updateUrlRecommendationBox();
    openModal("modalAdd");
  };

  document.getElementById("btnResumeSelected").onclick = () => {
    if (selectedDownloadId) actionResume(selectedDownloadId);
  };
  document.getElementById("btnPauseSelected").onclick = () => {
    if (selectedDownloadId) actionPause(selectedDownloadId);
  };
  const btnDelSel = document.getElementById("btnDeleteSelected");
  if (btnDelSel) {
    btnDelSel.onclick = () => {
      if (selectedDownloadId) actionDelete(selectedDownloadId);
    };
  }
  document.getElementById("btnPauseAll").onclick = async () => {
    await fetch("/api/pause-all", { method: "POST" });
    loadDownloads();
  };
  document.getElementById("btnResumeAll").onclick = async () => {
    await fetch("/api/resume-all", { method: "POST" });
    loadDownloads();
  };

  // Add Download Form (Single or Batch URLs, 1 per line)
  document.getElementById("btnSubmitAdd").onclick = async () => {
    const rawText = document.getElementById("inputUrl").value.trim();
    if (!rawText) return alert("Silakan masukkan URL unduhan.");
    const lines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const invalid = lines.find(u => !/^https?:\/\//i.test(u));
    if (invalid) {
      return alert("URL tidak valid (harus diawali http:// atau https://): " + invalid);
    }
    const filename = document.getElementById("inputFilename").value.trim() || null;
    const segments = parseInt(document.getElementById("inputSegments").value) || 8;
    const autoStart = document.getElementById("checkAutoStart").checked;

    const btn = document.getElementById("btnSubmitAdd");
    btn.disabled = true;
    btn.textContent = "Memulai...";

    try {
      const res = lines.length > 1
        ? await fetch("/api/downloads/batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ urls: lines, segments, auto_start: autoStart })
          })
        : await fetch("/api/downloads", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: lines[0], filename, segments, auto_start: autoStart })
          });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert("Gagal menambahkan unduhan: " + (data.detail || res.statusText));
        return;
      }

      closeModal("modalAdd");
      document.getElementById("inputUrl").value = "";
      document.getElementById("inputFilename").value = "";
      loadDownloads();
    } catch (e) {
      alert("Gagal menghubungi server Phy Download Manager: " + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Mulai Unduh";
    }
  };

  // Media Grabber Modal
  document.getElementById("btnOpenGrabberModal").onclick = () => openModal("modalGrabber");

  document.getElementById("btnProbeMedia").onclick = async () => {
    const url = document.getElementById("grabberUrl").value.trim();
    if (!url) return alert("Masukkan URL video/audio.");
    const btn = document.getElementById("btnProbeMedia");
    btn.textContent = "Memeriksa...";
    btn.disabled = true;

    try {
      const res = await fetch("/api/media/probe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      btn.textContent = "Periksa";
      btn.disabled = false;

      if (!data.success) {
        alert("Gagal membaca media: " + (data.error || "Format tidak didukung"));
        return;
      }

      probeResultData = data;
      document.getElementById("grabberThumb").src = data.thumbnail || "";
      document.getElementById("grabberVideoTitle").textContent = data.title;
      document.getElementById("grabberDuration").textContent = "Durasi: " + Math.floor(data.duration / 60) + "m " + (data.duration % 60) + "s";

      const select = document.getElementById("grabberSelectQuality");
      select.innerHTML = "";
      data.options.forEach((opt) => {
        const o = document.createElement("option");
        o.value = opt.format_id;
        o.textContent = opt.label;
        select.appendChild(o);
      });

      document.getElementById("grabberResult").style.display = "flex";
      document.getElementById("btnDownloadMedia").style.display = "inline-block";
    } catch (e) {
      btn.textContent = "Periksa";
      btn.disabled = false;
      alert("Error: " + e.message);
    }
  };

  document.getElementById("btnDownloadMedia").onclick = async () => {
    if (!probeResultData) return;
    const format_id = document.getElementById("grabberSelectQuality").value;
    const btn = document.getElementById("btnDownloadMedia");
    btn.disabled = true;
    try {
      const res = await fetch("/api/media/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: probeResultData.url,
          format_id: format_id,
          title: probeResultData.title
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        alert("Gagal memulai unduhan media: " + (data.detail || "Terjadi kesalahan"));
        return;
      }
      closeModal("modalGrabber");
      document.getElementById("grabberUrl").value = "";
      document.getElementById("grabberResult").style.display = "none";
      document.getElementById("btnDownloadMedia").style.display = "none";
      loadDownloads();
    } catch (e) {
      alert("Error: " + e.message);
    } finally {
      btn.disabled = false;
    }
  };

  // Playlist Grabber
  let playlistEntriesData = [];
  document.getElementById("btnProbePlaylist").onclick = async () => {
    const url = document.getElementById("grabberUrl").value.trim();
    if (!url) return alert("Masukkan URL Playlist.");
    const btn = document.getElementById("btnProbePlaylist");
    btn.textContent = "Memeriksa...";
    btn.disabled = true;
    document.getElementById("grabberResult").style.display = "none";
    document.getElementById("btnDownloadMedia").style.display = "none";

    try {
      const res = await fetch("/api/media/playlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      if (!data.success) {
        alert("Gagal membaca playlist: " + (data.error || "Playlist tidak ditemukan"));
        return;
      }
      playlistEntriesData = data.entries || [];
      document.getElementById("playlistTitle").textContent = `${data.title} (${data.count} video)`;
      const listEl = document.getElementById("playlistItems");
      listEl.innerHTML = "";
      playlistEntriesData.forEach(ent => {
        const row = document.createElement("div");
        row.textContent = `${ent.index}. ${ent.title}`;
        listEl.appendChild(row);
      });
      document.getElementById("playlistResult").style.display = "flex";
    } catch (e) {
      alert("Error: " + e.message);
    } finally {
      btn.textContent = "Playlist";
      btn.disabled = false;
    }
  };

  document.getElementById("btnDownloadPlaylist").onclick = async () => {
    if (!playlistEntriesData.length) return;
    const btn = document.getElementById("btnDownloadPlaylist");
    btn.disabled = true;
    btn.textContent = "Menambahkan...";
    try {
      const urls = playlistEntriesData.map(e => e.url);
      await fetch("/api/downloads/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls, segments: 1, auto_start: true })
      });
      closeModal("modalGrabber");
      document.getElementById("playlistResult").style.display = "none";
      loadDownloads();
    } finally {
      btn.disabled = false;
      btn.textContent = "Unduh Semua";
    }
  };

  // Checksum Verifier in Detail Modal
  let lastComputedHashes = { md5: "", sha256: "" };
  const updateChecksumMatch = () => {
    const exp = document.getElementById("inputExpectedHash").value.trim().toLowerCase();
    const badge = document.getElementById("checksumMatchBadge");
    if (!exp) {
      badge.textContent = "";
      return;
    }
    if (exp === lastComputedHashes.md5 || exp === lastComputedHashes.sha256) {
      badge.textContent = "COCOK (Valid)";
      badge.style.color = "var(--success)";
    } else {
      badge.textContent = "TIDAK COCOK";
      badge.style.color = "var(--danger)";
    }
  };
  document.getElementById("inputExpectedHash").addEventListener("input", updateChecksumMatch);

  document.getElementById("btnComputeChecksum").onclick = async () => {
    if (!currentDetailId) return;
    const btn = document.getElementById("btnComputeChecksum");
    btn.disabled = true;
    btn.textContent = "Menghitung...";
    try {
      const res = await fetch(`/api/downloads/${currentDetailId}/checksum`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        alert(data.detail || "File belum selesai atau tidak ditemukan.");
        return;
      }
      lastComputedHashes = { md5: data.md5, sha256: data.sha256 };
      document.getElementById("valMd5").textContent = data.md5;
      document.getElementById("valSha256").textContent = data.sha256;
      document.getElementById("checksumResult").style.display = "block";
      updateChecksumMatch();
    } catch (e) {
      alert("Gagal menghitung checksum: " + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Hitung Hash";
    }
  };

  // Site Grabber Modal
  let siteGrabItems = [];
  const renderSiteGrabList = () => {
    const filterCat = document.getElementById("siteGrabFilter").value;
    const listEl = document.getElementById("siteGrabList");
    listEl.innerHTML = "";
    const filtered = siteGrabItems.filter(it => filterCat === "all" || it.category === filterCat);
    document.getElementById("siteGrabCount").textContent = `${filtered.length} file`;
    filtered.forEach((it) => {
      const row = document.createElement("label");
      row.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;padding:3px 4px;border-radius:4px;";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "site-grab-cb";
      cb.value = it.url;
      cb.checked = true;
      const span = document.createElement("span");
      span.style.cssText = "flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      span.textContent = `${it.filename} [${it.category}]`;
      span.title = it.url;
      row.appendChild(cb);
      row.appendChild(span);
      listEl.appendChild(row);
    });
  };

  document.getElementById("btnOpenSiteGrabber").onclick = () => openModal("modalSiteGrabber");
  document.getElementById("siteGrabFilter").onchange = renderSiteGrabList;
  document.getElementById("btnSiteSelectAll").onclick = () => {
    const cbs = document.querySelectorAll(".site-grab-cb");
    const allChecked = Array.from(cbs).every(c => c.checked);
    cbs.forEach(c => { c.checked = !allChecked; });
  };

  document.getElementById("btnScanSite").onclick = async () => {
    const url = document.getElementById("siteGrabUrl").value.trim();
    if (!url) return alert("Masukkan URL halaman web.");
    const btn = document.getElementById("btnScanSite");
    btn.disabled = true;
    btn.textContent = "Memindai...";
    try {
      const res = await fetch("/api/site-grabber/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      if (!data.success) {
        alert("Gagal memindai halaman: " + (data.error || "Terjadi kesalahan"));
        return;
      }
      siteGrabItems = data.items || [];
      renderSiteGrabList();
      document.getElementById("siteGrabControls").style.display = "flex";
      document.getElementById("siteGrabList").style.display = "flex";
      document.getElementById("btnSiteDownloadSelected").style.display = siteGrabItems.length ? "inline-block" : "none";
    } finally {
      btn.disabled = false;
      btn.textContent = "Pindai";
    }
  };

  document.getElementById("btnSiteDownloadSelected").onclick = async () => {
    const urls = Array.from(document.querySelectorAll(".site-grab-cb:checked")).map(c => c.value);
    if (!urls.length) return alert("Pilih minimal 1 file untuk diunduh.");
    await fetch("/api/downloads/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls, segments: 4, auto_start: true })
    });
    closeModal("modalSiteGrabber");
    loadDownloads();
  };

  // Settings Modal (6-Tab Full Settings)
  const DEFAULT_FILE_TYPES = "3GP, 7Z, AVI, BZ2, DEB, DOC, DOCX, EXE, ISO, DMG, MSI, PDF, PPT, PPTX, RAR, RPM, XLS, XLSX, TAR, JAR, ZIP, XZ, PKG, GZ, TGZ, ZST, CAB, APK, XAPK, APPIMAGE, MSIX, BIN, IMG, EPUB, ODT, ODS, ODP, MP4, MKV, WEBM, MOV, M4V, WMV, FLV, MPG, MPEG, MP3, M4A, AAC, FLAC, WAV, OGG, OPUS";
  const DEFAULT_VIDEO_TYPES = "MP4, M3U8, F4M, WEBM, OGG, MP3, AAC, FLV, MKV, DIVX, MOV, MPG, MPEG, OPUS, MPD, M4V, M4A, OGV, OGA, WAV, FLAC, 3GP, AVI, WMV";
  let settingsNotifyMode = "notification";
  let settingsProxyMode = "none";

  document.querySelectorAll(".settings-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".settings-nav-item").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".settings-pane").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      const pane = document.getElementById(`settingsTab-${btn.dataset.tab}`);
      if (pane) pane.classList.add("active");
      if (btn.dataset.tab === "update" && typeof checkUpdateStatus === "function") {
        checkUpdateStatus();
      }
    });
  });

  function setNotifyModeUI(mode) {
    settingsNotifyMode = mode || "notification";
    document.querySelectorAll("#cfgNotifyModeCards .option-card").forEach((c) => {
      c.classList.toggle("active", c.dataset.notifyMode === settingsNotifyMode);
    });
  }

  function setProxyModeUI(mode) {
    settingsProxyMode = mode || "none";
    document.querySelectorAll("#cfgProxyModeCards .option-card").forEach((c) => {
      c.classList.toggle("active", c.dataset.proxyMode === settingsProxyMode);
    });
    const box = document.getElementById("proxyFieldsBox");
    if (box) box.style.display = settingsProxyMode === "none" ? "none" : "grid";
  }

  document.querySelectorAll("#cfgNotifyModeCards .option-card").forEach((c) => {
    c.addEventListener("click", () => setNotifyModeUI(c.dataset.notifyMode));
  });
  document.querySelectorAll("#cfgProxyModeCards .option-card").forEach((c) => {
    c.addEventListener("click", () => setProxyModeUI(c.dataset.proxyMode));
  });

  function syncSettingsFieldStates() {
    const limitOn = document.getElementById("cfgLimitSpeedEnabled").checked;
    document.getElementById("cfgSpeedLimit").disabled = !limitOn;
    document.getElementById("cfgCustomCmd").disabled = !document.getElementById("cfgCustomCmdEnabled").checked;
    document.getElementById("cfgAntivirusPath").disabled = !document.getElementById("cfgAntivirusEnabled").checked;
  }
  document.getElementById("cfgLimitSpeedEnabled").addEventListener("change", syncSettingsFieldStates);
  document.getElementById("cfgCustomCmdEnabled").addEventListener("change", syncSettingsFieldStates);
  document.getElementById("cfgAntivirusEnabled").addEventListener("change", syncSettingsFieldStates);

  function renderSettingsCategories(baseDir) {
    const list = document.getElementById("settingsCategoryList");
    if (!list) return;
    const cleanBase = (baseDir || "downloads").replace(/[\\/]+$/, "");
    const cats = [
      { name: "Documents", types: "7 file types" },
      { name: "Compressed", types: "9 file types" },
      { name: "Music", types: "4 file types" },
      { name: "Videos", types: "5 file types" },
      { name: "Programs", types: "10 file types" }
    ];
    list.innerHTML = cats.map((c) => `
      <div class="settings-cat-row">
        <div>
          <div style="font-weight: 600; color: var(--text-main);">${c.name}</div>
          <div style="font-size: 0.72rem; color: var(--text-muted);">${c.types} &bull; ${escapeHtml(cleanBase)}\\${c.name}</div>
        </div>
        <span class="category-pill">${c.name}</span>
      </div>
    `).join("");
  }

  document.getElementById("cfgDownloadDir").addEventListener("input", (e) => {
    renderSettingsCategories(e.target.value);
  });

  document.getElementById("btnResetFileTypes").onclick = () => {
    document.getElementById("cfgCapturedFileTypes").value = DEFAULT_FILE_TYPES;
  };
  document.getElementById("btnResetVideoTypes").onclick = () => {
    document.getElementById("cfgCapturedVideoTypes").value = DEFAULT_VIDEO_TYPES;
  };

  async function loadSettingsBrowsers() {
    const box = document.getElementById("settingsBrowserList");
    if (!box) return;
    box.innerHTML = `<div style="color:var(--text-muted);font-size:0.78rem;">Mendeteksi browser...</div>`;
    try {
      const res = await fetch("/api/browsers");
      const data = await res.json();
      currentExtPath = data.extension_path || "";
      document.getElementById("settingsExtPathText").textContent = currentExtPath || "-";
      box.innerHTML = "";
      (data.browsers || []).forEach((b) => {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:var(--bg-main);border:1px solid var(--border);border-radius:8px;";
        row.innerHTML = `
          <div>
            <div style="font-weight:600;font-size:0.82rem;">${escapeHtml(b.name)}</div>
            <div style="font-size:0.7rem;color:${b.installed ? "var(--success)" : "var(--text-muted)"};">${b.installed ? "Terdeteksi di sistem" : "Tidak terpasang"}</div>
          </div>
          <button type="button" class="btn ${b.installed ? "primary" : ""}" style="padding:4px 12px;font-size:0.74rem;" ${b.installed ? "" : "disabled"}>${b.installed ? "Install" : "N/A"}</button>
        `;
        if (b.installed) {
          row.querySelector("button").onclick = async () => {
            const injRes = await fetch("/api/browsers/inject", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ browser_id: b.id })
            });
            const injData = await injRes.json();
            alert(injData.message || (injData.success ? "Berhasil dipasang!" : "Gagal memasang."));
          };
        }
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = `<div style="color:var(--danger);font-size:0.78rem;">Gagal mendeteksi browser.</div>`;
    }
  }

  document.getElementById("btnSettingsCopyExt").onclick = async () => {
    if (!currentExtPath) return;
    try {
      await navigator.clipboard.writeText(currentExtPath);
      alert("Path folder ekstensi disalin ke clipboard!");
    } catch (e) {
      alert(currentExtPath);
    }
  };

  document.getElementById("btnOpenSettingsModal").onclick = async () => {
    const [res, autoRes] = await Promise.all([
      fetch("/api/settings"),
      fetch("/api/settings/autostart")
    ]);
    const cfg = await res.json();
    const autoCfg = await autoRes.json().catch(() => ({ enabled: false }));

    // General
    showProgressWindowSetting = cfg.show_progress_window !== "false";
    document.getElementById("cfgShowProgressWindow").checked = showProgressWindowSetting;
    document.getElementById("cfgStartImmediately").checked = cfg.start_immediately === "true";
    document.getElementById("cfgOverwriteExisting").checked = cfg.overwrite_existing === "true";
    const fallbackNotify = cfg.notify_on_complete === "false" ? "none" : "notification";
    notifyModeSetting = cfg.notify_mode || fallbackNotify;
    setNotifyModeUI(notifyModeSetting);

    // Downloads
    const limitVal = parseInt(cfg.speed_limit_kbps || "0", 10);
    const limitEnabled = cfg.limit_speed_enabled === "true" || limitVal > 0;
    document.getElementById("cfgLimitSpeedEnabled").checked = limitEnabled;
    document.getElementById("cfgSpeedLimit").value = cfg.speed_limit_value || (limitVal > 0 ? String(limitVal) : "500");
    document.getElementById("cfgMaxConcurrent").value = cfg.max_concurrent_downloads || "3";
    document.getElementById("cfgDefaultSegments").value = cfg.default_segments || "8";
    document.getElementById("cfgRetries").value = cfg.retries_on_failure || "5";

    // Folders
    document.getElementById("cfgDownloadDir").value = cfg.default_download_dir || "";
    document.getElementById("cfgTempDir").value = cfg.temp_folder || "";
    document.getElementById("cfgSortByType").checked = cfg.sort_by_file_type !== "false";
    renderSettingsCategories(cfg.default_download_dir || "");

    // Browser
    document.getElementById("cfgCapturedFileTypes").value = cfg.captured_file_types || DEFAULT_FILE_TYPES;
    document.getElementById("cfgCapturedVideoTypes").value = cfg.captured_video_types || DEFAULT_VIDEO_TYPES;
    loadSettingsBrowsers();

    // Network
    setProxyModeUI(cfg.proxy_mode || "none");
    document.getElementById("cfgProxyHost").value = cfg.proxy_host || "";
    document.getElementById("cfgProxyPort").value = cfg.proxy_port || "";
    document.getElementById("cfgProxyUser").value = cfg.proxy_user || "";
    document.getElementById("cfgProxyPass").value = cfg.proxy_pass || "";
    document.getElementById("cfgReadTimeout").value = cfg.read_timeout_sec || "60";
    document.getElementById("cfgIgnoreCert").checked = cfg.ignore_cert_errors === "true";

    // Advanced
    document.getElementById("cfgAutoStart").checked = Boolean(autoCfg.enabled);
    document.getElementById("cfgKeepAwake").checked = cfg.keep_awake !== "false";
    document.getElementById("cfgActionComplete").value = cfg.action_on_complete || "none";
    document.getElementById("cfgSkipRepeatedPlaylist").checked = cfg.skip_repeated_playlist === "true";
    document.getElementById("cfgCustomCmdEnabled").checked = cfg.custom_cmd_enabled === "true";
    document.getElementById("cfgCustomCmd").value = cfg.custom_cmd || "";
    document.getElementById("cfgMarkFromInternet").checked = cfg.mark_from_internet !== "false";
    document.getElementById("cfgAntivirusEnabled").checked = cfg.antivirus_enabled === "true";
    document.getElementById("cfgAntivirusPath").value = cfg.antivirus_path || "";

    syncSettingsFieldStates();
    openModal("modalSettings");
  };

  document.getElementById("btnSaveSettings").onclick = async () => {
    const autoStartChecked = document.getElementById("cfgAutoStart").checked;
    const limitEnabled = document.getElementById("cfgLimitSpeedEnabled").checked;
    const speedTyped = document.getElementById("cfgSpeedLimit").value || "500";
    const notifyChecked = settingsNotifyMode !== "none";
    notifyModeSetting = settingsNotifyMode;
    notifyOnComplete = notifyChecked;
    showProgressWindowSetting = document.getElementById("cfgShowProgressWindow").checked;
    if (notifyChecked && "Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }

    const newSettings = {
      show_progress_window: document.getElementById("cfgShowProgressWindow").checked ? "true" : "false",
      start_immediately: document.getElementById("cfgStartImmediately").checked ? "true" : "false",
      overwrite_existing: document.getElementById("cfgOverwriteExisting").checked ? "true" : "false",
      notify_mode: settingsNotifyMode,
      notify_on_complete: notifyChecked ? "true" : "false",

      limit_speed_enabled: limitEnabled ? "true" : "false",
      speed_limit_value: speedTyped,
      speed_limit_kbps: limitEnabled ? speedTyped : "0",
      max_concurrent_downloads: document.getElementById("cfgMaxConcurrent").value || "3",
      default_segments: document.getElementById("cfgDefaultSegments").value || "8",
      retries_on_failure: document.getElementById("cfgRetries").value || "5",

      default_download_dir: document.getElementById("cfgDownloadDir").value.trim(),
      temp_folder: document.getElementById("cfgTempDir").value.trim(),
      sort_by_file_type: document.getElementById("cfgSortByType").checked ? "true" : "false",

      captured_file_types: document.getElementById("cfgCapturedFileTypes").value.trim(),
      captured_video_types: document.getElementById("cfgCapturedVideoTypes").value.trim(),

      proxy_mode: settingsProxyMode,
      proxy_host: document.getElementById("cfgProxyHost").value.trim(),
      proxy_port: document.getElementById("cfgProxyPort").value.trim(),
      proxy_user: document.getElementById("cfgProxyUser").value.trim(),
      proxy_pass: document.getElementById("cfgProxyPass").value,
      read_timeout_sec: document.getElementById("cfgReadTimeout").value || "60",
      ignore_cert_errors: document.getElementById("cfgIgnoreCert").checked ? "true" : "false",

      keep_awake: document.getElementById("cfgKeepAwake").checked ? "true" : "false",
      action_on_complete: document.getElementById("cfgActionComplete").value,
      skip_repeated_playlist: document.getElementById("cfgSkipRepeatedPlaylist").checked ? "true" : "false",
      custom_cmd_enabled: document.getElementById("cfgCustomCmdEnabled").checked ? "true" : "false",
      custom_cmd: document.getElementById("cfgCustomCmd").value.trim(),
      mark_from_internet: document.getElementById("cfgMarkFromInternet").checked ? "true" : "false",
      antivirus_enabled: document.getElementById("cfgAntivirusEnabled").checked ? "true" : "false",
      antivirus_path: document.getElementById("cfgAntivirusPath").value.trim()
    };

    await Promise.all([
      fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newSettings)
      }),
      fetch("/api/settings/autostart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: autoStartChecked })
      })
    ]);
    closeModal("modalSettings");
    alert("Pengaturan berhasil disimpan.");
  };

  // Browser Extension Injector Modal
  let currentExtPath = "";
  async function loadBrowsersModal() {
    const container = document.getElementById("browserListContainer");
    container.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:12px;">Mendeteksi browser yang terpasang...</div>`;
    try {
      const res = await fetch("/api/browsers");
      const data = await res.json();
      currentExtPath = data.extension_path || "";
      document.getElementById("extPathText").textContent = currentExtPath;
      container.innerHTML = "";

      (data.browsers || []).forEach((b) => {
        const card = document.createElement("div");
        card.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;background:var(--bg-main);border:1px solid var(--border);border-radius:8px;";
        const left = document.createElement("div");
        left.innerHTML = `
          <div style="font-weight:600;font-size:0.85rem;">${escapeHtml(b.name)}</div>
          <div style="font-size:0.73rem;color:${b.installed ? "var(--success)" : "var(--text-muted)"};">
            ${b.installed ? "Terpasang (" + escapeHtml(b.engine.toUpperCase()) + ")" : "Tidak terdeteksi"}
          </div>
        `;
        const actions = document.createElement("div");
        actions.style.cssText = "display:flex;gap:6px;flex-shrink:0;";

        if (b.installed) {
          if (b.engine === "chromium") {
            const btnInject = document.createElement("button");
            btnInject.className = "btn primary";
            btnInject.style.cssText = "padding:5px 10px;font-size:0.74rem;";
            btnInject.textContent = "Inject & Jalankan";
            btnInject.onclick = async () => {
              const r = await fetch("/api/browsers/inject", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ browser_id: b.id, mode: "launch_with_ext" })
              });
              const d = await r.json();
              alert(d.message);
            };
            actions.appendChild(btnInject);
          }

          const btnPage = document.createElement("button");
          btnPage.className = "btn";
          btnPage.style.cssText = "padding:5px 10px;font-size:0.74rem;";
          btnPage.textContent = b.engine === "firefox" ? "Pasang Add-on" : "Buka Ekstensi";
          btnPage.onclick = async () => {
            const r = await fetch("/api/browsers/inject", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ browser_id: b.id, mode: "open_extensions_page" })
            });
            const d = await r.json();
            alert(d.message);
          };
          actions.appendChild(btnPage);
        }

        card.appendChild(left);
        card.appendChild(actions);
        container.appendChild(card);
      });
    } catch (e) {
      container.innerHTML = `<div style="color:var(--danger);padding:12px;">Gagal mendeteksi browser: ${escapeHtml(e.message)}</div>`;
    }
  }

  const btnBrowser = document.getElementById("btnOpenBrowserModal");
  if (btnBrowser) {
    btnBrowser.onclick = () => {
      openModal("modalBrowsers");
      loadBrowsersModal();
    };
  }
  document.getElementById("btnCopyExtPath").onclick = async () => {
    if (!currentExtPath) return;
    try {
      await navigator.clipboard.writeText(currentExtPath);
      alert("Path folder ekstensi disalin ke clipboard!");
    } catch (e) {
      alert(currentExtPath);
    }
  };
  document.getElementById("btnOpenExtFolder").onclick = async () => {
    await fetch("/api/browsers/open-ext-folder", { method: "POST" });
  };

  document.getElementById("btnDeleteListOnly").onclick = () => confirmDeleteDownload(false);
  document.getElementById("btnDeleteWithFile").onclick = () => confirmDeleteDownload(true);

  // Right-click Context Menu & Modals
  const rowContextMenu = document.getElementById("rowContextMenu");
  if (rowContextMenu) {
    rowContextMenu.addEventListener("click", (e) => {
      const dblEl = e.target.closest("[data-dbl]");
      if (dblEl) {
        doubleClickAction = dblEl.dataset.dbl;
        localStorage.setItem("phy_dblclick", doubleClickAction);
        hideRowContextMenu();
        return;
      }

      const itemEl = e.target.closest("[data-action]");
      if (!itemEl || itemEl.classList.contains("disabled")) return;
      const action = itemEl.dataset.action;
      const id = contextTargetId || selectedDownloadId;
      hideRowContextMenu();
      if (!id) return;

      if (action === "open") actionOpenFile(id);
      else if (action === "open-with") actionOpenWith(id);
      else if (action === "open-folder") actionOpenFolder(id);
      else if (action === "move-rename") openMoveRenameModal(id);
      else if (action === "redownload") actionRedownload(id);
      else if (action === "resume") actionResume(id);
      else if (action === "stop") actionPause(id);
      else if (action === "refresh-url") openRefreshUrlModal(id);
      else if (action === "remove") actionDelete(id);
      else if (action === "move-to-queue") actionQueueToggle(id, true);
      else if (action === "delete-from-queue") actionQueueToggle(id, false);
      else if (action === "properties") openDetailModal(id);
    });
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#rowContextMenu")) {
      hideRowContextMenu();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideRowContextMenu();
    } else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
      if (selectedDownloadId && !document.querySelector(".modal-overlay.open")) {
        e.preventDefault();
        openMoveRenameModal(selectedDownloadId);
      }
    }
  });

  document.getElementById("btnSubmitMoveRename").onclick = async () => {
    const id = contextTargetId || selectedDownloadId;
    if (!id) return;
    const new_filename = document.getElementById("inputMoveFilename").value.trim();
    const new_dir = document.getElementById("inputMoveDir").value.trim();
    if (!new_filename) {
      alert("Nama file tidak boleh kosong.");
      return;
    }
    const res = await fetch(`/api/downloads/${id}/move-rename`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_filename, new_dir }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      alert(data.detail || data.message || "Gagal memindahkan/mengubah nama file.");
    } else {
      closeModal("modalMoveRename");
      loadDownloads();
    }
  };

  document.getElementById("btnSubmitRefreshUrl").onclick = async () => {
    const id = contextTargetId || selectedDownloadId;
    if (!id) return;
    const new_url = document.getElementById("inputRefreshUrl").value.trim();
    if (!new_url) {
      alert("URL tidak boleh kosong.");
      return;
    }
    const res = await fetch(`/api/downloads/${id}/refresh-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_url }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      alert(data.detail || data.message || "Gagal memperbarui URL.");
    } else {
      closeModal("modalRefreshUrl");
      loadDownloads();
    }
  };

  // Error Log Viewer Modal
  async function loadErrorLogs() {
    const box = document.getElementById("logContentBox");
    const pathEl = document.getElementById("logFilePath");
    box.textContent = "Memuat log...";
    try {
      const res = await fetch("/api/logs");
      const data = await res.json();
      pathEl.textContent = data.log_file || "";
      if (data.lines && data.lines.length > 0) {
        box.textContent = data.lines.join("\n");
        box.scrollTop = box.scrollHeight;
      } else {
        box.textContent = "Tidak ada error tercatat. Semua berjalan normal.";
      }
    } catch (e) {
      box.textContent = "Gagal memuat log: " + e.message;
    }
  }

  document.getElementById("btnOpenLogsModal").onclick = () => {
    openModal("modalLogs");
    loadErrorLogs();
  };
  document.getElementById("btnRefreshLogs").onclick = loadErrorLogs;
  document.getElementById("btnClearLogs").onclick = async () => {
    await fetch("/api/logs/clear", { method: "POST" });
    loadErrorLogs();
  };

  // Updater inside Settings > Update
  const btnUpdater = document.getElementById("btnOpenUpdaterModal");
  if (btnUpdater) {
    btnUpdater.onclick = () => {
      openModal("modalUpdater");
      checkUpdateStatus();
    };
  }

  async function checkDepsStatus() {
    const ytEl = document.getElementById("depYtdlpStatus");
    const ffEl = document.getElementById("depFfmpegStatus");
    if (!ytEl || !ffEl) return;
    try {
      const res = await fetch("/api/deps/status");
      const data = await res.json();
      if (data.ytdlp?.busy) {
        ytEl.innerHTML = `<span style="color: #60a5fa;">Sedang mengunduh / memperbarui...</span>`;
      } else if (data.ytdlp?.installed) {
        ytEl.innerHTML = `<span style="color: var(--success); font-weight: 600;">Terpasang</span> (${data.ytdlp.version || "aktif"})`;
      } else {
        ytEl.innerHTML = `<span style="color: #f59e0b;">Belum terpasang (akan diunduh otomatis)</span>`;
      }

      if (data.ffmpeg?.busy) {
        ffEl.innerHTML = `<span style="color: #60a5fa;">Sedang mengunduh / memperbarui...</span>`;
      } else if (data.ffmpeg?.installed) {
        ffEl.innerHTML = `<span style="color: var(--success); font-weight: 600;">Terpasang</span> (${data.ffmpeg.version || "aktif"})`;
      } else {
        ffEl.innerHTML = `<span style="color: #f59e0b;">Belum terpasang (akan diunduh otomatis)</span>`;
      }
    } catch (e) {
      ytEl.textContent = "Gagal memeriksa status";
      ffEl.textContent = "Gagal memeriksa status";
    }
  }

  async function checkUpdateStatus() {
    checkDepsStatus();
    const statusText = document.getElementById("updateStatusText");
    statusText.textContent = "Sedang memeriksa pembaruan server...";
    try {
      const res = await fetch("/api/updater/check");
      const data = await res.json();
      if (data.has_update) {
        statusText.innerHTML = `<span style="color: #60a5fa; font-weight: 600;">Versi baru tersedia!</span><br><pre style="font-size:0.75rem; background:#111; padding:6px; border-radius:4px; margin-top:4px;">${data.change_log}</pre>`;
        document.getElementById("btnApplyUpdateNow").style.display = "inline-block";
      } else {
        statusText.innerHTML = `<span style="color: var(--success); font-weight: 600;">Aplikasi Anda menggunakan versi terbaru dan stabil.</span><br><small style="color: var(--text-muted);">Perubahan dapat diperbarui kapan saja menggunakan tombol perbarui atau skrip Update.bat.</small>`;
        document.getElementById("btnApplyUpdateNow").style.display = "none";
      }
    } catch (e) {
      statusText.textContent = "Tidak dapat memeriksa pembaruan saat ini.";
    }
  }

  document.getElementById("btnCheckUpdateNow").onclick = checkUpdateStatus;

  document.getElementById("btnApplyUpdateNow").onclick = async () => {
    const btn = document.getElementById("btnApplyUpdateNow");
    btn.textContent = "Menerapkan...";
    btn.disabled = true;
    try {
      const res = await fetch("/api/updater/apply", { method: "POST" });
      const data = await res.json();
      alert(data.message);
      if (data.success) {
        location.reload();
      }
    } catch (e) {
      alert("Gagal update: " + e.message);
    } finally {
      btn.textContent = "Perbarui Sekarang";
      btn.disabled = false;
    }
  };

  const btnUpdateDeps = document.getElementById("btnUpdateDepsNow");
  if (btnUpdateDeps) {
    btnUpdateDeps.onclick = async () => {
      btnUpdateDeps.textContent = "Memperbarui...";
      btnUpdateDeps.disabled = true;
      try {
        const res = await fetch("/api/deps/update", { method: "POST" });
        const data = await res.json();
        await checkDepsStatus();
        alert(`yt-dlp: ${data.ytdlp?.message || "-"}\nFFmpeg: ${data.ffmpeg?.message || "-"}`);
      } catch (e) {
        alert("Gagal memperbarui komponen: " + e.message);
      } finally {
        btnUpdateDeps.textContent = "Perbarui yt-dlp & FFmpeg";
        btnUpdateDeps.disabled = false;
      }
    };
  }
});

function classifyUrlRecommendation(rawUrl) {
  let host = "";
  let path = "";
  try {
    const u = new URL(rawUrl);
    host = u.hostname.replace(/^www\./i, "").toLowerCase();
    path = u.pathname.toLowerCase();
  } catch {
    return null;
  }

  if (/\.(m3u8|mpd)(\?|$)/i.test(rawUrl) || /(pornhub|xvideos|xhamster|xnxx|redtube|youporn|spankbang)\./i.test(host)) {
    return {
      host,
      kind: "bridge",
      badge: "🛡 Streaming / Perlu Browser",
      text: "Jika grab langsung gagal (blokir ISP/SSL/403), buka di browser lalu unduh lewat tombol Download (MP4 / Browser Bridge) dari ekstensi."
    };
  }

  if (/(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|twitter\.com|x\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com)/i.test(host)) {
    return {
      host,
      kind: "video",
      badge: "🎬 Video Platform",
      text: "Rekomendasi: Gunakan Media Grabber (yt-dlp) untuk memilih resolusi terbaik atau ekstrak audio MP3."
    };
  }

  if (/(drive\.google\.com|mediafire\.com|mega\.nz|dropbox\.com|1fichier\.com|pixeldrain\.com)/i.test(host)) {
    return {
      host,
      kind: "cloud",
      badge: "☁️ Cloud Storage",
      text: "Rekomendasi: Pastikan tautan bersifat publik. Jika muncul halaman preview, klik tombol unduh dari browser."
    };
  }

  if (/\.(zip|rar|7z|tar|gz|exe|msi|iso|apk|pdf|mp4|mkv|webm|mp3|flac|dmg|pkg)(\?|$)/i.test(path)) {
    return {
      host,
      kind: "direct",
      badge: "⚡ Direct Multi-Segment",
      text: "Rekomendasi: Optimal dengan 8–32 koneksi paralel untuk kecepatan unduh maksimal."
    };
  }

  return {
    host,
    kind: "web",
    badge: "🌐 Auto-Detect",
    text: "Rekomendasi: Phy DM akan mendeteksi tipe file atau stream video secara otomatis."
  };
}

function updateUrlRecommendationBox() {
  const input = document.getElementById("inputUrl");
  const box = document.getElementById("urlRecommendationBox");
  if (!input || !box) return;

  const lines = input.value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));

  if (lines.length === 0) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }

  box.style.display = "flex";
  box.innerHTML = lines.slice(0, 5).map((u) => {
    const rec = classifyUrlRecommendation(u);
    if (!rec) return "";
    return `
      <div class="url-rec-item">
        <span class="url-rec-badge ${rec.kind}">${rec.badge}</span>
        <div class="url-rec-text">
          <span class="url-rec-domain">${escapeHtml(rec.host)}:</span>${escapeHtml(rec.text)}
        </div>
      </div>
    `;
  }).join("") + (lines.length > 5 ? `<div class="url-rec-text" style="font-size:0.7rem;padding-left:4px;">+${lines.length - 5} URL lainnya...</div>` : "");
}

function getDownloadMethodBadge(d) {
  const url = String(d.url || "").toLowerCase();
  if (url.startsWith("bridge://") || (d.error_message || "").includes("Browser Bridge")) {
    return `<span class="row-method-tag bridge">🛡 Bridge</span>`;
  }
  if (/\.(m3u8|mpd)(\?|$)/i.test(url)) {
    return `<span class="row-method-tag video">📡 HLS</span>`;
  }
  if (/(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|x\.com|twitter\.com|pornhub\.com|vimeo\.com)/i.test(url)) {
    return `<span class="row-method-tag video">🎬 yt-dlp</span>`;
  }
  return `<span class="row-method-tag direct">⚡ Direct</span>`;
}

function getErrorRecommendation(errMsg) {
  const msg = String(errMsg || "").toLowerCase();
  if (!msg) return "";
  if (msg.includes("unable to extract title") || msg.includes("certificate_verify_failed") || msg.includes("hostname mismatch") || msg.includes("getaddrinfo") || msg.includes("failed to resolve") || msg.includes("remotedisconnected") || msg.includes("connection aborted")) {
    return "Rekomendasi: Koneksi diputus/diblokir ISP — buka di browser (VPN/DoH) lalu unduh via Browser Bridge di ekstensi";
  }
  if (msg.includes("472") || msg.includes("403") || msg.includes("forbidden") || msg.includes("unauthorized")) {
    return "Rekomendasi: Server menolak IP/sesi luar browser — gunakan Browser Bridge di ekstensi browser";
  }
  if (msg.includes("timeout") || msg.includes("timed out")) {
    return "Rekomendasi: Koneksi timeout — coba ulangi atau gunakan Browser Bridge / VPN yang lebih stabil";
  }
  if (msg.includes("404") || msg.includes("not found")) {
    return "Rekomendasi: Tautan kedaluwarsa, muat ulang halaman sumber lalu tangkap ulang URL";
  }
  return "";
}
