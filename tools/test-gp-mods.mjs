// Checks the modifier side of the gp/hour ranking: the models in site/public/gp/gp-model.js on
// made-up rows with hand-worked answers, modifier matching, then the real gp-data.json (the
// models against the base numbers, and every row with every source switched on).
// Needs no game files. Usage: node tools/test-gp-mods.mjs [save.sav …]   (a save also checks the import)
import { readFileSync } from "node:fs";
import { brotliDecompressSync, constants } from "node:zlib";
import { MODELS, modifiers, miningHits } from "../site/public/gp/gp-model.js";
import { rate } from "../site/public/gp/gp-calc.js";
import { checkBase } from "./lib/gp-model-data.mjs";

let failed = 0, checks = 0;
function fail(msg) { failed++; console.error(`FAIL ${msg}`); }
function close(what, got, want) {
  checks++;
  if (!(Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want)))) fail(`${what}: got ${got}, want ${want}`);
}
const qty = (list, key) => list.find(([k]) => k === key)?.[1] ?? 0;
const env = { level: 10, sell: () => 7, buriable: (k) => k === "Bone", cfg: { stone: ["Stone"], essence: [] } };
// One made-up source per test: run(type, row, mods) -> the cycle with those modifiers on.
function run(type, row, mods = []) {
  const data = { mods: { sources: [{ id: "s", c: mods.filter((m) => m.x), g: mods.filter((m) => !m.x) }] } };
  return MODELS[type](row.p, modifiers(data, new Map([["s", 1]])).stats(row), env);
}
const smith = "Smithing.Action";

