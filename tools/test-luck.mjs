// Checks the luck page's sums (site/public/luck/luck-calc.js) against hand-worked values, the
// data file (site/public/luck/luck-data.json) for sanity, and, given saves, a full run.
// Usage: node tools/test-luck.mjs [save.sav ...]     Needs no game files.
import { readFileSync } from "node:fs";
import { brotliDecompressSync, constants } from "node:zlib";
import { binomial, petLuck, dropLuck, evaluate, extremes, fromNumbers } from "../site/public/luck/luck-calc.js";
import { inputFromSave, unluckyWords, luckyWords, compact, percent, odds } from "../site/public/luck/luck-save.js";
import { parseSave } from "../site/public/save-editor/save-format.js";

let failed = 0;
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
function check(name, ok, detail = "") {
  if (!ok) { failed++; console.log(`FAIL ${name} ${detail}`); }
}
const eq = (name, got, want, tol) => check(name, near(got, want, tol), `got ${got}, want ${want}`);

// ---- hand-worked ------------------------------------------------------------------------------
// A pet at exactly one scale factor of xp: 1/e chance of not having it.
{
  const r = petLuck(13034431, 13034431, false);
  eq("pet none at one scale", r.worse, 1 / Math.E);
  eq("pet expected", r.expected, 1);
  const o = petLuck(13034431, 13034431, true);
  eq("pet owned: chance to have it", o.better, 1 - 1 / Math.E);
  eq("pet owned: worse", o.worse, 1);
  eq("pet no xp", petLuck(0, 13034431, false).worse, 1);
}
// Binomial(10, 0.5): P(X <= 2) = 56/1024, P(X >= 2) = 1013/1024.
{
  const t = binomial(10, 0.5, 2);
  eq("binomial le", t.le, 56 / 1024);
  eq("binomial ge", t.ge, 1013 / 1024);
  const hi = binomial(10, 0.5, 8);
  eq("binomial upper le", hi.le, 1013 / 1024);
  eq("binomial upper ge", hi.ge, 56 / 1024);
  eq("binomial k=0 ge", binomial(10, 0.5, 0).ge, 1);
  eq("binomial k=n le", binomial(10, 0.5, 10).le, 1);
  eq("binomial k=n ge", binomial(10, 0.5, 10).ge, 1 / 1024);
  // A long way out in the tail keeps its precision: P(X >= 100) for n = 100, p = 0.1 is 1e-100.
  eq("binomial far tail", Math.log10(binomial(100, 0.1, 100).ge), -100, 1e-6);
  // Big n: P(X = 0) for n = 1e6, p = 1e-6 is about 1/e.
  eq("binomial big n", binomial(1e6, 1e-6, 0).le, Math.pow(1 - 1e-6, 1e6), 1e-9);
  // Both tails always cover everything between them.
  for (const [n, p, k] of [[50, 0.3, 15], [1000, 0.003, 3], [9446, 0.0035, 44], [7, 0.9, 6]]) {
    const a = binomial(n, p, k), b = binomial(n, p, k + 1);
    eq(`tails meet ${n},${p},${k}`, a.le + b.ge, 1, 1e-9);
  }
}
// Drops: 100 tries at 1% and none is 0.99^100; two sources multiply.
{
  eq("drop none", dropLuck([{ tries: 100, p: 0.01 }], 0).worse, Math.pow(0.99, 100));
  const two = dropLuck([{ tries: 100, p: 0.01 }, { tries: 50, p: 0.1 }], 0);
  eq("drop none, two sources", two.worse, Math.pow(0.99, 100) * Math.pow(0.9, 50));
  eq("drop expected, two sources", two.expected, 6);
  // 3 from 10 at 50%: P(X <= 3) = 176/1024.
  const c = dropLuck([{ tries: 10, p: 0.5 }], 3);
  eq("drop count worse", c.worse, 176 / 1024);
  eq("drop count better", c.better, 968 / 1024);
  check("drop unknown count", dropLuck([{ tries: 10, p: 0.5 }], null).worse === null);
  // A share link's numbers give the same answer back.
  eq("link drop", fromNumbers("drop", 100, 0.01, 0).worse, Math.pow(0.99, 100));
  eq("link pet", fromNumbers("pet", 13034431, 1 / 13034431, 0).worse, 1 / Math.E, 1e-9);
}
// evaluate() on a made-up data set.
{
  const data = {
    pets: [{ id: "Woody", n: "Woody", i: null, skill: "Woodcutting", sn: "Woodcutting", scale: 1000 }, { id: "Ash", n: "Ash", i: null, skill: "Firemaking", sn: "Firemaking", scale: 1000 }],
    rolls: [
      { g: "Combat", item: "Sword", n: "Sword", i: null, q: 1, got: ["Combat", "CombatItemGained"], src: [{ t: "Enemy", id: "Golbin", n: "Golbin", p: 0.1, by: ["Combat", "CombatEnemyKilled"], less: [["Camp", 2]] }] },
      { g: "Combat", item: "Bone", n: "Bone", i: null, q: 1, got: ["Combat", "CombatItemGained"], src: [{ t: "Enemy", id: "Golbin", n: "Golbin", p: 1, by: ["Combat", "CombatEnemyKilled"] }, { t: "Enemy", id: "Cow", n: "Cow", p: 0.5, by: ["Combat", "CombatEnemyKilled"] }] },
      { g: "Combat", item: "Gold", n: "Gold", i: null, q: null, got: ["Combat", "CombatItemGained"], src: [{ t: "Enemy", id: "Golbin", n: "Golbin", p: 0.2, by: ["Combat", "CombatEnemyKilled"] }] },
      { g: "Thieving", item: "Gem", n: "Gem", i: null, q: 2, got: ["Thieving", "ThievingItemGained"], src: [{ t: "ThievingRecipe", id: "Vault", n: "Vault", p: 0.25, per: 10, by: ["Thieving", "ThievingSuccessfulAction"] }] },
    ],
  };
  const input = {
    xp: { Woodcutting: 3000, Firemaking: 500 }, pets: { Woody: false },
    tables: { CombatEnemyKilled: { Golbin: 50, Cow: 10 }, CombatDungeonCompleted: { Camp: 5 }, CombatItemGained: { Bone: 55, Gold: 7 }, ThievingSuccessfulAction: { Vault: 205 }, ThievingItemGained: { Gem: 6 } },
  };
  const rows = evaluate(data, input);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  check("evaluate: pet in the save", !!by.Woody && near(by.Woody.worse, Math.exp(-3)));
  check("evaluate: pet not in the save is skipped", !by.Ash);
  // 50 kills, 5 clears x 2 inside the dungeon: 40 tries at 10%, none.
  check("evaluate: dungeon kills taken off", by.Sword?.tries === 40 && by.Sword.approx && near(by.Sword.worse, Math.pow(0.9, 40)));
  check("evaluate: guaranteed source skips the item", !by.Bone);
  check("evaluate: unknown quantity with some gained is skipped", !by.Gold);
  // 205 pickpockets / 10 stages = 20 runs at 25%, 6 gems / 2 = 3 drops.
  check("evaluate: runs and quantity", by.Gem?.tries === 20 && by.Gem.got === 3 && near(by.Gem.worse, binomial(20, 0.25, 3).le));
  const withDemo = evaluate(data, input, { petXpOffset: 1000 });
  check("evaluate: demo xp taken off", near(withDemo.find((r) => r.id === "Woody").worse, Math.exp(-2)));
  // A drop added after the demo: with none, its source is left out; with some, the row goes.
  {
    const src = (id, extra) => ({ t: "Enemy", id, n: id, p: 0.1, by: ["Combat", "CombatEnemyKilled"], ...extra });
    const roll = (item, ...s) => ({ g: "Combat", item, n: item, i: null, q: 1, got: ["Combat", "CombatItemGained"], src: s });
    const late = { pets: [], rolls: [roll("Soup", src("Cow", { late: 1 })), roll("Hat", src("Cow", { late: 1 }), src("Golbin")), roll("Ring", src("Cow", { late: 1 }), src("Golbin")), roll("Sword", src("Cow"))] };
    const inp = { tables: { CombatEnemyKilled: { Golbin: 50, Cow: 10 }, CombatItemGained: { Ring: 2 } } };
    const off = Object.fromEntries(evaluate(late, inp).map((r) => [r.id, r]));
    const on = Object.fromEntries(evaluate(late, inp, { demo: true }).map((r) => [r.id, r]));
    check("demo drops: counted and marked when not ticked", off.Soup?.tries === 10 && off.Soup.late && off.Hat?.tries === 60 && off.Ring?.late && off.Sword?.late === false);
    check("demo drops: only source late, row goes", !on.Soup);
    check("demo drops: other sources stay", on.Hat?.tries === 50 && on.Hat.approx && on.Hat.late === false && near(on.Hat.worse, Math.pow(0.9, 50)));
    check("demo drops: some gained, row goes", !on.Ring);
    check("demo drops: the rest is untouched", on.Sword?.tries === 10 && !on.Sword.approx);
  }
  const top = extremes(rows);
  check("extremes: unluckiest", top.unlucky?.id === "Sword", top.unlucky?.id);
  check("extremes: count", top.checked === rows.length);
  check("extremes: too few tries can't lead", extremes([{ kind: "drop", tries: 5, worse: 0.001, better: 1 }]).unlucky === null);
  const w = unluckyWords(by.Sword);
  check("words: dry drop", w.tone === "bad" && w.title === "40 golbin kills and still no sword" && w.odds === percent(1 - Math.pow(0.9, 40)), JSON.stringify(w));
  check("words: pet", unluckyWords(by.Woody).title === "woody has been dodging you for 3,000 woodcutting xp", unluckyWords(by.Woody).title);
  check("words: no bad luck", unluckyWords(petLuckRow(100)).tone === "fine");
  check("words: lucky", luckyWords({ ...by.Gem, better: 0.004 }).odds === "1 in 250" && luckyWords(by.Gem).tone === "good" && luckyWords(by.Gem).title === "3 gem from 20 vault pickpockets");
  check("format", compact(9214000) === "9.2m" && compact(343080) === "343k" && odds(0.5) === "50%" && percent(0.9999) === "99.9%+");
  function petLuckRow(xp) {
    return { kind: "pet", id: "Woody", name: "Woody", sources: [{ n: "Woodcutting xp" }], ...petLuck(xp, 1000, false) };
  }
}

