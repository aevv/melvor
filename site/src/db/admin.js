// Admin pages, on the database host. Only for the site's owner.
//   GET  /admin              the newest bank layouts and luck cards, with links to both lists
//   GET  /admin/stats        who visits and what they do (admin-stats.js)
//   GET  /admin/luck, POST /admin/luck/<code>   shared luck cards (admin-luck.js)
//   /admin/mods/…            the mod registry's review queue (admin-mods.js)
//   GET  /admin/banks        every layout, newest first, hidden ones included (?hidden=1: only those)
//   GET  /admin/banks/<id>   one layout, hidden or not, with the delete button
//   POST /admin/banks/<id>   action=hide|unhide|delete, then back to the list
//
// Who gets in: Cloudflare Access sits in front of /admin/* and only lets the owner through.
// The Worker does not rely on that. Access signs a token into every request it passes
// (header Cf-Access-Jwt-Assertion), and every request here must carry one that
//   - is signed by the team's keys (https://<team domain>/cdn-cgi/access/certs, RS256)
//   - was issued by the team (iss) for this application (aud), and has not expired
//   - names an email in ADMIN_EMAILS
// One other identity gets in, to one place: the mod review's runner (../mods/review.js)
// comes through Access with a service token, whose signed token has no email and names
// the token's client id as common_name. When that is the secret REVIEW_CLIENT_ID, the
// request may read the mod queue as JSON, fetch a package and post a review, and nothing
// else: no pages, no other admin area, no approving or blocking by hand.
// Anything else gets a 403, so a missing or misconfigured Access application leaves these
// pages closed, not open. Configuration: ACCESS_TEAM_DOMAIN ("<team>.cloudflareaccess.com")
// and ACCESS_AUD (the application's audience tag) are secrets, like ADMIN_EMAILS
// (comma-separated), all set with `wrangler secret put`. With any of them missing, every
// request is refused. Access is not in front of `wrangler dev`, so it is 403 there too:
// tools/test-bank-admin.mjs is the local check.
//
// Hide takes a layout off the site and stops the same layout being published again;
// delete removes the row, so it can be published again. Each action is logged
// (console.log, in the Worker's logs) with the email that did it.
//
// The Access cookie is sent with forms posted from other sites, so a POST must come from
// this host (Origin header).
import { counts, displayName, renderBank } from "../../public/bank-view.js";
import { LUCK_HEAD, luckAdmin, luckCells, luckData, luckRows, luckTotals } from "./admin-luck.js";
import { modsAdmin } from "./admin-mods.js";
import { statsAdmin } from "./admin-stats.js";
import { BANK_ID, day, gameData, previewStrips } from "./banks.js";
import { crumbs, esc, fmt, page, title } from "./html.js";
import { table } from "./templates/common.js";

const PER_PAGE = 100;
const KEYS_TTL_MS = 3600_000;
const KEYS_RETRY_MS = 60_000; // an unknown key id refetches the keys, at most this often
const ADMIN = { name: "Admin", href: "/admin" };
const BANKS = { name: "Banks", href: "/admin/banks" };
const INDEX_ROWS = 10;

const plain = (status, text, headers = {}) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });
const forbidden = () => plain(403, "Forbidden");

