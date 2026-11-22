// /admin/stats: who visits and what they do, from the records src/stats.js writes to
// Workers Analytics Engine (its header has the layout and how people are told from bots).
//   GET /admin/stats?range=24h|7d|28d
//
// Analytics Engine is read over Cloudflare's SQL API, not through a binding, so the page
// needs the secrets STATS_ACCOUNT_ID and STATS_API_TOKEN (an API token with Account
// Analytics: Read). Without them it says so. Each block is its own query, and one that
// fails shows its error instead of taking the page down.
//
// "people" are view events from browsers: the page's script ran. Counts are scaled by
// _sample_interval, since Analytics Engine samples when there is a lot of data; visitor
// counts are distinct daily hashes, so over several days one person counts once a day.
import { DATASET } from "../stats.js";
import { DB_SITE, MAIN_SITE, crumbs, esc, fmt } from "./html.js";
import { table } from "./templates/common.js";

const RANGES = { "24h": ["'1' DAY", "'1' HOUR"], "7d": ["'7' DAY", "'1' DAY"], "28d": ["'28' DAY", "'1' DAY"] };
const N = "sum(_sample_interval) AS n";
const VISITORS = "count(DISTINCT blob9) AS visitors";
const PEOPLE = "blob1 = 'event' AND blob10 = 'view' AND blob5 = 'browser'";

// Every query the page makes, by block.
export function queries(range) {
  const [span, step] = RANGES[range];
  const from = (where) => `FROM ${DATASET} WHERE timestamp > NOW() - INTERVAL ${span} AND ${where}`;
  const t = `toStartOfInterval(timestamp, INTERVAL ${step}) AS t`;
  return {
    totals: `SELECT blob1 AS kind, blob5 AS cls, ${N}, ${VISITORS} ${from("(blob1 != 'event' OR blob10 = 'view')")} GROUP BY kind, cls`,
    people: `SELECT ${N}, ${VISITORS} ${from(PEOPLE)}`,
    viewsOverTime: `SELECT ${t}, ${N}, ${VISITORS} ${from(PEOPLE)} GROUP BY t ORDER BY t`,
    botsOverTime: `SELECT ${t}, ${N} ${from("blob1 = 'page' AND blob5 != 'browser'")} GROUP BY t ORDER BY t`,
    sections: `SELECT blob2 AS host, blob3 AS section, ${N}, ${VISITORS} ${from(PEOPLE)} GROUP BY host, section ORDER BY n DESC LIMIT 40`,
    pages: `SELECT blob2 AS host, blob4 AS path, ${N}, ${VISITORS} ${from(PEOPLE)} GROUP BY host, path ORDER BY n DESC LIMIT 40`,
    events: `SELECT blob10 AS event, ${N}, ${VISITORS} ${from("blob1 = 'event' AND blob10 != 'view' AND blob5 = 'browser'")} GROUP BY event ORDER BY n DESC LIMIT 40`,
    referrers: `SELECT blob8 AS ref, ${N}, ${VISITORS} ${from(`${PEOPLE} AND blob8 != ''`)} GROUP BY ref ORDER BY n DESC LIMIT 25`,
    countries: `SELECT blob7 AS country, ${N}, ${VISITORS} ${from(PEOPLE)} GROUP BY country ORDER BY n DESC LIMIT 20`,
    browsers: `SELECT blob6 AS name, blob11 AS device, ${N}, ${VISITORS} ${from(PEOPLE)} GROUP BY name, device ORDER BY n DESC LIMIT 15`,
    bots: `SELECT blob5 AS cls, blob6 AS name, ${N}, sumIf(_sample_interval, blob1 = 'page') AS pages ${from("blob1 != 'event' AND blob5 != 'browser'")} GROUP BY cls, name ORDER BY n DESC LIMIT 40`,
    // Browsers by name that asked for pages and never ran the script, by network.
    quiet: `SELECT network, sum(pages) AS n, count() AS visitors FROM (SELECT blob9 AS visitor, blob12 AS network, sumIf(_sample_interval, blob1 = 'page') AS pages, countIf(blob1 = 'event') AS events ${from("blob5 = 'browser' AND blob9 != ''")} GROUP BY visitor, network HAVING events = 0 AND pages > 0) GROUP BY network ORDER BY n DESC LIMIT 20`,
    missing: `SELECT blob2 AS host, blob4 AS path, blob5 AS cls, ${N} ${from("blob1 = 'page' AND double1 = 404")} GROUP BY host, path, cls ORDER BY n DESC LIMIT 25`,
  };
}

