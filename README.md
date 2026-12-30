# Skid 1000

Static-first, browser-based site crawler and ZIP packager.

## Included
- Bounded dependency queue and configurable concurrency.
- HTML asset discovery for scripts, stylesheets, images, media, frames, srcset and inline styles.
- CSS url() and @import discovery.
- JavaScript static imports and literal dynamic imports.
- Redirect-aware fetching and per-resource failure records.
- ZIP layout: <site-domain>/<relative-path>, plus crawl-manifest.json.

## Transport status
This first build uses browser Fetch. It cannot bypass cross-origin CORS, authentication, bot protection or browser security restrictions. Such failures are recorded in the manifest.

Wisp is a WebSocket transport protocol, not a drop-in HTTP fetch API. A true Wisp-backed crawl requires a compatible proxy stack such as Scramjet plus Bare-mux connected to a Wisp server. That adapter is not yet included; the UI explicitly reports the current CORS limitation rather than claiming Wisp is active.

## Deploy
Publish the repository root as a static site with no build command. A connected Cloudflare Pages Git integration should deploy commits automatically. A workers.dev hostname is a Worker route, not necessarily a Pages deployment URL; confirm the configured deployment target in Cloudflare.

Only crawl sites you are authorized to archive. Respect terms, robots policies, rate limits and copyright.