export async function serveAdmin(request, env, getSite, now = Date.now()) {
  const identity = await adminIdentity(request, env, now);
  if (!identity) return forbidden();
  const { who, service } = identity;
  const url = new URL(request.url);
  if (service && url.pathname !== "/admin/mods" && !url.pathname.startsWith("/admin/mods/")) return forbidden();
  const method = request.method === "HEAD" ? "GET" : request.method;
  let response;
  if (url.pathname === "/admin" || url.pathname === "/admin/") {
    response = method === "GET" ? await indexPage(request, env, await getSite(), who) : notAllowed("GET, HEAD");
  } else if (url.pathname === "/admin/stats") {
    response = await statsAdmin(env, url, method, method === "GET" ? await getSite() : null, { plain, notAllowed, adminPage });
  } else if (url.pathname === "/admin/luck" || url.pathname.startsWith("/admin/luck/")) {
    response = await luckAdmin(request, env, url, method, method === "GET" ? await getSite() : null, who, { plain, forbidden, seeOther, notAllowed, adminPage });
  } else if (url.pathname === "/admin/mods" || url.pathname.startsWith("/admin/mods/")) {
    response = await modsAdmin(request, env, url, method, method === "GET" ? await getSite() : null, who, { plain, forbidden, seeOther, notAllowed, adminPage }, service);
  } else if (url.pathname === "/admin/banks/") {
    response = method === "GET" ? seeOther(url, "/admin/banks") : notAllowed("GET, HEAD");
  } else if (url.pathname === "/admin/banks") {
    response = method === "GET" ? await listPage(await getSite(), url, who) : notAllowed("GET, HEAD");
  } else {
    const id = /^\/admin\/banks\/([^/]+)$/.exec(url.pathname)?.[1];
    if (!id || !BANK_ID.test(id)) response = plain(404, "Not Found");
    else if (method === "GET") response = await onePage(await getSite(), id);
    else if (method === "POST") response = await act(request, env, url, id, who);
    else response = notAllowed("GET, HEAD, POST");
  }
  if (request.method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
  return response;
}

const notAllowed = (allow) => plain(405, "Method Not Allowed", { allow });
const seeOther = (url, path) => new Response(null, { status: 303, headers: { location: new URL(path, url).toString(), "cache-control": "no-store" } });

// --- who is asking

// Who a request is from: { who, service }, or null. who is the verified email of an
// allowed admin; for the review's runner it is "automatic review" and service is true.
export async function adminIdentity(request, env, now) {
  const domain = String(env.ACCESS_TEAM_DOMAIN ?? "").trim().toLowerCase();
  const aud = String(env.ACCESS_AUD ?? "").trim();
  const allowed = String(env.ADMIN_EMAILS ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(domain) || !aud || !allowed.length) return null;
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(text(unb64(parts[0])));
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await signingKey(domain, header.kid, now);
    if (!key) return null;
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64(parts[2]), signed))) return null;
    const claims = JSON.parse(text(unb64(parts[1])));
    const nowS = now / 1000;
    if (claims.iss !== `https://${domain}`) return null;
    if (![claims.aud].flat().includes(aud)) return null;
    if (typeof claims.exp !== "number" || claims.exp <= nowS) return null;
    if (typeof claims.nbf === "number" && claims.nbf > nowS + 60) return null;
    const email = typeof claims.email === "string" ? claims.email.toLowerCase() : "";
    if (email) return allowed.includes(email) ? { who: email, service: false } : null;
    const runner = String(env.REVIEW_CLIENT_ID ?? "").trim();
    return runner && claims.common_name === runner ? { who: "automatic review", service: true } : null;
  } catch {
    return null;
  }
}

const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (bytes) => new TextDecoder().decode(bytes);

