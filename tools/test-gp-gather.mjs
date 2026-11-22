// Checks the "gather it myself" sums of the gp/hour ranking (site/public/gp/gp-calc.js) on a
// small made-up data set with hand-worked answers, then on every row of gp-data.json.
// Needs no game files. Usage: node tools/test-gp-gather.mjs
import { readFileSync } from "node:fs";
import { rate, sourcing } from "../site/public/gp/gp-calc.js";

let failed = 0, checks = 0;
function fail(msg) { failed++; console.error(`FAIL ${msg}`); }
function close(what, got, want) {
  checks++;
  if (!(Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want)))) fail(`${what}: got ${got}, want ${want}`);
}
const HOUR = 3_600_000;
const skill = (id, lv, ms, out, input = [], more = {}) => ({ k: "skill", g: "S", t: "R", id, n: id, lv, ms, out, in: input, ...more });
const data = {
  items: { Ore: { s: 2 }, Gem: { s: 100 }, Bar: { s: 10 }, Sword: { s: 50 }, Flux: { s: 3 }, Raw: { s: 1 }, Food: { s: 9 }, A: { s: 1 }, B: { s: 1 }, Fang: { s: 5 }, Charm: { s: 40 }, Seed: { s: 4 }, Crop: { s: 20 }, Pie: { s: 9 } },
  currencies: {},
  rows: [
    skill("MineOre", 1, 4000, [["Ore", 1], ["Gem", 0.01]]),
    skill("SlowOre", 1, 9000, [["Ore", 1]]),
    skill("DeepOre", 40, 1000, [["Ore", 1]]),
    skill("SmeltBar", 1, 2000, [["Bar", 1]], [["Ore", 2], ["Flux", 1]]),
    skill("MakeSword", 1, 3000, [["Sword", 1]], [["Bar", 3], ["$GoldPieces", 5]]),
    skill("Fish", 1, 5000, [["Raw", 1]]),
    skill("Cook", 1, 1000, [["Food", 1]], [["Raw", 1]], { cook: 31 }),
    skill("AfromB", 1, 1000, [["A", 1]], [["B", 1]]),
    skill("BfromA", 1, 1000, [["B", 1]], [["A", 1]]),
    { k: "enemy", g: "Combat", t: "Enemy", id: "Wolf", n: "Wolf", lv: null, out: [["Fang", 0.5], ["$GoldPieces", 10]], in: [] },
    skill("MakeCharm", 1, 6000, [["Charm", 1]], [["Fang", 2]]),
    { k: "farm", g: "Farming", t: "F", id: "Grow", n: "Grow", lv: 1, ms: 600000, out: [["Crop", 3], ["Seed", 1]], in: [["Seed", 1]] },
    skill("Bake", 1, 1000, [["Pie", 1]], [["Crop", 1]]),
  ],
};
const row = (id) => data.rows.find((r) => r.id === id);
// Level 10 keeps DeepOre out; with no level every row can be a source.
const g = { inputs: "gather", level: 10 };

