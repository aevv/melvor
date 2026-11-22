// "Live" pages: what players are training right now, from the counts the cron collects
// (src/presence.js).
//   /live       ranking by skill and by action; public/db-live.js adds the skill filter (/live#Mining).
//               Links to the history graphs at /live/trends (trends.js)
//   /api/live   {at, total, counts: {"<entity>-<id>": n}} for public/db-live.js, which adds
//               "N players training this right now" to object pages
// Both are for the default version only and are cached for a minute, outside the page
// cache (router.js), because they change with every poll.
import { crumbs, esc, fmt, objLink, page, title, words } from "./html.js";
import { liveCounts } from "../presence.js";
import { table } from "./templates/common.js";

const CACHE = "public, max-age=60";

export async function liveJson(site) {
  const rows = await liveCounts(site.db, site.version);
  const body = {
    at: rows.reduce((m, r) => Math.max(m, r.checked_at), 0),
    total: rows.reduce((s, r) => s + r.count, 0),
    counts: Object.fromEntries(rows.map((r) => [r.label, r.count])),
  };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": CACHE } });
}

export async function livePage(site) {
  const rows = await liveCounts(site.db, site.version);
  const total = rows.reduce((s, r) => s + r.count, 0);
  const at = rows.reduce((m, r) => Math.max(m, r.checked_at), 0);
  // data-n lets db-live.js rescale the bars when the list is filtered.
  const bar = (n, max) => `<span class="bar" data-n="${n}" style="width:${max ? Math.max(1, Math.round((n / max) * 100)) : 0}%"></span>`;
  const skillLink = (r) =>
    r.entity_name ? objLink(site, "Entity", { id: r.entity, name: r.entity_name, icon: r.entity_icon }) : esc(words(r.entity));

  const skills = new Map();
  for (const r of rows) {
    const s = skills.get(r.entity) ?? { row: r, count: 0, top: r };
    s.count += r.count;
    skills.set(r.entity, s);
  }
  const bySkill = [...skills.values()].sort((a, b) => b.count - a.count);
  const action = (r) => (r.name ? objLink(site, r.type, { id: r.id, name: r.name, icon: r.icon }) : esc(words(r.id)));

  const body = `
    ${crumbs(site, [])}
    <h1>what players are training right now</h1>
    <p class="lede">live player counts for Melvor Idle 2</p>
    <p><a href="/live/trends">or view past trends (data is cool)</a></p>
    ${
      rows.length
        ? `<p class="live-total"><strong>${fmt(total)}</strong> players in ${fmt(rows.length)} actions <span class="muted">· updated <time datetime="${new Date(at * 1000).toISOString()}" data-ago>${new Date(at * 1000).toISOString().slice(11, 16)} UTC</time></span></p>
    <h2>by skill</h2>
    ${table(
      ["skill", "players", "", "most popular"],
      bySkill.map((s) => [skillLink(s.row), fmt(s.count), bar(s.count, bySkill[0].count), `${action(s.top)} <span class="muted">${fmt(s.top.count)}</span>`]),
      { numeric: [1], cls: "live", cards: false },
    )}
    <h2>by action</h2>
    <p class="live-filter" hidden><select id="live-skill" aria-label="filter actions by skill">
      <option value="">all skills</option>
      ${bySkill.map((s) => `<option value="${esc(s.row.entity)}">${esc(s.row.entity_name ?? words(s.row.entity))} · ${fmt(s.count)}</option>`).join("")}
    </select></p>
    ${table(
      ["#", "action", "skill", "players", ""],
      rows.map((r, i) => [`<span data-skill="${esc(r.entity)}">${i + 1}</span>`, action(r), skillLink(r), fmt(r.count), bar(r.count, rows[0].count)]),
      { numeric: [0, 3], cls: "live", cards: false },
    )}`
        : `<p class="note">no live counts right now</p>`
    }`;
  const r = page(site, {
    title: title("live"),
    description: `live Melvor Idle 2 player counts: how many players are training each skill and action right now`,
    path: "/live",
    current: "live",
    crumbs: [{ name: "Live player counts", href: "/live" }],
  }, body);
  r.headers.set("cache-control", CACHE);
  return r;
}