// The team's public keys, kept in memory for an hour. Access rotates them, so a key id
// that isn't known fetches them again (but not on every bad token).
let keys = null; // { domain, at, byKid: Map<kid, CryptoKey> }
async function signingKey(domain, kid, now) {
  const age = keys?.domain === domain ? now - keys.at : Infinity;
  if (age > KEYS_TTL_MS || age < 0 || (!keys.byKid.has(kid) && age > KEYS_RETRY_MS)) {
    const r = await fetch(`https://${domain}/cdn-cgi/access/certs`);
    if (!r.ok) return null;
    const byKid = new Map();
    for (const jwk of (await r.json()).keys ?? []) {
      if (jwk.kty !== "RSA" || !jwk.kid) continue;
      byKid.set(jwk.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }
    keys = { domain, at: now, byKid };
  }
  return keys.byKid.get(kid) ?? null;
}

// --- actions

const ACTIONS = {
  hide: "UPDATE bank_configs SET hidden = 1 WHERE id = ?",
  unhide: "UPDATE bank_configs SET hidden = 0 WHERE id = ?",
  delete: "DELETE FROM bank_configs WHERE id = ?",
};

async function act(request, env, url, id, who) {
  if (request.headers.get("origin") !== url.origin) return forbidden();
  let form;
  try {
    form = await request.formData();
  } catch {
    return plain(400, "Bad Request");
  }
  const action = form.get("action");
  if (!Object.hasOwn(ACTIONS, action)) return plain(400, "Bad Request");
  // Delete can't be undone: the button is only on the layout's own page, behind a tick box.
  if (action === "delete" && form.get("confirm") !== "yes") return plain(400, "Bad Request");
  const done = await env.DB.prepare(ACTIONS[action]).bind(id).run();
  console.log(JSON.stringify({ admin: who, action, bank: id, changed: done.meta?.changes ?? null }));
  const back = form.get("back") === "one" && action !== "delete" ? `/admin/banks/${id}` : `/admin/banks${form.get("back") === "hidden" ? "?hidden=1" : ""}`;
  return seeOther(url, back);
}

const button = (id, action, back) =>
  `<form method="post" action="/admin/banks/${id}" class="admin-act"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${back}"><button>${action}</button></form>`;

// --- pages

function adminPage(site, name, body) {
  const r = page(site, { title: title(name), noindex: true, current: "banks" }, body);
  r.headers.set("cache-control", "no-store");
  r.headers.set("x-robots-tag", "noindex, nofollow");
  return r;
}

// Both kinds of thing visitors publish, newest first, with the lists one click away.
async function indexPage(request, env, site, who) {
  if (!site) return plain(500, "No game data");
  const [banks, bankTotals, luck, luckCount, data] = await Promise.all([
    site.db.prepare("SELECT id, name, tabs, items, preview, created_at, hidden FROM bank_configs ORDER BY created_at DESC, id LIMIT ?").bind(INDEX_ROWS).all(),
    site.db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(hidden), 0) AS hidden FROM bank_configs").all(),
    luckRows(env.DB, { limit: INDEX_ROWS }),
    luckTotals(env.DB),
    luckData(request, env),
  ]);
  const strip = await previewStrips(site, banks.results);
  const bankCells = banks.results.map((r) => [
    `<a href="/admin/banks/${r.id}">${esc(r.name.trim() || "unnamed")}</a> ${strip(r)}`,
    counts(r.tabs, r.items),
    day(r.created_at),
    r.hidden ? `<span class="badge flag-demo-locked">hidden</span>` : `<a href="/banks/${r.id}">public</a>`,
  ]);
  const b = bankTotals.results[0];
  const body = `
    ${crumbs(site, [])}
    <h1>admin</h1>
    <p class="muted small">signed in as ${esc(who)} · <a href="/admin/stats">visitors</a> · <a href="/admin/mods">mods</a></p>
    <h2>luck cards</h2>
    <p class="muted small">${fmt(luckCount.total)} cards, ${fmt(luckCount.hidden)} hidden · <a href="/admin/luck">all of them</a></p>
    ${luck.length ? table(LUCK_HEAD, luckCells(luck, data, "index"), { cls: "admin" }) : `<p class="note">no cards yet</p>`}
    <h2>bank layouts</h2>
    <p class="muted small">${fmt(b.total)} layouts, ${fmt(b.hidden)} hidden · <a href="/admin/banks">all of them</a></p>
    ${bankCells.length ? table(["layout", "size", "shared", "state"], bankCells, { cls: "admin" }) : `<p class="note">no layouts yet</p>`}`;
  return adminPage(site, "admin", body);
}

