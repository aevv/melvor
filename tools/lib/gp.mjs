// Data for the gp/hour ranking (site/public/gp/): for every skill action, farming crop, enemy
// and dungeon, what one cycle gives and uses on average. Called by tools/build-db.mjs, which
// writes the result to site/public/gp/gp-data.json; site/public/gp/gp-calc.js turns a row into
// gp/hour with the visitor's settings.
//
// Like tools/lib/derive.mjs, every number is a BASE value (all modifier totals at 0), and the
// timed skills reuse the action rows derive.mjs already worked out. The formulas added here
// cite the decompiled file they were read from (extracted/decompiled/, GamesByMalcs.Melvor2.*).
//
// A row:
//   k      "skill" | "farm" | "enemy" | "dungeon"
//   g      the skill ("Smithing"), or "Combat"
//   t, id  the object's type and id (for the link to its database page)
//   n, i   name, icon           c   category / area name        lv  required level
//   ms     time of one cycle (skill, farm). Enemies and dungeons have none: the page asks for
//          kills per hour instead.
//   out    [[key, qty]] gained per cycle, on average      in   [[key, qty]] used per cycle
//          key is an item id, or "$<currency id>"
//   cook   CookingRecipe only: the difficulty. A cycle is one attempt; `out` is what a success
//          gives, so the page scales it by the success chance at the chosen level.
//   thieve ThievingRecipe only: {p, st, iv, stun}. A cycle is a full run of `st` successful
//          stages; its time depends on the success chance, so the page works `ms` out.
//   kills  dungeons: enemies fought per clear

import { addModelData, checkBase } from "./gp-model-data.mjs";

const short = (id) => String(id).replace(/^[^:]+:/, "");
const mean = (lo, hi) => ((lo ?? 0) + (hi ?? lo ?? 0)) / 2;

// Action types that aren't a simple timed loop, or have their own model below.
const OWN_MODEL = new Set(["ThievingRecipe", "FarmingRecipe", "HuntingAnimal"]);
// No gp/hour for these: astrology gives no items; the mill, herblore and ranching aren't loops
// with a rate that can be read from the data (see their handlers in derive.mjs). Agility's
// time per run depends on technique levels, and its obstacle rewards are lost on a fail.
const SKIPPED = new Set(["AstrologyConstellation", "GrainMillRecipe", "HerbloreRecipe", "RanchingAnimal", "AgilityCourse"]);

