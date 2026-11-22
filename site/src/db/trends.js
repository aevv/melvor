// Player count trends: graphs from the hourly history the cron collects (src/presence.js,
// table presence_hourly).
//   /live/trends        the page: a shell with the controls, which public/db-trends.js draws
//                       into. Linked from /live and in the sitemap, not in the nav
//   /api/live/history?range=6h|24h|7d|28d&skill=<entity id>
//                       the numbers, as JSON (shape above history()); without a skill it
//                       covers every skill, with one it covers that skill's actions
// Both are for the default version only. The numbers change once an hour, so the JSON is
// cached for five minutes (by browsers, and by the page cache in router.js, which keeps a
// response for as long as its cache-control says and keys this one by historyQuery()).
//
// What the numbers mean. A count is "players with this action running"; a player is in one
// action at a time, so a sum over actions is players in a skill action or in combat
// (Farming and Ranching have no counts; idle players aren't counted). An action's value
// for an hour is the average of its samples in that hour (2 to 4, at different minutes
// from other actions), so a sum over actions is good for trends but is not an exact number
// of players online at one moment. Only samples with someone there are stored, so an
// action that was busy for part of an hour reads a little high.
//
// Hourly rows are kept forever. Every query here reads at most the
// range asked for (28 days: about 340,000 rows at the launch population). If that gets
// slow, fill a rollup table from the cron rather than widening these queries.
import { crumbs, esc, page, title, words } from "./html.js";
import { liveCounts } from "../presence.js";

const CACHE = "public, max-age=300";
const RANGES = { "6h": 6, "24h": 24, "7d": 168, "28d": 672 }; // hours
const DEFAULT_RANGE = "7d";
// Hours always read, however short the range: the movers need 12, and telling complete
// hours from partial ones needs enough hours for a steady median.
const BASELINE_H = 48;
const ACTIONS_N = 12; // actions of one skill sent as their own series; the rest are summed
const TOP_N = 20;
const MOVER_H = 6; // movers compare the last 6 complete hours with the 6 before them
const MOVER_MIN_HOURS = 3; // complete hours each of those windows needs
const MOVER_MIN_PLAYERS = 20; // in either window, so one player can't top the list
const MOVER_N = 10;
// Level bands: an action's required level / BAND_WIDTH. Combat has no required level and is left out.
const BAND_WIDTH = 10;
const BANDS = ["1-9", "10-19", "20-29", "30-39", "40-49", "50-59", "60-69", "70-79", "80-89", "90-99"];

// An hour is complete when the poller ran for all of it. Nothing records that directly, but
// a busy action is sampled about every 15 minutes, so the stored samples per action in an
// hour sit near a steady figure (3.3 in the first days of data) and drop when the poller was
// backing off for part of the hour (1.8 to 1.9 in the two such hours so far). Hours below
// this share of the window's median are left out, and so is the hour still being filled.
const COMPLETE_SHARE = 0.75;

const round1 = (n) => Math.round(n * 10) / 10;
const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : 0;
};

// The query a request asks for, tidied: an unknown range is the default one. `key` is what
// router.js adds to the page cache key.
export function historyQuery(params) {
  const range = Object.hasOwn(RANGES, params.get("range") ?? "") ? params.get("range") : DEFAULT_RANGE;
  const skill = /^\w{1,40}$/.test(params.get("skill") ?? "") ? params.get("skill") : null;
  return { range, skill, key: `?range=${range}${skill ? `&skill=${skill}` : ""}` };
}

