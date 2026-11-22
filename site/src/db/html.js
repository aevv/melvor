// Shared HTML helpers for the game database pages: the page shell, links, badges and
// small formatting functions.

import { DB_SITE, MAIN_SITE, siteHeader } from "../header.js";

// DB_SITE is the canonical origin for SEO tags and the sitemap.
export { DB_SITE, MAIN_SITE };
export const SITE_NAME = "Melvor Idle 2 Database";
// Page titles are as short as they can be: "<thing> · melvor db", all lowercase.
export const title = (thing) => `${String(thing).toLowerCase()} · melvor db`;

// opts: title, description, path (canonical path), image, crumbs [{name, href}] (after the
// index), query (search box value), noindex, home (index page: focus the search box),
// current (highlighted nav item, default "db").
export function page(site, opts, body) {
  const { title, description, path, image, query = "", home = false } = opts;
  const base = site?.home ?? "/";
  // Pinned (older) versions and search results stay out of search engines.
  const noindex = opts.noindex || site?.pinned || !path;
  const canonical = path && !site?.pinned ? DB_SITE + path : null;
  const searchForm = site
    ? `<form class="search" action="${base}search" method="get" role="search">
      <input type="search" name="q" value="${esc(query)}" placeholder="search items, skills, enemies…" aria-label="search the database" autocomplete="off"${
        home ? " autofocus" : ""
      } data-api="${base}api/search">
      <ul class="search-results" hidden></ul>
    </form>`
    : "";
  const crumbList = opts.crumbs && canonical
    ? `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: [{ name: SITE_NAME, href: "/" }, ...opts.crumbs].map((c, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: c.name,
          item: DB_SITE + c.href,
        })),
      }).replace(/</g, "\\u003c")}</script>`
    : "";
  const meta = [
    description && `<meta name="description" content="${esc(description)}" />`,
    noindex && `<meta name="robots" content="noindex, follow" />`,
    canonical && `<link rel="canonical" href="${esc(canonical)}" />`,
    canonical && `<meta property="og:url" content="${esc(canonical)}" />`,
    `<meta property="og:site_name" content="${SITE_NAME}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    description && `<meta property="og:description" content="${esc(description)}" />`,
    image && `<meta property="og:image" content="${esc(DB_SITE + image)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    crumbList,
  ].filter(Boolean).join("\n  ");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(title)}</title>
  ${meta}
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  <link rel="stylesheet" href="/styles.css" />
  <link rel="stylesheet" href="/db.css" />
  <script src="/db-search.js" defer></script>
  <script src="/db-live.js" defer></script>
  <script type="module" src="/sortable.js"></script>
</head>
<body>
  ${siteHeader({ current: opts.current ?? "db", dbHome: site?.home, hideLive: site?.pinned })}
  <main class="post db">
    ${searchForm}
    ${site?.pinned ? `<p class="note">showing game version ${esc(site.version)}${site.current.label ? ` (${esc(site.current.label)})` : ""} · <a href="/">go to the current version</a></p>` : ""}
    ${body}
    <footer class="back">
      game data from Melvor Idle 2 ${site ? `build ${esc(site.version)}${site.current.label ? ` (${esc(site.current.label)})` : ""}` : ""} ·
      <a href="${MAIN_SITE}/">melvor.aevv.net</a>
    </footer>
  </main>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Pinned versions never change; the default version changes when DATA_VERSION does.
      "cache-control": site?.pinned ? "public, max-age=86400" : "public, max-age=300",
    },
  });
}

export function versionsBlock(site) {
  if (site.versions.length < 2) return "";
  const items = site.versions
    .map((v) => {
      const href = v.version === site.defaultVersion ? "/" : `/v/${v.version}/`;
      const cur = v.version === site.version ? ` <span class="badge">viewing</span>` : "";
      return `<li><a href="${href}">${esc(v.version)}</a> ${esc(v.label ?? "")} <span class="muted">imported ${esc(v.imported_at.slice(0, 10))}</span>${cur}</li>`;
    })
    .join("");
  return `<h2>game versions</h2><ul>${items}</ul>`;
}

export function objLink(site, type, o) {
  const img = o.icon ? `<img src="${esc(o.icon)}" alt="" width="20" height="20" loading="lazy">` : "";
  return `<a class="obj" href="${site.objHref(type, o.id)}">${img}${esc(o.name ?? words(o.id))}</a>`;
}

export function flagBadges(flags) {
  if (!flags) return "";
  const label = { "demo-locked": "demo locked", placeholder: "placeholder", "no-art": "no art" };
  return flags
    .split(",")
    .filter((f) => f !== "no-art" && f !== "skill")
    .map((f) => ` <span class="badge flag-${esc(f)}">${esc(label[f] ?? f)}</span>`)
    .join("");
}

export function notFound(env, site) {
  const body = `<h1>not found</h1><p>nothing here - <a href="${site?.home ?? "/"}">back to the index</a></p>`;
  const r = page(site ?? null, { title: title(404), noindex: true }, body);
  return new Response(r.body, { status: 404, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export function redirect(url, pathname) {
  return Response.redirect(new URL(pathname + url.search, url).toString(), 301);
}

// The game's text markup: [b], [i], [u], [color=…], [img]…[/img], [url]. Escaped first.
export function bbcode(s) {
  let h = esc(s);
  h = h.replace(/\[img[^\]]*\][\s\S]*?\[\/img\]/g, "");
  h = h.replace(/\[(\/?)(b|i|u)\]/g, (_, c, t) => `<${c}${t === "b" ? "strong" : t === "i" ? "em" : "u"}>`);
  h = h.replace(/\[color=(#?[\w]+)\]/g, (_, c) => `<span style="color:${/^#?[0-9a-fA-F]{3,8}$/.test(c) ? (c.startsWith("#") ? c : "#" + c) : c}">`);
  h = h.replace(/\[\/color\]/g, "</span>");
  h = h.replace(/\[\/?[a-z]+(=[^\]]*)?\]/g, "");
  return h.replace(/\n/g, "<br>");
}

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export const fmt = (n) => (Number.isInteger(n) ? n.toLocaleString("en-GB") : String(Math.round(n * 1e6) / 1e6));
export const words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
export const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2").toLowerCase();
export const typeLabel = (t) => (t === "Entity" ? "skills & entities" : words(t).toLowerCase());

export const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const typePlural = (t) => (t === "Entity" ? "skills & entities" : typeLabel(t).replace(/y$/, "ie").replace(/(s|x|ch|sh)$/, "$1e") + "s");
export const plainText = (s) => String(s).replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
export const clip = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");

export function crumbs(site, trail) {
  return `<p class="crumbs"><a href="${site.home}">database</a> / ${trail.map((c) => `<a href="${c.href}">${esc(c.name.toLowerCase())}</a> / `).join("")}</p>`;
}

export const kindOf = (type, obj) => (type === "Entity" ? (obj.flags?.split(",").includes("skill") ? "skill" : "game system") : typeLabel(type));
