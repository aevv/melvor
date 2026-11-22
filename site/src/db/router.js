// Game database at db.melvor.aevv.net, rendered from D1 (binding DB).
//
// URLs (the default version is env.DATA_VERSION; /v/<version>/… shows another imported one):
//   /                      index: object types, versions
//   /<type-slug>/          every object of a type          e.g. /item/
//   /<type-slug>/<id>      one object: fields + referenced-by   e.g. /item/CopperBar
//   /search?q=…            search results page (works without JS)
//   /api/search?q=…        JSON results for the instant search box (public/db-search.js)
//   /live, /api/live       live player counts (live.js); change every minute, so not in the page cache
//   /live/trends, /api/live/history   graphs of the player count history (trends.js)
//   /banks/…, /api/banks…   bank layouts shared by players (banks.js, banks-api.js)
//   /admin/…               bank layouts, luck cards and visitor statistics, behind Cloudflare Access (admin.js)
//   /v/<version>/…         the same pages for an older (or not yet default) version (noindex)
//   /robots.txt, /sitemap.xml   for search engines (default version only)
//
// Pages are cached at the edge under a key that includes the Worker version and the data
// version, so a deploy or a DATA_VERSION bump never serves stale pages and nothing needs purging.
// Data is imported by tools/db-pipeline.sh (see tools/build-db.mjs for what's in each table).
import { serveAdmin } from "./admin.js";
import { bankDataJson, bankListPage, bankNewPage, bankPage } from "./banks.js";
import { banksApi } from "./banks-api.js";
import { kebab, notFound, redirect } from "./html.js";
import { liveJson, livePage } from "./live.js";
import { indexPage, objectPage, typePage } from "./pages.js";
import { normQuery, searchJson, searchPage } from "./search.js";
import { robots, sitemap } from "./seo.js";
import { historyJson, historyQuery, trendsPage } from "./trends.js";

export async function serveDb(request, env, ctx) {
  // Bank layout endpoints that take input (the only ones that aren't plain GETs).
  const { pathname } = new URL(request.url);
  if (pathname === "/api/banks" || (pathname.startsWith("/api/banks/") && pathname !== "/api/banks/data")) {
    return banksApi(request, env, new URL(request.url));
  }
  // Admin pages check who is asking before anything else, and are never cached.
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return serveAdmin(request, env, () => siteContext(env, env.DATA_VERSION, false));
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  const codeVersion = env.CF_VERSION_METADATA?.id ?? "dev";
  // Only search pages and the player count history depend on the query string; elsewhere
  // it's ignored (and not cached apart).
  const isSearch = /(^|\/)(api\/)?search$/.test(url.pathname);
  const q = isSearch
    ? `?q=${encodeURIComponent(normQuery(url.searchParams.get("q")))}`
    : url.pathname === "/api/live/history"
      ? historyQuery(url.searchParams).key
      : "";
  const cacheKey = new Request(`${url.origin}/__page/${codeVersion}/${env.DATA_VERSION}${url.pathname}${q}`);
  const cache = caches.default;
  // Pages that change by themselves stay out of the page cache: live counts, the bank list,
  // and each layout's page (so one that is hidden or deleted goes straight away).
  const isLive = /^\/((api\/)?live|banks\/?|banks\/(?!new$)[^/]+)$/.test(url.pathname);
  let response = isLive ? null : await cache.match(cacheKey);
  if (!response) {
    response = await render(url, env);
    if (response.status === 200 && !isLive) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  if (request.method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
  return response;
}

async function render(url, env) {
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return notFound(env);
  }
  // Canonical URLs: types end in "/", objects don't.
  let parts = path.split("/").filter(Boolean);
  let version = env.DATA_VERSION;
  let pinned = false;
  if (parts[0] === "v" && parts[1]) {
    version = parts[1];
    pinned = version !== env.DATA_VERSION;
    parts = parts.slice(2);
    if (!pinned) return redirect(url, "/" + parts.join("/") + (parts.length === 1 ? "/" : ""));
  }
  const site = await siteContext(env, version, pinned);
  if (!site) return notFound(env);

  if (!pinned && parts.length === 1 && parts[0] === "robots.txt") return robots();
  if (!pinned && parts.length === 1 && parts[0] === "sitemap.xml") return sitemap(site);
  if (parts.length === 0) return indexPage(site);
  if (!pinned && parts.length === 1 && parts[0] === "live") return livePage(site);
  if (!pinned && parts.join("/") === "api/live") return liveJson(site);
  if (!pinned && parts.join("/") === "live/trends") return path.endsWith("/") ? redirect(url, "/live/trends") : trendsPage(site);
  if (!pinned && parts.join("/") === "api/live/history") return historyJson(site, historyQuery(url.searchParams));
  if (!pinned && parts[0] === "banks") {
    if (parts.length === 1) return path.endsWith("/") ? bankListPage(site, url) : redirect(url, "/banks/");
    if (parts.length > 2 || path.endsWith("/")) return notFound(env, site);
    return parts[1] === "new" ? bankNewPage(site, env) : bankPage(site, parts[1]);
  }
  if (!pinned && parts.join("/") === "api/banks/data") return bankDataJson(site);
  const q = normQuery(url.searchParams.get("q"));
  if (parts.join("/") === "api/search") return searchJson(site, q);
  if (parts.join("/") === "search" && parts.length === 1) return searchPage(site, q);
  const type = site.typeBySlug.get(parts[0]);
  if (!type || parts.length > 2) return notFound(env, site);
  if (parts.length === 1) {
    if (!path.endsWith("/")) return redirect(url, url.pathname + "/");
    return typePage(site, type);
  }
  if (path.endsWith("/")) return redirect(url, url.pathname.replace(/\/+$/, ""));
  return objectPage(site, type, parts[1]);
}

// --- shared context: version row, types, links.

async function siteContext(env, version, pinned) {
  const db = env.DB;
  const [versions, types] = await db.batch([
    db.prepare("SELECT version, label, imported_at, objects FROM versions ORDER BY imported_at DESC"),
    db.prepare("SELECT type, slug, count FROM types WHERE version = ? ORDER BY type").bind(version),
  ]);
  const current = versions.results.find((v) => v.version === version);
  if (!current) return null;
  const typeBySlug = new Map(types.results.map((t) => [t.slug, t.type]));
  const slugByType = new Map(types.results.map((t) => [t.type, t.slug]));
  const base = pinned ? `/v/${version}` : "";
  return {
    db,
    version,
    current,
    pinned,
    versions: versions.results,
    defaultVersion: env.DATA_VERSION,
    types: types.results,
    typeBySlug,
    slugByType,
    typeHref: (type) => `${base}/${slugByType.get(type) ?? kebab(type)}/`,
    objHref: (type, id) => `${base}/${slugByType.get(type) ?? kebab(type)}/${encodeURIComponent(id)}`,
    home: `${base}/`,
  };
}
