// The public list of the mod registry: the mods with an approved release, as pages and as
// JSON for the manager.
//   GET /               every listed mod, newest first
//   GET /m/<id>         one mod: its newest approved version, and the ones before it
//   GET /robots.txt, /sitemap.xml   the list and each mod's page are for search engines,
//                       nothing else on this host is
//   GET /api/mods       { mods: [mod, …] }
//   GET /api/mods/<id>  mod, with `versions`: every approved version, newest first
//   GET /api/host       the newest approved release of the mod host, in a mod's shape,
//                       for the manager (modding/core/Hosts.cs); 404 when there is none.
//                       The host is not a mod: it is on none of the above
//
// Only approved releases are here. A queued or rejected one is reachable by its direct
// link alone (registry.js), and a blocked one not at all, so approving, rejecting and
// blocking in the queue are what put a mod on this list and take it off.
//
// A mod in the JSON is its newest approved version:
//   { id, name, description, author, tags, version, game, host, license, source,
//     dependencies, conflicts, size, published, downloads, page, download }
// `author` is the GitHub login that published it, not the manifest's free text. `game`
// and `host` are version ranges or null, `dependencies` is { id: range }, `size` is the
// archive's in bytes, `published` is unix seconds, `downloads` counts every listed
// version, and `download` answers with the archive, its signed release.json inside.
// An entry of `versions` has version, game, host, dependencies, conflicts, size,
// published, page and download.
// A release behind a direct link (registry.js, GET /api/releases/<code>) has the same
// shape, of that one version, with `reviewed` (false until a person approved it) and
// without `downloads`: linkJson.
//
// "Newest" is the highest version, by the host's own order (compareVersions), and a
// prerelease only when the mod has nothing else approved.
import { json } from "./auth.js";
import { bytesText, day, esc, manifestOf, notFound, page, releaseHtml, tagBadges } from "./html.js";
import { compareVersions, HOST_ID, isId } from "./manifest.js";
import { GITHUB, MODS_SITE } from "../header.js";

export const MOD_PATH = /^\/m\/([a-z0-9.-]{3,64})$/;
export const MOD_API = /^\/api\/mods\/([a-z0-9.-]{3,64})$/;
const MAX_ROWS = 5000;
const CACHE = { "cache-control": "public, max-age=60" };
const APPROVED = `SELECT r.*, a.login FROM mod_releases r JOIN mod_authors a ON a.id = r.author_id WHERE r.state = 'approved'`;

const isPrerelease = (version) => version.includes("-");

// Approved rows of one mod, newest first, the one to offer at the front.
function ordered(rows) {
  const sorted = [...rows].sort((a, b) => compareVersions(b.version, a.version));
  const stable = sorted.findIndex((r) => !isPrerelease(r.version));
  if (stable > 0) sorted.unshift(...sorted.splice(stable, 1));
  return sorted;
}

// Every listed mod: [{ id, rows }], rows as ordered() gives them, the mods by newest release.
async function listed(env) {
  const found = await env.DB.prepare(`${APPROVED} AND r.mod_id <> ? ORDER BY r.created_at DESC LIMIT ${MAX_ROWS}`).bind(HOST_ID).all();
  const byId = new Map();
  for (const row of found.results) {
    if (!byId.has(row.mod_id)) byId.set(row.mod_id, []);
    byId.get(row.mod_id).push(row);
  }
  return [...byId].map(([id, rows]) => ({ id, rows: ordered(rows) })).sort((a, b) => b.rows[0].created_at - a.rows[0].created_at);
}

async function one(env, id) {
  if (!isId(id) || id === HOST_ID) return null;
  const found = await env.DB.prepare(`${APPROVED} AND r.mod_id = ? LIMIT 500`).bind(id).all();
  return found.results.length ? ordered(found.results) : null;
}

function versionJson(row, origin) {
  const m = manifestOf(row);
  return {
    version: row.version, game: m.game ?? null, host: m.host ?? null, dependencies: m.dependencies ?? {}, conflicts: m.conflicts ?? [],
    size: row.size, published: row.created_at, page: `${origin}/r/${row.code}`, download: `${origin}/r/${row.code}/download`,
  };
}

function modJson(rows, origin) {
  const row = rows[0], m = manifestOf(row);
  return {
    id: row.mod_id, name: row.name, description: m.description ?? "", author: row.login, tags: m.tags ?? [],
    ...versionJson(row, origin), license: m.license ?? "", source: row.source,
    downloads: rows.reduce((n, r) => n + r.downloads, 0), page: `${origin}/m/${row.mod_id}`,
  };
}

