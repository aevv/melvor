// The review queue of the mod registry (../mods/registry.js), on the database host.
// Reached through serveAdmin() in admin.js, which has already checked who is asking.
//   GET  /admin/mods                          every release, the waiting ones first (?state=<state>: only those)
//   GET  /admin/mods/<id>/<version>           one release: manifest, files, who sent it
//   GET  /admin/mods/<id>/<version>/download  the package as uploaded (no release.json), to decompile and read
//   POST /admin/mods/<id>/<version>           action=approve|reject|requeue|block, note=…; action=review asks
//                                             for the automatic review again
//   GET  /admin/mods?format=json              the releases, with each one's latest review verdict
//   GET  /admin/mods/<id>/<version>?format=json   one release, and the approved version before it
//   POST /admin/mods/<id>/<version>/review    what the automatic review found, as JSON (its runner only)
//
// approve signs the release again as "reviewed"; reject and requeue sign it as
// "unreviewed" (its direct link keeps working either way); block takes the link and the
// download away. Each takes effect on the next download: the archive in R2 never changes,
// only the release.json added to it. Copies already installed are reached by the
// revocation list (../mods/revocations.js), which is worked out from these states: a
// blocked release is switched off, with the block's note given as the reason, and one
// that was approved and isn't any more counts as unreviewed. Nothing here decompiles or runs anything: the
// automatic review runs in a workflow of our repository (../mods/review.js has the flow)
// and posts what it found here; a high finding blocks a release nobody has approved.
// Each action is logged with the email that did it.
//
// service: the request is the review's runner (admin.js). It gets the JSON views, the
// package and the review post, and nothing a person's session can do.
import { HOST_ID, isId, isVersion, sourceRepo } from "../mods/manifest.js";
import { archiveKey, archiveName, bytesText, MODS_SITE, signedReleaseJson } from "../mods/registry.js";
import { askForReview, latestReview, readReview, saveReview } from "../mods/review.js";
import { day } from "./banks.js";
import { crumbs, esc, fmt } from "./html.js";
import { table } from "./templates/common.js";

const PER_PAGE = 100;
const STATES = ["queued", "approved", "rejected", "blocked"];
const ACTIONS = { approve: "approved", reject: "rejected", requeue: "queued", block: "blocked" };
const ADMIN = { name: "Admin", href: "/admin" };
const MODS = { name: "Mods", href: "/admin/mods" };
const ONE = /^\/admin\/mods\/([^/]+)\/([^/]+)(\/download|\/review)?$/;
const MAX_REVIEW = 256 << 10; // bytes of a posted review
const asJson = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const verdictBadge = (v) => (v ? `<span class="badge${v === "high" || v === "failed" ? " flag-demo-locked" : ""}">${v === "clean" ? "nothing found" : v}</span>` : "");

const badge = (state) => `<span class="badge${state === "blocked" ? " flag-demo-locked" : ""}">${state}</span>`;
const href = (r) => `/admin/mods/${r.mod_id}/${r.version}`;

