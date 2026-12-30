const SKIP = /^(?:data:|blob:|javascript:|mailto:|tel:|#)/i;
const TEXT_LIMIT = 8 * 1024 * 1024;
const BAD_CANDIDATE = /[\s\\<>{}\[\]|^`]/;

function safePath(url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }
  pathname = pathname || "/";
  if (pathname.endsWith("/")) pathname += "index.html";
  pathname = pathname.replace(/^\/+/, "").replace(/\.\.(?:\/|$)/g, "_");
  if (url.search) {
    let hash = 7;
    for (const char of url.search) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    pathname = pathname.replace(/(\.[^./]+)?$/, "-q" + hash.toString(16) + "$1");
  }
  return pathname || "index.html";
}

export class Crawler {
  constructor(options = {}) {
    this.limit = Math.max(1, Math.min(5000, Number(options.limit) || 500));
    this.workers = Math.max(1, Math.min(8, Number(options.workers) || 4));
    this.sameOrigin = options.sameOrigin !== false;
    this.onEvent = options.onEvent || (() => {});
    this.onUpdate = options.onUpdate || (() => {});
    this.queue = [];
    this.seen = new Set();
    this.files = new Map();
    this.records = [];
    this.done = 0;
    this.failed = 0;
    this.bytes = 0;
    this.stopped = false;
    this.inFlight = 0;
    this.base = null;
  }

  stats() {
    return { queued: this.queue.length, done: this.done, failed: this.failed,
      bytes: this.bytes, files: this.files.size, total: this.seen.size, inFlight: this.inFlight };
  }

  add(raw, base, reason = "discovered") {
    if (typeof raw !== "string") return;
    const candidate = raw.trim();
    if (!candidate || candidate.length > 4096 || SKIP.test(candidate) || BAD_CANDIDATE.test(candidate)) return;
    if (/^(?:javascript|data|blob|mailto|tel):/i.test(candidate)) return;
    try {
      const url = new URL(candidate, base);
      if (!["http:", "https:"].includes(url.protocol)) return;
      if (this.sameOrigin && url.origin !== this.base.origin) return;
      if (url.username || url.password) return;
      url.hash = "";
      if (this.seen.has(url.href) || this.seen.size >= this.limit) return;
      this.seen.add(url.href);
      this.queue.push({ url, reason });
      this.onEvent("FOUND " + url.href, "found");
      this.onUpdate();
    } catch {}
  }

  async run(start) {
    this.base = new URL(start.href || start);
    this.add(this.base.href, this.base, "start URL");
    this.add("/robots.txt", this.base, "robots.txt probe");
    this.add("/sitemap.xml", this.base, "sitemap.xml probe");
    // A worker stays alive while it is processing a resource; newly discovered work
    // is picked up on its next loop. All workers exit only after their queue is empty.
    await Promise.all(Array.from({ length: this.workers }, () => this.worker()));
    return { domain: this.base.hostname, files: this.files, records: this.records,
      discovered: this.seen.size, truncated: this.seen.size >= this.limit };
  }

  async worker() {
    while (!this.stopped) {
      const item = this.queue.shift();
      if (!item) return;
      this.inFlight++;
      try { await this.fetchOne(item.url, item.reason); }
      finally { this.inFlight--; this.onUpdate(); }
    }
  }

  async fetchOne(url, reason) {
    const record = { url: url.href, path: safePath(url), type: "", size: 0,
      status: 0, ok: false, error: "", reason };
    try {
      const response = await fetch(url.href, { redirect: "follow", credentials: "omit", cache: "no-store" });
      record.status = response.status;
      record.type = response.headers.get("content-type") || "";
      if (!response.ok) throw new Error("HTTP " + response.status);
      const finalUrl = new URL(response.url || url.href);
      if (this.sameOrigin && finalUrl.origin !== this.base.origin) throw new Error("Redirect left the allowed origin");
      const blob = await response.blob();
      record.size = blob.size;
      record.ok = true;
      this.bytes += blob.size;
      let path = safePath(finalUrl);
      if (this.files.has(path)) path = path.replace(/(\.[^./]+)?$/, "-" + this.records.length + "$1");
      record.path = path;
      this.files.set(path, blob);

      const textual = blob.size <= TEXT_LIMIT &&
        (/(?:text|javascript|json|xml|svg|manifest)/i.test(record.type) ||
         /\.(?:html?|xhtml|css|m?js|json|xml|svg|webmanifest|txt|map)$/i.test(finalUrl.pathname));
      if (textual) this.discover(await blob.text(), finalUrl, record.type, finalUrl.pathname);
    } catch (error) {
      record.error = error?.message || String(error);
      this.failed++;
      this.onEvent("FAILED " + url.href + " — " + record.error, "bad");
    }
    this.records.push(record);
    this.done++;
    if (record.ok) this.onEvent("OK " + record.path + " (" + record.status + ")", "good");
    this.onUpdate();
  }

  discover(text, base, type = "", pathname = "") {
    const add = (value, why) => this.add(value, base, why);
    const isCss = /css/i.test(type) || /\.css$/i.test(pathname);
    const isJs = /javascript|ecmascript/i.test(type) || /\.(?:m?js)$/i.test(pathname);
    const isXml = /xml|sitemap/i.test(type) || /sitemap/i.test(pathname);

    if (/robots\.txt$/i.test(pathname)) {
      for (const match of text.matchAll(/^\s*sitemap:\s*(\S+)/gim)) add(match[1], "robots sitemap");
      return;
    }

    if (isCss) {
      for (const match of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) add(match[2].trim(), "CSS url()");
      for (const match of text.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/gi)) add(match[1], "CSS @import");
      return;
    }

    if (isJs) {
      // Only parse real import/export/fetch/Worker call sites. Do not scan arbitrary
      // extension-looking substrings: that catches regex source and creates fake URLs.
      const patterns = [
        /\bimport\s+(?:[^'";]*?\s+from\s*)?['"]([^'"]+)['"]/g,
        /\bexport\s+[^'";]*?\s+from\s*['"]([^'"]+)['"]/g,
        /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /\b(?:fetch|importScripts)\s*\(\s*['"]([^'"]+)['"]/g,
        /\bnew\s+(?:SharedWorker|Worker)\s*\(\s*['"]([^'"]+)['"]/g,
        /\bnew\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g
      ];
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) add(match[1], "JavaScript reference");
      }
      for (const match of text.matchAll(/\/\/[#@]\s*sourceMappingURL=([^\s]+)/g)) add(match[1], "source map");
      return;
    }

    if (isXml) {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      for (const node of doc.querySelectorAll("loc")) {
        const value = node.textContent?.trim();
        if (value) add(value, "sitemap location");
      }
      return;
    }

    const doc = new DOMParser().parseFromString(text, "text/html");
    const attrs = ["src", "href", "poster", "data", "action", "formaction", "data-src", "data-href", "xlink:href"];
    for (const element of doc.querySelectorAll("*")) {
      for (const attr of attrs) {
        const value = element.getAttribute(attr);
        if (value) add(value, "HTML " + attr);
      }
      const srcset = element.getAttribute("srcset");
      if (srcset) for (const candidate of srcset.split(",")) add(candidate.trim().split(/\s+/)[0], "srcset");
      const style = element.getAttribute("style");
      if (style) this.discover(style, base, "text/css", "inline.css");
      if (element.tagName === "STYLE") this.discover(element.textContent || "", base, "text/css", "inline.css");
      if (element.tagName === "SCRIPT" && element.type === "importmap") {
        try {
          const map = JSON.parse(element.textContent || "{}");
          for (const value of Object.values(map.imports || {})) if (typeof value === "string") add(value, "import map");
          for (const scope of Object.values(map.scopes || {}))
            for (const value of Object.values(scope || {})) if (typeof value === "string") add(value, "scoped import map");
        } catch {}
      }
    }
    for (const match of text.matchAll(/<meta[^>]+content=["'][^"']*url=([^"';]+)["']/gi)) add(match[1].trim(), "meta refresh");
  }
}
