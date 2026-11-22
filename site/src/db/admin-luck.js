// Admin pages for shared luck cards (../luck-share.js), on the database host. Reached
// through serveAdmin() in admin.js, which has already checked who is asking.
//   GET  /admin/luck          every shared card, newest first, hidden ones included (?hidden=1: only those)
//   POST /admin/luck/<code>   action=hide|unhide|delete, then back to the list
// Hide makes /luck/<code> and its image 404 and stops the same card being shared again.
// Delete removes the row and the image kept in R2, so the same card can be shared again
// (under a new code).
import { MAIN_SITE } from "../header.js";
import { imageKey, loadData, SHARE_CODE } from "../luck-share.js";
import { cardWords, sharedRow } from "../../public/luck/luck-save.js";
import { day } from "./banks.js";
import { crumbs, esc, fmt } from "./html.js";
import { table } from "./templates/common.js";

const PER_PAGE = 100;
const ACTIONS = {
  hide: "UPDATE luck_shares SET hidden = 1 WHERE code = ?",
  unhide: "UPDATE luck_shares SET hidden = 0 WHERE code = ?",
  delete: "DELETE FROM luck_shares WHERE code = ?",
};

// What a stored card says: { words, who, lucky }, or null when the game data no longer has it.
function describe(data, numbers) {
  const q = new URLSearchParams(numbers);
  const row = data && sharedRow(data, q);
  if (!row) return null;
  const lucky = q.get("s") === "lucky";
  const w = cardWords(row, "", lucky);
  return { words: `${w.title} - ${w.odds} ${w.sub}`, who: q.get("who") ?? "", lucky };
}

const button = (code, action, back) =>
  `<form method="post" action="/admin/luck/${code}" class="admin-act"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${back}">${
    action === "delete" ? `<label class="small"><input type="checkbox" name="confirm" value="yes" required> sure</label>` : ""
  }<button>${action}</button></form>`;

// Rows of the table, shared by the list and the admin index.
export function luckCells(rows, data, back, { actions = true } = {}) {
  return rows.map((r) => {
    const d = describe(data, r.data);
    return [
      r.hidden ? "" : `<a href="${MAIN_SITE}/luck/${r.code}.png"><img src="${MAIN_SITE}/luck/${r.code}.png" alt="" width="160" height="84" loading="lazy"></a>`,
      d ? esc(d.words) : `<span class="muted">not in the game data: <code>${esc(r.data)}</code></span>`,
      d ? (d.lucky ? "luckiest" : "unluckiest") : "",
      d?.who ? esc(d.who) : "",
      day(r.created_at),
      r.hidden ? `<span class="badge flag-demo-locked">hidden</span>` : `<a href="${MAIN_SITE}/luck/${r.code}">${r.code}</a>`,
      actions ? `<div class="admin-acts">${button(r.code, r.hidden ? "unhide" : "hide", back)}${button(r.code, "delete", back)}</div>` : "",
    ];
  });
}
export const LUCK_HEAD = ["card", "says", "which", "name", "shared", "state", ""];

export async function luckTotals(db) {
  return (await db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(hidden), 0) AS hidden FROM luck_shares").all()).results[0];
}
export async function luckRows(db, { onlyHidden = false, limit = PER_PAGE, offset = 0 } = {}) {
  return (await db.prepare(`SELECT code, data, created_at, hidden FROM luck_shares ${onlyHidden ? "WHERE hidden = 1" : ""} ORDER BY created_at DESC, code LIMIT ? OFFSET ?`).bind(limit, offset).all()).results;
}
// The game data the cards are read with, or null if it can't be loaded (the list still shows).
export const luckData = (request, env) => loadData(request, env).catch(() => null);

// ui: { plain, forbidden, seeOther, notAllowed, adminPage } from admin.js.
export async function luckAdmin(request, env, url, method, site, who, ui) {
  if (url.pathname === "/admin/luck" || url.pathname === "/admin/luck/") {
    if (method !== "GET") return ui.notAllowed("GET, HEAD");
    if (!site) return ui.plain(500, "No game data");
    const onlyHidden = url.searchParams.get("hidden") === "1";
    const n = Math.min(Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1), 1000);
    const [found, totals, data] = await Promise.all([
      luckRows(env.DB, { onlyHidden, limit: PER_PAGE + 1, offset: (n - 1) * PER_PAGE }),
      luckTotals(env.DB),
      luckData(request, env),
    ]);
    const rows = found.slice(0, PER_PAGE);
    const q = (p) => {
      const s = [onlyHidden && "hidden=1", p > 1 && `page=${p}`].filter(Boolean).join("&");
      return `/admin/luck${s ? `?${s}` : ""}`;
    };
    const pager = [n > 1 && `<a href="${q(n - 1)}">newer</a>`, found.length > PER_PAGE && `<a href="${q(n + 1)}">older</a>`].filter(Boolean).join(" · ");
    const body = `
      ${crumbs(site, [{ name: "Admin", href: "/admin" }])}
      <h1>luck cards admin</h1>
      <p class="muted small">${fmt(totals.total)} cards, ${fmt(totals.hidden)} hidden · ${onlyHidden ? `<a href="/admin/luck">show all</a>` : `<a href="/admin/luck?hidden=1">hidden only</a>`} · signed in as ${esc(who)}</p>
      <p class="muted small">hide takes a card and its image off the site and stops the same one being shared again. a deleted card can be shared again</p>
      ${rows.length ? table(LUCK_HEAD, luckCells(rows, data, onlyHidden ? "hidden" : "list"), { cls: "admin" }) : `<p class="note">${n > 1 ? "nothing this far back" : onlyHidden ? "nothing hidden" : "no cards yet"}</p>`}
      ${pager ? `<p class="small">${pager}</p>` : ""}`;
    return ui.adminPage(site, "luck admin", body);
  }

  const code = /^\/admin\/luck\/([^/]+)$/.exec(url.pathname)?.[1];
  if (!code || !SHARE_CODE.test(code)) return ui.plain(404, "Not Found");
  if (method !== "POST") return ui.notAllowed("POST");
  if (request.headers.get("origin") !== url.origin) return ui.forbidden();
  let form;
  try {
    form = await request.formData();
  } catch {
    return ui.plain(400, "Bad Request");
  }
  const action = form.get("action");
  if (!Object.hasOwn(ACTIONS, action)) return ui.plain(400, "Bad Request");
  if (action === "delete" && form.get("confirm") !== "yes") return ui.plain(400, "Bad Request");
  const done = await env.DB.prepare(ACTIONS[action]).bind(code).run();
  if (action === "delete") await env.GAME_ASSETS?.delete(imageKey(code)).catch(() => {});
  console.log(JSON.stringify({ admin: who, action, luck: code, changed: done.meta?.changes ?? null }));
  const back = form.get("back");
  return ui.seeOther(url, back === "index" ? "/admin" : `/admin/luck${back === "hidden" ? "?hidden=1" : ""}`);
}
