// Site-specific video URL & title extractors (TikTok, Instagram, YouTube, X/Twitter)
function isInstagramPermalinkPath(pathname) {
  return /\/(p|reel|reels|tv)\/[^/?#]+/.test(pathname) || /\/stories\/[^/?#]+\/\d+/.test(pathname);
}

function normalizeInstagramUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("instagram.com")) {
      u.pathname = u.pathname.replace(/^\/reels\/([^/?#]+)/, "/reel/$1");
      return u.origin + u.pathname;
    }
  } catch (e) {}
  return rawUrl;
}

function parseInstagramCdnItem(item) {
  try {
    const u = new URL(item.url);
    const isIgCdn = u.hostname.includes("cdninstagram.com") || u.hostname.includes("fbcdn.net");
    if (!isIgCdn) return null;

    u.searchParams.delete("bytestart");
    u.searchParams.delete("byteend");
    const cleanUrl = u.toString();
    const dedupKey = u.origin + u.pathname;

    let res = item.resolution || "";
    let isAudio = false;
    let isProgressive = false;
    let isDash = false;
    let codec = "";

    const efg = u.searchParams.get("efg");
    if (efg) {
      try {
        const decoded = JSON.parse(atob(efg.replace(/-/g, "+").replace(/_/g, "/")));
        const tag = String(decoded.vencode_tag || "");
        const tagLower = tag.toLowerCase();
        if (tagLower.includes("audio") || tagLower.includes("heaac") || tagLower.includes("_aac")) {
          isAudio = true;
        }
        if (tagLower.includes("dash")) isDash = true;
        if (tagLower.includes("progressive") && !isDash) isProgressive = true;

        const resMatch = tag.match(/(?:_|^|\.)(2160|1440|1080|720|540|480|360|240)[pP]?(?:_|$|\.)/);
        if (resMatch && !isAudio) {
          res = `${resMatch[1]}p`;
        }
        if (tagLower.includes("av1")) codec = "AV1";
        else if (tagLower.includes("vp9")) codec = "VP9";
        else if (tagLower.includes("h264") || tagLower.includes("avc")) codec = "H.264";
      } catch (e) {}
    }

    return {
      ...item,
      url: cleanUrl,
      dedupKey,
      resolution: res,
      isAudio,
      isProgressive,
      isDash,
      codec,
    };
  } catch (e) {
    return null;
  }
}

function resolveVideoUrl(videoEl) {
  const href = window.location.href;
  const host = window.location.hostname;

  if (!videoEl) return href;

  if (host.includes("youtube.com") && !/\/(watch|shorts)/.test(window.location.pathname)) {
    const ytCard = videoEl.closest("ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytd-compact-video-renderer");
    if (ytCard) {
      const link = ytCard.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
      if (link && link.href) return link.href;
    }
  }

  if (host.includes("instagram.com")) {
    if (isInstagramPermalinkPath(window.location.pathname)) {
      return normalizeInstagramUrl(href);
    }
    let el = videoEl.closest("article") || videoEl.closest("div[role='presentation']") || videoEl.parentElement;
    for (let depth = 0; el && depth < 16; depth++) {
      if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
      const links = el.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"], a[href*="/tv/"], a[href*="/stories/"]');
      for (const link of links) {
        try {
          if (link.href && isInstagramPermalinkPath(new URL(link.href).pathname)) {
            return normalizeInstagramUrl(link.href);
          }
        } catch (e) {}
      }
      el = el.parentElement;
    }
  }

  if (host.includes("x.com") || host.includes("twitter.com")) {
    const tweet = videoEl.closest("article[data-testid='tweet']");
    if (tweet) {
      const link = tweet.querySelector('a[href*="/status/"]');
      if (link && link.href) return link.href;
    }
  }

  if (host.includes("tiktok.com") && !window.location.pathname.includes("/video/")) {
    let el = videoEl.closest('[data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article') || videoEl.parentElement;
    let foundAuthor = "";
    let foundVideoId = "";
    for (let depth = 0; el && depth < 8; depth++) {
      if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
      const link = el.querySelector('a[href*="/video/"]');
      if (link && link.href) return link.href;

      if (!foundVideoId && el.id) {
        const idMatch = el.id.match(/(\d{18,20})/);
        if (idMatch) foundVideoId = idMatch[1];
      }
      if (!foundAuthor) {
        const aLink = el.querySelector('a[href^="/@"]');
        if (aLink) {
          const m = aLink.getAttribute("href").match(/^\/@([^/?#]+)/);
          if (m) foundAuthor = m[1];
        }
      }
      el = el.parentElement;
    }
    if (foundVideoId && foundAuthor) {
      return `https://www.tiktok.com/@${foundAuthor}/video/${foundVideoId}`;
    }
  }

  return href;
}

function resolveVideoTitle(videoEl) {
  const host = window.location.hostname;

  if (videoEl) {
    const directLabel = videoEl.getAttribute("title") || videoEl.getAttribute("aria-label") || "";

    if (host.includes("tiktok.com")) {
      let el = videoEl.parentElement;
      for (let depth = 0; el && depth < 10; depth++) {
        if (el === document.body || el === document.documentElement || el.querySelectorAll("video").length > 1) break;
        const authorEl = el.querySelector(
          '[data-e2e="video-author-uniqueid"], [data-e2e="browse-username"], [data-e2e="feed-card-author-name"], h3[data-e2e], a[href^="/@"]'
        );
        const descEl = el.querySelector(
          '[data-e2e="video-desc"], [data-e2e="new-desc-span"], [data-e2e="browse-video-desc"], h1[data-e2e]'
        );
        const author = authorEl ? authorEl.textContent.trim().replace(/^@/, "").split("\n")[0] : "";
        const desc = descEl ? descEl.textContent.trim().replace(/\s+/g, " ").slice(0, 70) : "";
        if (desc || author) {
          return [author ? `@${author}` : "", desc].filter(Boolean).join(" - ");
        }
        el = el.parentElement;
      }
    }

    if (host.includes("instagram.com")) {
      const card = videoEl.closest("article") || videoEl.closest("div[role='presentation']");
      if (card) {
        const userEl = card.querySelector("header a, a[href^='/']:not([href*='/reel/']):not([href*='/reels/']):not([href*='/p/']):not([href*='/tv/'])");
        const capEl = card.querySelector("h1, ul span[dir='auto'], div > span[dir='auto']");
        const user = userEl ? userEl.textContent.trim().split("\n")[0].replace(/^@/, "") : "";
        let cap = capEl ? capEl.textContent.trim().replace(/\s+/g, " ").slice(0, 70) : "";
        if (user && cap && cap.replace(/^@/, "").toLowerCase() === user.toLowerCase()) {
          cap = "";
        }
        if (cap || user) {
          return [user ? `@${user}` : "", cap].filter(Boolean).join(" - ");
        }
      }
    }

    if (host.includes("youtube.com")) {
      const ytTitle = document.querySelector("ytd-reel-video-renderer[is-active] h2, ytd-watch-metadata h1, #title h1");
      if (ytTitle && ytTitle.textContent.trim()) {
        return ytTitle.textContent.trim().slice(0, 90);
      }
    }

    if (host.includes("x.com") || host.includes("twitter.com")) {
      const tweet = videoEl.closest("article[data-testid='tweet']");
      if (tweet) {
        const txt = tweet.querySelector("[data-testid='tweetText']");
        if (txt && txt.textContent.trim()) return txt.textContent.trim().replace(/\s+/g, " ").slice(0, 80);
      }
    }

    if (directLabel.trim()) return directLabel.trim().slice(0, 80);
  }

  const ogTitle = document.querySelector('meta[property="og:title"]');
  const rawTitle = (ogTitle && ogTitle.getAttribute("content")) || document.title || "Video";
  return rawTitle.replace(/^\(\d+\)\s*/, "").trim() || "Video";
}

function isFeedWithoutPermalink(targetUrl) {
  try {
    const u = new URL(targetUrl);
    if (u.hostname.includes("tiktok.com") && !u.pathname.includes("/video/")) return true;
    if (u.hostname.includes("instagram.com") && !isInstagramPermalinkPath(u.pathname)) return true;
  } catch (e) {}
  return false;
}
