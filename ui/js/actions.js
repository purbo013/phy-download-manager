// Download row actions, external file launch, and right-click context menu
let pendingDeleteId = null;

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
    alert("File belum selesai diunduh.");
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
    method: "POST",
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
    method: "POST",
  });
  if (selectedDownloadId === id) selectedDownloadId = null;
  loadDownloads();
}
