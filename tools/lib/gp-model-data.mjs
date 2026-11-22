// The modifier side of the gp/hour data: for every row the raw recipe values (`p`), its stats
// class (`cls`) and modifier context (`x`), and `mods`, every source of a modifier that changes
// what a row gives, uses or takes. site/public/gp/gp-model.js works a row out from these with
// the sources the visitor switched on; that file names the decompiled code each formula is from.
//
// Called by tools/lib/gp.mjs once its rows are built. The rows keep their base `out`, `in` and
// `ms`: checkBase() below works every row out through the model with nothing switched on and
// compares, so a formula that drifts from the base numbers shows up when the data is built.
//
// A source: { id, k (kind), n, i, t + tid (its database page), for: [skills], d: [text],
//             c: [{ s: "Class.Stat", v, x: context }], g: [{ s: stat group, v }],
//             slot / pick: only one source with the same value can be on at a time }
//
// A modifier's context (`x`) is the game's LocalContext with ids shortened; the component
// becomes "<Entity>.<Component>". Modifiers/ModifierQuery.Matches: it applies to a query whose
// context holds every one of those objects.

import { MODELS, modifiers } from "../../site/public/gp/gp-model.js";

const short = (id) => (typeof id === "string" ? id.replace(/^[^:]+:/, "") : id);
const words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase();

// Row type -> stats class, the component its modifiers name, and the context objects of a row.
const TYPES = {
  ArtisanRecipe: { cls: "ArtisanAction", x: (o) => ({ Recipe: o.Id, Category: short(o.Category), Subcategory: short(o.Subcategory) }) },
  CookingRecipe: { cls: "CookingAction", x: (o) => ({ Recipe: o.Id, Category: short(o.Category) }) },
  FiremakingRecipe: { cls: "FiremakingAction", x: (o) => ({ Recipe: o.Id }) },
  MiningRecipe: { cls: "MiningAction", x: (o) => ({ Recipe: o.Id, Category: short(o.Category) }) },
  WoodcuttingRecipe: { cls: "WoodcuttingAction", x: (o) => ({ Recipe: o.Id, Category: short(o.Category) }) },
  FishingRecipe: { cls: "FishingAction", x: (o) => ({ Recipe: o.Id, Location: short(o.Location) }) },
  ThievingRecipe: { cls: "ThievingAction", x: (o) => ({ Recipe: o.Id, RecipeType: short(o.RecipeType), Category: short(o.Category) }) },
  HuntingAnimal: { cls: "HuntingAction", x: (o) => ({ Animal: o.Id, Location: short(o.Location), Tool: short(o.Tool), TrapType: short(o.TrapType) }) },
  FarmingRecipe: { cls: "FarmingAction", component: "Passive", x: (o) => ({ Recipe: o.Id, Category: short(o.Category) }) },
  Enemy: { cls: "CombatLoot", component: "Loot", model: "Drops" },
  Dungeon: { cls: "CombatLoot", component: "Loot", model: "Drops" },
};
const CLASSES = new Set(Object.values(TYPES).map((t) => t.cls));
// Stats of those classes that change nothing the page shows (XP, damage taken, unlocks…).
const IGNORED = /^(FarmingAction\.(Flat(Disease|Pest)Protection|PercentAutomationCost|CompostPreservationChance|PercentBonusesWhileGrowing|DoublingChance)|ThievingAction\.(DamageAvoidanceChance|SameAreaPickpocketChance)|WoodcuttingAction\.ApplicationChance)$/;

const drop = (d) => [short(d.Item), d.Weight, d.MinQuantity, d.MaxQuantity];
const chance = (e) => [short(e.Item), e.Quantity, e.Chance ?? 1];
const uses = (ing) => [
  ...(ing?.Items ?? []).map((e) => [short(e.Item), e.Quantity]),
  ...(ing?.Currencies ?? []).map((e) => [`$${short(e.Currency)}`, e.Quantity]),
];

