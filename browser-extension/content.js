// Classic IDM Floating Video Grabber Implementation
function createIDMPanel(video) {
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
      <div class="idm-quality-header">Pilih Kualitas Video:</div>
      <div class="idm-quality-item" data-fmt="bestvideo+bestaudio/best">
        <span>Kualitas Terbaik (Full HD)</span>
        <span class="idm-quality-badge">Auto</span>
      </div>
      <div class="idm-quality-item" data-fmt="bestvideo[height<=1080]+bestaudio/best[height<=1080]">
        <span>1080p (MP4 HD)</span>
        <span class="idm-quality-badge">1080p</span>
      </div>
      <div class="idm-quality-item" data-fmt="bestvideo[height<=720]+bestaudio/best[height<=720]">
        <span>720p (MP4 HD)</span>
        <span class="idm-quality-badge">720p</span>
      </div>
      <div class="idm-quality-item" data-fmt="bestvideo[height<=480]+bestaudio/best[height<=480]">
        <span>480p (MP4)</span>
        <span class="idm-quality-badge">480p</span>
      </div>
      <div class="idm-quality-item" data-fmt="bestaudio/best">
        <span>Audio Saja (MP3)</span>
        <span class="idm-quality-badge">Audio</span>
      </div>
    </div>
    <div class="idm-panel-toast">Terkirim ke ApexGet!</div>
  `;

  const mainBtn = panel.querySelector(".idm-panel-main");
  const menu = panel.querySelector(".idm-quality-menu");
  const btnClose = panel.querySelector(".idm-panel-btn.close");
  const btnHelp = panel.querySelector(".idm-panel-btn.help");
  const toast = panel.querySelector(".idm-panel-toast");

  function showToast(text, color = "#38bdf8") {
    toast.textContent = text;
    toast.style.color = color;
    toast.classList.add("show");
    setTimeout(() => {
      toast.classList.remove("show");
    }, 2800);
  }

  function triggerDownload(formatId = "bestvideo+bestaudio/best") {
    const currentUrl = window.location.href;
    const title = document.title || "Video";

    chrome.runtime.sendMessage({
      type: "GRAB_MEDIA",
      url: currentUrl,
      title: title,
      format_id: formatId
    }, (resp) => {
      if (resp && resp.success) {
        showToast("Terkirim ke ApexGet!", "#4ade80");
      } else {
        showToast("Buka ApexGet Desktop terlebih dahulu", "#f87171");
      }
    });
  }

  // Toggle quality menu when clicking main area
  mainBtn.onclick = (e) => {
    e.stopPropagation();
    e.preventDefault();
    menu.classList.toggle("show");
  };

  // Close menu when clicking outside
  document.addEventListener("click", () => {
    menu.classList.remove("show");
  });

  // Handle format item click
  panel.querySelectorAll(".idm-quality-item").forEach((item) => {
    item.onclick = (e) => {
      e.stopPropagation();
      menu.classList.remove("show");
      const fmt = item.dataset.fmt;
      triggerDownload(fmt);
    };
  });

  // Close button hides panel
  btnClose.onclick = (e) => {
    e.stopPropagation();
    panel.style.display = "none";
  };

  // Help button
  btnHelp.onclick = (e) => {
    e.stopPropagation();
    alert("ApexGet Video Grabber:\nKlik 'Download this video' untuk memilih kualitas video dan mengunduh langsung melalui ApexGet Download Manager.");
  };

  return panel;
}

function injectVideoGrabbers() {
  const videos = document.querySelectorAll("video");
  videos.forEach((video) => {
    if (video.dataset.apexGrabberInjected) return;
    video.dataset.apexGrabberInjected = "true";

    const panel = createIDMPanel(video);

    // Find suitable positioning container
    let container = video.parentElement;
    if (container) {
      const pos = window.getComputedStyle(container).position;
      if (pos === "static") {
        container.style.position = "relative";
      }
      container.appendChild(panel);
    }
  });
}

// Observe DOM mutations for video elements loaded dynamically (YouTube, reels, etc.)
const observer = new MutationObserver(() => {
  injectVideoGrabbers();
});

observer.observe(document.body, { childList: true, subtree: true });
injectVideoGrabbers();