// Artisan: interval, steps skipped, doubling, preservation, a product bonus that only fits one category.
{
  const row = { cls: "ArtisanAction", x: { Component: smith, Recipe: "Bar", Category: "Smelting" }, p: { iv: 2000, st: 3, out: [["Bar", 1, 1]], in: [["Ore", 2]] } };
  const base = run("ArtisanRecipe", row);
  close("artisan base time", base.ms, 6000);
  close("artisan base out", qty(base.out, "Bar"), 1);
  const c = run("ArtisanRecipe", row, [
    { s: "ArtisanAction.PercentInterval", v: -0.1, x: { Component: smith } },
    { s: "ArtisanAction.SkipStepChance", v: 0.5, x: { Component: smith } },
    { s: "ArtisanAction.DoublingChance", v: 0.2, x: { Component: smith } },
    { s: "ArtisanAction.PreservationChance", v: 0.25, x: { Component: smith } },
    { s: "ArtisanAction.FlatProductQuantity", v: 1, x: { Component: smith, Category: "Smelting" } },
    { s: "ArtisanAction.FlatProductQuantity", v: 5, x: { Component: smith, Category: "Gear" } },
    { s: "ArtisanAction.DoublingChance", v: 0.5, x: { Component: "Crafting.Action" } },
  ]);
  close("artisan time", c.ms, 2.25 * 1800); // f(3) = 1 + 0.5 * 1.5 + 0.5 * 1
  close("artisan out", qty(c.out, "Bar"), 2 * 1.2);
  close("artisan in", qty(c.in, "Ore"), 2 * 0.75);
  const cheap = run("ArtisanRecipe", row, [{ s: "ArtisanAction.PercentIngredientCost", v: -0.9, x: { Component: smith } }]);
  close("artisan cost floor", qty(cheap.in, "Ore"), 1);
  const group = run("ArtisanRecipe", row, [{ s: "GlobalPercentActionInterval", v: -0.5 }]);
  close("artisan global interval", group.ms, 3000);
}
// Cooking: success from the level, proficiency, ingredients kept on a fail.
{
  const row = { cls: "CookingAction", x: { Component: "Cooking.Action" }, p: { iv: 3000, df: 31, out: [["Food", 1, 1]], in: [["Raw", 1]] } };
  const base = run("CookingRecipe", row);
  close("cooking success", base.success, 79 / 100);
  close("cooking out", qty(base.out, "Food"), 0.79);
  close("cooking in", qty(base.in, "Raw"), 1);
  const c = run("CookingRecipe", row, [{ s: "CookingAction.FlatProficiency", v: 11, x: { Component: "Cooking.Action" } }, { s: "CookingAction.PreservationChanceOnFail", v: 0.5, x: { Component: "Cooking.Action" } }]);
  close("cooking proficiency", c.success, 0.9);
  close("cooking kept on fail", qty(c.in, "Raw"), 1 - 0.1 * 0.5);
}
// Mining: hits per rock, prospecting, stone on every hit, shatter.
{
  const row = { cls: "MiningAction", x: { Component: "Mining.Action", Category: "Ore" }, p: { iv: 3000, bc: 0.5, prod: ["Ore", 1], bar: "Bar" } };
  close("mining hits", miningHits(0.5), 1.5);
  close("mining hits prospected", miningHits(0.5, 0.6), 1);
  const base = run("MiningRecipe", row);
  close("mining base time", base.ms, 4500);
  close("mining base ore", qty(base.out, "Ore"), 1);
  close("mining base bar", qty(base.out, "Bar"), 0);
  const c = run("MiningRecipe", row, [
    { s: "MiningAction.PercentIncreaseRockBreakChance", v: 1, x: { Component: "Mining.Action", Category: "Ore" } },
    { s: "MiningAction.StoneItemChance", v: 0.1, x: { Component: "Mining.Action" } },
    { s: "MiningAction.ShatterChance", v: 0.25, x: { Component: "Mining.Action" } },
    { s: "MiningAction.BarItemChance", v: 0.2, x: { Component: "Mining.Action" } },
    { s: "MiningAction.DoublingChance", v: 0.5, x: { Component: "Mining.Action" } },
  ]);
  close("mining time", c.ms, 3000);
  close("mining ore", qty(c.out, "Ore"), 1 * 1.5 * 1.5);
  close("mining stone", qty(c.out, "Stone"), 0.1 * 1.5);
  close("mining bar", qty(c.out, "Bar"), 0.2 * 1.5);
}
// Woodcutting: instant cuts shorten the tree.
{
  const row = { cls: "WoodcuttingAction", x: { Component: "Woodcutting.Action" }, p: { iv: 2000, hp: 4, prod: ["Log", 1], hit: [["Nest", 1, 0.1]] } };
  close("woodcutting base", run("WoodcuttingRecipe", row).ms, 8000);
  const c = run("WoodcuttingRecipe", row, [{ s: "WoodcuttingAction.InstantCutChance", v: 0.5, x: { Component: "Woodcutting.Action" } }]);
  close("woodcutting instant cut", c.ms, 1.875 * 2000);
  close("woodcutting nests", qty(c.out, "Nest"), 1.875 * 0.1);
  const d = run("WoodcuttingRecipe", row, [{ s: "WoodcuttingAction.DoubleDamageChance", v: 1, x: { Component: "Woodcutting.Action" } }]);
  close("woodcutting double damage", d.ms, 2 * 2000);
}
// Fishing: junk turned into gp, the first special to land is the only one.
{
  const row = { cls: "FishingAction", x: { Component: "Fishing.Action" }, p: { min: 2000, max: 4000, fc: 0.8, junk: "Junk", fish: [["Fish", 1, 1, 3]], sp: [["A", 1, 0.5], ["B", 1, 0.5]] } };
  const base = run("FishingRecipe", row);
  close("fishing time", base.ms, 3000);
  close("fishing fish", qty(base.out, "Fish"), 0.8 * 2);
  close("fishing junk", qty(base.out, "Junk"), 0.2);
  close("fishing specials", qty(base.out, "A") + qty(base.out, "B"), 0.5 + 0.25);
  const c = run("FishingRecipe", row, [{ s: "FishingAction.JunkToGP", v: 2, x: { Component: "Fishing.Action" } }, { s: "FishingAction.PercentMaxInterval", v: -0.75, x: { Component: "Fishing.Action" } }]);
  close("fishing junk to gp", qty(c.out, "$GoldPieces"), 0.2 * 7 * 2);
  close("fishing max below min", c.ms, 2000);
}
// Thieving: stealth, fewer stuns, fortune.
{
  const row = { cls: "ThievingAction", x: { Component: "Thieving.Action" }, p: { iv: 2000, pc: 120, st: 2, stun: 2000, mc: 1, common: [["Loot", 1, 1, 3]] } };
  const base = run("ThievingRecipe", row);
  close("thieving success", base.success, 0.5);
  close("thieving time", base.ms, 2 * (4000 + 2000));
  close("thieving loot", qty(base.out, "Loot"), 2 * 2);
  const c = run("ThievingRecipe", row, [{ s: "ThievingAction.StunAvoidanceChance", v: 0.5, x: { Component: "Thieving.Action" } }, { s: "ThievingAction.FlatFortune", v: 50, x: { Component: "Thieving.Action" } }]);
  close("thieving stun avoided", c.ms, 2 * (4000 + 1000));
  close("thieving fortune", qty(c.out, "Loot"), 2 * ((1 + 3 + 4) / 3)); // floor(1.5), floor(3), floor(4.5)
}
// Loot: items double together, bones again, coins on their own.
{
  const row = { cls: "CombatLoot", x: { Component: "Combat.Loot" }, p: { out: [["Hide", 2], ["Bone", 1], ["$GoldPieces", 10]] } };
  const c = run("Drops", row, [
    { s: "CombatLoot.ItemDoublingChance", v: 0.1, x: { Component: "Combat.Loot" } },
    { s: "CombatLoot.BuriableDoublingChance", v: 0.5, x: { Component: "Combat.Loot" } },
    { s: "CombatLoot.CurrencyDoublingChance", v: 0.2, x: { Component: "Combat.Loot" } },
  ]);
  close("loot items", qty(c.out, "Hide"), 2.2);
  close("loot bones", qty(c.out, "Bone"), 1.1 * 1.5);
  close("loot coins", qty(c.out, "$GoldPieces"), 12);
}

