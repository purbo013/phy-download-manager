// URL classification, method badges, and error troubleshooting recommendations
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
      text: "Jika grab langsung gagal (blokir ISP/SSL/403), buka di browser lalu unduh lewat tombol Download (MP4 / Browser Bridge) dari ekstensi.",
    };
  }

  if (/(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|twitter\.com|x\.com|vimeo\.com|twitch\.tv|dailymotion\.com|bilibili\.com)/i.test(host)) {
    return {
      host,
      kind: "video",
      badge: "🎬 Video Platform",
      text: "Rekomendasi: Gunakan Media Grabber (yt-dlp) untuk memilih resolusi terbaik atau ekstrak audio MP3.",
    };
  }

  if (/(drive\.google\.com|mediafire\.com|mega\.nz|dropbox\.com|1fichier\.com|pixeldrain\.com)/i.test(host)) {
    return {
      host,
      kind: "cloud",
      badge: "☁️ Cloud Storage",
      text: "Rekomendasi: Pastikan tautan bersifat publik. Jika muncul halaman preview, klik tombol unduh dari browser.",
    };
  }

  if (/\.(zip|rar|7z|tar|gz|exe|msi|iso|apk|pdf|mp4|mkv|webm|mp3|flac|dmg|pkg)(\?|$)/i.test(path)) {
    return {
      host,
      kind: "direct",
      badge: "⚡ Direct Multi-Segment",
      text: "Rekomendasi: Optimal dengan 8–32 koneksi paralel untuk kecepatan unduh maksimal.",
    };
  }

  return {
    host,
    kind: "web",
    badge: "🌐 Auto-Detect",
    text: "Rekomendasi: Phy DM akan mendeteksi tipe file atau stream video secara otomatis.",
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
  if (msg.includes("503") || msg.includes("429") || msg.includes("rate-limit")) {
    return "Rekomendasi: Server membatasi koneksi paralel (503/429) — Phy DM otomatis beralih ke 1 koneksi; jika tetap ditolak, unduh via Browser Bridge";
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
