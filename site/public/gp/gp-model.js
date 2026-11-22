// What one cycle of a row gives, uses and takes, with the modifiers that are switched on.
// gp-calc.js turns that into gp/hour; tools/lib/gp-model-data.mjs writes the numbers used here
// (`row.p`, the raw recipe values; `row.x`, the row's modifier context; `data.mods`, every
// modifier source).
//
// Each model follows the game's stats class for the formula and its action component for what
// happens on a timer fire (extracted/decompiled/, GamesByMalcs.Melvor2.*; the file is named
// above each model). Casts and rounding are the game's: `(int)` truncates, intervals are floored
// and then run for a whole number of ticks. A chance is a roll, so it is clamped to 0..1.
//
// A model returns { ms, out: [[key, qty]], in: [[key, qty]] } for one cycle, as averages. A key
// is an item id or "$<currency id>".

const TICK = 1000 / 60; // Core/Constants.cs: 60 ticks a second
const int = Math.trunc;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const mid = (lo, hi) => (lo + hi) / 2;
// Core.TickTimer/TickTimer.cs: a timer waits Math.Round(interval / tick) ticks (half to even),
// and never less than one.
function ticked(ms) {
  const t = ms / TICK, f = Math.floor(t), d = t - f;
  const ticks = Math.abs(d - 0.5) < 1e-9 ? (f % 2 === 0 ? f : f + 1) : Math.round(t);
  return Math.max(1, ticks) * TICK;
}

function bag() {
  const m = new Map();
  return {
    add(key, qty) { if (qty > 0) m.set(key, (m.get(key) ?? 0) + qty); },
    list: () => [...m],
  };
}

// ---- modifiers ---------------------------------------------------------------------------------
// Modifiers/ModifierQuery.Matches: a modifier applies when every object in its context is also in
// the query's context. Stats in a stat group also take the global modifiers of that group.

const GROUPS = {
  FlatInterval: "GlobalFlatActionInterval", PercentInterval: "GlobalPercentActionInterval",
  FlatMinInterval: "GlobalFlatActionInterval", FlatMaxInterval: "GlobalFlatActionInterval",
  PercentMinInterval: "GlobalPercentActionInterval", PercentMaxInterval: "GlobalPercentActionInterval",
};

// active: Map(source id -> multiplier). Returns { sig, stats(row) }, where stats(row) is
// S(stat, extraContext) for that row's stats class and context.
export function modifiers(data, active) {
  const byStat = new Map(), globals = new Map();
  const ids = [...active.keys()].sort();
  for (const id of ids) {
    const src = data.mods?.byId?.[id] ?? data.mods?.sources.find((s) => s.id === id);
    const mult = active.get(id);
    if (!src || !(mult > 0)) continue;
    for (const m of src.c ?? []) {
      let list = byStat.get(m.s);
      if (!list) byStat.set(m.s, (list = []));
      list.push({ x: Object.entries(m.x ?? {}), v: m.v * mult });
    }
    for (const g of src.g ?? []) globals.set(g.s, (globals.get(g.s) ?? 0) + g.v * mult);
  }
  const stats = (row) => {
    const cls = row.cls, base = row.x ?? {};
    return (stat, extra) => {
      let total = globals.get(GROUPS[stat]) ?? 0;
      const list = byStat.get(`${cls}.${stat}`);
      if (!list) return total;
      outer: for (const e of list) {
        for (const [k, v] of e.x) if (base[k] !== v && extra?.[k] !== v) continue outer;
        total += e.v;
      }
      return total;
    };
  };
  return { sig: ids.map((id) => `${id}*${active.get(id)}`).join(","), stats, any: ids.length > 0 };
}

// ---- shared pieces -----------------------------------------------------------------------------