// One step: 2 ore (4s each, the faster of the two rocks) + the smelt; flux has no source, so
// it's bought; the gems that turn up while mining are sold.
{
  const r = rate(row("SmeltBar"), data, g), perHour = HOUR / (2000 + 2 * 4000);
  close("bar per hour", r.perHour, perHour);
  close("bar own share", r.own, 0.2);
  close("bar extra", r.extra, perHour * 2 * 0.01 * 100);
  close("bar cost", r.cost, perHour * 3);
  close("bar gp", r.gp, perHour * (10 + 2 - 3));
  const get = r.lines.find((l) => l.dir === "get");
  checks++;
  if (get?.key !== "Ore" || get.src.id !== "MineOre") fail(`ore should come from MineOre, got ${get?.src.id}`);
  close("ore time", get.ms, perHour * 8000);
}
// Two steps down, and a currency cost that's still taken off.
{
  const r = rate(row("MakeSword"), data, g), ms = 3000 + 3 * (2000 + 8000), perHour = HOUR / ms;
  close("sword per hour", r.perHour, perHour);
  close("sword gp", r.gp, perHour * (50 + 6 * 0.01 * 100 - 3 * 3 - 5));
  close("sword time adds up", r.own * HOUR + r.lines.reduce((a, l) => a + (l.dir === "get" ? l.ms : 0), 0), HOUR);
  close("sword ore", r.lines.find((l) => l.key === "Ore").qty, perHour * 6);
}
// The level opens a faster source.
close("bar at level 40", rate(row("SmeltBar"), data, { ...g, level: 40 }).perHour, HOUR / (2000 + 2 * 1000));
close("bar at any level", rate(row("SmeltBar"), data, { inputs: "gather" }).perHour, HOUR / (2000 + 2 * 1000));
// The other two settings are as before.
close("bar at sell price", rate(row("SmeltBar"), data, { inputs: "sell" }).gp, 1800 * (10 - 4 - 3));
close("bar ignoring inputs", rate(row("SmeltBar"), data, { inputs: "free" }).gp, 1800 * 10);
// Cooking: every attempt needs a raw fish, only the successes give food.
{
  const s = (69 + 10) / 100, r = rate(row("Cook"), data, g);
  close("cook per hour", r.perHour, HOUR / 6000);
  close("cook gp", r.gp, (HOUR / 6000) * s * 9);
}
// A gathered item that is itself cooked needs more attempts.
{
  const find = sourcing(data, { level: 1 });
  close("food from cooking", find("Food").ms, 6000 / 0.7);
}
// Two recipes that feed each other: B is made, but the A that needs is bought, not made again.
{
  const r = rate(row("AfromB"), data, g);
  close("loop per hour", r.perHour, HOUR / 2000);
  close("loop cost", r.cost, 1800);
  close("loop gp", r.gp, 0);
}
// Monsters are a source at the kills/hour given, and what else they drop is extra.
{
  const r = rate(row("MakeCharm"), data, { ...g, kills: 120 }), ms = 6000 + 4 * 30000, perHour = HOUR / ms;
  close("charm per hour", r.perHour, perHour);
  close("charm gp", r.gp, perHour * (40 + 4 * 10));
  close("charm with its own kill rate", rate(row("MakeCharm"), data, { ...g, kills: 120, rates: { "Enemy:Wolf": 240 } }).perHour, HOUR / (6000 + 4 * 15000));
  close("charm with no kills", rate(row("MakeCharm"), data, { ...g, kills: 0 }).gp, 600 * (40 - 10));
}
// Farming is never a source, and a plot's own seeds are taken off at sell price.
close("crop is bought", rate(row("Bake"), data, g).gp, 3600 * (9 - 20));
close("farm row", rate(row("Grow"), data, g).gp, 6 * (3 * 20 + 4 - 4));

// The real data: every row gives finite numbers, the hour adds up, and every gathered line
// names a row that does give that item.
const real = JSON.parse(readFileSync("site/public/gp/gp-data.json", "utf8"));
let gathered = 0;
for (const opts of [{ kills: 60, inputs: "gather" }, { kills: 60, inputs: "gather", level: 25, open: true }, { kills: 0, inputs: "gather" }]) {
  for (const r of real.rows) {
    if (r.k === "enemy" || r.k === "dungeon") { if (!opts.kills) continue; }
    const x = rate(r, real, opts);
    checks++;
    if (![x.perHour, x.gain, x.cost, x.extra, x.own, x.gp].every(Number.isFinite) || x.perHour <= 0 || x.own <= 0 || x.own > 1 + 1e-9) fail(`${r.t}:${r.id} bad rate ${JSON.stringify({ ...x, lines: undefined })}`);
    const gets = x.lines.filter((l) => l.dir === "get");
    if (!gets.length) continue;
    gathered++;
    close(`${r.t}:${r.id} hour`, x.own * HOUR + gets.reduce((a, l) => a + l.ms, 0), HOUR);
    for (const l of gets) {
      checks++;
      if (!l.src.out.some(([k]) => k === l.key)) fail(`${r.t}:${r.id}: ${l.src.id} doesn't give ${l.key}`);
      if (opts.level != null && l.src.lv > opts.level) fail(`${r.t}:${r.id}: ${l.src.id} is above level ${opts.level}`);
    }
  }
}
checks++;
if (!gathered) fail("no row gathered anything");

console.log(`${real.rows.length} rows (build ${real.version}), ${gathered} gathered, ${checks} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);