// {
//   range        the range answered ("7d"), and ranges: every range there is
//   skill        the skill answered ({id, name}), or null for all skills (also when the one
//                asked for has no counts); skills: every skill with counts [{id, name}]
//   from, to     first and last hour covered (unix hours, UTC); to is the last finished hour
//   ok           per hour from..to: true when the hour is complete (see COMPLETE_SHARE)
//   total        per hour: players in scope (all actions, or the skill's), null where the
//                hour isn't complete
//   series       all skills: one per skill. One skill: its ACTIONS_N biggest actions.
//                [{key, name, icon, href, players: [per hour, null where not complete]}], biggest first
//   rest         one skill only: {count, players} for its other actions summed, or null
//   levels       players by the level their action needs: [{name: "1-9", players: [...]}],
//                or null when nothing in scope has a level (Combat)
//   top          the busiest actions in scope right now: [{label, name, icon, href, skill,
//                now, series: [per hour from..to]}]
//   movers       null when there isn't enough history, else {hours, up, down}: actions whose
//                share of the players in scope changed most between the two windows; each
//                {label, name, icon, href, skill, before, after, shareBefore, shareAfter}
//                (before/after are average players)
// }
// Averages are rounded to one decimal. An hour with no row for an action means nobody was
// there, but only from the action's first poll on (presence_now.first_at): earlier hours
// are null in a top action's series, and an action first polled inside the movers' windows
// is left out of them. The sums don't make that distinction: there an action counts as
// zero until it is polled.
export async function history(site, query = {}, now = Date.now()) {
  const { db, version } = site;
  const range = Object.hasOwn(RANGES, query.range ?? "") ? query.range : DEFAULT_RANGE;
  const cur = Math.floor(now / 3_600_000);
  const to = cur - 1;
  const [hours, entities, present] = await Promise.all([
    db
      .prepare(
        `SELECT hour, COUNT(*) AS actions, SUM(samples) AS samples, SUM(1.0 * total / samples) AS players
         FROM presence_hourly WHERE hour >= ?1 AND hour <= ?2 GROUP BY hour`,
      )
      .bind(to - Math.max(RANGES[range], BASELINE_H) + 1, to)
      .all(),
    db.prepare("SELECT id, name, icon FROM objects WHERE version = ?1 AND type = 'Entity'").bind(version).all(),
    db.prepare("SELECT DISTINCT entity FROM presence_now").all(),
  ]);
  const entity = new Map(entities.results.map((e) => [e.id, e]));
  const skillName = (id) => entity.get(id)?.name ?? words(id);
  const skills = present.results.map((r) => ({ id: r.entity, name: skillName(r.entity) })).sort((a, b) => a.name.localeCompare(b.name));
  const skill = skills.find((sk) => sk.id === query.skill) ?? null;
  const answer = { range, ranges: Object.keys(RANGES), skill, skills };
  if (!hours.results.length) return { ...answer, from: cur, to, ok: [], total: [], series: [], rest: null, levels: null, top: [], movers: null };

  // Which hours are complete, over everything read; then the part the range asks for.
  const first = hours.results.reduce((m, r) => Math.min(m, r.hour), to);
  const byHour = new Map(hours.results.map((r) => [r.hour, r]));
  const typical = median(hours.results.map((r) => r.samples / r.actions));
  const isOk = (h) => byHour.has(h) && byHour.get(h).samples / byHour.get(h).actions >= COMPLETE_SHARE * typical;
  const from = Math.max(first, to - RANGES[range] + 1);
  const n = to - from + 1;
  const ok = Array.from({ length: n }, (_, i) => isOk(from + i));
  const blank = () => ok.map((good) => (good ? 0 : null));
  // Fills a per-hour list from rows of {hour, players}, leaving incomplete hours null.
  const put = (list, r) => {
    if (ok[r.hour - from]) list[r.hour - from] = round1(list[r.hour - from] + r.players);
  };
  const scope = skill ? "AND n.entity = ?" : "";
  const scopeArgs = skill ? [skill.id] : [];

  let series;
  let rest = null;
  if (!skill) {
    const { results } = await db
      .prepare(
        `SELECT h.hour, n.entity, SUM(1.0 * h.total / h.samples) AS players
         FROM presence_hourly h JOIN presence_now n ON n.label = h.label
         WHERE h.hour >= ? AND h.hour <= ? GROUP BY h.hour, n.entity`,
      )
      .bind(from, to)
      .all();
    const map = new Map();
    for (const r of results) {
      if (!map.has(r.entity)) {
        const e = entity.get(r.entity);
        map.set(r.entity, { key: r.entity, name: skillName(r.entity), icon: e?.icon ?? null, href: e ? site.objHref("Entity", r.entity) : null, players: blank() });
      }
      put(map.get(r.entity).players, r);
    }
    series = [...map.values()];
  } else {
    // The skill's actions by players over the range; the biggest get a series each.
    const ranked = await db
      .prepare(
        `SELECT h.label FROM presence_hourly h JOIN presence_now n ON n.label = h.label
         WHERE h.hour >= ? AND h.hour <= ? AND n.entity = ?
         GROUP BY h.label ORDER BY SUM(1.0 * h.total / h.samples) DESC, h.label`,
      )
      .bind(from, to, skill.id)
      .all();
    const own = ranked.results.slice(0, ACTIONS_N).map((r) => r.label);
    const others = ranked.results.length - own.length;
    const marks = own.map(() => "?").join(", ") || "''";
    const [rows, meta] = await Promise.all([
      db
        .prepare(
          `SELECT h.hour, CASE WHEN h.label IN (${marks}) THEN h.label ELSE '' END AS label, SUM(1.0 * h.total / h.samples) AS players
           FROM presence_hourly h JOIN presence_now n ON n.label = h.label
           WHERE h.hour >= ? AND h.hour <= ? AND n.entity = ?
           GROUP BY h.hour, 2`,
        )
        .bind(...own, from, to, skill.id)
        .all(),
      actionMeta(site, own),
    ]);
    const map = new Map(own.map((label) => [label, { ...actionInfo(site, meta.get(label) ?? { label, id: label }), players: blank() }]));
    if (others) rest = { count: others, players: blank() };
    for (const r of rows.results) put(r.label ? map.get(r.label).players : rest.players, r);
    series = [...map.values()].map(({ label, skill: _, ...a }) => ({ key: label, ...a }));
  }
  const sum = (list) => list.reduce((a, b) => a + (b ?? 0), 0);
  series.sort((a, b) => sum(b.players) - sum(a.players) || a.key.localeCompare(b.key));
  const total = skill
    ? ok.map((good, i) => (good ? round1(series.reduce((a, se) => a + se.players[i], rest ? rest.players[i] : 0)) : null))
    : ok.map((good, i) => (good ? round1(byHour.get(from + i).players) : null));

  // Players by the level their action needs.
  const banded = await db
    .prepare(
      `SELECT h.hour, MIN(a.level / ${BAND_WIDTH}, ${BANDS.length - 1}) AS band, SUM(1.0 * h.total / h.samples) AS players
       FROM presence_hourly h JOIN presence_now n ON n.label = h.label
       JOIN actions a ON a.version = ? AND a.entity = n.entity AND a.type = n.type AND a.id = n.id
       WHERE h.hour >= ? AND h.hour <= ? AND a.level IS NOT NULL ${scope}
       GROUP BY h.hour, 2`,
    )
    .bind(version, from, to, ...scopeArgs)
    .all();
  const levels = banded.results.length ? BANDS.map((name) => ({ name, players: blank() })) : null;
  for (const r of banded.results) put(levels[r.band].players, r);

  // Top actions right now, each with its hours in the range.
  const live = (await liveCounts(db, version, now)).filter((r) => !skill || r.entity === skill.id).slice(0, TOP_N);
  const lines = new Map(
    live.map((r) => {
      const polled = Math.floor((r.first_at ?? 0) / 3600);
      return [r.label, ok.map((good, i) => (good && from + i >= polled ? 0 : null))];
    }),
  );
  if (live.length) {
    const { results } = await db
      .prepare(
        `SELECT label, hour, 1.0 * total / samples AS players FROM presence_hourly
         WHERE hour >= ? AND hour <= ? AND label IN (${live.map(() => "?").join(", ")})`,
      )
      .bind(from, to, ...live.map((r) => r.label))
      .all();
    for (const r of results) if (lines.get(r.label)[r.hour - from] !== null) lines.get(r.label)[r.hour - from] = round1(r.players);
  }
  const top = live.map((r) => ({ ...actionInfo(site, r), now: r.count, series: lines.get(r.label) }));

  return { ...answer, from, to, ok, total, series, rest, levels, top, movers: await movers(site, { to, isOk, scope, scopeArgs }) };
}