// ui: { plain, forbidden, seeOther, notAllowed, adminPage } from admin.js.
export async function modsAdmin(request, env, url, method, site, who, ui, service = false) {
  const wantsJson = url.searchParams.get("format") === "json";
  if (url.pathname === "/admin/mods" || url.pathname === "/admin/mods/") {
    if (method !== "GET") return ui.notAllowed("GET, HEAD");
    if (wantsJson) return listJson(env);
    if (service) return ui.forbidden();
    if (!site) return ui.plain(500, "No game data");
    return listPage(env, url, site, who, ui);
  }
  const m = ONE.exec(url.pathname);
  if (!m || !isId(m[1]) || !isVersion(m[2])) return ui.plain(404, "Not Found");
  const row = (await env.DB.prepare("SELECT r.*, a.login, a.trusted, a.banned FROM mod_releases r JOIN mod_authors a ON a.id = r.author_id WHERE r.mod_id = ? AND r.version = ?").bind(m[1], m[2]).all()).results[0];
  if (m[3] === "/review") {
    if (method !== "POST") return ui.notAllowed("POST");
    if (!service) return ui.forbidden();
    if (!row) return ui.plain(404, "Not Found");
    let review = null;
    try {
      const text = await request.text();
      if (text.length <= MAX_REVIEW) review = readReview(JSON.parse(text));
    } catch {
      // not JSON
    }
    if (!review) return ui.plain(400, "Bad Request");
    return asJson(await saveReview(env, row, review));
  }
  if (m[3]) {
    if (method !== "GET") return ui.notAllowed("GET, HEAD");
    const object = row && await env.GAME_ASSETS.get(archiveKey(row));
    if (!object) return ui.plain(404, "Not Found");
    return new Response(object.body, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${archiveName(row)}"`, "cache-control": "no-store" } });
  }
  if (method === "GET") {
    if (wantsJson) return row ? oneJson(env, row) : ui.plain(404, "Not Found");
    if (service) return ui.forbidden();
    if (!site) return ui.plain(500, "No game data");
    return row ? onePage(env, site, row, ui) : missing(site, ui);
  }
  if (method !== "POST") return ui.notAllowed("GET, HEAD, POST");
  if (service || request.headers.get("origin") !== url.origin) return ui.forbidden();
  if (!row) return ui.plain(404, "Not Found");
  let form;
  try {
    form = await request.formData();
  } catch {
    return ui.plain(400, "Bad Request");
  }
  const action = form.get("action");
  if (action === "review") {
    const asked = await askForReview(env, row);
    console.log(JSON.stringify({ admin: who, action, mod: row.mod_id, version: row.version, asked }));
    return asked ? ui.seeOther(url, href(row)) : ui.plain(502, "The review couldn't be started (REVIEW_REPO and REVIEW_GITHUB_TOKEN, or GitHub said no)");
  }
  if (!Object.hasOwn(ACTIONS, action)) return ui.plain(400, "Bad Request");
  const state = ACTIONS[action];
  const note = String(form.get("note") ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, 2000);
  // blocking changes no signature; every other state has a release.json that says so
  let signed = row.release_json;
  if (state !== "blocked") {
    signed = await signedReleaseJson(env, { id: row.mod_id, version: row.version, files: JSON.parse(row.files) }, state === "approved");
    if (!signed) return ui.plain(500, "The registry's key (MODS_REGISTRY_KEY) isn't set");
  }
  // was_approved: a release that stops being approved goes on the revocation list (../mods/revocations.js)
  const done = await env.DB.prepare("UPDATE mod_releases SET state = ?, release_json = ?, note = ?, reviewed_at = ?, reviewed_by = ?, was_approved = MAX(was_approved, ?) WHERE mod_id = ? AND version = ?")
    .bind(state, signed, note, Math.floor(Date.now() / 1000), who, state === "approved" ? 1 : 0, row.mod_id, row.version).run();
  console.log(JSON.stringify({ admin: who, action, mod: row.mod_id, version: row.version, changed: done.meta?.changes ?? null }));
  return ui.seeOther(url, href(row));
}

// the verdict of a release's newest review, as a column
const LATEST = "(SELECT v.verdict FROM mod_reviews v WHERE v.mod_id = r.mod_id AND v.version = r.version ORDER BY v.created_at DESC LIMIT 1)";

// For the review's runner: the newest releases, and whether each has been read.
async function listJson(env) {
  const found = await env.DB.prepare(`SELECT r.mod_id, r.version, r.state, r.created_at, ${LATEST} AS verdict FROM mod_releases r ORDER BY r.created_at DESC, r.mod_id LIMIT 500`).all();
  return asJson({ releases: found.results.map((r) => ({ id: r.mod_id, version: r.version, state: r.state, sent: r.created_at, verdict: r.verdict ?? null })) });
}

// One release as the runner needs it: what the author said, and the approved version
// before it (its package is the other side of the diff).
async function oneJson(env, row) {
  const before = (await env.DB.prepare("SELECT version FROM mod_releases WHERE mod_id = ? AND version <> ? AND state = 'approved' AND created_at <= ? ORDER BY created_at DESC LIMIT 1")
    .bind(row.mod_id, row.version, row.created_at).all()).results[0];
  return asJson({
    id: row.mod_id, version: row.version, state: row.state, name: row.name, author: row.login, trusted: !!row.trusted,
    source: row.source, commit: row.commit_sha, manifest: row.manifest, files: JSON.parse(row.files), sent: row.created_at,
    previous: before?.version ?? null,
  });
}

async function listPage(env, url, site, who, ui) {
  const only = STATES.includes(url.searchParams.get("state")) ? url.searchParams.get("state") : null;
  const n = Math.min(Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1), 1000);
  const [found, totals] = await env.DB.batch([
    env.DB.prepare(`SELECT r.mod_id, r.version, r.name, r.state, r.size, r.created_at, r.downloads, r.code, a.login, ${LATEST} AS verdict FROM mod_releases r JOIN mod_authors a ON a.id = r.author_id
      ${only ? "WHERE r.state = ?" : ""} ORDER BY (r.state = 'queued') DESC, r.created_at DESC, r.mod_id LIMIT ? OFFSET ?`).bind(...(only ? [only] : []), PER_PAGE + 1, (n - 1) * PER_PAGE),
    env.DB.prepare("SELECT state, COUNT(*) AS n FROM mod_releases GROUP BY state"),
  ]);
  const rows = found.results.slice(0, PER_PAGE);
  const count = Object.fromEntries(totals.results.map((r) => [r.state, r.n]));
  const cells = rows.map((r) => [
    `<a href="${href(r)}">${esc(r.name)}</a> <span class="muted small"><code>${esc(r.mod_id)}</code></span>`,
    esc(r.version),
    `<a href="https://github.com/${esc(r.login)}">${esc(r.login)}</a>`,
    bytesText(r.size),
    day(r.created_at),
    r.downloads ? fmt(r.downloads) : "",
    verdictBadge(r.verdict),
    badge(r.state),
  ]);
  const q = (p, state = only) => {
    const s = [state && `state=${state}`, p > 1 && `page=${p}`].filter(Boolean).join("&");
    return `/admin/mods${s ? `?${s}` : ""}`;
  };
  const filters = [only ? `<a href="/admin/mods">all</a>` : "all", ...STATES.map((s) => (s === only ? `${s} ${fmt(count[s] ?? 0)}` : `<a href="${q(1, s)}">${s}</a> ${fmt(count[s] ?? 0)}`))].join(" · ");
  const pager = [n > 1 && `<a href="${q(n - 1)}">newer</a>`, found.results.length > PER_PAGE && `<a href="${q(n + 1)}">older</a>`].filter(Boolean).join(" · ");
  const body = `
    ${crumbs(site, [ADMIN])}
    <h1>mods admin</h1>
    <p class="muted small">${filters} · signed in as ${esc(who)}</p>
    <p class="muted small">a queued release is already installable from its direct link, as unreviewed. approve marks it reviewed, block takes the link down. the automatic review blocks by itself on a high finding</p>
    <p class="muted small">block also switches off copies people already have, and <strong>its note is shown to them as the reason</strong>. taking an approval back makes installed copies count as unreviewed. every note is shown to the mod's author on their own page</p>
    ${rows.length ? table(["mod", "version", "author", "size", "sent", "downloads", "review", "state"], cells, { numeric: [5], cls: "admin" }) : `<p class="note">${n > 1 ? "nothing this far back" : only ? `nothing ${only}` : "no releases yet"}</p>`}
    ${pager ? `<p class="small">${pager}</p>` : ""}`;
  return ui.adminPage(site, "mods admin", body);
}

