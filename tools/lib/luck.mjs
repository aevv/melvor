// Data for the luck page (site/public/luck/): every roll whose tries and results a save keeps
// count of. Called by tools/build-db.mjs, which writes the result to
// site/public/luck/luck-data.json; site/public/luck/luck-calc.js does the sums.
//
// All chances are BASE values (no modifiers), like tools/lib/gp.mjs. Statistic ids are the ones
// the save's Statistics components hold (site/public/save-editor/save-format.js).
//
//   pets   [{id, n, i, skill, sn, scale}]
//          Components.Experience/ChancePerExperienceTrigger.DoesEventMatch: every xp gain rolls
//          (xp gained / ScaleFactor). Only pets with that trigger, no fixed Chance and no
//          Conditions are listed; anything else is reported.
//   rolls  [{g, item, n, i, q, got: [entity, statistic], src: [...]}]
//          one per item per group ("Combat", "Thieving"). `got` is the per-item statistic that
//          counts how many were gained. `q` is the quantity one drop gives when every source
//          gives the same fixed amount, else null (the page can then only tell "none" apart).
//   src    {t, id, n, p, by: [entity, statistic], per?, less?: [[key, count]], late?: 1}
//          one source of the item: `p` is the chance per try, `by` the statistic (keyed by the
//          source's id) that counts tries, `per` how many of those make one try (thieving
//          completion tables roll once per full run of stages), and `less` what to take off:
//          kills inside a dungeon count as kills but drop nothing, so for each dungeon the
//          enemy is in, [dungeon id, expected kills of it per clear].
//          p = 1 is a guaranteed drop: the page skips an item once such a source has been used,
//          because its count then says nothing about luck.
//          `late` marks an item this source didn't give in the demo although the source could be
//          played there (`demoPkg`, the demo's data package). A save carried over from the demo
//          counts those tries too and doesn't say when they were made, so the page leaves the
//          source out when "i played the demo" is ticked. A chance that only changed is reported.
//
// Combat: Components.CombatLoot/CombatLootComponent (each ItemTables entry rolls its Chance, then
// one weighted pick). Thieving: Entities.Thieving/ThievingActionComponent (each successful stage
// rolls the common and the rare table; the completion table is one pick per finished run).

const short = (id) => String(id).replace(/^[^:]+:/, "");
const round = (v) => Number(v.toPrecision(10));

