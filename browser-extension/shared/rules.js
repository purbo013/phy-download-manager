// Shared single-source-of-truth rules for Phy Download Manager Extension
// Loaded by background.js (via importScripts) and content_scripts (manifest.json)
(function (root) {
  const BRIDGE_CDN_REGEX = /(xvideos-cdn\.com|phncdn\.com|ypncdn\.com|r66nv9ed\.com|playcdn\.de|plontrix\.xyz)/i;

  const BRIDGE_ERROR_KEYWORDS = [
    "403",
    "472",
    "401",
    "429",
    "503",
    "forbidden",
    "browser bridge",
    "certificate",
    "getaddrinfo",
    "failed to resolve",
    "timed out",
    "timeout",
    "remotedisconnected",
    "connection aborted",
    "connectionreseterror",
    "10054",
    "forcibly closed",
    "transporterror",
    "unable to download webpage",
  ];

  const SEGMENT_FILE_PREFIXES = ["init-", "seg-", "segment-", "chunk-", "frag-"];

  function needsBrowserBridgeCdn(url) {
    return BRIDGE_CDN_REGEX.test(String(url || ""));
  }

  function shouldFallbackToBridge(errMsg) {
    const lower = String(errMsg || "").toLowerCase();
    return BRIDGE_ERROR_KEYWORDS.some((kw) => lower.includes(kw));
  }

  function isSegmentOrInitUrl(url) {
    const clean = String(url || "").toLowerCase().split("?")[0];
    const file = clean.split("/").pop() || "";
    if (file === "init.mp4") return true;
    return SEGMENT_FILE_PREFIXES.some((p) => file.startsWith(p));
  }

  root.PHY_RULES = {
    BRIDGE_CDN_REGEX,
    BRIDGE_ERROR_KEYWORDS,
    SEGMENT_FILE_PREFIXES,
    needsBrowserBridgeCdn,
    shouldFallbackToBridge,
    isSegmentOrInitUrl,
  };
})(typeof self !== "undefined" ? self : window);
