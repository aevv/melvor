// Checks the gp/hour ranking (site/public/gp/): hand-worked values straight from the game data
// against what gp-data.json + gp-calc.js give, then that every row has a sane rate.
// Usage: node tools/test-gp.mjs [path/to/MelvorBase.json]   (after tools/build-db.mjs)
import { readFileSync } from "node:fs";
import { rate, successChance, cyclesPerHour } from "../site/public/gp/gp-calc.js";
import { miningHits } from "./lib/derive.mjs";

const pkg = JSON.parse(readFileSync(process.argv[2] ?? "extracted/data/Data/Packages/MelvorBase.json", "utf8"));
const data = JSON.parse(readFileSync("site/public/gp/gp-data.json", "utf8"));
const O = pkg.Objects;
const short = (id) => id.replace(/^[^:]+:/, "");
const sell = (id) => O.Item.find((i) => i.Id === short(id)).SellsFor?.Quantity ?? 0;
const obj = (type, id) => O[type].find((o) => o.Id === id);
const row = (type, id) => data.rows.find((r) => r.t === type && r.id === id) ?? fail(`no row for ${type}:${id}`);

let failed = 0, checks = 0;
function fail(msg) { failed++; console.error(`FAIL ${msg}`); }
function close(what, got, want) {
  checks++;
  if (!(Math.abs(got - want) <= 1e-6 * Math.max(1, Math.abs(want)))) fail(`${what}: got ${got}, want ${want}`);
}
const HOUR = 3_600_000;
const base = { inputs: "sell" };

