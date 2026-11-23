const APEX_API = "http://127.0.0.1:9614";

document.addEventListener("DOMContentLoaded", async () => {
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");
  const checkIntercept = document.getElementById("checkIntercept");

  // Load preferences
  const settings = await chrome.storage.local.get({ enabled: true });
  checkIntercept.checked = settings.enabled;

  checkIntercept.onchange = () => {
    chrome.storage.local.set({ enabled: checkIntercept.checked });
  };

  // Check health
  try {
    const res = await fetch(`${APEX_API}/api/version`);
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

  // Open Dashboard
  document.getElementById("btnOpenApp").onclick = () => {
    chrome.tabs.create({ url: APEX_API });
  };

  // Grab Media on Current Tab
  document.getElementById("btnGrabCurrent").onclick = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return;

    chrome.runtime.sendMessage({
      type: "GRAB_MEDIA",
      url: tab.url,
      title: tab.title || "Video"
    }, (resp) => {
      if (resp && resp.success) {
        alert("Unduhan berhasil dikirim ke ApexGet!");
      } else {
        alert("Gagal mengirim ke ApexGet. Pastikan engine desktop sedang berjalan.");
      }
    });
  };
});