function missing(site, ui) {
  const r = ui.adminPage(site, "mods admin", `${crumbs(site, [ADMIN, MODS])}<h1>not found</h1><p>no such release - <a href="/admin/mods">back to the list</a></p>`);
  return new Response(r.body, { status: 404, headers: r.headers });
}

const button = (row, action, label = action) =>
  `<form method="post" action="${href(row)}" class="admin-act"><input type="hidden" name="action" value="${action}"><input type="text" name="note" placeholder="note" maxlength="2000" value="${esc(row.note)}"><button>${label}</button></form>`;

// What the automatic review found. Everything in it was written by a model that read
// the author's files, so it is escaped like anything else a stranger typed.
function reviewBlock(row, review) {
  const again = `<form method="post" action="${href(row)}" class="admin-act"><input type="hidden" name="action" value="review"><button>${review ? "review again" : "start the review"}</button></form>`;
  if (!review) return `<p class="note">not read yet - it starts when a release is uploaded and takes a few minutes</p><div class="admin-acts">${again}</div>`;
  const findings = JSON.parse(review.findings);
  const run = review.run ? ` · <a href="${esc(review.run)}">the run</a>` : "";
  return `
    <p class="muted small">${verdictBadge(review.verdict)} ${day(review.created_at)}${review.model ? ` · read by ${esc(review.model)}` : ""}${run}${review.blocked ? " · <strong>it took the link down</strong>" : ""}</p>
    ${review.summary ? `<p>${esc(review.summary)}</p>` : ""}
    ${findings.length ? table(["", "what", "where", "why"], findings.map((f) => [
      verdictBadge(f.severity),
      `${esc(f.kind)}${f.by === "model" ? "" : ` <span class="muted small">${esc(f.by)}</span>`}`,
      `${f.file ? `<code>${esc(f.file)}</code>` : ""}${f.evidence ? `<pre>${esc(f.evidence)}</pre>` : ""}`,
      esc(f.text),
    ]), { cls: "admin", cards: false }) : ""}
    <p class="muted small">a model's reading, not a verdict: it can miss things and be talked round by what it reads. read the package yourself before approving</p>
    <div class="admin-acts">${again}</div>`;
}

