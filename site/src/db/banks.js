// Bank layouts shared by players: pages on the database host.
//   /banks/            published layouts, newest first (not in the page cache: it changes)
//   /banks/new         paste a bank configuration, see it, publish it (public/db-banks.js)
//   /banks/<id>        one layout, with its long string to copy into the game
//   /api/banks/data    item and tag names and icons, for the preview on /banks/new
// The format is in public/bank-config.js and the rendering in public/bank-view.js, both
// shared with the browser. Publishing and cloud codes are in banks-api.js; the tables are
// in migrations/0005_bank_configs.sql.
//
// Names and tab labels are typed by players. They are escaped wherever they appear, and
// the pages that show them are noindex. Layouts are hidden and deleted on /admin/banks
// (admin.js). A layout's page is not in the page cache (router.js) and browsers keep it
// for a minute, so one that is taken down is gone within a minute.
import { encode, localId } from "../../public/bank-config.js";
import { counts, displayName, renderBank } from "../../public/bank-view.js";
import { crumbs, esc, fmt, notFound, page, title } from "./html.js";

export const BANK_ID = /^[a-z0-9]{8}$/;
const PER_PAGE = 50;
const SCRIPT = `<script type="module" src="/db-banks.js"></script>`;
const BANKS = { name: "Bank layouts", href: "/banks/" };

export const cloudLookupOn = (env) => env.BANK_CLOUD_LOOKUP === "on";

// What the database knows about items and bank tags, for bank-view.js.
export async function gameData(site) {
  const { results } = await site.db
    .prepare("SELECT type, id, name, icon FROM objects WHERE version = ? AND type IN ('Item', 'BankTagCategory')")
    .bind(site.version)
    .all();
  const data = { items: {}, tags: {}, itemBase: site.typeHref("Item") };
  for (const r of results) (r.type === "Item" ? data.items : data.tags)[r.id] = [r.name ?? r.id, r.icon];
  return data;
}

export async function bankDataJson(site) {
  return new Response(JSON.stringify(await gameData(site)), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" },
  });
}

export const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);

// The icons of each row's first few items (its `preview`), fetched in one query.
// Returns row -> HTML.
export async function previewStrips(site, rows) {
  const wanted = [...new Set(rows.flatMap((r) => JSON.parse(r.preview)))];
  const icons = new Map();
  if (wanted.length) {
    const found = await site.db
      .prepare("SELECT id, name, icon FROM objects WHERE version = ? AND type = 'Item' AND icon IS NOT NULL AND id IN (SELECT value FROM json_each(?))")
      .bind(site.version, JSON.stringify(wanted))
      .all();
    for (const o of found.results) icons.set(o.id, o);
  }
  return (r) =>
    `<span class="bank-strip">${JSON.parse(r.preview)
      .filter((id) => icons.has(id))
      .map((id) => `<img src="${esc(icons.get(id).icon)}" alt="${esc(icons.get(id).name)}" title="${esc(icons.get(id).name)}" width="24" height="24" loading="lazy">`)
      .join("")}</span>`;
}

export async function bankListPage(site, url) {
  const n = Math.min(Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1), 1000);
  const { results } = await site.db
    .prepare("SELECT id, name, tabs, items, preview, created_at, copies FROM bank_configs WHERE hidden = 0 ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
    .bind(PER_PAGE + 1, (n - 1) * PER_PAGE)
    .all();
  const rows = results.slice(0, PER_PAGE);
  const strip = await previewStrips(site, rows);
  const list = rows
    .map(
      (r) => `<li>
        <a href="/banks/${r.id}">${esc(r.name.trim() || "unnamed")}</a>
        <span class="muted small">${counts(r.tabs, r.items)} · ${day(r.created_at)}${r.copies ? ` · copied ${fmt(r.copies)}×` : ""}</span>
        ${strip(r)}
      </li>`,
    )
    .join("");
  const pager = [n > 1 && `<a href="/banks/${n > 2 ? `?page=${n - 1}` : ""}">newer</a>`, results.length > PER_PAGE && `<a href="/banks/?page=${n + 1}">older</a>`].filter(Boolean).join(" · ");
  const body = `
    ${crumbs(site, [])}
    <h1>bank layouts</h1>
    <p class="lede">bank configurations shared by players - copy one and import it in game</p>
    <p><a href="/banks/new">share yours</a></p>
    ${rows.length ? `<ul class="bank-list">${list}</ul>` : `<p class="note">${n > 1 ? "nothing this far back" : "no layouts yet"}</p>`}
    ${pager ? `<p class="small">${pager}</p>` : ""}`;
  const r = page(site, {
    title: title("banks"),
    description: "Melvor Idle 2 bank layouts shared by players: browse bank configurations and copy one to import in game",
    path: "/banks/",
    current: "banks",
    noindex: true,
    crumbs: [BANKS],
  }, body);
  r.headers.set("cache-control", "public, max-age=60");
  return r;
}