// What a demo player could already try, and what it gave: the same walk over the demo's package.
// Returns null without one.
function demoChances(demoPkg) {
  if (!demoPkg) return null;
  const O = demoPkg.Objects, open = new Set(), chance = new Map();
  for (const type of ["Enemy", "Dungeon", "ThievingRecipe"]) {
    for (const o of O[type] ?? []) if (!/:DemoLocked"|DemoPlaceholder/.test(JSON.stringify(o))) open.add(`${type}\t${o.Id}`);
  }
  const all = buildLuckData({ pkg: demoPkg, rows: [], version: null, isLocked: (type, id) => !open.has(`${type}\t${short(id)}`), keepAll: true });
  for (const r of all.rolls) for (const s of r.src) chance.set(`${s.t}\t${s.id}\t${s.per ?? 1}\t${r.item}`, s.p);
  return { open, chance };
}

export function buildLuckData({ pkg, rows, version, note = () => {}, demoPkg = null, isLocked = null, keepAll = false }) {
  const O = pkg.Objects;
  const info = new Map(rows.map((r) => [`${r.type}\t${r.id}`, r]));
  const locked = isLocked ?? ((type, id) => /demo-locked|placeholder/.test(info.get(`${type}\t${short(id)}`)?.flags ?? ""));
  const nameOf = (type, id) => info.get(`${type}\t${short(id)}`)?.name ?? short(id);
  const iconOf = (type, id) => info.get(`${type}\t${short(id)}`)?.icon ?? null;

  // ---- pets ----------------------------------------------------------------------------------
  const pets = [];
  for (const p of O.Pet ?? []) {
    const t = p.Trigger, d = t?.Data;
    if (short(t?.Type ?? "") !== "ChancePerExperience" || d.Chance != null || d.Conditions != null || p.Goal != null || !(d.ScaleFactor > 0)) {
      note("luck: pet left out (not a plain chance per xp)", "Pet", p.Id);
      continue;
    }
    const skill = short(d.Component.Entity);
    pets.push({ id: p.Id, n: nameOf("Pet", p.Id), i: iconOf("Pet", p.Id), skill, sn: nameOf("Entity", skill), scale: d.ScaleFactor });
  }

  // ---- item rolls ----------------------------------------------------------------------------
  const rolls = new Map(); // "group\titem" -> roll
  const add = (g, got, itemId, qty, src) => {
    const item = short(itemId), key = `${g}\t${item}`;
    let roll = rolls.get(key);
    if (!roll) rolls.set(key, roll = { g, item, n: nameOf("Item", item), i: iconOf("Item", item), q: qty, got, src: [] });
    if (roll.q !== qty) roll.q = null;
    // The same source can reach an item through more than one table: either one may give it.
    const same = roll.src.find((s) => s.t === src.t && s.id === src.id && (s.per ?? 1) === (src.per ?? 1));
    if (same) same.p = round(1 - (1 - same.p) * (1 - src.p));
    else roll.src.push({ ...src, p: round(src.p) });
  };
  // One weighted pick from a table that is rolled with `chance`.
  const table = (g, got, list, chance, src) => {
    const total = (list ?? []).reduce((a, d) => a + d.Weight, 0);
    const byItem = new Map();
    for (const d of list ?? []) {
      const e = byItem.get(d.Item) ?? byItem.set(d.Item, { w: 0, q: d.MinQuantity === d.MaxQuantity ? d.MinQuantity : null }).get(d.Item);
      e.w += d.Weight;
      if (d.MinQuantity !== d.MaxQuantity || d.MinQuantity !== e.q) e.q = null;
    }
    for (const [item, e] of byItem) if (e.w > 0 && chance > 0) add(g, got, item, e.q, { ...src, p: Math.min(1, chance) * e.w / total });
  };
  const fixed = (g, got, list, src) => {
    for (const d of list ?? []) add(g, got, d.Item, d.MinQuantity === d.MaxQuantity ? d.MinQuantity : null, { ...src, p: 1 });
  };

  // Combat. Kills inside a dungeon: each group is `Count` fights, each a weighted pick.
  const COMBAT_GOT = ["Combat", "CombatItemGained"];
  const inDungeon = new Map(); // enemy id -> [[dungeon id, expected kills per clear]]
  for (const d of O.Dungeon ?? []) {
    const per = new Map();
    for (const g of d.Enemies ?? []) {
      const total = g.Enemies.reduce((a, e) => a + e.Weight, 0);
      for (const e of g.Enemies) per.set(short(e.Enemy), (per.get(short(e.Enemy)) ?? 0) + g.Count * e.Weight / total);
    }
    for (const [enemy, count] of per) (inDungeon.get(enemy) ?? inDungeon.set(enemy, []).get(enemy)).push([d.Id, round(count)]);
  }
  for (const e of O.Enemy ?? []) {
    if (locked("Enemy", e.Id) || !e.Drops) continue;
    const src = { t: "Enemy", id: e.Id, n: nameOf("Enemy", e.Id), by: ["Combat", "CombatEnemyKilled"] };
    if (inDungeon.has(e.Id)) src.less = inDungeon.get(e.Id);
    fixed("Combat", COMBAT_GOT, e.Drops.FixedItems, src);
    for (const t of e.Drops.ItemTables ?? []) table("Combat", COMBAT_GOT, t.Table, t.Chance, src);
  }
  for (const d of O.Dungeon ?? []) {
    if (locked("Dungeon", d.Id) || !d.Rewards) continue;
    const src = { t: "Dungeon", id: d.Id, n: nameOf("Dungeon", d.Id), by: ["Combat", "CombatDungeonCompleted"] };
    fixed("Combat", COMBAT_GOT, d.Rewards.FixedItems, src);
    for (const t of d.Rewards.ItemTables ?? []) table("Combat", COMBAT_GOT, t.Table, t.Chance, src);
  }

  // Thieving.
  const THIEVING_GOT = ["Thieving", "ThievingItemGained"];
  for (const o of O.ThievingRecipe ?? []) {
    if (locked("ThievingRecipe", o.Id)) continue;
    const src = { t: "ThievingRecipe", id: o.Id, n: nameOf("ThievingRecipe", o.Id), by: ["Thieving", "ThievingSuccessfulAction"] };
    table("Thieving", THIEVING_GOT, o.CommonDropTable, o.BaseCommonLootChance, src);
    table("Thieving", THIEVING_GOT, o.RareDropTable, o.BaseRareLootChance, src);
    table("Thieving", THIEVING_GOT, o.CompletionDropTable, 1, { ...src, per: Math.max(1, o.Stages) });
  }

  // An item that is never left to chance has nothing to measure.
  const list = [...rolls.values()].filter((r) => keepAll || r.src.some((s) => s.p < 1));

  // Since the demo: what a source it already had has started to give.
  const demo = demoChances(demoPkg);
  for (const r of demo ? list : []) {
    for (const s of r.src) {
      if (!demo.open.has(`${s.t}\t${s.id}`)) continue;
      const was = demo.chance.get(`${s.t}\t${s.id}\t${s.per ?? 1}\t${r.item}`);
      if (was == null) s.late = 1;
      else if (Math.abs(was - s.p) > 1e-9) note("luck: chance changed since the demo (not allowed for)", s.t, `${s.id} ${r.item} ${was} -> ${s.p}`);
    }
  }
  return { version, pets, rolls: list };
}