// What a recipe uses: (int)(quantity * (1 + PercentIngredientCost)), at least 1; `kept` is the
// chance nothing is used at all.
function costs(p, S, kept) {
  const pct = S("PercentIngredientCost"), used = bag();
  for (const [key, q] of p.in ?? []) used.add(key, Math.max(1, int(q * (1 + pct))) * (1 - kept));
  return used.list();
}
// Expected timer fires to take `health` down by 1 a fire, or by 2 with chance `skip` while more
// than 1 is left (artisan steps).
function firesWithSkip(health, skip) {
  let a = 0, b = 1; // f(h-2), f(h-1)
  for (let h = 2; h <= health; h++) [a, b] = [b, 1 + (1 - skip) * b + skip * a];
  return health < 1 ? 0 : b;
}
// Mean of floor(q * factor) over the whole numbers lo..hi.
function meanFloor(lo, hi, factor) {
  let sum = 0;
  for (let q = lo; q <= hi; q++) sum += Math.floor(q * factor);
  return sum / (hi - lo + 1);
}
const interval = (base, S, flat = "FlatInterval", pct = "PercentInterval") => Math.floor((base + S(flat)) * (1 + S(pct)));

export const MODELS = {
  // Smithing, Crafting, Fletching, Runecrafting, Beastcrafting.
  // Components.ArtisanAction/ArtisanActionStats.cs and ArtisanActionComponent.cs: a timer fire
  // does one step, or two with SkipStepChance while more than one is left; the last step takes
  // the ingredients (unless PreservationChance) and rolls each product, doubled with
  // DoublingChance.
  ArtisanRecipe(p, S) {
    const iv = Math.floor(p.iv * (1 + S("PercentInterval")) + S("FlatInterval"));
    const steps = int(Math.max(1, p.st + S("FlatSteps")));
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    for (const [item, q, c] of p.out) {
      const x = { Item: item };
      const qty = Math.max(1, int((q + S("FlatProductQuantity", x)) * (1 + S("PercentProductQuantity", x))));
      out.add(item, clamp01(c) * qty * double);
    }
    return { ms: firesWithSkip(steps, clamp01(S("SkipStepChance"))) * ticked(iv), out: out.list(), in: costs(p, S, clamp01(S("PreservationChance"))) };
  },

  // Entities.Cooking/CookingActionStats.cs and CookingActionComponent.cs: one interval per
  // attempt. SuccessChance = (69 + Proficiency) / (69 + Difficulty). The ingredients are kept
  // with PreservationChance, or with PreservationChanceOnFail when the attempt fails. A success
  // gives one product, picked by its chance.
  CookingRecipe(p, S, env) {
    const iv = Math.floor(p.iv * (1 + S("PercentInterval")) + S("FlatInterval"));
    const proficiency = Math.max(0, env.level + S("FlatProficiency")), difficulty = Math.max(p.df + S("FlatDifficulty"), 0);
    const success = clamp01((69 + proficiency) / (69 + difficulty));
    const keep = clamp01(S("PreservationChance")), keepFail = clamp01(S("PreservationChanceOnFail"));
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    let below = 0;
    for (const [item, q, c] of [...p.out].sort((a, b) => a[2] - b[2])) {
      const x = { Item: item };
      const qty = int(Math.max(1, (q + S("FlatProductQuantity", x)) * (1 + S("PercentProductQuantity", x))));
      const chance = Math.max(0, Math.min(1, below + c) - below);
      below += c;
      out.add(item, success * chance * qty * double);
    }
    return { ms: ticked(iv), out: out.list(), in: costs(p, S, keep + (1 - keep) * (1 - success) * keepFail), success };
  },

  // Entities.Firemaking/FiremakingActionStats.cs and FiremakingActionComponent.AddRecipeRewards:
  // every burn rolls each product on its own and adds the currency reward; both double.
  FiremakingRecipe(p, S) {
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    for (const [item, q, c] of p.out) {
      const x = { Item: item };
      const chance = clamp01(c + S("FlatProductChance", x) + c * S("IncreasedProductChance", x));
      out.add(item, chance * (q + int(S("FlatProductQuantity", x))) * double);
    }
    if (p.cur) {
      const x = { Currency: p.cur[0] };
      out.add(`$${p.cur[0]}`, Math.max(1, int(p.cur[1] * (1 + S("PercentCurrencyReward", x)) + S("FlatCurrencyReward", x))) * double);
    }
    return { ms: ticked(interval(p.iv, S)), out: out.list(), in: costs(p, S, clamp01(S("PreservationChance"))) };
  },

  // Entities.Mining/MiningActionStats.cs and MiningActionComponent.ActionTimerFiredHandler. A
  // cycle is one rock. Every hit rolls the on-hit items and the stone and essence items, then
  // RockBreakChance; a miss adds that chance to the rock's progress, which also breaks it at
  // 0.9999. A new rock starts at MinimumProspecting. The break gives the ore (one more with
  // AdditionalProductQuantityChance, doubled, tripled by a shatter) and maybe the bar.
  MiningRecipe(p, S, env) {
    const chance = clamp01(p.bc * (1 + S("PercentIncreaseRockBreakChance")));
    const hits = miningHits(chance, S("FlatMinimumProspecting"));
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    for (const [item, q, c] of p.hit ?? []) {
      const x = { Item: item };
      out.add(item, hits * clamp01((c + S("FlatOnHitItemChance", x)) * (1 + S("PercentOnHitItemChance", x))) * q * double);
    }
    for (const item of env.cfg?.stone ?? []) out.add(item, hits * clamp01(S("StoneItemChance")) * double);
    for (const item of env.cfg?.essence ?? []) out.add(item, hits * clamp01(S("EssenceItemChance")) * double);
    const [ore, q] = p.prod;
    out.add(ore, (q + int(S("FlatProductQuantity")) + clamp01(S("AdditionalProductQuantityChance"))) * double * (1 + 2 * clamp01(S("ShatterChance"))));
    if (p.bar) out.add(p.bar, clamp01(S("BarItemChance")) * double);
    return { ms: hits * ticked(interval(p.iv, S)), out: out.list(), in: [] };
  },

  // Entities.Woodcutting/WoodcuttingActionStats.cs and WoodcuttingActionComponent.cs. A cycle is
  // one tree. A hit does 1 damage; while more than 1 health is left it can cut the tree at once
  // (InstantCutChance), or hit a weak spot (3 + 10% of max health) and do double damage.
  // On-hit items roll every hit, on-cut items and the log when the tree falls. Overgrowth
  // effects aren't modelled.
  WoodcuttingRecipe(p, S) {
    const health = Math.max(1, int(Math.ceil((p.hp + S("FlatMaxHealth")) * (1 + S("PercentMaxHealth")))));
    const instant = clamp01(S("InstantCutChance")), weak = clamp01(S("WeakSpotChance")), dd = clamp01(S("DoubleDamageChance"));
    const weakDamage = 3 + int(0.1 * health);
    const hitsFrom = [0, 1]; // expected hits to fell a tree with h health left
    const at = (h) => hitsFrom[Math.max(0, h)];
    for (let h = 2; h <= health; h++) {
      const rest = (1 - weak) * ((1 - dd) * at(h - 1) + dd * at(h - 2)) + weak * ((1 - dd) * at(h - weakDamage) + dd * at(h - 2 * weakDamage));
      hitsFrom.push(1 + (1 - instant) * rest);
    }
    const hits = hitsFrom[health];
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    const extras = (list, times, flatChance, pctChance, flatQty) => {
      for (const [item, q, c] of list ?? []) {
        const x = { Item: item };
        out.add(item, times * clamp01((c + S(flatChance, x)) * (1 + S(pctChance, x))) * (q + int(S(flatQty, x))) * double);
      }
    };
    extras(p.hit, hits, "FlatOnHitItemChance", "PercentOnHitItemChance", "FlatOnHitItemQuantity");
    extras(p.cut, 1, "FlatOnCutItemChance", "PercentOnCutItemChance", "FlatOnCutItemQuantity");
    out.add(p.prod[0], (p.prod[1] + int(S("FlatProductQuantity"))) * double);
    return { ms: hits * ticked(interval(p.iv, S)), out: out.list(), in: [] };
  },

  // Entities.Fishing/FishingActionStats.cs and FishingActionComponent.ActionTimerFiredHandler:
  // the interval is rolled between its min and max. A catch is a fish with FishChance (or a
  // junk reroll), a weighted pick with a rolled quantity; otherwise one junk item, which
  // JunkToGP turns into that share of its sell price. Special products are tried in order of
  // chance and the first to land is the only one, with a second go on SecondSpecialItemChance.
  // No bait and no priority product.
  FishingRecipe(p, S, env) {
    let lo = interval(p.min, S, "FlatMinInterval", "PercentMinInterval"), hi = interval(p.max, S, "FlatMaxInterval", "PercentMaxInterval");
    if (hi < lo) hi = lo;
    const double = 1 + clamp01(S("DoublingChance"));
    const fishChance = clamp01((p.fc + S("FlatFishChance")) * (1 + S("IncreasedFishChance")));
    const fish = fishChance + (1 - fishChance) * clamp01(S("JunkRerollChance"));
    const out = bag();
    const weight = p.fish.reduce((a, f) => a + f[1], 0);
    for (const [item, w, qmin, qmax] of p.fish) out.add(item, fish * (w / weight) * mid(qmin, qmax) * double);
    if (p.junk && fish < 1) {
      const toGp = S("JunkToGP");
      if (toGp > 0) out.add("$GoldPieces", (1 - fish) * double * env.sell(p.junk) * toGp);
      else out.add(p.junk, (1 - fish) * double);
    }
    const special = bag();
    let none = 1;
    for (const [item, q, c] of [...(p.sp ?? [])].sort((a, b) => a[2] - b[2])) {
      const chance = clamp01(c + S("FlatSpecialProductChance") + c * S("IncreasedSpecialProductChance"));
      special.add(item, none * chance * (q + int(S("FlatSpecialProductQuantity"))) * double);
      none *= 1 - chance;
    }
    const again = 1 + (1 - none) * clamp01(S("SecondSpecialItemChance"));
    for (const [item, qty] of special.list()) out.add(item, qty * again);
    return { ms: mid(ticked(lo), ticked(hi)), out: out.list(), in: [] };
  },

  // Entities.Thieving/ThievingActionStats.cs and ThievingActionComponent.cs. A cycle is a full
  // run of MaxStages. SuccessChance = (100 + Stealth) / (100 + Perception). A success rolls the
  // currency, common and rare loot and moves on a stage (two with SkipStageChance); a failure
  // costs the interval and, unless StunAvoidanceChance, the stun. Item quantities are
  // floor(quantity * (1 + Fortune / 100)), then doubled. The last stage adds one pick from the
  // completion table. SameAreaPickpocketChance isn't modelled.
  ThievingRecipe(p, S, env) {
    const stealth = Math.max(Math.floor((env.level + S("FlatStealth")) * (1 + S("PercentStealth"))), 0);
    const perception = Math.max(Math.floor((p.pc + S("FlatPerception")) * (1 + S("PercentPerception"))), 0);
    const success = Math.min(1, (100 + stealth) / (100 + perception));
    const stages = Math.max(1, p.st + int(S("FlatStages")));
    const wins = firesWithSkip(stages, clamp01(S("SkipStageChance")));
    const iv = ticked(interval(p.iv, S));
    const stun = ticked(Math.floor((p.stun + S("FlatStunInterval")) * (1 + S("PercentStunInterval"))));
    const ms = success > 0 ? wins * (iv / success + (1 / success - 1) * (1 - clamp01(S("StunAvoidanceChance"))) * stun) : Infinity;
    const fortune = 1 + (S("FlatFortune") + (success < 1 ? S("FlatFortuneUnderSuccess") : 0)) / 100;
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag();
    const table = (list, times) => {
      const weight = (list ?? []).reduce((a, d) => a + d[1], 0);
      for (const [item, w, qmin, qmax] of list ?? []) out.add(item, times * (w / weight) * meanFloor(qmin, qmax, fortune) * double);
    };
    if (p.cur) {
      const flat = S("FlatCurrencyReward"), pct = S("PercentCurrencyReward");
      const amount = (q) => Math.max(0, Math.floor((q + flat) * (1 + pct)));
      out.add(`$${p.cur[0]}`, wins * clamp01(p.cc * (1 + S("PercentCurrencyLootChance"))) * mid(amount(p.cur[1]), amount(p.cur[2])));
    }
    table(p.common, wins * clamp01(p.mc * (1 + S("PercentCommonLootChance"))));
    table(p.rare, wins * clamp01(p.rc * (1 + S("PercentRareLootChance"))));
    table(p.done, 1);
    return { ms, out: out.list(), in: [], success };
  },

  // Entities.Hunting/HuntingActionStats.cs, HuntingActionComponent.cs and ActiveHuntingAnimal.cs.
  // One catch: survey until a track is found (the third survey always finds one), follow the
  // tracking steps (two at once with SkipTrackingStepChance while more than one is left), then
  // a trapping interval and the attempt. A failed attempt adds the minimum tracking steps
  // again, unless TrappingReattemptChance, and another trapping interval. Every attempt uses a
  // trap unless PreservationChance. Products are scaled by the animal's size (journal level 0),
  // doubled, and doubled again for a rare species, which also adds its own products.
  // The trap's own bonuses, bait, and the journal's level bonuses aren't switched on here.
  HuntingAnimal(p, S) {
    const range = (lo, hi, kind) => {
      const flat = S(`Flat${kind}Interval`), pct = S(`Percent${kind}Interval`);
      let a = Math.floor((lo + S(`FlatMin${kind}Interval`) + flat) * (1 + S(`PercentMin${kind}Interval`) + pct));
      let b = Math.floor((hi + S(`FlatMax${kind}Interval`) + flat) * (1 + S(`PercentMax${kind}Interval`) + pct));
      if (b < a) b = a;
      return mid(ticked(a), ticked(b));
    };
    const trackMs = range(p.track[0], p.track[1], "Tracking"), trapMs = range(p.trap[0], p.trap[1], "Trapping");
    const surveyMs = ticked(Math.floor((p.survey + S("FlatSurveyInterval")) * (1 + S("PercentSurveyInterval"))));
    const found = clamp01(p.tc + S("FlatTrackingSuccessChance") + p.tc * S("IncreasedTrackingSuccessChance"));
    const caught = clamp01(p.pc + S("FlatTrappingSuccessChance") + p.pc * S("IncreasedTrappingSuccessChance"));
    if (!(caught > 0)) return { ms: Infinity, out: [], in: [] };
    const rare = p.rc > 0 ? clamp01(p.rc + S("FlatRareSpeciesChance") + p.rc * S("IncreasedRareSpeciesChance")) : 0;
    const flatSteps = S("FlatTrackingSteps");
    let minSteps = Math.max(1, int(p.steps[0] + S("FlatMinTrackingSteps") + flatSteps)), maxSteps = Math.max(1, int(p.steps[1] + S("FlatMaxTrackingSteps") + flatSteps));
    if (maxSteps < minSteps) maxSteps = minSteps;
    const skip = clamp01(S("SkipTrackingStepChance"));
    let first = 0;
    for (let n = minSteps; n <= maxSteps; n++) first += firesWithSkip(n, skip);
    first /= maxSteps - minSteps + 1;
    const attempts = 1 / caught, retrack = (1 - clamp01(S("TrappingReattemptChance"))) * firesWithSkip(minSteps, skip);
    const surveys = 1 + (1 - found) + (1 - found) ** 2;
    const ms = surveys * surveyMs + (first + (attempts - 1) * retrack) * trackMs + attempts * trapMs;
    const double = 1 + clamp01(S("DoublingChance"));
    const out = bag(), used = bag();
    for (const [item, q, c] of p.out) {
      const x = { Item: item };
      const qty = Math.max(1, int((q + S("FlatProductQuantity", x)) * (1 + S("PercentProductQuantity", x))));
      // floor(max(1, qty * size) * 1 or 2 or 4): doubling and a rare species each double it.
      const both = double - 1;
      const sized = (mult) => sizeMean(qty, mult);
      out.add(item, clamp01(c) * ((1 - rare) * ((1 - both) * sized(1) + both * sized(2)) + rare * ((1 - both) * sized(2) + both * sized(4))));
    }
    for (const [item, q, c, share] of p.rare ?? []) out.add(item, rare * share * clamp01(c) * ((1 - (double - 1)) * Math.floor(q) + (double - 1) * Math.floor(q * 2)));
    for (const [item, q, c] of p.sv ?? []) {
      // Only one surveying product is given per catch: the chance of at least one over its surveys.
      const none = found * (1 - c) + (1 - found) * found * (1 - c) ** 2 + (1 - found) ** 2 * (1 - c) ** 3;
      const qty = Math.max(1, int((q + S("FlatProductQuantity", { Item: item })) * (1 + S("PercentProductQuantity", { Item: item }))));
      out.add(item, (1 - none) * ((1 - (double - 1)) * qty + (double - 1) * qty * 2));
    }
    if (p.trapItem) used.add(p.trapItem, attempts * (1 - clamp01(S("PreservationChance"))));
    return { ms, out: out.list(), in: used.list() };
  },

  // Entities.Farming/FarmingActionStats.cs and ActiveFarmingPlot.cs: per plot, harvested and
  // replanted straight away, no disease or pests. Seeds are kept with PreservationChance.
  FarmingRecipe(p, S) {
    const x = { Item: p.prod[0] };
    const qty = Math.max(1, int((p.prod[1] + S("FlatProductQuantity", x)) * (1 + S("PercentProductQuantity", x))));
    const regrows = int(Math.max(0, p.regrows + S("FlatRegrows")));
    const grow = interval(p.iv, S), regrow = Math.floor((p.regrow + S("FlatInterval")) * (1 + S("PercentInterval")));
    return { ms: grow + regrows * regrow, out: [[p.prod[0], qty * (1 + regrows)]], in: costs(p, S, clamp01(S("PreservationChance"))) };
  },

  // Components.CombatLoot/CombatLootComponent.ProvideDrops: one ItemDoublingChance roll doubles
  // every item of a kill, buriable items double again with BuriableDoublingChance, currencies
  // with CurrencyDoublingChance. The cycle has no time: the page asks for kills per hour.
  Drops(p, S, env) {
    const items = 1 + clamp01(S("ItemDoublingChance")), bones = 1 + clamp01(S("BuriableDoublingChance")), coins = 1 + clamp01(S("CurrencyDoublingChance"));
    const out = bag();
    for (const [key, q] of p.out) out.add(key, q * (key.startsWith("$") ? coins : items * (env.buriable(key) ? bones : 1)));
    return { ms: 0, out: out.list(), in: [] };
  },
};