export function buildGpData({ pkg, rows, actions, version, note = () => {} }) {
  const O = pkg.Objects;
  const info = new Map(rows.map((r) => [`${r.type}\t${r.id}`, r]));
  const locked = (type, id) => /demo-locked|placeholder/.test(info.get(`${type}\t${short(id)}`)?.flags ?? "");
  const nameOf = (type, id) => info.get(`${type}\t${short(id)}`)?.name ?? short(id);
  const iconOf = (type, id) => info.get(`${type}\t${short(id)}`)?.icon ?? null;
  const levelOf = (reqs, entity) => (reqs ?? []).find((r) => short(r.Type) === "Level" && short(r.Data?.Component?.Entity ?? "") === entity)?.Data.Level ?? null;

  // Sums quantities per key and drops zeroes.
  const bag = () => {
    const m = new Map();
    return {
      add(key, qty) { if (qty > 0) m.set(key, (m.get(key) ?? 0) + qty); },
      item(id, qty) { this.add(short(id), qty); },
      currency(id, qty) { this.add(`$${short(id)}`, qty); },
      // One weighted pick (Data.DropTables/WeightedTable: weight / total weight), then a
      // quantity rolled between min and max inclusive.
      table(table, chance = 1) {
        const total = (table ?? []).reduce((a, d) => a + d.Weight, 0);
        for (const d of table ?? []) this.item(d.Item, (chance * d.Weight / total) * mean(d.MinQuantity, d.MaxQuantity));
      },
      list: () => [...m].map(([k, q]) => [k, round(q)]),
    };
  };
  const round = (v) => Number(v.toPrecision(8));

  const out = [];
  const push = (row) => { if (row.out.length) out.push(row); };

  // ---- timed skills, from derive.mjs's action rows ------------------------------------------
  for (const a of actions) {
    if (OWN_MODEL.has(a.type) || SKIPPED.has(a.type)) continue;
    if (/demo-locked|placeholder/.test(a.flags ?? "")) continue;
    const cooking = a.type === "CookingRecipe";
    // derive.mjs gives a cooking time per success; here a cycle is one attempt.
    const ms = cooking ? a.interval_ms : a.time_ms;
    if (!ms) continue;
    const gained = bag(), used = bag();
    // "per hit" extras roll on every timer interval of the cycle (mining: the mean number of
    // hits to break the rock; woodcutting: the tree's health).
    const perHit = a.type === "MiningRecipe" ? a.extra?.hits ?? 1 : a.steps ?? 1;
    for (const e of a.outputs) {
      const qty = mean(e.q ?? 1, e.q2) * (e.c ?? 1) * (e.k === "per hit" ? perHit : 1);
      if (e.t === "Currency") gained.currency(e.id, qty);
      else gained.item(e.id, qty);
    }
    for (const e of a.inputs) {
      if (e.t === "Currency") used.currency(e.id, e.q ?? 1);
      else used.item(e.id, e.q ?? 1);
    }
    push({
      k: "skill", g: a.entity, t: a.type, id: a.id, n: a.name, i: a.icon, c: a.cat_name, lv: a.level,
      ms: round(ms), out: gained.list(), in: used.list(), ...(cooking ? { cook: a.extra.difficulty } : {}),
    });
  }

  // ---- thieving ------------------------------------------------------------------------------
  // Entities.Thieving/ThievingActionComponent.cs: every successful stage calls
  // AddPickpocketRewards, which rolls the currency reward, the common table and the rare table
  // each with its own chance (ThievingActionStats: the Base…LootChance at base). Finishing the
  // last stage adds one pick from CompletionDropTable. Time and success chance: see
  // ThievingRecipe in derive.mjs; the page applies them for the chosen level.
  for (const o of O.ThievingRecipe ?? []) {
    if (locked("ThievingRecipe", o.Id)) continue;
    const stages = Math.max(1, o.Stages);
    const stage = bag();
    if (o.CurrencyReward) stage.currency(o.CurrencyReward.Currency, o.BaseCurrencyLootChance * mean(o.CurrencyReward.MinQuantity, o.CurrencyReward.MaxQuantity));
    stage.table(o.CommonDropTable, o.BaseCommonLootChance);
    stage.table(o.RareDropTable, o.BaseRareLootChance);
    const gained = bag();
    for (const [k, q] of stage.list()) gained.add(k, q * stages);
    gained.table(o.CompletionDropTable);
    push({
      k: "skill", g: "Thieving", t: "ThievingRecipe", id: o.Id, n: nameOf("ThievingRecipe", o.Id), i: iconOf("ThievingRecipe", o.Id),
      c: nameOf("ThievingLocation", o.Category), lv: levelOf(o.Requirements, "Thieving"),
      thieve: { p: o.Perception, st: stages, iv: o.BaseInterval, stun: 2000 }, out: gained.list(), in: [],
    });
  }

  // ---- hunting -------------------------------------------------------------------------------
  // Entities.Hunting/HuntingActionComponent.ActionTimerFiredHandler and ActiveHuntingAnimal.cs.
  // One catch is: survey until a track is found (RollForTrack: BaseTrackSuccessChance, and the
  // third survey always finds one), follow RequiredSteps tracking intervals (a whole number
  // rolled between the min and max steps), then one trapping interval and AttemptToTrap. A
  // failed attempt (1 - BaseTrapSuccessChance) adds BaseMinTrackingSteps more tracking
  // intervals and another trapping interval. Every attempt uses up one trap. Intervals are
  // rolled uniformly between their min and max, so the mean is the midpoint.
  // OnAnimalTrapped: each product rolls its chance and gives floor(max(1, quantity * size)),
  // where size (HuntingAnimalJournalEntry.GenerateStatEntry) is the mean of two uniform rolls
  // in [0.5 + j, 1.3 + j], j = journal level / 100. Taken at journal level 0, the animal
  // already discovered, no bait. A rare species (BaseRareSpeciesChance) doubles the quantity
  // and adds its ExtraProducts.
  const sizeMean = (qty, mult) => {
    const N = 200;
    let sum = 0;
    for (let a = 0; a < N; a++) {
      for (let b = 0; b < N; b++) {
        const size = (0.5 + (0.8 * (a + 0.5)) / N + 0.5 + (0.8 * (b + 0.5)) / N) / 2;
        sum += Math.max(1, Math.floor(Math.max(1, qty * size) * mult));
      }
    }
    return sum / (N * N);
  };
  const traps = new Map(); // trap type -> cheapest trap item that isn't locked
  for (const it of O.Item) {
    const cap = Object.entries(it.Capabilities ?? {}).find(([k]) => short(k) === "HuntingTrap")?.[1];
    if (!cap || locked("Item", it.Id)) continue;
    const type = short(cap.TrapType), price = it.SellsFor?.Quantity ?? 0;
    if (!traps.has(type) || price < traps.get(type).price) traps.set(type, { id: it.Id, price });
  }
  const locations = new Map((O.HuntingLocation ?? []).map((l) => [l.Id, l]));
  const species = new Map((O.HuntingAnimalSpecies ?? []).map((s) => [s.Id, s]));
  for (const o of O.HuntingAnimal ?? []) {
    if (locked("HuntingAnimal", o.Id)) continue;
    const loc = locations.get(short(o.Location));
    if (!loc) continue;
    const track = o.BaseTrackSuccessChance, trap = o.BaseTrapSuccessChance;
    if (!(trap > 0)) continue;
    const surveys = 1 + (1 - track) + (1 - track) ** 2;
    const attempts = 1 / trap;
    const trackMs = mean(o.BaseMinTrackInterval, o.BaseMaxTrackInterval), trapMs = mean(o.BaseMinTrapInterval, o.BaseMaxTrapInterval);
    const ms = surveys * loc.BaseSurveyInterval
      + (mean(o.BaseMinTrackingSteps, o.BaseMaxTrackingSteps) + (attempts - 1) * o.BaseMinTrackingSteps) * trackMs
      + attempts * trapMs;
    const rare = o.RareSpecies?.length ? o.BaseRareSpeciesChance : 0;
    const gained = bag(), used = bag();
    for (const p of o.Products ?? []) gained.item(p.Item, p.Chance * ((1 - rare) * sizeMean(p.Quantity, 1) + rare * sizeMean(p.Quantity, 2)));
    const weights = (o.RareSpecies ?? []).reduce((a, s) => a + s.Weight, 0);
    for (const s of o.RareSpecies ?? []) {
      for (const p of species.get(short(s.Species))?.ExtraProducts ?? []) gained.item(p.Item, (rare * s.Weight / weights) * p.Chance * Math.floor(p.Quantity));
    }
    // OnSurveyingAction: each survey rolls the surveying products, but only one is given per
    // catch, so it's the chance of at least one over the surveys of a catch.
    for (const p of o.SurveyingProducts ?? []) {
      const none = track * (1 - p.Chance) + (1 - track) * track * (1 - p.Chance) ** 2 + (1 - track) ** 2 * (1 - p.Chance) ** 3;
      gained.item(p.Item, (1 - none) * p.Quantity);
    }
    const trapItem = traps.get(short(o.TrapType));
    if (trapItem) used.item(trapItem.id, attempts);
    push({
      k: "skill", g: "Hunting", t: "HuntingAnimal", id: o.Id, n: nameOf("HuntingAnimal", o.Id), i: iconOf("HuntingAnimal", o.Id),
      c: nameOf("HuntingLocation", o.Location), lv: levelOf(o.Requirements, "Hunting"), ms: round(ms), out: gained.list(), in: used.list(),
    });
  }

  // ---- farming -------------------------------------------------------------------------------
  // Entities.Farming/ActiveFarmingPlot.cs: a plot grows for BaseInterval, Harvest() gives
  // Stats.Product (FarmingActionStats.GetProduct: the recipe's quantity at base, with no
  // disease or pests), and a crop with Regrows comes back that many more times, RegrowInterval
  // apart, before it needs planting again. Plots grow on their own, so this is per plot, with
  // every harvest collected and replanted straight away.
  for (const o of O.FarmingRecipe ?? []) {
    if (locked("FarmingRecipe", o.Id) || !(o.Product?.Quantity > 0)) continue;
    const regrows = o.Regrows || 0;
    const gained = bag(), used = bag();
    gained.item(o.Product.Item, o.Product.Quantity * (1 + regrows));
    for (const e of o.Ingredients?.Items ?? []) used.item(e.Item, e.Quantity);
    for (const e of o.Ingredients?.Currencies ?? []) used.currency(e.Currency, e.Quantity);
    push({
      k: "farm", g: "Farming", t: "FarmingRecipe", id: o.Id, n: nameOf("FarmingRecipe", o.Id), i: iconOf("FarmingRecipe", o.Id),
      c: nameOf("FarmingCategory", o.Category), lv: levelOf(o.Requirements, "Farming"),
      ms: o.BaseInterval + regrows * (o.RegrowInterval || 0), out: gained.list(), in: used.list(),
    });
  }

  // ---- combat --------------------------------------------------------------------------------
  // Drops as in expectedLoot() of site/public/combat/sim.js: fixed items and currencies at the
  // middle of their range, each table one weighted pick with the table's chance. Enemies inside
  // a dungeon drop nothing; the dungeon pays its rewards on completion.
  const drops = (d) => {
    const b = bag();
    for (const e of d?.FixedItems ?? []) b.item(e.Item, mean(e.MinQuantity, e.MaxQuantity));
    for (const t of d?.ItemTables ?? []) b.table(t.Table, Math.min(t.Chance, 1));
    for (const e of d?.FixedCurrencies ?? []) b.currency(e.Currency, mean(e.MinQuantity, e.MaxQuantity));
    return b.list();
  };
  const areasOf = new Map(); // enemy id -> names of the open areas it's fought in
  // Quest areas are only open while their quest step is active, so they can't be farmed.
  const questOnly = (a) => (a.UnlockRequirements ?? []).some((r) => short(r.Type) === "QuestStepActive");
  for (const a of O.CombatArea ?? []) {
    if (locked("CombatArea", a.Id) || questOnly(a)) continue;
    for (const e of a.Enemies ?? []) {
      const list = areasOf.get(short(e)) ?? areasOf.set(short(e), []).get(short(e));
      list.push(nameOf("CombatArea", a.Id));
    }
  }
  for (const e of O.Enemy ?? []) {
    const areas = areasOf.get(e.Id);
    if (!areas || locked("Enemy", e.Id)) continue;
    push({ k: "enemy", g: "Combat", t: "Enemy", id: e.Id, n: nameOf("Enemy", e.Id), i: iconOf("Enemy", e.Id), c: areas.join(", "), lv: null, out: drops(e.Drops), in: [] });
  }
  for (const d of O.Dungeon ?? []) {
    if (locked("Dungeon", d.Id) || questOnly(d)) continue;
    push({
      k: "dungeon", g: "Combat", t: "Dungeon", id: d.Id, n: nameOf("Dungeon", d.Id), i: iconOf("Dungeon", d.Id), c: null, lv: null,
      kills: (d.Enemies ?? []).reduce((a, g) => a + g.Count, 0), out: drops(d.Rewards), in: [],
    });
  }

  // ---- items and currencies the rows mention -------------------------------------------------
  const itemById = new Map(O.Item.map((it) => [it.Id, it]));
  const sellOf = (id) => {
    const s = itemById.get(short(id))?.SellsFor;
    return s && short(s.Currency) === "GoldPieces" ? s.Quantity : 0;
  };
  const items = {}, currencies = {};
  for (const row of out) {
    for (const [key] of [...row.out, ...row.in]) {
      if (key.startsWith("$")) {
        currencies[key.slice(1)] ??= { n: nameOf("Currency", key.slice(1)), i: iconOf("Currency", key.slice(1)) };
        continue;
      }
      if (items[key]) continue;
      const it = itemById.get(key);
      const item = { n: nameOf("Item", key), i: iconOf("Item", key), s: sellOf(key) };
      // Components.ItemOpening: AlwaysDrops every time plus one weighted pick from DropTable.
      // `o` is what the contents sell for on average (contents that open again count at
      // their own sell price).
      const op = Object.entries(it?.Capabilities ?? {}).find(([k]) => short(k) === "Openable")?.[1];
      if (op) {
        const total = (op.DropTable ?? []).reduce((a, d) => a + d.Weight, 0);
        let v = 0;
        for (const d of op.AlwaysDrops ?? []) v += mean(d.MinQuantity ?? d.Quantity, d.MaxQuantity ?? d.Quantity) * sellOf(d.Item);
        for (const d of op.DropTable ?? []) v += (d.Weight / total) * mean(d.MinQuantity, d.MaxQuantity) * sellOf(d.Item);
        item.o = round(v);
      }
      items[key] = item;
    }
  }
  const groups = {};
  for (const row of out) groups[row.g] ??= { n: nameOf("Entity", row.g), i: iconOf("Entity", row.g) };

  // The modifier side: raw recipe values per row and every modifier source (gp-model-data.mjs).
  const data = addModelData({ pkg, data: { version, groups, items, currencies, rows: out }, locked, nameOf, iconOf, note });
  for (const line of checkBase(data)) note("gp model differs from the base numbers", line.split(" ")[0].split(":")[0], line);
  return data;
}