async function run(env, sql, fetcher) {
  const r = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${env.STATS_ACCOUNT_ID}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.STATS_API_TOKEN}` },
    body: `${sql} FORMAT JSON`,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text).data ?? [];
}

// { block: rows } with { block: { error } } for a query that failed.
export async function statsData(env, range, fetcher = fetch) {
  const list = Object.entries(queries(range));
  const done = await Promise.allSettled(list.map(([, sql]) => run(env, sql, fetcher)));
  return Object.fromEntries(list.map(([name], i) => [name, done[i].status === "fulfilled" ? done[i].value : { error: String(done[i].reason?.message ?? done[i].reason) }]));
}

const num = (x) => Number(x) || 0;
const count = (x) => fmt(Math.round(num(x)));
const siteOf = (host) => (host === "db" ? DB_SITE : MAIN_SITE);
const pathCell = (r) => `<span class="muted">${esc(r.host)}</span> <a href="${esc(siteOf(r.host) + r.path)}">${esc(r.path)}</a>`;

function block(name, rows, head, cells, { numeric = [], empty = "nothing yet" } = {}) {
  const body = rows?.error
    ? `<p class="note">query failed: ${esc(rows.error)}</p>`
    : rows.length
      ? table(head, rows.map(cells), { numeric, cls: "admin", cards: false })
      : `<p class="note">${empty}</p>`;
  return `<h2>${name}</h2>${body}`;
}

function headline(d) {
  if (d.totals.error || d.people.error) return `<p class="note">query failed: ${esc(d.totals.error ?? d.people.error)}</p>`;
  const sum = (f) => d.totals.filter(f).reduce((a, r) => a + num(r.n), 0);
  const views = num(d.people[0]?.n);
  const loads = sum((r) => r.kind === "page" && r.cls === "browser");
  const botPages = sum((r) => r.kind === "page" && r.cls !== "browser");
  const botOther = sum((r) => r.kind !== "page" && r.kind !== "event" && r.cls !== "browser");
  const rows = [
    ["people", count(views), `page views where the script ran, from ${count(d.people[0]?.visitors)} visitors`],
    ["browsers that didn't run it", count(Math.max(0, loads - views)), `of ${count(loads)} page requests calling themselves a browser: scrapers, mostly, and people who left at once`],
    ["bots, pages", count(botPages), "crawlers, link previews and tools asking for pages"],
    ["bots, everything else", count(botOther), "the same asking for the API, robots.txt, the sitemap and card images"],
  ];
  return table(["", "count", ""], rows, { numeric: [1], cls: "admin", cards: false });
}

function overTime(d, range) {
  if (d.viewsOverTime.error || d.botsOverTime.error) return block("over time", { error: d.viewsOverTime.error ?? d.botsOverTime.error });
  const by = new Map();
  for (const r of d.viewsOverTime) by.set(r.t, { t: r.t, views: num(r.n), visitors: num(r.visitors), bots: 0 });
  for (const r of d.botsOverTime) by.set(r.t, { views: 0, visitors: 0, ...by.get(r.t), t: r.t, bots: num(r.n) });
  const rows = [...by.values()].sort((a, b) => (a.t < b.t ? 1 : -1));
  const when = (t) => (range === "24h" ? String(t).slice(5, 16) : String(t).slice(0, 10));
  return block("over time", rows, [range === "24h" ? "hour (utc)" : "day (utc)", "views", "visitors", "bot pages"], (r) => [esc(when(r.t)), count(r.views), count(r.visitors), count(r.bots)], { numeric: [1, 2, 3] });
}

export async function statsAdmin(env, url, method, site, ui, fetcher = fetch) {
  if (method !== "GET") return ui.notAllowed("GET, HEAD");
  if (!site) return ui.plain(500, "No game data");
  const range = RANGES[url.searchParams.get("range")] ? url.searchParams.get("range") : "7d";
  const top = `${crumbs(site, [{ name: "Admin", href: "/admin" }])}<h1>visitors</h1>`;
  if (!env.STATS_ACCOUNT_ID || !env.STATS_API_TOKEN) {
    return ui.adminPage(site, "visitors", `${top}<p class="note">not set up: the Worker needs the secrets STATS_ACCOUNT_ID and STATS_API_TOKEN (an API token with Account Analytics: Read) to read what it has recorded</p>`);
  }
  const d = await statsData(env, range, fetcher);
  const ranges = Object.keys(RANGES).map((r) => (r === range ? `<strong>${r}</strong>` : `<a href="/admin/stats?range=${r}">${r}</a>`)).join(" · ");
  const nv = ["views", "visitors"];
  const body = `${top}
    <p class="muted small">last ${ranges} · people are page views where the page's script ran · a visitor is counted once a day</p>
    ${headline(d)}
    ${overTime(d, range)}
    ${block("where people go", d.sections, ["part of the site", ...nv], (r) => [`<span class="muted">${esc(r.host)}</span> ${esc(r.section)}`, count(r.n), count(r.visitors)], { numeric: [1, 2] })}
    ${block("what people do", d.events, ["event", "times", "visitors"], (r) => [esc(r.event), count(r.n), count(r.visitors)], { numeric: [1, 2], empty: "no events yet" })}
    ${block("pages", d.pages, ["page", ...nv], (r) => [pathCell(r), count(r.n), count(r.visitors)], { numeric: [1, 2] })}
    ${block("where people come from", d.referrers, ["site", ...nv], (r) => [esc(r.ref), count(r.n), count(r.visitors)], { numeric: [1, 2], empty: "no outside referrers yet" })}
    ${block("countries", d.countries, ["country", ...nv], (r) => [esc(r.country || "?"), count(r.n), count(r.visitors)], { numeric: [1, 2] })}
    ${block("browsers", d.browsers, ["browser", "on", ...nv], (r) => [esc(r.name), esc(r.device), count(r.n), count(r.visitors)], { numeric: [2, 3] })}
    ${block("bots", d.bots, ["kind", "name", "requests", "pages"], (r) => [esc(r.cls), esc(r.name), count(r.n), count(r.pages)], { numeric: [2, 3] })}
    ${block("browsers that didn't run the script, by network", d.quiet, ["network", "page requests", "visitors"], (r) => [esc(r.network || "?"), count(r.n), count(r.visitors)], { numeric: [1, 2] })}
    ${block("not found", d.missing, ["page", "asked by", "times"], (r) => [`<span class="muted">${esc(r.host)}</span> ${esc(r.path)}`, esc(r.cls), count(r.n)], { numeric: [2], empty: "no 404s" })}`;
  return ui.adminPage(site, "visitors", body);
}
