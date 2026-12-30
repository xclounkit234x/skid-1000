const SKIP = /^(?:data:|blob:|javascript:|mailto:|tel:|#)/i;
const TEXT_LIMIT = 8 * 1024 * 1024;
const BAD_CANDIDATE = /[\s\\<>{}\[\]|^`]/;


function detectSoft404(text, contentType) {
  if (!/html|xhtml/i.test(contentType)) return null;
  const doc = new DOMParser().parseFromString(text, "text/html");
  const title = (doc.title || "").replace(/\s+/g, " ").trim();
  const headings = [...doc.querySelectorAll("h1, h2, [role=heading]")].slice(0, 4)
    .map(node => (node.textContent || "").replace(/\s+/g, " ").trim()).join(" ");
  const lead = (doc.body?.innerText || doc.body?.textContent || "")
    .replace(/\s+/g, " ").trim().slice(0, 1800);
  const strong = /(?:^|\b)(?:404|page not found|not found|page doesn.t exist|page unavailable|content unavailable|we can.t find (?:that )?(?:page|the page)|this page (?:isn.t here|does not exist)|requested (?:page|resource) (?:was )?not found)(?:\b|$)/i;
  const titleSignal = strong.test(title);
  const headingSignal = strong.test(headings);
  const bodySignal = /(?:the page you requested (?:could not be found|does not exist)|we couldn.t find the page|this page is no longer available|requested url was not found|page not found)/i.test(lead);
  if (titleSignal || headingSignal || bodySignal) {
    return { evidence: titleSignal ? "title" : headingSignal ? "heading" : "body text", title: title.slice(0, 160) };
  }
  return null;
}


function hasRecursivePath(pathname) {
  const parts = pathname.split("/").filter(Boolean).map(part => {
    try { return decodeURIComponent(part).toLowerCase(); } catch { return part.toLowerCase(); }
  });
  if (parts.length > 24) return true;
  // Reject a repeated short path block (e.g. b/assets/b/assets/b/assets).
  for (let width = 1; width <= 4; width++) {
    for (let start = 0; start + width * 3 <= parts.length; start++) {
      const block = parts.slice(start, start + width).join("/");
      const next = parts.slice(start + width, start + width * 2).join("/");
      const third = parts.slice(start + width * 2, start + width * 3).join("/");
      if (block && block === next && block === third) return true;
    }
  }
  return false;
}

function pageFingerprint(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = (doc.body?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 12000);
  const title = (doc.title || "").replace(/\s+/g, " ").trim();
  const structure = [...doc.querySelectorAll("script[src], link[href], img[src]")].slice(0, 80)
    .map(el => el.getAttribute("src") || el.getAttribute("href") || "").join("|");
  return (title + "\n" + body + "\n" + structure).slice(0, 16000);
}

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
    this.pageFingerprints = new Map();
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
      if (hasRecursivePath(url.pathname)) {
        this.onEvent("SKIP recursive path " + url.href, "bad");
        return;
      }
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
      status: 0, ok: false, error: "", reason, classification: "pending" };
    try {
      const response = await fetch(url.href, { redirect: "follow", credentials: "omit", cache: "no-store" });
      record.status = response.status;
      record.type = response.headers.get("content-type") || "";
      if (response.status === 404 || response.status === 410) {
        record.classification = response.status === 404 ? "404" : "410";
        throw new Error("HTTP " + response.status);
      }
      if (!response.ok) {
        record.classification = "http-error";
        throw new Error("HTTP " + response.status);
      }
      const finalUrl = new URL(response.url || url.href);
      if (this.sameOrigin && finalUrl.origin !== this.base.origin) throw new Error("Redirect left the allowed origin");
      if (response.redirected && finalUrl.href !== url.href && this.seen.has(finalUrl.href)) {
        record.classification = "redirect-duplicate";
        throw new Error("Redirect resolved to an already-crawled URL");
      }
      const blob = await response.blob();
      record.size = blob.size;
      let textContent = null;
      const textual = blob.size <= TEXT_LIMIT &&
        (/(?:text|javascript|json|xml|svg|manifest)/i.test(record.type) ||
         /\.(?:html?|xhtml|css|m?js|json|xml|svg|webmanifest|txt|map)$/i.test(finalUrl.pathname));
      if (textual) textContent = await blob.text();
      if (textContent !== null) {
        const soft404 = detectSoft404(textContent, record.type);
        if (soft404) {
          record.classification = "soft-404";
          record.error = "Soft 404 detected from " + soft404.evidence +
            (soft404.title ? ' ("' + soft404.title + '")' : "");
          this.failed++;
          this.onEvent("SOFT 404 " + url.href + " — " + record.error, "bad");
          this.records.push(record);
          this.done++;
          this.onUpdate();
          return;
        }
      }
      if (textContent !== null && /html|xhtml/i.test(record.type)) {
        const fingerprint = pageFingerprint(textContent);
        const previous = this.pageFingerprints.get(fingerprint);
        if (previous && previous !== url.href) {
          record.classification = "duplicate-page";
          record.error = "Same HTML page content already received from " + previous;
          this.onEvent("SKIP duplicate page " + url.href, "bad");
          this.records.push(record);
          this.done++;
          this.onUpdate();
          return;
        }
        this.pageFingerprints.set(fingerprint, url.href);
      }
      record.classification = response.redirected ? "redirected-success" : "success";
      record.ok = true;
      this.bytes += blob.size;
      let path = safePath(finalUrl);
      if (this.files.has(path)) path = path.replace(/(\.[^./]+)?$/, "-" + this.records.length + "$1");
      record.path = path;
      this.files.set(path, blob);
      if (textContent !== null) this.discover(textContent, finalUrl, record.type, finalUrl.pathname);
    } catch (error) {
      if (!record.classification || record.classification === "pending") record.classification = "fetch-error";
      record.error = record.error || error?.message || String(error);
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
      // Resolve literal arrays and constants used indirectly by dynamic imports,
      // preload loops, and service-worker registration (e.g. import(page)).
      const constants = new Map();
      for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])(.*?)\2/g)) {
        constants.set(match[1], match[3]);
      }
      for (const [name, value] of constants) {
        if (/(?:app|script|style|worker|sw_file|entry|main)/i.test(name) &&
            /(?:\/|\.m?js(?:[?#]|$)|\.css(?:[?#]|$)|\.html?(?:[?#]|$)|\.wasm(?:[?#]|$))/i.test(value)) {
          add(value, "JavaScript resource constant " + name);
        }
      }
      for (const match of text.matchAll(/\b(?:window\.)?__?[A-Za-z_$][\w$]*\s*=\s*(['"])([^'"]+\.(?:m?js|css|wasm)(?:\?[^'"]*)?)\1/g)) {
        add(match[2], "JavaScript resource assignment");
      }
      const arrays = new Map();
      for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]/g)) {
        const values = [];
        for (const item of match[2].matchAll(/(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) {
          values.push(item[2].replace(/\\(['"\\])/g, "$1"));
        }
        arrays.set(match[1], values);
      }
      for (const match of text.matchAll(/\bimport\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
        for (const value of arrays.get(match[1]) || []) add(value, "JavaScript dynamic import list");
        const value = constants.get(match[1]);
        if (value) add(value, "JavaScript dynamic import constant");
      }
      for (const [name, values] of arrays) {
        if (/(?:scripts?|styles?|pages?|assets?|modules?|preload|warm)/i.test(name)) {
          for (const value of values) add(value, "JavaScript resource array " + name);
        }
      }
      for (const match of text.matchAll(/\b(?:navigator\.serviceWorker\.)?register\s*\(\s*([A-Za-z_$][\w$]*)/g)) {
        const value = constants.get(match[1]);
        if (value) add(value, "JavaScript registered worker");
      }
      for (const match of text.matchAll(/\bnew\s+URL\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*import\.meta\.url\s*\)/g)) {
        const value = constants.get(match[1]);
        if (value) add(value, "JavaScript URL constant");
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