// What the revocation list says of a release now (../mods/revocations.js).
function revokedLine(row) {
  if (row.state === "blocked") return "installed copies are switched off, with the note above as the reason players see";
  if (row.was_approved && row.state !== "approved") return "installed copies that say reviewed count as unreviewed";
  return "the note is shown to the author. a block's note is also shown to players who have this installed, as the reason it was switched off";
}

async function onePage(env, site, row, ui) {
  const [others, owner] = await env.DB.batch([
    env.DB.prepare("SELECT mod_id, version, state, created_at FROM mod_releases WHERE mod_id = ? AND version <> ? ORDER BY created_at DESC LIMIT 20").bind(row.mod_id, row.version),
    env.DB.prepare("SELECT COUNT(*) AS n FROM mod_releases WHERE author_id = ? AND state = 'approved'").bind(row.author_id),
  ]);
  const review = await latestReview(env, row.mod_id, row.version);
  const files = JSON.parse(row.files);
  const repo = sourceRepo(row.source);
  const own = repo?.owner.toLowerCase() === row.login.toLowerCase();
  const link = `${MODS_SITE}/r/${row.code}`;
  const actions = { queued: ["approve", "reject", "block"], approved: ["reject", "block"], rejected: ["approve", "requeue", "block"], blocked: ["requeue"] }[row.state] ?? [];
  const facts = [
    ["author", `<a href="https://github.com/${esc(row.login)}">${esc(row.login)}</a> · ${fmt(owner.results[0].n)} approved release${owner.results[0].n === 1 ? "" : "s"}${row.trusted ? " · trusted with native code" : ""}${row.banned ? ` · ${badge("blocked")} banned` : ""}`],
    ["source", `<a href="${esc(row.source)}">${esc(row.source)}</a> ${own ? "" : `<strong>not under the author's own account</strong>`}`],
    ["commit", repo ? `<a href="${esc(row.source)}/tree/${esc(row.commit_sha)}"><code>${esc(row.commit_sha)}</code></a>` : `<code>${esc(row.commit_sha)}</code>`],
    ["sent", day(row.created_at)],
    ["package", `<a href="${href(row)}/download">${esc(archiveName(row))}</a> · ${bytesText(row.size)} · sha-256 <code>${esc(row.archive_hash)}</code>`],
    ["direct link", row.state === "blocked" ? "taken down" : `<a href="${link}">${link}</a> · ${fmt(row.downloads)} download${row.downloads === 1 ? "" : "s"}`],
    row.reviewed_by && ["last action", `${esc(row.reviewed_by)}, ${day(row.reviewed_at)}${row.note ? ` - ${esc(row.note)}` : ""}`],
  ].filter(Boolean);
  const body = `
    ${crumbs(site, [ADMIN, MODS])}
    <h1>${esc(row.name)} ${esc(row.version)}</h1>
    <p class="muted small"><code>${esc(row.mod_id)}</code> · ${badge(row.state)}</p>
    ${row.mod_id === HOST_ID ? `<p class="note">this is the mod host itself, not a mod. approving it sends it to every player's manager, which starts the game with it from then on. blocking it takes it back</p>` : ""}
    ${table(["", ""], facts.map(([k, v]) => [k, v]), { cls: "admin", cards: false })}
    <div class="admin-acts">${actions.map((a) => button(row, a)).join("")}</div>
    <p class="muted small">${revokedLine(row)}</p>
    <h2>automatic review</h2>
    ${reviewBlock(row, review)}
    <h2>mod.json</h2>
    <pre>${esc(row.manifest)}</pre>
    <h2>files</h2>
    ${table(["path", "size", "sha-256"], files.map(([path, hash, size]) => [esc(path), bytesText(size), `<code>${esc(hash)}</code>`]), { numeric: [1], cls: "admin" })}
    ${others.results.length ? `<h2>other versions</h2>${table(["version", "sent", "state"], others.results.map((r) => [`<a href="${href(r)}">${esc(r.version)}</a>`, day(r.created_at), badge(r.state)]), { cls: "admin" })}` : ""}`;
  return ui.adminPage(site, "mods admin", body);
}
