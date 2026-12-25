// Browser-Bridge streaming module (loaded by background.js via importScripts)
const activeBridgeUrls = new Set();

async function handleBridgeDownload(url, filename, referrer, isHlsHint, sendResponse) {
  if (!url) {
    return sendResponse({ success: false, error: "URL kosong" });
  }
  if (activeBridgeUrls.has(url)) {
    return sendResponse({ success: false, error: "Unduhan untuk video ini sudah berjalan." });
  }
  activeBridgeUrls.add(url);
  let downloadId = null;
  try {
    const isHlsUrl = String(url || "").toLowerCase().split("?")[0].endsWith(".m3u8") || Boolean(isHlsHint);
    const fetchOpts = { credentials: "include" };
    if (referrer) {
      fetchOpts.referrer = referrer;
    }
    const resp = await fetch(url, fetchOpts);
    if (!resp.ok) {
      return sendResponse({ success: false, error: `Browser fetch HTTP ${resp.status}` });
    }

    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const isHls = isHlsUrl || ct.includes("mpegurl");

    if (isHls) {
      let playlistText = await resp.text();
      let playlistUrl = resp.url || url;

      if (playlistText.includes("#EXT-X-STREAM-INF")) {
        const lines = playlistText.split(/\r?\n/);
        let bestBw = -1;
        let bestUrl = "";
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i].trim();
          if (ln.startsWith("#EXT-X-STREAM-INF:")) {
            const bw = parseInt((ln.match(/BANDWIDTH=(\d+)/i) || [])[1] || "0", 10);
            for (let j = i + 1; j < lines.length; j++) {
              const cand = lines[j].trim();
              if (cand && !cand.startsWith("#")) {
                if (bw >= bestBw) {
                  bestBw = bw;
                  bestUrl = new URL(cand, playlistUrl).href;
                }
                break;
              }
            }
          }
        }
        if (bestUrl) {
          const varResp = await fetch(bestUrl, { credentials: "include" });
          if (varResp.ok) {
            playlistText = await varResp.text();
            playlistUrl = bestUrl;
          }
        }
      }

      const segUrls = [];
      for (const rawLine of playlistText.split(/\r?\n/)) {
        const ln = rawLine.trim();
        if (!ln) continue;
        if (ln.startsWith("#EXT-X-MAP:")) {
          const m = ln.match(/URI="([^"]+)"/i);
          if (m) segUrls.push(new URL(m[1], playlistUrl).href);
        } else if (!ln.startsWith("#")) {
          segUrls.push(new URL(ln, playlistUrl).href);
        }
      }

      if (segUrls.length === 0) {
        return sendResponse({ success: false, error: "Playlist HLS kosong atau terenkripsi." });
      }

      const initRes = await fetch(`${PHY_API}/api/bridge/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: url,
          filename: filename || "video.mp4",
          total_bytes: 0,
          is_hls: true,
        }),
      });
      const initData = await initRes.json();
      if (!initRes.ok || !initData.download_id) {
        return sendResponse({ success: false, error: initData.detail || "Gagal inisialisasi HLS bridge" });
      }
      downloadId = initData.download_id;
      sendResponse({ success: true, data: { download_id: downloadId, native_popup: Boolean(initData.native_popup) } });

      for (let sIdx = 0; sIdx < segUrls.length; sIdx++) {
        const segResp = await fetch(segUrls[sIdx], { credentials: "include" });
        if (!segResp.ok) throw new Error(`Segmen HLS HTTP ${segResp.status}`);
        const buf = new Uint8Array(await segResp.arrayBuffer());
        const segPct = Math.min(99, Math.round(((sIdx + 1) / segUrls.length) * 100));
        await fetch(`${PHY_API}/api/bridge/chunk/${downloadId}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Bridge-Progress": String(segPct),
          },
          body: buf,
        });
      }
      await fetch(`${PHY_API}/api/bridge/complete/${downloadId}`, { method: "POST" });
      return;
    }

    const totalBytes = parseInt(resp.headers.get("content-length") || "0", 10) || 0;
    const initRes = await fetch(`${PHY_API}/api/bridge/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: url,
        filename: filename || "video.mp4",
        total_bytes: totalBytes,
        is_hls: false,
      }),
    });
    const initData = await initRes.json();
    if (!initRes.ok || !initData.download_id) {
      return sendResponse({ success: false, error: initData.detail || "Gagal inisialisasi bridge" });
    }
    downloadId = initData.download_id;
    sendResponse({ success: true, data: { download_id: downloadId, native_popup: Boolean(initData.native_popup) } });

    const reader = resp.body.getReader();
    const CHUNK_TARGET = 1024 * 1024;
    let buffers = [];
    let bufferedLen = 0;

    const flushBuffer = async () => {
      if (bufferedLen === 0) return;
      const merged = new Uint8Array(bufferedLen);
      let offset = 0;
      for (const b of buffers) {
        merged.set(b, offset);
        offset += b.length;
      }
      buffers = [];
      bufferedLen = 0;
      await fetch(`${PHY_API}/api/bridge/chunk/${downloadId}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: merged,
      });
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        buffers.push(value);
        bufferedLen += value.length;
        if (bufferedLen >= CHUNK_TARGET) {
          await flushBuffer();
        }
      }
    }
    await flushBuffer();
    await fetch(`${PHY_API}/api/bridge/complete/${downloadId}`, { method: "POST" });
  } catch (err) {
    if (downloadId) {
      fetch(`${PHY_API}/api/bridge/fail/${downloadId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: err.message || "Browser-Bridge gagal" }),
      }).catch(() => {});
    } else {
      sendResponse({ success: false, offline: true, error: err.message });
    }
  } finally {
    activeBridgeUrls.delete(url);
  }
}
