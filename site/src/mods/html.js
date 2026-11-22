// What the registry's pages share (registry.js, list.js, author.js): the page shell and
// how one release is shown. Only the list and a mod's own page are for search engines
// (`index` below, robots.txt and sitemap.xml in list.js): a release's direct link, an
// author's page and sign-in stay noindex.
import { MAIN_SITE, MODS_SITE, siteHeader } from "../header.js";

export const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
export const bytesText = (n) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);
export const archiveName = (row) => `${row.mod_id}-${row.version}.zip`;
// mod.json as it was uploaded (a byte order mark is allowed there)
export const manifestOf = (row) => JSON.parse(row.manifest.replace(/^﻿/, ""));
export const tagBadges = (manifest) => (manifest.tags ?? []).map((t) => `<span class="badge">${esc(t)}</span>`).join(" ");

// index: { path, description } for a page search engines may keep, with its canonical
// link on the registry's own host; without it the page is noindex.
export function page(name, body, status = 200, headers = {}, index = null) {
  const robots = index ? {} : { "x-robots-tag": "noindex, nofollow" };
  const title = name === "mods" ? "mods · melvor" : `${esc(String(name).toLowerCase())} · melvor mods`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  ${index
    ? `<meta name="description" content="${esc(index.description)}" />
  <link rel="canonical" href="${MODS_SITE}${esc(index.path)}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${esc(index.description)}" />
  <meta property="og:url" content="${MODS_SITE}${esc(index.path)}" />
  <meta property="og:site_name" content="Melvor Idle 2 mods" />`
    : `<meta name="robots" content="noindex, nofollow" />`}
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="stylesheet" href="/styles.css" />
  <link rel="stylesheet" href="/db.css" />
  <script type="module" src="/sortable.js"></script>
</head>
<body>
  ${siteHeader({ current: "mods" })}
  <main class="post db">
    ${body}
    <footer class="back"><a href="${MAIN_SITE}/">melvor.aevv.net</a></footer>
  </main>
</body>
</html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...robots, ...headers } });
}

export function notFound(why) {
  return page("not found", `<h1>not found</h1><p>${why ?? "nothing here"}</p>`, 404);
}

// One release, as its direct link and its mod's page show it. row: a mod_releases row
// with the author's login. `more`: HTML put after the source line.
export function releaseHtml(row, more = "") {
  const manifest = manifestOf(row);
  const files = JSON.parse(row.files);
  const tags = tagBadges(manifest);
  return `
    <h1>${esc(row.name)}</h1>
    <p class="muted small"><code>${esc(row.mod_id)}</code> ${esc(row.version)} · by <a href="https://github.com/${esc(row.login)}" rel="nofollow">${esc(row.login)}</a>${tags ? ` · ${tags}` : ""}</p>
    ${manifest.description ? `<p>${esc(manifest.description)}</p>` : ""}
    ${row.state === "approved"
      ? `<p class="note">reviewed</p>`
      : `<p class="note"><strong>unreviewed</strong> - nobody has checked this mod. a mod is code that runs on your computer, so only install it if you trust whoever sent you this link</p>`}
    <p><a class="mod-download" href="/r/${row.code}/download" onclick="window.ev?.('mods:download')">download ${esc(archiveName(row))}</a> <span class="muted small">${bytesText(row.size)}, ${files.length} file${files.length === 1 ? "" : "s"}</span></p>
    <p class="muted small"><a href="${esc(row.source)}" rel="nofollow">source</a> at <code>${esc(row.commit_sha.slice(0, 12))}</code>${manifest.license ? ` · ${esc(manifest.license)}` : ""}${manifest.game ? ` · for game build ${esc(manifest.game)}` : ""}</p>
    ${more}`;
}