// What the page needs to show an action, from a row with the columns of ACTION_META.
const actionInfo = (site, r) => ({
  label: r.label,
  name: r.name ?? words(r.id),
  icon: r.icon ?? null,
  href: r.name ? site.objHref(r.type, r.id) : null,
  skill: r.entity_name ?? words(r.entity ?? ""),
});

async function actionMeta(site, labels) {
  if (!labels.length) return new Map();
  const { results } = await site.db
    .prepare(
      `SELECT p.label, p.entity, p.type, p.id, o.name, o.icon, e.name AS entity_name
       FROM presence_now p
       LEFT JOIN objects o ON o.version = ? AND o.type = p.type AND o.id = p.id
       LEFT JOIN objects e ON e.version = ? AND e.type = 'Entity' AND e.id = p.entity
       WHERE p.label IN (${labels.map(() => "?").join(", ")})`,
    )
    .bind(site.version, site.version, ...labels)
    .all();
  return new Map(results.map((r) => [r.label, r]));
}

// Share of the players in scope per action, over the last MOVER_H hours and the MOVER_H
// before them. Shares rather than player counts: the whole population rises and falls
// through the day, and that would otherwise put the biggest actions at the top of both
// lists every time.
async function movers(site, { to, isOk, scope, scopeArgs }) {
  const complete = (a, b) => {
    const list = [];
    for (let h = a; h <= b; h++) if (isOk(h)) list.push(h);
    return list;
  };
  const after = complete(to - MOVER_H + 1, to);
  const before = complete(to - 2 * MOVER_H + 1, to - MOVER_H);
  if (after.length < MOVER_MIN_HOURS || before.length < MOVER_MIN_HOURS) return null;
  const mid = to - MOVER_H + 1;
  // The hours are integers worked out above, so they can go into the SQL as they are.
  const { results } = await site.db
    .prepare(
      `SELECT h.label, n.first_at,
              SUM(CASE WHEN h.hour >= ${mid} THEN 1.0 * h.total / h.samples ELSE 0 END) AS after,
              SUM(CASE WHEN h.hour < ${mid} THEN 1.0 * h.total / h.samples ELSE 0 END) AS before
       FROM presence_hourly h JOIN presence_now n ON n.label = h.label
       WHERE h.hour IN (${[...before, ...after].join(", ")}) ${scope}
       GROUP BY h.label`,
    )
    .bind(...scopeArgs)
    .all();
  const allAfter = results.reduce((s, r) => s + r.after, 0) / after.length;
  const allBefore = results.reduce((s, r) => s + r.before, 0) / before.length;
  const moved = results
    // Only actions already being polled in the first of those hours: for a later one,
    // "nobody there before" isn't known.
    .filter((r) => r.first_at !== null && r.first_at < (before[0] + 1) * 3600)
    .map((r) => {
      const a = r.after / after.length;
      const b = r.before / before.length;
      return { label: r.label, before: b, after: a, shareBefore: b / allBefore, shareAfter: a / allAfter };
    })
    .filter((m) => Math.max(m.before, m.after) >= MOVER_MIN_PLAYERS)
    .sort((x, y) => y.shareAfter - y.shareBefore - (x.shareAfter - x.shareBefore) || x.label.localeCompare(y.label));
  const up = moved.filter((m) => m.shareAfter > m.shareBefore).slice(0, MOVER_N);
  const down = moved.filter((m) => m.shareAfter < m.shareBefore).slice(-MOVER_N).reverse();
  const meta = await actionMeta(site, [...up, ...down].map((m) => m.label));
  const out = (m) => ({
    ...actionInfo(site, meta.get(m.label) ?? { label: m.label, id: m.label }),
    before: round1(m.before),
    after: round1(m.after),
    shareBefore: Math.round(m.shareBefore * 1e4) / 1e4,
    shareAfter: Math.round(m.shareAfter * 1e4) / 1e4,
  });
  return { hours: MOVER_H, up: up.map(out), down: down.map(out) };
}