// ---- the data file ----------------------------------------------------------------------------
const data = JSON.parse(readFileSync(new URL("../site/public/luck/luck-data.json", import.meta.url), "utf8"));
check("data: pets", data.pets.length > 0);
for (const p of data.pets) check(`data: pet ${p.id}`, p.scale > 1e6 && p.skill && p.n && p.sn);
check("data: rolls", data.rolls.length > 0);
const seen = new Set();
for (const r of data.rolls) {
  const key = `${r.g}\t${r.item}`;
  check(`data: ${key} listed once`, !seen.has(key));
  seen.add(key);
  check(`data: ${key} fields`, r.n && r.got?.length === 2 && (r.q === null || r.q >= 1) && r.src.length > 0);
  check(`data: ${key} has a roll left to chance`, r.src.some((s) => s.p < 1));
  for (const s of r.src) {
    check(`data: ${key} from ${s.id}`, s.p > 0 && s.p <= 1 && s.n && s.by?.length === 2 && (s.per ?? 1) >= 1);
    for (const [d, n] of s.less ?? []) check(`data: ${key} less ${d}`, typeof d === "string" && n > 0);
  }
}
console.log(`data ${data.version}: ${data.pets.length} pets, ${data.rolls.length} item rolls`);

// ---- real saves -------------------------------------------------------------------------------
for (const file of process.argv.slice(2)) {
  const save = parseSave(new Uint8Array(brotliDecompressSync(readFileSync(file), { finishFlush: constants.BROTLI_OPERATION_FLUSH })));
  const input = inputFromSave(save);
  check(`${file}: statistics decoded`, Object.keys(input.tables).length > 0 && Object.keys(input.pets).length > 0);
  const rows = evaluate(data, input);
  for (const r of rows) {
    check(`${file}: ${r.id} probabilities`, r.worse >= 0 && r.worse <= 1 && r.better >= 0 && r.better <= 1 && r.tries > 0 && r.expected >= 0 && r.worse + r.better >= 1 - 1e-9, JSON.stringify(r));
  }
  const top = extremes(rows);
  console.log(`${input.name}: ${rows.length} things checked`);
  if (top.unlucky) { const w = unluckyWords(top.unlucky); console.log(`  unluckiest: ${w.title} - ${w.odds} ${w.sub}`); }
  if (top.lucky) { const w = luckyWords(top.lucky); console.log(`  luckiest:   ${w.title} - ${w.odds} ${w.sub}`); }
}

console.log(failed ? `${failed} failed` : "ok");
process.exit(failed ? 1 : 0);