async function listPage(site, url, who) {
  if (!site) return plain(500, "No game data");
  const onlyHidden = url.searchParams.get("hidden") === "1";
  const n = Math.min(Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1), 1000);
  const [found, totals] = await site.db.batch([
    site.db
      .prepare(`SELECT id, name, tabs, items, preview, share_code, created_at, copies, hidden FROM bank_configs ${onlyHidden ? "WHERE hidden = 1" : ""} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
      .bind(PER_PAGE + 1, (n - 1) * PER_PAGE),
    site.db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(hidden), 0) AS hidden FROM bank_configs"),
  ]);
  const rows = found.results.slice(0, PER_PAGE);
  const strip = await previewStrips(site, rows);
  const back = onlyHidden ? "hidden" : "list";
  const cells = rows.map((r) => [
    `<a href="/admin/banks/${r.id}">${esc(r.name.trim() || "unnamed")}</a> ${strip(r)}`,
    counts(r.tabs, r.items),
    day(r.created_at),
    r.copies ? fmt(r.copies) : "",
    r.share_code ? `<code>${esc(r.share_code)}</code>` : "",
    r.hidden ? `<span class="badge flag-demo-locked">hidden</span>` : `<a href="/banks/${r.id}">public</a>`,
    button(r.id, r.hidden ? "unhide" : "hide", back),
  ]);
  const q = (p) => {
    const s = [onlyHidden && "hidden=1", p > 1 && `page=${p}`].filter(Boolean).join("&");
    return `/admin/banks${s ? `?${s}` : ""}`;
  };
  const pager = [n > 1 && `<a href="${q(n - 1)}">newer</a>`, found.results.length > PER_PAGE && `<a href="${q(n + 1)}">older</a>`].filter(Boolean).join(" · ");
  const { total, hidden } = totals.results[0];
  const body = `
    ${crumbs(site, [ADMIN])}
    <h1>bank layouts admin</h1>
    <p class="muted small">${fmt(total)} layouts, ${fmt(hidden)} hidden · ${onlyHidden ? `<a href="/admin/banks">show all</a>` : `<a href="/admin/banks?hidden=1">hidden only</a>`} · signed in as ${esc(who)}</p>
    <p class="muted small">hide takes a layout off the site and stops the same one being published again. open a layout to delete it</p>
    ${rows.length ? table(["layout", "size", "shared", "copies", "cloud code", "state", ""], cells, { numeric: [3], cls: "admin" }) : `<p class="note">${n > 1 ? "nothing this far back" : onlyHidden ? "nothing hidden" : "no layouts yet"}</p>`}
    ${pager ? `<p class="small">${pager}</p>` : ""}`;
  return adminPage(site, "banks admin", body);
}

async function onePage(site, id) {
  if (!site) return plain(500, "No game data");
  const [found, data] = await Promise.all([
    site.db.prepare("SELECT id, name, config, tabs, items, share_code, created_at, copies, hidden FROM bank_configs WHERE id = ?").bind(id).all(),
    gameData(site),
  ]);
  const row = found.results[0];
  if (!row) {
    const r = adminPage(site, "banks admin", `${crumbs(site, [ADMIN, BANKS])}<h1>not found</h1><p>no layout with that id - <a href="/admin/banks">back to the list</a></p>`);
    return new Response(r.body, { status: 404, headers: r.headers });
  }
  const config = JSON.parse(row.config);
  const body = `
    ${crumbs(site, [ADMIN, BANKS])}
    <h1>${esc(displayName(config))}</h1>
    <p class="muted small">${counts(row.tabs, row.items)} · shared ${day(row.created_at)}${row.copies ? ` · copied ${fmt(row.copies)}×` : ""}${row.share_code ? ` · cloud code <code>${esc(row.share_code)}</code>` : ""} ·
      ${row.hidden ? `<span class="badge flag-demo-locked">hidden</span>` : `<a href="/banks/${row.id}">public page</a>`}</p>
    <div class="admin-acts">
      ${button(row.id, row.hidden ? "unhide" : "hide", "one")}
      <form method="post" action="/admin/banks/${row.id}" class="admin-act">
        <input type="hidden" name="action" value="delete">
        <label class="small"><input type="checkbox" name="confirm" value="yes" required> delete for good</label>
        <button>delete</button>
      </form>
    </div>
    <p class="muted small">a deleted layout can be published again. to keep it off the site, hide it</p>
    ${renderBank(config, data)}`;
  return adminPage(site, "banks admin", body);
}
