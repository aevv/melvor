// Checks for the player count history behind /live/trends (site/src/db/trends.js), on
// made-up counts with hand-worked answers.
// Usage: node tools/test-live-history.mjs
// Runs against a copy of the local D1 database (site/.wrangler/state, filled by
// `tools/db-pipeline.sh local` with migrations applied), wrapped to look like a D1 binding.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { history, historyJson, historyQuery } from "../site/src/db/trends.js";

const dir = "site/.wrangler/state/v3/d1/miniflare-D1DatabaseObject";
const tmp = mkdtempSync(join(tmpdir(), "live-history-test-"));
let sqlite = null;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      copyFileSync(join(dir, f + ext), join(tmp, f + ext));
    } catch {}
  }
  const db = new DatabaseSync(join(tmp, f));
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);
  if (has("actions") && has("presence_hourly")) sqlite = db;
  else db.close();
}
if (!sqlite) {
  console.error("No local D1 database with the actions and presence tables. Run tools/db-pipeline.sh local and `wrangler d1 migrations apply melvor-db --local` first.");
  process.exit(1);
}
const clear = () => ["presence_now", "presence_hourly"].forEach((t) => sqlite.exec(`DELETE FROM ${t}`));
clear();

const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
});
const version = sqlite.prepare("SELECT version FROM versions ORDER BY imported_at DESC").get().version;
const site = { db: { prepare: (sql) => stmt(sql) }, version, objHref: (type, id) => `/${type}/${id}` };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};

const H = 500000; // first hour of the made-up history
const at = (hour, min = 30) => (hour * 60 + min) * 60_000;

const none = await history(site, {}, at(H + 20));
check("no history gives an empty answer", none.ok.length === 0 && none.series.length === 0 && none.top.length === 0 && none.movers === null && none.levels === null && none.range === "7d" && none.skill === null);