// Mining: ore when the rock breaks, the random product on every hit.
{
  const o = obj("MiningRecipe", "CopperOre"), hits = miningHits(o.BaseProductChance).mean;
  const perCycle = sell(o.Product.Item) * o.Product.Quantity + o.RandomProductsPerHit.reduce((a, p) => a + p.Chance * p.Quantity * sell(p.Item), 0) * hits;
  close("mining copper ore", rate(row("MiningRecipe", "CopperOre"), data, base).gp, (perCycle * HOUR) / (o.BaseInterval * hits));
}
// Woodcutting: a log every BaseMaxHealth hits, per-hit and per-log extras.
{
  const o = obj("WoodcuttingRecipe", "OakTree"), hits = Math.ceil(o.BaseMaxHealth);
  const perCycle = sell(o.Product.Item) * o.Product.Quantity
    + o.RandomProductsPerHit.reduce((a, p) => a + p.Chance * p.Quantity * sell(p.Item), 0) * hits
    + o.RandomProductsPerCut.reduce((a, p) => a + p.Chance * p.Quantity * sell(p.Item), 0);
  close("woodcutting oak", rate(row("WoodcuttingRecipe", "OakTree"), data, base).gp, (perCycle * HOUR) / (o.BaseInterval * hits));
}
// An artisan recipe with ingredients: products minus ingredients, per Steps * BaseInterval.
{
  const o = O.ArtisanRecipe.find((r) => r.Ingredients?.Items?.length && data.rows.some((x) => x.t === "ArtisanRecipe" && x.id === r.Id));
  const gain = o.Products.reduce((a, p) => a + p.Quantity * sell(p.Item), 0);
  const cost = o.Ingredients.Items.reduce((a, p) => a + p.Quantity * sell(p.Item), 0)
    + (o.Ingredients.Currencies ?? []).reduce((a, c) => a + (short(c.Currency) === "GoldPieces" ? c.Quantity : 0), 0);
  const perHour = HOUR / (Math.max(1, o.Steps ?? 1) * o.BaseInterval);
  const r = row("ArtisanRecipe", o.Id);
  close(`artisan ${o.Id} net`, rate(r, data, base).gp, (gain - cost) * perHour);
  close(`artisan ${o.Id} gross`, rate(r, data, { inputs: "free" }).gp, gain * perHour);
}
// Cooking: every attempt uses the ingredients, only successes give the food.
{
  const o = O.CookingRecipe.find((r) => data.rows.some((x) => x.t === "CookingRecipe" && x.id === r.Id) && r.Difficulty > 0);
  const r = row("CookingRecipe", o.Id);
  for (const level of [null, 60]) {
    const lv = Math.max(level ?? 0, r.lv ?? 1), s = Math.min(1, (69 + lv) / (69 + o.Difficulty));
    const gain = o.Products.reduce((a, p) => a + p.Quantity * sell(p.Item), 0) * s;
    const cost = o.Ingredients.Items.reduce((a, p) => a + p.Quantity * sell(p.Item), 0);
    close(`cooking ${o.Id} at ${level ?? "own level"}`, rate(r, data, { ...base, level }).gp, ((gain - cost) * HOUR) / o.BaseInterval);
  }
}
// Thieving: loot on every successful stage, time lost to failures and stuns.
{
  const o = obj("ThievingRecipe", "LockedThugChest"), r = row("ThievingRecipe", "LockedThugChest");
  const table = (t, chance) => {
    const total = t.reduce((a, d) => a + d.Weight, 0);
    return t.reduce((a, d) => a + (chance * d.Weight / total) * ((d.MinQuantity + d.MaxQuantity) / 2) * sell(d.Item), 0);
  };
  const perStage = o.BaseCurrencyLootChance * (o.CurrencyReward.MinQuantity + o.CurrencyReward.MaxQuantity) / 2
    + table(o.CommonDropTable, o.BaseCommonLootChance) + table(o.RareDropTable, o.BaseRareLootChance);
  for (const level of [null, 60]) {
    const lv = Math.max(level ?? 0, r.lv), s = Math.min(1, (100 + lv) / (100 + o.Perception));
    const ms = o.Stages * (o.BaseInterval / s + (1 / s - 1) * 2000);
    close(`thieving chest at ${level ?? "own level"}`, rate(r, data, { ...base, level }).gp, (perStage * o.Stages * HOUR) / ms);
    close("thieving success", successChance(r, level), s);
  }
}
// Monsters: average loot per kill x kills/hour, with a per-monster override.
{
  const o = obj("Enemy", "Golbin"), r = row("Enemy", "Golbin");
  let perKill = o.Drops.FixedItems.reduce((a, d) => a + ((d.MinQuantity + d.MaxQuantity) / 2) * sell(d.Item), 0)
    + o.Drops.FixedCurrencies.reduce((a, d) => a + (short(d.Currency) === "GoldPieces" ? (d.MinQuantity + d.MaxQuantity) / 2 : 0), 0);
  for (const t of o.Drops.ItemTables) {
    const total = t.Table.reduce((a, d) => a + d.Weight, 0);
    perKill += t.Table.reduce((a, d) => a + (t.Chance * d.Weight / total) * ((d.MinQuantity + d.MaxQuantity) / 2) * sell(d.Item), 0);
  }
  close("golbin at 100 kills", rate(r, data, { kills: 100 }).gp, perKill * 100);
  close("golbin own rate", rate(r, data, { kills: 100, rates: { "Enemy:Golbin": 250 } }).gp, perKill * 250);
}
// Dungeons: clears default to kills / enemies per clear; opening the chest can only add.
{
  const r = data.rows.find((x) => x.k === "dungeon");
  close("dungeon clears", cyclesPerHour(r, { kills: 120 }), 120 / r.kills);
  checks++;
  if (rate(r, data, { kills: 120, open: true }).gp < rate(r, data, { kills: 120 }).gp) fail("opening made a dungeon worth less");
}
// Farming: per plot, seeds taken off.
{
  const o = obj("FarmingRecipe", "Wheat");
  const net = o.Product.Quantity * sell(o.Product.Item) - o.Ingredients.Items.reduce((a, p) => a + p.Quantity * sell(p.Item), 0);
  close("farming wheat", rate(row("FarmingRecipe", "Wheat"), data, base).gp, (net * HOUR) / o.BaseInterval);
}

// Every row: finite numbers, known items, and nothing locked in the demo.
const kinds = {};
for (const r of data.rows) {
  kinds[r.k] = (kinds[r.k] ?? 0) + 1;
  for (const opts of [{ kills: 60 }, { kills: 60, inputs: "sell", open: true, level: 60 }, { kills: 60, inputs: "gather" }, { kills: 60, inputs: "gather", open: true, level: 30 }]) {
    const x = rate(r, data, opts);
    checks++;
    if (![x.perHour, x.gain, x.cost, x.extra, x.own, x.gp].every(Number.isFinite) || x.perHour <= 0 || x.gain < 0) fail(`${r.t}:${r.id} bad rate ${JSON.stringify(x).slice(0, 200)}`);
  }
  for (const [key] of [...r.out, ...r.in]) {
    checks++;
    if (key.startsWith("$") ? !data.currencies[key.slice(1)] : !data.items[key]) fail(`${r.t}:${r.id} unknown ${key}`);
  }
  if (JSON.stringify(obj(r.t, r.id) ?? {}).includes("MelvorBase:DemoLocked")) fail(`${r.t}:${r.id} is locked in the demo`);
}
for (const k of ["skill", "farm", "enemy", "dungeon"]) { checks++; if (!kinds[k]) fail(`no ${k} rows`); }

console.log(`${data.rows.length} rows (${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(", ")}), ${checks} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);