// The raw values of one row, per type (see the matching model in gp-model.js).
const PARAMS = {
  ArtisanRecipe: (o) => ({ iv: o.BaseInterval, st: Math.max(1, o.Steps ?? 1), out: (o.Products ?? []).map(chance), in: uses(o.Ingredients) }),
  CookingRecipe: (o) => ({ iv: o.BaseInterval, df: o.Difficulty, out: (o.Products ?? []).map(chance), in: uses(o.Ingredients) }),
  FiremakingRecipe: (o) => ({
    iv: o.BaseInterval, out: (o.Products ?? []).map(chance), in: uses(o.Ingredients),
    cur: o.CurrencyReward ? [short(o.CurrencyReward.Currency), o.CurrencyReward.Quantity] : null,
  }),
  MiningRecipe: (o) => ({
    iv: o.BaseInterval, bc: o.BaseProductChance, prod: [short(o.Product.Item), o.Product.Quantity],
    hit: (o.RandomProductsPerHit ?? []).map(chance), bar: short(o.BarItem) ?? null,
  }),
  WoodcuttingRecipe: (o) => ({
    iv: o.BaseInterval, hp: o.BaseMaxHealth, prod: [short(o.Product.Item), o.Product.Quantity],
    hit: (o.RandomProductsPerHit ?? []).map(chance), cut: (o.RandomProductsPerCut ?? []).map(chance),
  }),
  FishingRecipe: (o) => ({
    min: o.BaseMinInterval, max: o.BaseMaxInterval, fc: o.FishChance, junk: short(o.JunkItem) ?? null,
    fish: (o.RandomProducts ?? []).map(drop), sp: (o.SpecialProducts ?? []).map(chance),
  }),
  ThievingRecipe: (o) => ({
    iv: o.BaseInterval, pc: o.Perception, st: Math.max(1, o.Stages), stun: 2000, // ThievingActionComponent.BaseStunInterval
    cur: o.CurrencyReward ? [short(o.CurrencyReward.Currency), o.CurrencyReward.MinQuantity, o.CurrencyReward.MaxQuantity] : null,
    cc: o.BaseCurrencyLootChance, mc: o.BaseCommonLootChance, rc: o.BaseRareLootChance,
    common: (o.CommonDropTable ?? []).map(drop), rare: (o.RareDropTable ?? []).map(drop), done: (o.CompletionDropTable ?? []).map(drop),
  }),
  FarmingRecipe: (o) => ({
    iv: o.BaseInterval, regrows: o.Regrows || 0, regrow: o.RegrowInterval || 0,
    prod: [short(o.Product.Item), o.Product.Quantity], in: uses(o.Ingredients),
  }),
};