export async function historyJson(site, query, now) {
  return new Response(JSON.stringify(await history(site, query, now)), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": CACHE },
  });
}

export function trendsPage(site) {
  const buttons = (name, label, values) =>
    `<span class="seg" role="group" aria-label="${esc(label)}">${values.map((v) => `<button type="button" data-${name}="${esc(v)}" aria-pressed="false">${esc(v)}</button>`).join("")}</span>`;
  const body = `
    ${crumbs(site, [{ name: "live", href: "/live" }])}
    <h1>player count trends</h1>
    <p class="lede">what Melvor Idle 2 players are training</p>
    <div id="trends" data-api="/api/live/history" data-range="${DEFAULT_RANGE}">
      <p class="filters" hidden>
        ${buttons("range", "time range", Object.keys(RANGES))}
        <select id="trends-skill" aria-label="skill"><option value="">all skills</option></select>
        ${buttons("view", "show players or share", ["players", "share"])}
      </p>
      <p class="note" data-status>loading…</p>
      <section hidden>
        <h2 data-main-title>players by skill</h2>
        <p class="muted small">avg players per hour, your time zone. farming, ranching and idle players aren't counted</p>
        <div class="chart" id="trends-main"></div>
        <p class="muted small" data-gaps hidden>no counts for the gaps</p>
        <details class="trends-table"><summary>as a table</summary><div id="trends-main-table"></div></details>
      </section>
      <section hidden data-levels>
        <h2>players by level</h2>
        <p class="muted small">no combat</p>
        <div class="chart" id="trends-levels"></div>
        <details class="trends-table"><summary>as a table</summary><div id="trends-levels-table"></div></details>
      </section>
      <section hidden>
        <h2>top actions right now</h2>
        <p class="muted small">trend only</p>
        <div id="trends-top"></div>
      </section>
      <section hidden>
        <h2>movers</h2>
        <p class="muted small" data-movers-note></p>
        <div id="trends-movers"></div>
      </section>
    </div>
    <script src="/db-trends.js" defer></script>`;
  const r = page(site, {
    title: title("trends"),
    description: `Melvor Idle 2 player count trends: what players are training over time`,
    path: "/live/trends",
    current: "live",
    crumbs: [{ name: "Live player counts", href: "/live" }, { name: "Player count trends", href: "/live/trends" }],
  }, body);
  // The shell and db-trends.js have to match (the script looks for the shell's controls), and
  // browsers revalidate the script on every load. So they must do the same for the shell: a
  // copy kept for five minutes across a deploy left the new script with the old shell.
  r.headers.set("cache-control", "public, max-age=0, must-revalidate");
  return r;
}