// Mean hits to break a rock whose progress starts at `start` (see MiningRecipe above).
export function miningHits(chance, start = 0) {
  if (!(chance > 0)) return Infinity;
  let progress = start, alive = 1, mean = 0;
  for (let k = 1; k < 100000; k++) {
    const next = progress + chance;
    if (next >= 0.9999 || chance >= 1) return mean + alive * k;
    mean += alive * chance * k;
    alive *= 1 - chance;
    progress = next;
  }
  return Infinity;
}

// Hunting: mean of floor(max(1, quantity * size) * mult), at least 1, where size is the mean
// of two uniform rolls in 0.5..1.3 (HuntingAnimalJournalEntry.GenerateStatEntry at level 0).
const sizeCache = new Map();
function sizeMean(qty, mult) {
  const key = `${qty}|${mult}`;
  if (sizeCache.has(key)) return sizeCache.get(key);
  const N = 120;
  let sum = 0;
  for (let a = 0; a < N; a++) {
    for (let b = 0; b < N; b++) {
      const size = (0.5 + (0.8 * (a + 0.5)) / N + 0.5 + (0.8 * (b + 0.5)) / N) / 2;
      sum += Math.max(1, Math.floor(Math.max(1, qty * size) * mult));
    }
  }
  sizeCache.set(key, sum / (N * N));
  return sum / (N * N);
}