export function addModelData({ pkg, data, locked, nameOf, iconOf, note = () => {} }) {
  const O = pkg.Objects;
  const byId = (type) => new Map((O[type] ?? []).map((o) => [o.Id, o]));
  const objects = Object.fromEntries(Object.keys(TYPES).map((t) => [t, byId(t)]));

  // ---- rows ------------------------------------------------------------------------------------
  const locations = byId("HuntingLocation"), species = byId("HuntingAnimalSpecies");
  for (const row of data.rows) {
    const type = TYPES[row.t], o = objects[row.t]?.get(row.id);
    if (!type || !o) {
      note("gp row without a model", row.t, `${row.t}:${row.id}`);
      continue;
    }
    row.cls = type.cls;
    row.x = { Component: `${row.g}.${type.component ?? "Action"}`, ...(type.x?.(o) ?? {}) };
    for (const k of Object.keys(row.x)) if (row.x[k] == null) delete row.x[k];
    if (type.model === "Drops") row.p = { out: row.out };
    else if (row.t === "HuntingAnimal") {
      const weights = (o.RareSpecies ?? []).reduce((a, s) => a + s.Weight, 0);
      row.p = {
        track: [o.BaseMinTrackInterval, o.BaseMaxTrackInterval], trap: [o.BaseMinTrapInterval, o.BaseMaxTrapInterval],
        survey: locations.get(short(o.Location))?.BaseSurveyInterval ?? 0, steps: [o.BaseMinTrackingSteps, o.BaseMaxTrackingSteps],
        tc: o.BaseTrackSuccessChance, pc: o.BaseTrapSuccessChance, rc: o.RareSpecies?.length ? o.BaseRareSpeciesChance : 0,
        out: (o.Products ?? []).map(chance), sv: (o.SurveyingProducts ?? []).map(chance),
        rare: (o.RareSpecies ?? []).flatMap((s) => (species.get(short(s.Species))?.ExtraProducts ?? []).map((e) => [short(e.Item), e.Quantity, e.Chance, s.Weight / weights])),
        trapItem: row.in[0]?.[0] ?? null,
      };
    } else row.p = PARAMS[row.t](o);
    for (const k of Object.keys(row.p)) if (row.p[k] == null || (Array.isArray(row.p[k]) && !row.p[k].length)) delete row.p[k];
  }
  // Items a modifier can add to a row (stone, essence and bars while mining) and the buriable
  // mark the loot model needs.
  const itemById = byId("Item");
  const ensure = (key) => {
    const it = itemById.get(key);
    if (!it || data.items[key]) return;
    data.items[key] = { n: nameOf("Item", key), i: iconOf("Item", key), s: short(it.SellsFor?.Currency) === "GoldPieces" ? it.SellsFor.Quantity : 0 };
  };
  for (const e of [...(pkg.EntityConfig?.["MelvorBase:Mining"]?.StoneItems ?? []), ...(pkg.EntityConfig?.["MelvorBase:Mining"]?.EssenceItems ?? [])]) ensure(short(e.Id));
  for (const row of data.rows) if (row.p?.bar) ensure(row.p.bar);
  for (const [key, item] of Object.entries(data.items)) if (cap_(itemById.get(key) ?? {}, "Bury")) item.b = 1;
  data.cfg = {
    Mining: {
      stone: (pkg.EntityConfig?.["MelvorBase:Mining"]?.StoneItems ?? []).map((e) => short(e.Id)),
      essence: (pkg.EntityConfig?.["MelvorBase:Mining"]?.EssenceItems ?? []).map((e) => short(e.Id)),
    },
  };

  // ---- modifier sources --------------------------------------------------------------------------
  const skills = new Set(data.rows.map((r) => r.g));
  const left = new Map(); // why a modifier of a class the page models was left out -> count
  const leave = (why) => left.set(why, (left.get(why) ?? 0) + 1);
  // { Global, Component } bonuses -> { c, g, for, d }, or null when nothing in it changes a row.
  const compile = (bonuses) => {
    const c = [], g = [], on = new Set(), d = [];
    for (const m of bonuses?.Component ?? (Array.isArray(bonuses) ? bonuses : [])) {
      const cls = short(m.Stat?.StatsType);
      if (!CLASSES.has(cls)) continue;
      const stat = `${cls}.${m.Stat.Name}`;
      if (IGNORED.test(stat)) continue;
      if (m.Condition || m.Scaling || m.FromContext) {
        leave(m.Condition ? "has a condition" : m.Scaling ? "scales with a level" : "has a from-context");
        continue;
      }
      const x = {};
      for (const [k, v] of Object.entries(m.LocalContext ?? {})) {
        if (v == null) continue;
        x[k] = k === "Component" ? `${short(v.Entity)}.${v.Component}` : short(v);
      }
      const skill = x.Component?.split(".")[0];
      if (!skills.has(skill)) continue;
      c.push({ s: stat, v: m.Value, x });
      on.add(skill);
      d.push(describe(m.Stat.Name, m.Value, x));
    }
    for (const m of bonuses?.Global ?? []) {
      if (!/^Global(Flat|Percent)ActionInterval$/.test(m.StatGroup)) continue;
      g.push({ s: m.StatGroup, v: m.Value });
      for (const s of skills) if (s !== "Combat" && s !== "Farming") on.add(s);
      d.push(describe(m.StatGroup.replace(/^Global/, ""), m.Value, {}));
    }
    return c.length || g.length ? { ...(c.length ? { c } : {}), ...(g.length ? { g } : {}), for: [...on].sort(), d } : null;
  };
  // "+5% doubling chance (smelting)": the value, the stat's name in words, and whatever narrows it.
  const NAMED = { Recipe: null, Category: null, Subcategory: "RecipeSubcategory", Location: null, Item: "Item", Currency: "Currency", Animal: "HuntingAnimal", Tool: "HuntingTool", TrapType: "HuntingTrapType", RecipeType: "ThievingRecipeType", Plot: "FarmingPlot" };
  const lookup = (key, id) => {
    const types = NAMED[key] ? [NAMED[key]] : key === "Recipe"
      ? Object.keys(TYPES) : ["RecipeCategory", "MiningRecipeCategory", "WoodcuttingRecipeCategory", "FarmingCategory", "ThievingLocation", "FishingLocation", "HuntingLocation"];
    for (const t of types) if ((O[t] ?? []).some((o) => o.Id === id)) return nameOf(t, id);
    return words(id);
  };
  function describe(stat, value, x) {
    const percent = /Chance|Percent|Increased|JunkToGP/.test(stat);
    const n = percent ? `${Number((value * 100).toFixed(2))}%` : /Interval/.test(stat) ? `${Number((value / 1000).toFixed(2))}s` : `${Number(value.toFixed(2))}`;
    const name = words(stat.replace(/^(Flat|Percent|Increased)/, "")).replace(/^increase /, "");
    const only = Object.entries(x).filter(([k]) => k !== "Component").map(([k, id]) => lookup(k, id));
    return `${value > 0 ? "+" : ""}${n} ${name}${only.length ? ` (${only.join(", ")})` : ""}`;
  }

  const sources = [];
  const add = (kind, type, o, bonuses, more = {}) => {
    if (locked(type, o.Id)) return;
    const b = compile(bonuses);
    if (!b) return;
    sources.push({ id: `${type}:${o.Id}`, k: kind, t: type, tid: o.Id, n: nameOf(type, o.Id), i: iconOf(type, o.Id), ...more, ...b });
  };

  // Shop upgrades: bought once, on for good (Components.Shop).
  const subcategories = byId("ShopSubcategory");
  for (const o of O.ShopPurchase ?? []) add("shop", "ShopPurchase", o, o.Provides?.Bonuses, { sub: nameOf("ShopSubcategory", short(o.Subcategory)) ?? subcategories.get(short(o.Subcategory))?.Id });
  // Toolbelt items: each skill has its own slots, and a slot holds one item of its type
  // (Components.Toolbelt). `slot` is the slot type, so the page offers one item per slot.
  const slotTypes = byId("ToolbeltSlotType");
  for (const o of O.Item ?? []) {
    const cap = cap_(o, "Toolbelt");
    if (cap) add("toolbelt", "Item", o, cap.Bonuses, { slot: short(cap.FitsInSlot), sub: nameOf("ToolbeltSlotType", short(cap.FitsInSlot)) ?? slotTypes.get(short(cap.FitsInSlot))?.Id });
    const worn = cap_(o, "Equipment");
    if (worn) add("equipment", "Item", o, worn.Bonuses);
    const food = cap_(o, "Food");
    if (food) add("food", "Item", o, food.Bonuses?.Modifiers, { pick: "food" });
    const bait = cap_(o, "FishingBait");
    if (bait) add("bait", "Item", o, bait.Bonuses, { pick: "bait" });
  }
  for (const o of O.EquipmentSetBonus ?? []) {
    (o.Bonuses ?? []).forEach((b, i) => {
      const c = compile(b.Modifiers);
      if (c && !locked("EquipmentSetBonus", o.Id)) sources.push({ id: `EquipmentSetBonus:${o.Id}:${i}`, k: "set", t: "EquipmentSetBonus", tid: o.Id, n: `${nameOf("EquipmentSetBonus", o.Id)} (${b.ItemCount} pieces)`, i: iconOf("EquipmentSetBonus", o.Id), ...c });
    });
  }
  // Astrology nodes, grouped by their constellation.
  const constellationOf = new Map();
  for (const c of O.AstrologyConstellation ?? []) {
    for (const key of Object.keys(c)) if (/Nodes$/.test(key) && Array.isArray(c[key])) for (const n of c[key]) if (typeof n === "string") constellationOf.set(short(n), c);
  }
  for (const o of O.AstrologyNode ?? []) {
    const c = constellationOf.get(o.Id);
    add("astrology", "AstrologyNode", o, o.Bonuses, { sub: c ? nameOf("AstrologyConstellation", c.Id) : null, ...(c ? { n: `${nameOf("AstrologyConstellation", c.Id)} ${nameOf("AstrologyNode", o.Id)}` } : {}) });
  }
  for (const o of O.MasteryGuildBonus ?? []) add("guild", "MasteryGuildBonus", o, o.Rewards?.Bonuses);
  for (const o of O.Pet ?? []) add("pet", "Pet", o, o.Bonuses);
  for (const o of O.FiremakingBonfire ?? []) add("bonfire", "FiremakingBonfire", o, o.Bonuses, { pick: "bonfire" });
  // A crop that gives bonuses while it stands grown in a plot (Entities.Farming/ActiveFarmingPlot).
  for (const o of O.FarmingRecipe ?? []) if (o.BonusesWhenGrown) add("crop", "FarmingRecipe", o, o.BonusesWhenGrown);
  function cap_(o, name) {
    return Object.entries(o.Capabilities ?? {}).find(([k]) => short(k) === name)?.[1] ?? null;
  }

  // a later add() with the same n key wins over the spread default
  for (const s of sources) for (const k of Object.keys(s)) if (s[k] == null) delete s[k];
  // A skill can have more than one slot of the same type (two utility slots): how many.
  const slots = {};
  for (const cfg of Object.values(pkg.EntityConfig ?? {})) {
    const count = new Map();
    for (const e of cfg.ToolbeltSlots ?? []) {
      const type = short((O.ToolbeltSlot ?? []).find((t) => t.Id === short(e.Id))?.FitsType);
      if (type) count.set(type, (count.get(type) ?? 0) + 1);
    }
    for (const [type, n] of count) if (n > 1) slots[type] = Math.max(slots[type] ?? 0, n);
  }
  data.mods = { sources, slots };
  for (const [why, n] of left) note("gp modifier left out", why, `${n} modifiers`);
  return data;
}

