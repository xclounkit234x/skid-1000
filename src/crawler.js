const SKIP = /^(?:data:|blob:|javascript:|mailto:|tel:|#)/i;
const TEXT_LIMIT = 8 * 1024 * 1024;

function safePath(url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }
  pathname = pathname || "/";
  if (pathname.endsWith("/")) pathname += "index.html";
  pathname = pathname.replace(/^\/+/, "").replace(/\.\.(?:\/|$)/g, "_");
  if (url.search) {
    const suffix = [...url.search].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7).toString(16);
    pathname = pathname.replace(/(\.[^./]+)?$/, "-q" + suffix + "$1");
  }
  return pathname || "index.html";
}

export class Crawler {
  constructor(options = {}) {
    this.limit = Math.max(1, Number(options.limit) || 500);
    this.workers = Math.max(1, Math.min(12, Number(options.workers) || 6));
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
      bytes: this.bytes, files: this.files.size, total: this.seen.size,
      inFlight: this.inFlight };
  }

  add(raw, base, reason = "discovered") {
    if (!raw || SKIP.test(String(raw).trim())) return;
    try {
      const url = new URL(String(raw).trim(), base);
      if (!/^https?:$/.test(url.protocol)) return;
      if (this.sameOrigin && url.origin !== this.base.origin) return;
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
    // Probe the conventional discovery files even when the home page does not link them.
    this.add("/robots.txt", this.base, "robots.txt probe");
    this.add("/sitemap.xml", this.base, "sitemap.xml probe");
    const pool = Array.from({ length: this.workers }, () => this.worker());
    await Promise.all(pool);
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
      if (textual) {
        const body = await blob.text();
        this.discover(body, finalUrl, record.type, finalUrl.pathname);
      }
    } catch (error) {
      record.error = error?.message || String(error);
      this.failed++;
      this.onEvent("BLOCKED " + url.href + " — " + record.error, "bad");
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

    if (isCss) {
      for (const match of text.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) add(match[2], "CSS url()");
      for (const match of text.matchAll(/@import\s+(?:url\()?['"]?([^'"\s)]+)/gi)) add(match[1], "CSS @import");
      return;
    }

    if (isJs) {
      const patterns = [
        /(?:import\s*(?:[^'"]*?\sfrom\s*)?|export\s+[^'"]*?\sfrom\s*)['"]([^'"]+)['"]/g,
        /import\(\s*['"]([^'"]+)['"]\s*\)/g,
        /(?:fetch| Worker|SharedWorker)\s*\(\s*['"]([^'"]+)['"]/g,
        /(?:\.wasm|\.json|\.css|\.svg|\.png|\.jpe?g|\.woff2?)(?:\?[^'"]*)?/gi
      ];
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) add(match[1] || match[0], "JavaScript dependency");
      }
      return;
    }

    if (isXml) {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      for (const node of doc.querySelectorAll("loc, sitemap, url")) {
        const value = node.textContent?.trim();
        if (value) add(value, "sitemap entry");
      }
      for (const match of text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) add(match[1], "sitemap location");
      return;
    }

    const doc = new DOMParser().parseFromString(text, "text/html");
    const attrs = ["src", "href", "poster", "data", "action", "formaction",
      "data-src", "data-href", "xlink:href", "srcset"];
    for (const element of doc.querySelectorAll("*")) {
      for (const attr of attrs) {
        const value = element.getAttribute(attr);
        if (!value) continue;
        if (attr === "srcset") {
          for (const candidate of value.split(",")) add(candidate.trim().split(/\s+/)[0], "srcset");
        } else add(value, "HTML " + attr);
      }
      const style = element.getAttribute("style");
      if (style) this.discover(style, base, "text/css", "inline.css");
      if (element.tagName === "STYLE") this.discover(element.textContent || "", base, "text/css", "inline.css");
      if (element.tagName === "SCRIPT" && element.type === "importmap") {
        try {
          const map = JSON.parse(element.textContent || "{}");
          for (const value of Object.values(map.imports || {})) if (typeof value === "string") add(value, "import map");
          for (const scope of Object.values(map.scopes || {})) for (const value of Object.values(scope || {})) if (typeof value === "string") add(value, "scoped import map");
        } catch {}
      }
    }
    for (const match of text.matchAll(/(?:import\s*(?:[^'"]*?\sfrom\s*)?|export\s+[^'"]*?\sfrom\s*)['"]([^'"]+)['"]/g)) add(match[1], "HTML module reference");
    for (const match of text.matchAll(/<meta[^>]+content=["'][^"']*url=([^"';]+)["']/gi)) add(match[1].trim(), "meta refresh");
  }
}
