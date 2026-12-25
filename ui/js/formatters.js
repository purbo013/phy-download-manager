// Formatting, date-range filtering, and file icon helpers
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
    const dayOfWeek = (now.getDay() + 6) % 7;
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