// Every row through the model with nothing switched on, against the base numbers gp.mjs worked
// out its own way. Returns the mismatches as text.
export function checkBase(data) {
  const bad = [];
  const S = modifiers(data, new Map());
  const near = (a, b) => Math.abs(a - b) <= 2e-3 * Math.max(1e-6, Math.abs(b));
  for (const row of data.rows) {
    if (!row.p) continue;
    const type = TYPES[row.t];
    const env = { level: row.lv ?? 1, sell: (k) => data.items[k]?.s ?? 0, buriable: (k) => !!data.items[k]?.b, cfg: data.cfg[row.g] };
    const c = MODELS[type.model ?? row.t](row.p, S.stats(row), env);
    // Cooking's base `out` is what a success gives; thieving's base has no time of its own.
    const scale = row.cook != null ? c.success : 1;
    const want = new Map(row.out), got = new Map(c.out.map(([k, q]) => [k, q / scale]));
    for (const k of new Set([...want.keys(), ...got.keys()])) if (!near(got.get(k) ?? 0, want.get(k) ?? 0)) bad.push(`${row.t}:${row.id} out ${k}: model ${got.get(k) ?? 0}, base ${want.get(k) ?? 0}`);
    const used = new Map(row.in), uses = new Map(c.in);
    for (const k of new Set([...used.keys(), ...uses.keys()])) if (!near(uses.get(k) ?? 0, used.get(k) ?? 0)) bad.push(`${row.t}:${row.id} in ${k}: model ${uses.get(k) ?? 0}, base ${used.get(k) ?? 0}`);
    if (row.ms != null && !near(c.ms, row.ms)) bad.push(`${row.t}:${row.id} time: model ${c.ms}, base ${row.ms}`);
  }
  return bad;
}
