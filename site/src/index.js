// melvor.aevv.net and db.melvor.aevv.net, one Worker.
// - db.* hosts: the game database (src/db/), rendered from D1.
// - mods.* hosts: the mod registry (src/mods/registry.js). In the header and on the home page since 2026-11-22.
// - /assets/* on either host: game assets from R2 (src/assets.js).
// - /luck/<code> and /api/luck/share on the main host: shared luck cards (src/luck-share.js).
// - everything else: static files from site/public (Workers assets).
// - cron: polls live player counts into D1 (src/presence.js).
// - every page and API request is recorded for /admin/stats, and POST /api/ev on either
//   host takes the events pages report (src/stats.js).
// run_worker_first is true (wrangler.jsonc) because the db host shares paths like "/"
// with the static site, so the Worker has to see every request to route by host.
import { serveAsset } from "./assets.js";
import { rewriteStaticHeader } from "./header.js";
import { serveDb } from "./db/router.js";
import { cardPng } from "./luck-card.js";
import { serveMods } from "./mods/registry.js";
import { luckShareApi, luckShareImage, luckSharePage, SHARE_PATH } from "./luck-share.js";
import { pollPresence } from "./presence.js";
import { EVENT_PATH, eventApi, track } from "./stats.js";

// Static files, with the shared site header (src/header.js) put into HTML pages.
async function serveStatic(request, env, url) {
  // Pages (no extension, or .html): skip conditional requests, since the asset's ETag
  // doesn't change when only the header does.
  if (!/\.[a-z0-9]+$/i.test(url.pathname) || url.pathname.endsWith(".html")) {
    const headers = new Headers(request.headers);
    headers.delete("if-none-match");
    headers.delete("if-modified-since");
    request = new Request(request, { headers });
  }
  return rewriteStaticHeader(await env.ASSETS.fetch(request), url.pathname);
}

async function route(request, env, ctx, url) {
  if (url.pathname.startsWith("/assets/")) return serveAsset(request, env, ctx);
  // db.melvor.aevv.net in production; db.localhost:8787 under `wrangler dev`.
  if (url.hostname.startsWith("db.")) {
    // Shared static files (stylesheets, favicon) come from the main site's assets.
    if (/^\/[\w.-]+\.(css|js|ico|svg|png)$/.test(url.pathname)) return env.ASSETS.fetch(request);
    return serveDb(request, env, ctx);
  }
  // mods.melvor.aevv.net in production; mods.localhost:8787 under `wrangler dev`.
  if (url.hostname.startsWith("mods.")) {
    if (/^\/[\w.-]+\.(css|js|ico|svg|png)$/.test(url.pathname)) return env.ASSETS.fetch(request);
    return serveMods(request, env, ctx, url);
  }
  if (url.pathname === "/api/luck/share") return luckShareApi(request, env, url);
  const share = SHARE_PATH.exec(url.pathname);
  if (share && (request.method === "GET" || request.method === "HEAD")) {
    if (share[2]) {
      const image = await luckShareImage(request, env, ctx, share[1], cardPng);
      if (image) return image;
    } else {
      const page = await luckSharePage(request, env, share[1]);
      if (page) return rewriteStaticHeader(page, url.pathname);
    }
  }
  return serveStatic(request, env, url);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === EVENT_PATH) return eventApi(request, env, url);
    const response = await route(request, env, ctx, url);
    track(request, env, ctx, url, response);
    return response;
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(pollPresence(env).then((r) => r.error && console.warn("presence:", r.error)));
  },
};