export async function bankNewPage(site, env) {
  const cloud = cloudLookupOn(env);
  const body = `
    ${crumbs(site, [BANKS])}
    <h1>share a bank layout</h1>
    <p class="lede">paste a bank configuration from the game to see it, then publish it for others to copy</p>
    <div id="bank-new" data-cloud="${cloud ? "on" : "off"}">
      <textarea id="bank-input" rows="4" spellcheck="false" autocomplete="off" aria-label="bank configuration" placeholder="${cloud ? "long string or cloud code" : "long string from the game"}"></textarea>
      <p class="muted small">in game: bank -> settings -> generate bank configuration -> name it -> generate config -> copy to clipboard${cloud ? ", or share via cloud for a 6 character code" : ""}</p>
      <p id="bank-status" class="note" role="status" hidden></p>
      <p id="bank-actions" hidden>
        <button type="button" id="bank-publish">publish</button>
        <span class="muted small">anyone can see it once it's published, name and tab labels included</span>
      </p>
      <div id="bank-preview"></div>
      <noscript><p class="note">this page needs javascript</p></noscript>
    </div>
    <h2>what's in one?</h2>
    <p>tabs, tab affinities, item order, placeholders, locks and sorting settings. no quantities and no currencies - nobody sees what you own</p>
    ${SCRIPT}`;
  return page(site, {
    title: title("share a bank"),
    description: "share a Melvor Idle 2 bank layout: paste a bank configuration from the game, see its tabs and items, and publish it for other players to copy",
    path: "/banks/new",
    current: "banks",
    crumbs: [BANKS, { name: "Share a bank layout", href: "/banks/new" }],
  }, body);
}

export async function bankPage(site, id) {
  if (!BANK_ID.test(id)) return notFound(null, site);
  const [found, data] = await Promise.all([
    site.db.prepare("SELECT id, name, config, tabs, items, share_code, created_at FROM bank_configs WHERE id = ? AND hidden = 0").bind(id).all(),
    gameData(site),
  ]);
  const row = found.results[0];
  if (!row) return notFound(null, site);
  const config = JSON.parse(row.config);
  const string = await encode(config);
  const name = displayName(config);
  const body = `
    ${crumbs(site, [BANKS])}
    <h1>${esc(name)}</h1>
    <p class="muted small">bank layout shared ${day(row.created_at)}${row.share_code ? ` · cloud code <code>${esc(row.share_code)}</code>` : ""}</p>
    <div class="bank-copy">
      <textarea id="bank-string" rows="3" readonly spellcheck="false" aria-label="bank configuration string">${esc(string)}</textarea>
      <p><button type="button" id="bank-copy" data-id="${row.id}">copy</button>
      <span class="muted small">in game: bank -> settings -> import bank configuration -> paste -> hold to import</span></p>
      <p class="muted small">importing rearranges your bank and locks the layout - untick "lock bank configuration" to move things again. you keep all your items</p>
    </div>
    ${renderBank(config, data)}
    ${SCRIPT}`;
  const first = config.ItemsInOrder.map((it) => data.items[localId(it.Id) ?? ""]).find((it) => it?.[1]);
  const r = page(site, {
    title: title(name),
    description: `Melvor Idle 2 bank layout "${name}": ${counts(row.tabs, row.items)}. Copy it and import it in game.`,
    path: `/banks/${row.id}`,
    image: first?.[1],
    current: "banks",
    noindex: true,
    crumbs: [BANKS, { name, href: `/banks/${row.id}` }],
  }, body);
  r.headers.set("cache-control", "public, max-age=60");
  return r;
}