// One release by its direct link, approved or not: what the manager shows before it
// installs from a link. `page` is the link itself.
export function linkJson(row, origin) {
  const m = manifestOf(row);
  return {
    id: row.mod_id, name: row.name, description: m.description ?? "", author: row.login, tags: m.tags ?? [],
    ...versionJson(row, origin), license: m.license ?? "", source: row.source, reviewed: row.state === "approved",
  };
}

const getOnly = (request) => (request.method === "GET" || request.method === "HEAD" ? null : new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } }));
const cached = (response) => {
  for (const [name, value] of Object.entries(CACHE)) response.headers.set(name, value);
  return response;
};

export async function listApi(request, env, url) {
  return getOnly(request) ?? cached(json({ mods: (await listed(env)).map((mod) => modJson(mod.rows, url.origin)) }));
}

export async function hostApi(request, env, url) {
  const refused = getOnly(request);
  if (refused) return refused;
  const found = await env.DB.prepare(`${APPROVED} AND r.mod_id = ? LIMIT 500`).bind(HOST_ID).all();
  if (!found.results.length) return json({ error: "no host release" }, 404);
  const rows = ordered(found.results), row = rows[0];
  return cached(json({ ...modJson(rows, url.origin), page: `${url.origin}/r/${row.code}` }));
}

export async function modApi(request, env, url, id) {
  const refused = getOnly(request);
  if (refused) return refused;
  const rows = await one(env, id);
  if (!rows) return json({ error: "no such mod" }, 404);
  return cached(json({ ...modJson(rows, url.origin), versions: rows.map((r) => versionJson(r, url.origin)) }));
}

const LIST_DESCRIPTION = "mods for Melvor Idle 2, each one read by a person before it's listed, and the mod manager that installs them";

export function robots() {
  const text = `User-agent: *\nAllow: /$\nAllow: /m/\nDisallow: /\n\nSitemap: ${MODS_SITE}/sitemap.xml\n`;
  return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

export async function sitemap(env) {
  const mods = await listed(env);
  const urls = [`<url><loc>${MODS_SITE}/</loc></url>`, ...mods.map(({ id, rows }) =>
    `<url><loc>${MODS_SITE}/m/${id}</loc><lastmod>${new Date(rows[0].created_at * 1000).toISOString().slice(0, 10)}</lastmod></url>`)];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

export async function listPage(env) {
  const mods = await listed(env);
  const items = mods.map(({ id, rows }) => {
    const row = rows[0], m = manifestOf(row), tags = tagBadges(m);
    return `<li><a href="/m/${id}">${esc(row.name)}</a> <span class="muted small">${esc(row.version)} · by ${esc(row.login)} · ${day(row.created_at)}</span>${tags ? ` ${tags}` : ""}
      ${m.description ? `<br><span class="muted">${esc(m.description)}</span>` : ""}</li>`;
  });
  const body = `
    <h1>mods</h1>
    <p class="lede">mods for Melvor Idle 2. every one listed here was read by a person first</p>
    ${items.length ? `<ul class="type-list mod-list">${items.join("")}</ul>` : `<p class="note">no mods yet</p>`}
    <h2>how do i install one?</h2>
    <p>with the mod manager, Umitoo - <a href="${GITHUB}/releases/latest" onclick="window.ev?.('mods:manager')">download it from github</a>, unpack it and run <code>umitoo-manager</code>. it finds the game through Steam, installs mods from this list and starts the game with them</p>
    <p class="muted small">Linux only for now. it copies your saves before every start, and "cheat" mods ask before the game starts</p>
    <h2>want to make one?</h2>
    <p><a href="${GITHUB}/blob/main/modding/docs/making-a-mod.md">the guide</a> has it all, from a new project to publishing here. already made one? <a href="/me">your mods</a></p>`;
  return page("mods", body, 200, {}, { path: "/", description: LIST_DESCRIPTION });
}

export async function modPage(env, id) {
  const rows = await one(env, id);
  if (!rows) return notFound("no such mod");
  const row = rows[0], m = manifestOf(row);
  const needs = Object.entries(m.dependencies ?? {}).map(([dep, range]) => `<a href="/m/${esc(dep)}"><code>${esc(dep)}</code></a> ${esc(range)}`);
  const versions = rows.length > 1
    ? `<h2>versions</h2><ul class="type-list">${rows.map((r) => `<li><a href="/r/${r.code}">${esc(r.version)}</a> <span class="muted small">${day(r.created_at)} · ${bytesText(r.size)}</span></li>`).join("")}</ul>`
    : "";
  const description = `${row.name}, a mod for Melvor Idle 2${m.description ? `: ${m.description}` : ""}`;
  return page(row.name, releaseHtml(row, `${needs.length ? `<p class="muted small">needs ${needs.join(", ")}</p>` : ""}${versions}`), 200, {}, { path: `/m/${row.mod_id}`, description });
}
