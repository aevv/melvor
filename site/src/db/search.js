// Full-text search (FTS5 table `search`): the results page and the JSON API behind the
// instant search box (public/db-search.js).
import { crumbs, esc, flagBadges, objLink, page, title, typeLabel } from "./html.js";

export const SEARCH_LIMIT = 50;
// Types listed first when results rank equally.
export const TYPE_ORDER = ["Item", "Entity", "Enemy", "CombatArea", "Dungeon", "ShopPurchase", "ThievingRecipe", "Prayer", "MagicSpell"];

export function normQuery(q) {
  return String(q ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
}

// Every word must match, as a prefix: "cop ba" finds Copper Bar.
export function ftsQuery(q) {
  const tokens = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 8);
  return tokens.length ? tokens.map((t) => `"${t}"*`).join(" ") : null;
}

export async function search(site, q) {
  const match = ftsQuery(q);
  if (!match) return [];
  const order = TYPE_ORDER.map((t, i) => `WHEN '${t}' THEN ${i}`).join(" ");
  const { results } = await site.db
    .prepare(
      `SELECT s.type, s.id, o.name, o.icon, o.flags FROM search s
       JOIN objects o ON o.version = s.version AND o.type = s.type AND o.id = s.id
       WHERE search MATCH ?1 AND s.version = ?2
       ORDER BY lower(o.name) = lower(?3) DESC, bm25(search, 10.0, 1.0),
                CASE s.type ${order} ELSE ${TYPE_ORDER.length} END, length(o.name), o.name
       LIMIT ${SEARCH_LIMIT}`,
    )
    .bind(match, site.version, q)
    .all();
  return results;
}

export async function searchJson(site, q) {
  const results = (await search(site, q)).map((r) => ({
    name: r.name,
    type: typeLabel(r.type),
    href: site.objHref(r.type, r.id),
    icon: r.icon,
    flags: r.flags,
  }));
  return new Response(JSON.stringify({ q, results }), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" },
  });
}

export async function searchPage(site, q) {
  const results = q ? await search(site, q) : [];
  const list = results.length
    ? `<ul class="refs results">${results
        .map((r) => `<li>${objLink(site, r.type, r)} <span class="type">${esc(typeLabel(r.type))}</span>${flagBadges(r.flags)}</li>`)
        .join("")}</ul>${results.length === SEARCH_LIMIT ? `<p class="muted">first ${SEARCH_LIMIT} shown - add a word to narrow it down</p>` : ""}`
    : q
      ? `<p class="muted">nothing matches “${esc(q)}”</p>`
      : "";
  const body = `
    ${crumbs(site, [])}
    <h1>search</h1>
    ${list}`;
  return page(site, { title: title(q ? `“${q}”` : "search"), query: q, noindex: true }, body);
}