// Five actions: four in Mining, one in Woodcutting.
const pick = (entity, n) => sqlite.prepare("SELECT entity, type, id, level FROM actions WHERE version = ? AND entity = ? ORDER BY id LIMIT ?").all(version, entity, n);
const [m1, m2, m3, m4] = pick("Mining", 4);
const [w1] = pick("Woodcutting", 1);
const label = (a) => `${a.entity}-${a.id}`;
const now = (a, count, checked, first = at(H, 0) / 1000) =>
  sqlite.prepare("INSERT INTO presence_now (label, entity, type, id, count, checked_at, first_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(label(a), a.entity, a.type, a.id, count, checked, first);
const hourly = (hour, a, total, samples) => sqlite.prepare("INSERT INTO presence_hourly VALUES (?, ?, ?, ?, ?)").run(hour, label(a), total, samples, total);
const checked = at(H + 20) / 1000;
now(m1, 210, checked);
now(m2, 50, checked);
now(m3, 5, checked);
now(w1, 30, checked);
now(m4, 40, checked, at(H + 16, 10) / 1000);
// Hours H to H+19 are finished; H+20 is the hour being filled.
//   m1: 100 players, then 200 from H+14       m2: 50       m3: 5       w1: 30, nobody at H+3
//   m4: first polled at H+16, 40 players from then on
//   H+5: the poller ran for part of the hour (one sample of one action)
//   H+8: it didn't run at all
for (let h = H; h <= H + 20; h++) {
  if (h === H + 8) continue;
  if (h === H + 5) {
    hourly(h, m1, 90, 1);
    continue;
  }
  hourly(h, m1, h >= H + 14 ? 800 : 400, 4);
  hourly(h, m2, 200, 4);
  hourly(h, m3, 20, 4);
  if (h !== H + 3) hourly(h, w1, 90, 3);
  if (h >= H + 16) hourly(h, m4, 160, 4);
}

const r = await history(site, {}, at(H + 20));
check("covers the finished hours only", r.from === H && r.to === H + 19 && r.ok.length === 20 && r.total.length === 20, `${r.from}..${r.to}`);
check("a partly polled hour and a missed hour are not complete", r.ok.every((good, i) => good === (i !== 5 && i !== 8)), r.ok.map((g) => (g ? 1 : 0)).join(""));
check("totals are sums of hourly averages", r.total[0] === 185 && r.total[3] === 155 && r.total[19] === 325, `${r.total[0]} ${r.total[3]} ${r.total[19]}`);
check("incomplete hours have no total", r.total[5] === null && r.total[8] === null);
const [mining, wood] = r.series;
check("skills are ordered by players", r.series.length === 2 && mining.key === "Mining" && wood.key === "Woodcutting" && r.rest === null);
check("skill series", mining.players[0] === 155 && mining.players[19] === 295 && wood.players[0] === 30, `${mining.players[0]} ${mining.players[19]} ${wood.players[0]}`);
check("an hour with nobody there is zero, an incomplete one is unknown", wood.players[3] === 0 && wood.players[5] === null && mining.players[5] === null && mining.players[8] === null);
check("skills have names and links", mining.name && mining.href === "/Entity/Mining", `${mining.name} ${mining.href}`);

check("top actions are the busiest right now", r.top.map((t) => t.label).join() === [m1, m2, m4, w1, m3].map(label).join() && r.top[0].now === 210);
const t0 = r.top[0];
check("top actions have names, links and skills", t0.name && t0.href === `/${m1.type}/${m1.id}` && t0.skill === mining.name, `${t0.name} · ${t0.skill}`);
check("each has its series up to the last finished hour", t0.series.length === 20 && t0.series[0] === 100 && t0.series[19] === 200 && t0.series[5] === null, t0.series.join(" "));
check("a series has zeros where nobody was there", r.top[3].series[3] === 0);
const late = r.top[2].series;
check("a series is unknown before the action was first polled", late.slice(0, 16).every((v) => v === null) && late.slice(16).every((v) => v === 40), late.join(" "));

// Movers: H+14..H+19 (6 complete hours) against H+8..H+13 (5 complete: H+8 is missing).
//   everyone: 185 -> (6 x 285 + 4 x 40) / 6 = 311.67.   m1 100 -> 200: 54.05% -> 64.17%.
//   m2 50 -> 50: 27.03% -> 16.04%.   w1 30 -> 30: 16.22% -> 9.63%.   m3 has 5 players: under
//   the minimum.   m4 wasn't being polled yet at H+8, so its 0 -> 26.7 isn't a rise.
const mv = r.movers;
check("movers: rising", mv.up.length === 1 && mv.up[0].label === label(m1) && mv.up[0].before === 100 && mv.up[0].after === 200, JSON.stringify(mv.up.map((m) => m.label)));
check("movers: shares of all players", mv.up[0].shareBefore === 0.5405 && mv.up[0].shareAfter === 0.6417, `${mv.up[0].shareBefore} ${mv.up[0].shareAfter}`);
check("movers: falling, biggest fall first", mv.down.map((m) => m.label).join() === [m2, w1].map(label).join() && mv.down[0].shareAfter === 0.1604 && mv.down[1].shareBefore === 0.1622, JSON.stringify(mv.down.map((m) => [m.label, m.shareBefore, m.shareAfter])));
check("movers: small actions are left out", ![...mv.up, ...mv.down].some((m) => m.label === label(m3)));
check("movers: actions first polled inside the windows are left out", ![...mv.up, ...mv.down].some((m) => m.label === label(m4)));
check("movers have names", [...mv.up, ...mv.down].every((m) => m.name && m.href && m.skill));

const early = await history(site, {}, at(H + 4));
check("no movers without enough history", early.movers === null && early.to === H + 3 && early.total.length === 4);

// Fourteen days at most.
hourly(H - 400, m1, 400, 4);
check("history older than the window is left out", (await history(site, {}, at(H + 20))).from === H);

// Level bands: each action's players go to its required level / 10.
const band = (a) => Math.min(Math.floor(a.level / 10), 9);
const bandSum = (list) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((b) => list.filter(([a]) => band(a) === b).reduce((sum, [, n]) => sum + n, 0));
const levelsAt = (res, i) => res.levels.map((l) => l.players[i]);
check("level bands", r.levels.map((l) => l.name).join() === "1-9,10-19,20-29,30-39,40-49,50-59,60-69,70-79,80-89,90-99" && levelsAt(r, 0).join() === bandSum([[m1, 100], [m2, 50], [m3, 5], [w1, 30]]).join() && levelsAt(r, 5).every((v) => v === null), `${levelsAt(r, 0).join(" ")} (levels ${[m1, m2, m3, w1].map((a) => a.level).join(" ")})`);

// Ranges: the last 6 hours are H+14..H+19. Completeness and the movers still use older hours.
const six = await history(site, { range: "6h" }, at(H + 20));
check("a range covers its last hours", six.range === "6h" && six.from === H + 14 && six.ok.length === 6 && six.ok.every(Boolean) && six.total.join() === "285,285,325,325,325,325", six.total.join(" "));
check("a range's top series cover the same hours", six.top[2].series.join() === ",,40,40,40,40" && six.top[0].series.length === 6, six.top[2].series.join(" "));
check("movers don't depend on the range", JSON.stringify(six.movers) === JSON.stringify(r.movers));
check("an unknown range is the default", (await history(site, { range: "1y" }, at(H + 20))).range === "7d" && r.ranges.join() === "6h,24h,7d,28d");

// One skill: its actions are the series, and shares are of that skill's players.
//   Mining: 155 -> (6 x 255 + 4 x 40) / 6 = 281.67.   m1 64.52% -> 71.01%.   m2 32.26% -> 17.75%.
const mine = await history(site, { skill: "Mining" }, at(H + 20));
check("a skill's series are its actions, biggest first", mine.skill.id === "Mining" && mine.series.map((se) => se.key).join() === [m1, m2, m4, m3].map(label).join() && mine.rest === null, mine.series.map((se) => se.name).join(", "));
check("a skill's actions have names and links", mine.series[0].name && mine.series[0].href === `/${m1.type}/${m1.id}` && mine.series[0].players[19] === 200);
check("a skill's total is its own players", mine.total[0] === 155 && mine.total[19] === 295 && mine.total[5] === null, `${mine.total[0]} ${mine.total[19]}`);
check("a skill's top actions and levels are its own", mine.top.map((t) => t.label).join() === [m1, m2, m4, m3].map(label).join() && levelsAt(mine, 0).join() === bandSum([[m1, 100], [m2, 50], [m3, 5]]).join());
check("a skill's movers are shares of the skill", mine.movers.up.length === 1 && mine.movers.up[0].shareBefore === 0.6452 && mine.movers.up[0].shareAfter === 0.7101 && mine.movers.down.length === 1 && mine.movers.down[0].shareAfter === 0.1775, JSON.stringify([mine.movers.up[0], mine.movers.down[0]].map((m) => [m.shareBefore, m.shareAfter])));
check("the skill list has every skill with counts", r.skills.map((sk) => sk.id).join() === "Mining,Woodcutting" && r.skills[0].name);
const unknown = await history(site, { skill: "Nothing" }, at(H + 20));
check("an unknown skill answers for all skills", unknown.skill === null && unknown.series.length === 2);
check("the query is tidied for the cache key", historyQuery(new URLSearchParams("range=24h&skill=Mining&x=1")).key === "?range=24h&skill=Mining" && historyQuery(new URLSearchParams("range=9h&skill=a%20b")).key === "?range=7d");

// More actions than get a series each: 13 more in Mining, one player each in the last hour.
for (const a of pick("Mining", 17).slice(4)) {
  now(a, 1, checked);
  hourly(H + 19, a, 4, 4);
}
const many = await history(site, { skill: "Mining" }, at(H + 20));
check("a skill's smaller actions are summed", many.series.length === 12 && many.rest.count === 5 && many.rest.players[19] === 5 && many.rest.players[0] === 0 && many.total[19] === 308, `${many.series.length} series, ${many.rest?.count} others, ${many.total[19]}`);

const res = await historyJson(site, { range: "7d", skill: null }, at(H + 20));
check("the endpoint answers with JSON, cached for five minutes", res.headers.get("content-type").startsWith("application/json") && res.headers.get("cache-control") === "public, max-age=300" && (await res.json()).to === H + 19);

sqlite.close();
rmSync(tmp, { recursive: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
