// Floating Download Button for Video Players (IDM-style)
function injectVideoGrabber() {
  const videos = document.querySelectorAll("video");
  videos.forEach((video) => {
    if (video.dataset.apexGrabberInjected) return;
    video.dataset.apexGrabberInjected = "true";

    const container = document.createElement("div");
    container.className = "apexget-video-badge";
    container.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
      <span>Unduh Video Ini (ApexGet)</span>
    `;

    container.onclick = (e) => {
      e.stopPropagation();
      e.preventDefault();
      const currentUrl = window.location.href;
      const title = document.title || "Video";

      chrome.runtime.sendMessage({
        type: "GRAB_MEDIA",
        url: currentUrl,
        title: title
      }, (resp) => {
        if (resp && resp.success) {
          container.style.background = "#10b981";
          container.querySelector("span").textContent = "Terkirim ke ApexGet!";
          setTimeout(() => {
            container.style.background = "";
            container.querySelector("span").textContent = "Unduh Video Ini (ApexGet)";
          }, 3000);
        } else {
          alert("Pastikan aplikasi desktop ApexGet sedang berjalan di latar belakang.");
        }
      });
    };

    // Position relative to video or video container
    const parent = video.parentElement;
    if (parent) {
      const pos = window.getComputedStyle(parent).position;
      if (pos === "static") {
        parent.style.position = "relative";
      }
      parent.appendChild(container);
    }
  });
}

// Observe dynamic DOM changes for newly mounted videos
const observer = new MutationObserver(() => {
  injectVideoGrabber();
});
observer.observe(document.body, { childList: true, subtree: true });
injectVideoGrabber();