// The real data.
const data = JSON.parse(readFileSync("site/public/gp/gp-data.json", "utf8"));
checks++;
if (!data.mods?.sources.length) fail("gp-data.json has no modifier sources");
else {
  // Two rows are known to differ, where the model follows the game and the base sum doesn't:
  // a product chance above 1, and fishing's one-special-per-catch rule.
  const drift = checkBase(data).filter((l) => !/^(ArtisanRecipe:IronsteelPlatebody|FishingRecipe:DockWaters) /.test(l));
  checks++;
  if (drift.length) fail(`${drift.length} rows differ from the base numbers, e.g. ${drift.slice(0, 3).join("; ")}`);

  const ids = new Set(), all = data.mods.sources.map((s) => s.id);
  for (const s of data.mods.sources) {
    checks++;
    if (ids.has(s.id)) fail(`source ${s.id} twice`);
    ids.add(s.id);
    if (!s.for.length || !s.d.length || !s.n) fail(`source ${s.id} is missing its skills, text or name`);
    for (const f of s.for) if (!data.groups[f]) fail(`source ${s.id} names the unknown skill ${f}`);
  }
  // Every row with every source on: still finite, and (every modifier being a bonus) never
  // slower, nor poorer per cycle, than with none.
  let better = 0;
  for (const row of data.rows) {
    const none = rate(row, data, { kills: 60, inputs: "sell" }), on = rate(row, data, { kills: 60, inputs: "sell", mods: all });
    checks++;
    if (![on.perHour, on.gain, on.cost, on.gp].every(Number.isFinite) || on.perHour <= 0) fail(`${row.t}:${row.id} with every modifier: ${JSON.stringify({ ...on, lines: undefined })}`);
    // Per cycle, as a recipe that loses gp loses it faster when it runs faster.
    else if (on.perHour < none.perHour * 0.999 || on.gp / on.perHour < none.gp / none.perHour - Math.abs(none.gp / none.perHour) * 0.001 - 1e-6) fail(`${row.t}:${row.id} got worse with every modifier: ${none.gp / none.perHour} -> ${on.gp / on.perHour} gp a cycle, ${none.perHour} -> ${on.perHour} an hour`);
    if (on.gp > none.gp * 1.001) better++;
    const g = rate(row, data, { kills: 60, inputs: "gather", mods: all });
    checks++;
    if (![g.perHour, g.gp, g.own].every(Number.isFinite)) fail(`${row.t}:${row.id} gathering with every modifier`);
  }
  checks++;
  if (better < data.rows.length / 2) fail(`only ${better} of ${data.rows.length} rows gain from every modifier`);
  console.log(`${data.mods.sources.length} sources, ${better} of ${data.rows.length} rows better with all of them on`);
}

// A save: what the import switches on.
if (process.argv.length > 2) {
  const { parseSave } = await import("../site/public/save-editor/save-format.js");
  const { extractMods } = await import("../site/public/gp/save-import.js");
  const known = new Set(data.mods.sources.map((s) => s.id));
  for (const file of process.argv.slice(2)) {
    const found = extractMods(parseSave(brotliDecompressSync(readFileSync(file), { finishFlush: constants.BROTLI_OPERATION_FLUSH })));
    checks++;
    if (found.missed.length) fail(`${file}: couldn't read ${found.missed.join(", ")}`);
    console.log(`${found.name}: ${found.ids.length} things read, ${found.ids.filter((id) => known.has(id)).length} are modifier sources`);
  }
}

console.log(`${checks} checks, ${failed} failed`);
process.exit(failed ? 1 : 0);
