// Derived data for the hand-made item and skill pages: one row per skill action with its
// base numbers, where every item comes from and goes, and pre-resolved page blocks
// (equipment stats, mastery guild). Called by tools/build-db.mjs; the Worker only renders.
//
// Every number here is a BASE value: what the game computes with all modifier totals at 0.
// Each formula cites the decompiled file it was read from (extracted/decompiled/, under
// GamesByMalcs.Melvor2.*). If a game update changes one of those files, recheck the formula.
//
// Timers: TickTimer.MSToTicks rounds an interval to whole ticks (Core.TickTimer/TickTimer.cs).
// Every fixed base interval in the data is a multiple of 50 ms, which is a whole number of
// ticks, so no rounding is applied here; build-db reports any interval that isn't.

const HOUR = 3_600_000;
const short = (id) => String(id).replace(/^[^:]+:/, "");
const words = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Lists in an EntityConfig that hold a skill's actions. The object type of each entry comes
// from the resolved reference, so a new skill using one of these keys needs only a handler.
const ACTION_LISTS = ["Recipes", "GrainMillRecipes", "Animals", "Constellations", "Courses"];
const CATEGORY_LISTS = ["Categories", "Locations", "MillCategories"];

export function derive({ pkg, rows, refs, note }) {
  const info = new Map(); // "type\tid" -> row
  for (const r of rows) info.set(`${r.type}\t${r.id}`, r);
  const refAt = new Map(); // "type\tid\tpath" -> target row
  const refsFrom = new Map(); // "type\tid" -> [{path, row}]
  for (const r of refs) {
    const target = info.get(`${r.to_type}\t${r.to_id}`);
    if (!target) continue;
    const k = `${r.from_type}\t${r.from_id}`;
    refAt.set(`${k}\t${r.path}`, target);
    (refsFrom.get(k) ?? refsFrom.set(k, []).get(k)).push({ path: r.path, row: target });
  }
  // A compact link to the object a field refers to: {t, id, n, i, f}.
  const compact = (row) => (row ? { t: row.type, id: row.id, n: row.name, ...(row.icon ? { i: row.icon } : {}), ...(row.flags ? { f: row.flags } : {}) } : null);
  const link = (from, path) => compact(refAt.get(`${from.type}\t${from.id}\t${path}`));
  const entry = (from, path, e, more = {}) => {
    const l = link(from, path);
    if (!l) return null;
    const q = e?.Quantity ?? e?.MinQuantity ?? null;
    const q2 = e?.MaxQuantity ?? null;
    return {
      ...l,
      ...(q !== null ? { q } : {}),
      ...(q2 !== null && q2 !== q ? { q2 } : {}),
      ...(typeof e?.Chance === "number" && e.Chance !== 1 ? { c: e.Chance } : {}),
      ...more,
    };
  };
  const list = (from, base, arr, field, more) => (arr ?? []).map((e, i) => entry(from, `${base}[${i}].${field}`, e, typeof more === "function" ? more(e) : more)).filter(Boolean);
  const ingredients = (from, o, base = "Ingredients") => [
    ...list(from, `${base}.Items`, o[base]?.Items, "Item"),
    ...list(from, `${base}.Currencies`, o[base]?.Currencies, "Currency"),
  ];
  // The level of `entity` a requirement list asks for (Requirements[] of type MelvorBase:Level).
  const levelOf = (reqs, entity) => {
    for (const r of reqs ?? []) if (short(r.Type) === "Level" && short(r.Data?.Component?.Entity ?? "") === entity) return r.Data.Level;
    return null;
  };

  // ---------------------------------------------------------------- skill actions
  //
  // A handler returns the base numbers of one action:
  //   xp           base XP per grant (ExperienceStats.ModifyBaseXP: (base + flat) * (1 + percent),
  //                Components.Experience/ExperienceStats.cs; base = the recipe's BaseExperience)
  //   interval     one timer interval, ms      intervalMax  when rolled in a range
  //   steps        timer intervals per XP grant, when that's a fixed number
  //   time         expected ms per XP grant    (xp_per_hour = xp * 3 600 000 / time)
  //   extra        type-specific numbers shown in the skill table
  //   inputs/outputs  item and currency lists
  const HANDLERS = {
    // Smithing, Crafting, Fletching, Runecrafting, Beastcrafting.
    // Components.ArtisanAction/ArtisanActionStats.cs: Interval = floor(BaseInterval * (1 + pct) + flat),
    // Steps = max(1, Steps + flat). ArtisanActionComponent.ActionTimerFiredHandler: each timer
    // fire does one step (RecipeHealth = Steps); on the last step the ingredients are taken
    // and the products and XP are given once. So one craft takes Steps * Interval.
    ArtisanRecipe(o, from) {
      const steps = Math.max(1, o.Steps ?? 1);
      return {
        xp: o.BaseExperience, interval: o.BaseInterval, steps, time: steps * o.BaseInterval,
        inputs: ingredients(from, o), outputs: list(from, "Products", o.Products, "Item"),
      };
    },
    // Entities.Cooking/CookingActionStats.cs: SuccessChance = clamp((69 + Proficiency) / (69 + Difficulty), 0, 1),
    // Proficiency = the player's Cooking level (+ flat). CookingActionComponent.ActionTimerFiredHandler:
    // one interval per attempt, ingredients are used either way, products and XP only on success.
    // Shown at the recipe's required level, the worst case for a player who can cook it.
    CookingRecipe(o, from, level) {
      const success = level === null ? null : clamp((69 + level) / (69 + o.Difficulty), 0, 1);
      return {
        xp: o.BaseExperience, interval: o.BaseInterval, time: success ? o.BaseInterval / success : null,
        extra: { difficulty: o.Difficulty, success },
        inputs: ingredients(from, o), outputs: list(from, "Products", o.Products, "Item"),
      };
    },
    // Entities.Firemaking/FiremakingActionStats.cs: Interval = floor((BaseInterval + flat) * (1 + pct)).
    // FiremakingActionComponent.AddRecipeRewards: every burn rolls each product's chance
    // separately, adds the currency reward and gives the XP.
    FiremakingRecipe(o, from) {
      const outputs = list(from, "Products", o.Products, "Item");
      const cur = entry(from, "CurrencyReward.Currency", o.CurrencyReward);
      if (cur) outputs.push(cur);
      return { xp: o.BaseExperience, interval: o.BaseInterval, time: o.BaseInterval, inputs: ingredients(from, o), outputs };
    },
    // Entities.Mining/MiningActionComponent.ActionTimerFiredHandler: every hit rolls
    // RockBreakChance (= BaseProductChance at base, MiningActionStats.cs). A failed roll adds
    // that chance to the rock's progress, and the rock also breaks once progress reaches
    // 0.9999. Ore and XP come only when the rock breaks, so the number of hits per ore is
    // random with a hard maximum; `hits` is its mean. RandomProductsPerHit roll on every hit.
    MiningRecipe(o, from) {
      const h = miningHits(o.BaseProductChance);
      const outputs = [entry(from, "Product.Item", o.Product)].filter(Boolean);
      outputs.push(...list(from, "RandomProductsPerHit", o.RandomProductsPerHit, "Item", { k: "per hit" }));
      return {
        xp: o.BaseExperience, interval: o.BaseInterval, time: h ? o.BaseInterval * h.mean : null,
        extra: { breakChance: o.BaseProductChance, hits: h?.mean ?? null, maxHits: h?.max ?? null },
        outputs,
      };
    },
    // Entities.Woodcutting/WoodcuttingActionComponent.ActionTimerFiredHandler: each hit does 1
    // damage (instant-cut, weak-spot and double-damage chances are modifier totals, 0 at base);
    // the log and XP come when the tree's health (WoodcuttingActionStats.MaxHealth =
    // ceil(BaseMaxHealth) at base) reaches 0. So one log takes BaseMaxHealth hits.
    WoodcuttingRecipe(o, from) {
      const hits = Math.ceil(o.BaseMaxHealth);
      const outputs = [entry(from, "Product.Item", o.Product)].filter(Boolean);
      outputs.push(...list(from, "RandomProductsPerHit", o.RandomProductsPerHit, "Item", { k: "per hit" }));
      outputs.push(...list(from, "RandomProductsPerCut", o.RandomProductsPerCut, "Item", { k: "per log" }));
      return { xp: o.BaseExperience, interval: o.BaseInterval, steps: hits, time: hits * o.BaseInterval, outputs };
    },
    // Entities.Fishing/FishingActionComponent.cs: RollTimerInterval = uniform between the min
    // and max interval, so the mean is their midpoint. Every catch gives the XP, fish or junk.
    // A catch is a fish with FishChance (a weighted pick from RandomProducts), otherwise the
    // junk item; SpecialProducts roll on top, each with its own chance.
    FishingRecipe(o, from) {
      const total = (o.RandomProducts ?? []).reduce((a, p) => a + p.Weight, 0);
      const outputs = list(from, "RandomProducts", o.RandomProducts, "Item", (p) => ({ c: (o.FishChance * p.Weight) / total }));
      const junk = entry(from, "JunkItem", { Quantity: 1 }, { c: 1 - o.FishChance, k: "junk" });
      if (junk && o.FishChance < 1) outputs.push(junk);
      outputs.push(...list(from, "SpecialProducts", o.SpecialProducts, "Item", { k: "special" }));
      const mean = (o.BaseMinInterval + o.BaseMaxInterval) / 2;
      return {
        xp: o.BaseExperience, interval: o.BaseMinInterval, intervalMax: o.BaseMaxInterval, time: mean,
        extra: { fishChance: o.FishChance }, outputs,
      };
    },
    // Entities.Thieving/ThievingActionStats.cs: SuccessChance = min(1, (100 + Stealth) / (100 + Perception)),
    // Stealth = the player's Thieving level at base. ThievingActionComponent.ActionTimerFiredHandler:
    // a success advances one stage, and the XP comes after the last stage; a failure costs the
    // interval plus a stun of BaseStunInterval (2000 ms) and deals Damage. Loot rolls on each
    // successful stage. So the expected time per stage is interval / s + (1 / s - 1) * 2000.
    // Shown at the target's required level.
    ThievingRecipe(o, from, level) {
      const STUN = 2000; // ThievingActionComponent.BaseStunInterval
      const success = level === null ? null : Math.min(1, (100 + level) / (100 + o.Perception));
      const stages = Math.max(1, o.Stages);
      const outputs = [];
      const cur = entry(from, "CurrencyReward.Currency", o.CurrencyReward, { c: o.BaseCurrencyLootChance });
      if (cur && o.BaseCurrencyLootChance > 0 && o.CurrencyReward.MaxQuantity > 0) outputs.push(cur);
      return {
        xp: o.BaseExperience, interval: o.BaseInterval, steps: stages,
        time: success ? stages * (o.BaseInterval / success + (1 / success - 1) * STUN) : null,
        extra: {
          perception: o.Perception, success, damage: o.Damage, stun: STUN,
          commonChance: o.BaseCommonLootChance, rareChance: o.BaseRareLootChance,
          common: (o.CommonDropTable ?? []).length, rare: (o.RareDropTable ?? []).length,
        },
        outputs,
      };
    },
    // Entities.Astrology/AstrologyActionComponent.cs: each interval adds study knowledge and
    // gives the XP. AstrologyActionStats.cs: Interval = floor((BaseInterval + flat) * (1 + pct)).
    AstrologyConstellation(o) {
      return { xp: o.BaseExperience, interval: o.BaseInterval, time: o.BaseInterval, extra: { knowledge: o.BaseKnowledge } };
    },
    // Entities.Farming/ActiveFarmingPlot.cs: a planted plot grows for Interval
    // (FarmingActionStats.cs: floor((BaseInterval + flat) * (1 + pct))) and the XP is given on
    // Harvest(). Plots grow in parallel, so there is no single XP/hour figure.
    FarmingRecipe(o, from) {
      return {
        xp: o.BaseExperience, interval: o.BaseInterval,
        extra: { regrows: o.Regrows || null, regrowInterval: o.RegrowInterval || null },
        inputs: ingredients(from, o), outputs: [entry(from, "Product.Item", o.Product)].filter(Boolean),
      };
    },
    // Entities.Farming/FarmingGrainMillComponent.cs: XP per milled batch; the mill's interval
    // belongs to the mill (GrainMillStats.cs), not the recipe, so no time is shown.
    GrainMillRecipe(o, from) {
      return { xp: o.BaseExperience, inputs: ingredients(from, o), outputs: [entry(from, "Product.Item", o.Product)].filter(Boolean) };
    },
    // Entities.Herblore/HerbloreActionStats.cs: Interval = preparing + heating + stirring +
    // bottling * 10 (the game's own total for one brew). The brew loop isn't modelled, so no XP/hour.
    HerbloreRecipe(o, from) {
      const total = o.BasePreparingInterval + o.BaseHeatingInterval + o.BaseStirringInterval + o.BaseBottlingInterval * 10;
      return { xp: o.BaseExperience, interval: total, inputs: ingredients(from, o), outputs: list(from, "Products", o.Products, "Item") };
    },
    // Entities.Ranching/ActiveRanchingEnclosure.cs: the XP is given when an animal is added to
    // an enclosure. Products come every ProductInterval per animal; it isn't a timed loop.
    RanchingAnimal(o, from) {
      return {
        xp: o.BaseExperience, interval: o.ProductInterval,
        inputs: ingredients(from, o, "PurchaseCosts"), outputs: list(from, "Products", o.Products, "Item"),
      };
    },
    // Entities.Agility/ActiveAgilityCoursePath.cs: a run attempts the path's obstacles in order,
    // one timer interval each (AgilityActionStats.cs: the obstacle's BaseInterval before
    // modifiers). OnPathCompletion gives the path's BaseExperience and the course's rewards
    // after the last obstacle. A failed obstacle (OnObstacleFailed) deals its damage and sends
    // you back to the first one. ActiveAgilityObstacle.GetSuccessChance: 0.95 ^ (d / 2) with
    // d = max(0, difficulty - technique level + 1), so 100% once the technique's level is
    // above the difficulty; traps are AgilityActionComponent.BaseTrapSuccessChance (80%) at
    // any level. Technique levels aren't the skill's level, so the time shown is a run where
    // only the traps can fail: with success p_i and interval t_i per obstacle, the expected
    // time per completion is sum(t_i * prod(p_j, j < i)) / prod(p_j).
    // The row is the course's first path; every path is in extra.paths.
    AgilityCourse(o, from) {
      const TRAP = 0.8;
      const paths = (o.Paths ?? []).map((_, i) => {
        const path = refAt.get(`${from.type}\t${from.id}\tPaths[${i}]`);
        if (!path) return null;
        const self = { type: path.type, id: path.id };
        const obstacles = (path.data.Obstacles ?? []).map((_, j) => refAt.get(`${path.type}\t${path.id}\tObstacles[${j}]`)?.data).filter(Boolean);
        let reach = 1, spent = 0, clean = 0;
        for (const ob of obstacles) {
          spent += ob.BaseInterval * reach;
          clean += ob.BaseInterval;
          if (ob.IsTrap) reach *= TRAP;
        }
        return {
          n: path.name, xp: path.data.BaseExperience, techXp: o.GivesTechniqueXP ? path.data.BaseTechniqueExperience : null,
          obstacles: obstacles.length, traps: obstacles.filter((ob) => ob.IsTrap).length,
          difficulty: Math.max(0, ...obstacles.filter((ob) => !ob.IsTrap).map((ob) => ob.Difficulty)),
          damage: Math.max(0, ...obstacles.map((ob) => ob.Damage ?? 0)),
          clean, time: obstacles.length ? spent / reach : null,
          products: list(self, "RandomObstacleProducts", path.data.RandomObstacleProducts, "Item"),
        };
      }).filter(Boolean);
      const first = paths[0];
      // GrantTimedCompletionRewards: the tiers go from the shortest time up; the first one the
      // run's time is within rolls its chance, and that roll is the only one.
      const secs = (ms) => `${Number((ms / 1000).toFixed(2))}s`;
      const timed = (o.TimedCompletionRewards ?? []).flatMap((t, i) =>
        list(from, `TimedCompletionRewards[${i}].Items`, t.Items, "Item", { c: t.Chance, k: `run within ${secs(t.TimeInMS)}` }));
      return {
        xp: first?.xp ?? null, interval: first?.clean ?? null, steps: first?.obstacles ?? null, time: first?.time ?? null,
        extra: first && {
          difficulty: first.difficulty, traps: first.traps, damage: first.damage, techXp: first.techXp,
          paths: paths.map(({ products, ...p }) => p),
        },
        inputs: ingredients(from, o, "EntryCost"),
        outputs: [...ingredients(from, o, "CompletionRewards"), ...(first?.products ?? []), ...timed],
      };
    },
    // Hunting is a multi-stage loop (survey, track, trap) with success chances; only the
    // data values are listed, with the trap interval range.
    HuntingAnimal(o, from) {
      return {
        xp: o.BaseExperience, interval: o.BaseMinTrapInterval, intervalMax: o.BaseMaxTrapInterval,
        extra: { trackChance: o.BaseTrackSuccessChance, trapChance: o.BaseTrapSuccessChance },
        outputs: list(from, "Products", o.Products, "Item"),
      };
    },
  };

  const actions = [];
  const itemLinks = [];
  const pushLink = (item, dir, kind, src, more = {}) => {
    itemLinks.push({
      item, dir, kind, src_type: src.type, src_id: src.id, src_name: src.name, src_icon: src.icon, src_flags: src.flags || null,
      entity: null, level: null, qty_min: null, qty_max: null, chance: null, weight: null, detail: null, ...more,
    });
  };

  for (const ent of rows.filter((r) => r.type === "Entity")) {
    const from = { type: "Entity", id: ent.id };
    const catOrder = new Map(); // "type\tid" -> position
    for (const key of CATEGORY_LISTS) {
      const arr = Array.isArray(ent.data[key]) ? ent.data[key] : [];
      arr
        .map((e, i) => ({ p: e.Priority ?? 0, i }))
        .sort((a, b) => a.p - b.p || a.i - b.i)
        .forEach(({ i }, pos) => {
          const c = refAt.get(`Entity\t${ent.id}\t${key}[${i}].Id`);
          if (c && !catOrder.has(`${c.type}\t${c.id}`)) catOrder.set(`${c.type}\t${c.id}`, catOrder.size);
        });
    }
    let sort = 0;
    for (const key of ACTION_LISTS) {
      const arr = Array.isArray(ent.data[key]) ? ent.data[key] : [];
      const ordered = arr.map((e, i) => ({ p: e.Priority ?? 0, i })).sort((a, b) => a.p - b.p || a.i - b.i);
      for (const { i } of ordered) {
        const row = refAt.get(`Entity\t${ent.id}\t${key}[${i}].Id`);
        if (!row) continue;
        const handler = HANDLERS[row.type];
        if (!handler) {
          note("no action handler", `${row.type} (in ${ent.id}.${key})`, `${row.type}:${row.id}`);
          continue;
        }
        const o = row.data;
        const self = { type: row.type, id: row.id };
        const level = levelOf(o.Requirements, ent.id);
        const a = handler(o, self, level);
        const cat = refAt.get(`${row.type}\t${row.id}\tCategory`) ?? refAt.get(`${row.type}\t${row.id}\tLocation`) ?? null;
        const time = a.time ?? null;
        for (const ms of [a.interval, a.intervalMax]) {
          if (typeof ms === "number" && ms % 50 !== 0) note("interval not a whole number of ticks", row.type, `${row.type}:${row.id} ${ms} ms`);
        }
        const action = {
          entity: ent.id, type: row.type, id: row.id, name: row.name, icon: row.icon, flags: row.flags || null,
          cat_type: cat?.type ?? null, cat_id: cat?.id ?? null, cat_name: cat?.name ?? null,
          cat_order: cat ? catOrder.get(`${cat.type}\t${cat.id}`) ?? 9999 : 9999, sort: sort++,
          level, xp: a.xp ?? null, interval_ms: a.interval ?? null, interval_max_ms: a.intervalMax ?? null,
          // Demo-locked actions carry placeholder numbers (1 XP, 10 s): no rate for those.
          steps: a.steps ?? null, time_ms: time, xp_per_hour: time && a.xp && !/demo-locked/.test(row.flags ?? "") ? (a.xp * HOUR) / time : null,
          extra: a.extra ?? null, inputs: a.inputs ?? [], outputs: a.outputs ?? [],
        };
        actions.push(action);
        // Item pages: what this action makes and uses, with enough to print one line.
        const facts = { xp: action.xp, interval: action.interval_ms, intervalMax: action.interval_max_ms, steps: action.steps, time, xph: action.xp_per_hour };
        const perItem = (side) => {
          const m = new Map();
          for (const e of side) if (e.t === "Item" && !m.has(e.id + (e.k ?? ""))) m.set(e.id + (e.k ?? ""), e);
          return [...m.values()];
        };
        for (const e of perItem(action.outputs)) {
          pushLink(e.id, "source", "action", row, {
            entity: ent.id, level, qty_min: e.q ?? null, qty_max: e.q2 ?? e.q ?? null, chance: e.c ?? null,
            detail: { ...facts, k: e.k ?? null, inputs: action.inputs },
          });
        }
        for (const e of perItem(action.inputs)) {
          pushLink(e.id, "use", "action", row, {
            entity: ent.id, level, qty_min: e.q ?? null, qty_max: e.q ?? null,
            detail: { ...facts, outputs: action.outputs.filter((x) => !x.k) },
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------- other item sources and uses
  // From the reference graph: [from type, path pattern, direction, kind].
  const LINK_RULES = [
    ["Enemy", /^Drops\./, "source", "drop"],
    ["Dungeon", /^Rewards\./, "source", "dungeon"],
    ["ThievingRecipe", /^(Common|Rare|Completion)DropTable\[/, "source", "thieving"],
    ["Item", /Openable\.(DropTable|AlwaysDrops)\[/, "source", "open"],
    ["ShopPurchase", /^Provides\.Items\[/, "source", "shop"],
    ["ShopPurchase", /^Costs\.Items\[/, "use", "shop"],
    ["ItemUpgrade", /^UpgradedItem$/, "source", "upgrade"],
    ["ItemUpgrade", /^Costs\.Items\[/, "use", "upgrade"],
    ["Quest", /^Rewards\.Items\[/, "source", "quest"],
    ["Quest", /Costs\.Items\[/, "use", "quest"],
    ["HuntingAnimalSpecies", /^ExtraProducts\[/, "source", "hunting"],
    ["HuntingAnimal", /^SurveyingProducts\[/, "source", "surveying"],
    ["HuntingAnimal", /^PreferredBait$/, "use", "bait"],
    ["MagicSpell", /^RuneCosts\[/, "use", "spell"],
    ["Imbuement", /^RuneCosts\[/, "use", "spell"],
    ["RanchingAnimal", /^(Eats|Treats)\[/, "use", "feed"],
    ["RanchingEnclosure", /^Costs\.Items\[/, "use", "build"],
    ["FarmingPlot", /^Costs\.Items\[/, "use", "build"],
    ["RanchingLand", /^Costs\.Items\[/, "use", "build"],
    ["FarmingRecipe", /^AutomationCosts\.Items\[/, "use", "automation"],
    ["EquipmentSetBonus", /^Items\[/, "use", "set"],
  ];
  const costsOf = (row, field = "Costs") => ingredients({ type: row.type, id: row.id }, row.data, field);
  for (const r of refs) {
    if (r.to_type !== "Item") continue;
    const rule = LINK_RULES.find(([t, re]) => t === r.from_type && re.test(r.path));
    if (!rule) continue;
    const src = info.get(`${r.from_type}\t${r.from_id}`);
    const [, , dir, kind] = rule;
    const more = { qty_min: r.qty_min, qty_max: r.qty_max, chance: r.chance, weight: r.weight };
    if (kind === "shop") {
      more.detail = dir === "source" ? { costs: costsOf(src) } : { gives: ingredients({ type: src.type, id: src.id }, src.data, "Provides") };
      more.level = null;
    } else if (kind === "upgrade") {
      more.detail = dir === "source" ? { costs: costsOf(src) } : { makes: link({ type: src.type, id: src.id }, "UpgradedItem") };
      if (dir === "source") more.qty_min = more.qty_max = src.data.QuantityPerUpgrade ?? 1;
    } else if (kind === "thieving") {
      more.detail = { table: r.path.replace(/DropTable.*/, "").toLowerCase() };
    } else if (kind === "drop" || kind === "dungeon" || kind === "open") {
      more.detail = { table: /Fixed|AlwaysDrops/.test(r.path) ? "always" : "table" };
      if (kind === "open" && more.detail.table === "table") {
        // One weighted pick per opening (Data.DropTables/WeightedTable): weight / total weight.
        const table = Object.entries(src.data.Capabilities ?? {}).find(([k]) => short(k) === "Openable")?.[1]?.DropTable ?? [];
        const total = table.reduce((a, d) => a + d.Weight, 0);
        if (total > 0 && typeof r.weight === "number") more.chance = r.weight / total;
      }
    } else if (kind === "feed") {
      more.detail = { as: r.path.startsWith("Treats") ? "treat" : "food" };
    }
    pushLink(r.to_id, dir, kind, src, more);
  }

  // ---------------------------------------------------------------- modifier descriptions
  const descriptions = modifierDescriber({ pkg, refAt, note });

  // ---------------------------------------------------------------- page data
  const pageData = [];

  // Items: what the game shows on an item's tooltip, pre-resolved.
  const reqText = (from, base, reqs) =>
    (reqs ?? []).map((r, i) => {
      const t = short(r.Type);
      if (t === "Level") {
        const e = link(from, `${base}[${i}].Data.Component.Entity`);
        return { text: `level ${r.Data.Level}`, ref: e };
      }
      const target = (refsFrom.get(`${from.type}\t${from.id}`) ?? []).find((x) => x.path.startsWith(`${base}[${i}].Data.`) && !x.path.endsWith("Component.Entity"));
      return { text: words(t).toLowerCase(), ref: compact(target?.row) };
    });
  const statValue = (statRow, v) => {
    const f = statRow?.data?.NumberFormat ?? "";
    if (f.includes("intervaltime")) return `${v / 1000}s`;
    if (f.includes(":P")) return `${Math.round(v * 1e4) / 100}%`;
    return v.toLocaleString("en-GB");
  };
  for (const row of rows.filter((r) => r.type === "Item")) {
    const from = { type: "Item", id: row.id };
    const caps = [];
    const C = row.data.Capabilities ?? {};
    const cap = (name) => C[`MelvorBase:${name}`] ?? Object.entries(C).find(([k]) => short(k) === name)?.[1];
    const capKey = (name) => Object.keys(C).find((k) => short(k) === name);
    const eq = cap("Equipment");
    if (eq) {
      const base = `Capabilities.${capKey("Equipment")}`;
      const facts = [];
      const slot = link(from, `${base}.Type`);
      if (slot) facts.push({ l: "slot", ref: slot });
      (eq.OccupiesSlots ?? []).forEach((_, i) => {
        const s = link(from, `${base}.OccupiesSlots[${i}]`);
        if (s) facts.push({ l: "also occupies", ref: s });
      });
      const w = cap("Weapon");
      if (w) {
        const wb = `Capabilities.${capKey("Weapon")}`;
        const wt = link(from, `${wb}.Type`);
        if (wt) facts.push({ l: "weapon type", ref: wt });
        const dt = link(from, `${wb}.DamageType`);
        if (dt) facts.push({ l: "damage type", ref: dt });
        (w.Elements ?? []).forEach((_, i) => {
          const e = link(from, `${wb}.Elements[${i}]`);
          if (e) facts.push({ l: "element", ref: e });
        });
        const ra = link(from, `${wb}.RequiredAmmoType`);
        if (ra) facts.push({ l: "uses ammo", ref: ra });
      }
      const ammo = link(from, `${base}.AmmoType`);
      if (ammo) facts.push({ l: "ammo type", ref: ammo });
      for (const r of reqText(from, `${base}.Requirements`, eq.Requirements)) facts.push({ l: "requires", ...r });
      const stats = [];
      (eq.Stats?.Stats ?? []).forEach((s, i) => {
        const st = refAt.get(`Item\t${row.id}\t${base}.Stats.Stats[${i}].Stat`);
        stats.push({ l: st?.name ?? words(short(s.Stat)), v: statValue(st, s.Value), ref: compact(st) });
      });
      for (const [field, label] of [["PowerRatings", "power rating"], ["ProtectionRatings", "protection rating"]]) {
        (eq.Stats?.[field] ?? []).forEach((s, i) => {
          const dt = link(from, `${base}.Stats.${field}[${i}].DamageType`);
          stats.push({ l: `${dt?.n ?? ""} ${label}`.trim(), v: s.Value.toLocaleString("en-GB") });
        });
      }
      caps.push({ title: "equipment", facts, stats, bonuses: descriptions.describe(from, `${base}.Bonuses`, eq.Bonuses) });
    }
    const tb = cap("Toolbelt");
    if (tb) {
      const base = `Capabilities.${capKey("Toolbelt")}`;
      const facts = [];
      const slot = link(from, `${base}.FitsInSlot`);
      if (slot) facts.push({ l: "toolbelt slot", ref: slot });
      for (const r of reqText(from, `${base}.Requirements`, tb.Requirements)) facts.push({ l: "requires", ...r });
      caps.push({ title: "toolbelt", facts, bonuses: descriptions.describe(from, `${base}.Bonuses`, tb.Bonuses) });
    }
    const food = cap("Food");
    if (food) {
      caps.push({
        title: "food",
        facts: [{ l: "base healing", text: `${food.BaseHealing.toLocaleString("en-GB")} hitpoints` }],
        // Food bonuses are wrapped: {Component, Modifiers: {Global, Component, CombatEffect}}.
        bonuses: descriptions.describe(from, `Capabilities.${capKey("Food")}.Bonuses.Modifiers`, food.Bonuses?.Modifiers),
      });
    }
    const bury = cap("Bury");
    if (bury?.CurrencyGain) {
      const cur = link(from, `Capabilities.${capKey("Bury")}.CurrencyGain.Currency`);
      caps.push({ title: "bury", facts: [{ l: "burying gives", text: `${bury.CurrencyGain.Quantity.toLocaleString("en-GB")}`, ref: cur }] });
    }
    for (const [name, title, field] of [["FishingBait", "fishing bait", "Bonuses"], ["Compost", "compost", "CompostModifierTemplate"], ["HuntingTrap", "hunting trap", "TrapBonuses"]]) {
      const c = cap(name);
      if (!c) continue;
      const base = `Capabilities.${capKey(name)}`;
      const facts = [];
      if (name === "HuntingTrap") {
        const tt = link(from, `${base}.TrapType`);
        if (tt) facts.push({ l: "trap type", ref: tt });
      }
      caps.push({ title, facts, bonuses: descriptions.describe(from, `${base}.${field}`, c[field]) });
    }
    const op = cap("Openable");
    if (op) {
      const base = `Capabilities.${capKey("Openable")}`;
      const total = (op.DropTable ?? []).reduce((a, d) => a + d.Weight, 0);
      // Components.ItemOpening: AlwaysDrops are given every time, plus one weighted pick
      // from DropTable (Data.DropTables/WeightedTable: chance = weight / total weight).
      const contents = [
        ...list(from, `${base}.AlwaysDrops`, op.AlwaysDrops, "Item", { k: "always" }),
        ...list(from, `${base}.DropTable`, op.DropTable, "Item", (d) => ({ c: d.Weight / total })),
      ];
      caps.push({ title: "opening it gives", contents });
    }
    const sells = row.data.SellsFor;
    const cur = link(from, "SellsFor.Currency");
    const data = { caps, ...(sells && sells.Quantity > 0 && cur ? { sells: { q: sells.Quantity, cur } } : {}) };
    if (caps.length || data.sells) pageData.push({ type: "Item", id: row.id, data });
  }

  // Skills: mastery guild ranks, bonuses and tasks.
  for (const ent of rows.filter((r) => r.type === "Entity")) {
    const from = { type: "Entity", id: ent.id };
    const cfg = ent.data;
    const listOf = (key) =>
      (Array.isArray(cfg[key]) ? cfg[key] : [])
        .map((e, i) => ({ p: e.Priority ?? 0, i }))
        .sort((a, b) => a.p - b.p || a.i - b.i)
        .map(({ i }) => refAt.get(`Entity\t${ent.id}\t${key}[${i}].Id`))
        .filter(Boolean);
    const ranks = listOf("MasteryGuildRanks")
      .map((r) => ({ ...compact(r), pct: r.data.PointPercentRequired }))
      .sort((a, b) => a.pct - b.pct);
    const bonuses = listOf("MasteryGuildBonuses").map((b) => {
      const self = { type: b.type, id: b.id };
      const rank = (b.data.Requirements ?? []).map((_, i) => link(self, `Requirements[${i}].Data.Rank`)).find(Boolean) ?? null;
      const rewards = b.data.Rewards ?? {};
      return {
        ...compact(b), rank,
        effects: descriptions.describe(self, "Rewards.Bonuses", rewards.Bonuses),
        items: ingredients(self, b.data, "Rewards"),
        text: typeof b.data.CustomDescription === "string" ? b.data.CustomDescription : null,
      };
    });
    const cats = listOf("MasteryGuildCategories").map((c) => ({ ...compact(c), points: c.data.BasePoints, tasks: [] }));
    const catById = new Map(cats.map((c) => [c.id, c]));
    for (const t of listOf("MasteryGuildTasks")) {
      const self = { type: t.type, id: t.id };
      const cat = link(self, "Category");
      const goals = [];
      for (const key of ["Goal", "ConditionGoal", "TriggerGoal"]) {
        const g = t.data[key];
        if (!g) continue;
        const d = g.Data ?? {};
        const targets = (refsFrom.get(`${t.type}\t${t.id}`) ?? [])
          .filter((x) => x.path.startsWith(`${key}.Data.`) && !x.path.includes(".Component.") && !x.path.includes("Conditions"))
          .map((x) => compact(x.row));
        // Goals count up to MaxProgress; condition goals compare a statistic or level.
        const amount = d.MaxProgress ?? d.Value ?? d.Level ?? d.MinimumCount ?? d.Count ?? d.MinDamage ?? null;
        let what = words(short(g.Type)).toLowerCase();
        if (short(g.Type) === "ItemStatistic" && d.Statistic) what = words(short(d.Statistic)).toLowerCase();
        if (short(g.Type) === "Level") {
          what = "reach level";
          const e = link(self, `${key}.Data.Component.Entity`);
          if (e) targets.push(e);
        }
        // Conditions narrow a goal, e.g. "enemy combat level 1–9" or "enemy using Ranged".
        const conds = (d.Conditions ?? []).map((c, i) => {
          const cd = c.Data ?? {};
          const who = (cd.Component?.Component ?? "").toLowerCase();
          const target = (refsFrom.get(`${t.type}\t${t.id}`) ?? []).find((x) => x.path.startsWith(`${key}.Data.Conditions[${i}].Data.`) && !x.path.includes(".Component."));
          const ct = short(c.Type);
          let text = words(ct).toLowerCase();
          if (ct === "EnemyCombatLevelCondition") text = `enemy combat level ${cd.MinCombatLevel}–${cd.MaxCombatLevel}`;
          else if (ct === "CharacterUsingCombatStyle" || ct === "CharacterUsingStance") text = `${who || "character"} using`;
          return { text, ref: compact(target?.row) };
        });
        goals.push({ what, amount, targets, ...(conds.length ? { conds } : {}) });
      }
      const entryT = { id: t.id, goals };
      (catById.get(cat?.id) ?? cats[0])?.tasks.push(entryT);
    }
    const used = cats.filter((c) => c.tasks.length);
    if (ranks.length > 1 || bonuses.length || used.length) {
      pageData.push({ type: "Entity", id: ent.id, data: { mastery: { ranks, bonuses, cats: used } } });
    }
  }

  // Every page: the game's text for each block of modifiers, by JSON path, so the generic
  // data view can show "+1% chance to double items in Smithing" instead of the raw modifier.
  // A block is a {Global, Component, CombatEffect} object or a bare list of component
  // modifiers. Stored as `mods` next to whatever else the page has.
  const isBlock = (v) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 3 && "Global" in v && "Component" in v && "CombatEffect" in v;
  const isModList = (v) => Array.isArray(v) && v.length > 0 && v.every((m) => m && typeof m === "object" && m.Stat && typeof m.Stat === "object" && "Value" in m && "LocalContext" in m);
  const byPage = new Map(pageData.map((p) => [`${p.type}\t${p.id}`, p]));
  for (const row of rows) {
    const from = { type: row.type, id: row.id };
    const mods = {};
    const walk = (v, path) => {
      if (isBlock(v) || isModList(v)) {
        const text = descriptions.describe(from, path, v);
        if (text.length) mods[path] = text;
        return;
      }
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
    };
    walk(row.data, "");
    if (!Object.keys(mods).length) continue;
    const k = `${row.type}\t${row.id}`;
    if (byPage.has(k)) byPage.get(k).data.mods = mods;
    else pageData.push({ type: row.type, id: row.id, data: { mods } });
  }

  return { actions, itemLinks, pageData };
}

// Mean and maximum number of hits to break a rock whose break chance is p, replaying
// MiningActionComponent.ActionTimerFiredHandler: each hit breaks with chance p; otherwise
// progress += p and the rock breaks anyway once progress >= 0.9999. The sum uses the same
// floating-point accumulation as the game, so the maximum matches (p = 0.1 gives 10, not 11).
export function miningHits(p) {
  if (!(p > 0)) return null;
  let progress = 0;
  let alive = 1; // chance the rock survived every hit so far
  let mean = 0;
  for (let k = 1; k < 100000; k++) {
    const next = progress + p;
    if (next >= 0.9999 || p >= 1) return { mean: mean + alive * k, max: k };
    mean += alive * p * k;
    alive *= 1 - p;
    progress = next;
  }
  return null;
}

// --- modifier descriptions.
// The package's ComponentModifierDescriptions / GlobalModifierDescriptions hold the template
// the game shows for each modifier. A component modifier's template is looked up by
// (stat, which LocalContext objects are set, FromContext type, which FromContext objects are
// set): Modifiers/ModifierDescriptionKey.Equals. Templates are SmartFormat strings; the
// handful of formats the data uses are implemented in formatValue below. Anything that can't
// be matched or formatted falls back to "<value> <stat name>" and is listed in the report.
function modifierDescriber({ pkg, refAt, note }) {
  const combo = (ctx) =>
    Object.entries(ctx ?? {})
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k]) => k)
      .sort()
      .join(",");
  const byKey = new Map();
  for (const d of pkg.ComponentModifierDescriptions ?? []) {
    const k = d.Key;
    const key = [k.Stat.StatsType, k.Stat.Name, [...(k.LocalContextObjectCombination ?? [])].sort().join(","), k.FromContextType ?? "", [...(k.FromContextObjectCombination ?? [])].sort().join(",")].join("|");
    byKey.set(key, d.TemplateString);
  }
  const globals = new Map((pkg.GlobalModifierDescriptions ?? []).map((d) => [d.StatGroup, d.TemplateString]));

  function formatValue(v, spec) {
    if (spec === undefined || spec === "") return String(v);
    if (spec.startsWith("cond:")) {
      // {Value:cond:<0?A|>=0?B}
      for (const part of spec.slice(5).split("|")) {
        const m = part.match(/^(<=|>=|<|>|=)(-?[\d.]+)\?(.*)$/);
        if (!m) return null;
        const n = Number(m[2]);
        const ok = { "<": v < n, "<=": v <= n, ">": v > n, ">=": v >= n, "=": v === n }[m[1]];
        if (ok) return m[3];
      }
      return "";
    }
    if (spec.startsWith("intervaltime")) return `${v / 1000}s`; // SmartFormatExtensions.IntervalTime
    if (spec.startsWith("numbertime")) {
      const s = Math.abs(v) / 1000;
      return s >= 3600 ? `${Math.round((s / 3600) * 100) / 100}h` : s >= 60 ? `${Math.round((s / 60) * 100) / 100}m` : `${s}s`;
    }
    // .NET custom numeric formats: "positive;negative", '%' multiplies by 100.
    const [pos, neg] = spec.split(";");
    const pattern = v < 0 && neg !== undefined ? neg : pos;
    if (!/^[+\-]?[#0,.]+%?$/.test(pattern)) return null;
    const pct = pattern.endsWith("%");
    const decimals = (pattern.split(".")[1] ?? "").replace(/[^#0]/g, "").length;
    const fixed = (pattern.split(".")[1] ?? "").replace(/[^0]/g, "").length;
    let n = Math.abs(v) * (pct ? 100 : 1);
    n = Math.round(n * 10 ** decimals) / 10 ** decimals;
    const text = n.toLocaleString("en-GB", { minimumFractionDigits: fixed, maximumFractionDigits: decimals, useGrouping: pattern.includes(",") });
    const sign = /^[+\-]/.test(pattern) ? pattern[0] : v < 0 && neg === undefined ? "-" : "";
    return `${sign}${text}${pct ? "%" : ""}`;
  }

  // Resolve {LocalContext.Recipe.DisplayName}-style paths. `at` gives the object a context
  // key refers to; Component is {Entity, Component}.
  function resolvePath(segs, ctx, at) {
    const key = segs[0];
    const raw = ctx?.[key];
    if (raw === null || raw === undefined) return null;
    let rest = segs.slice(1);
    let row;
    if (key === "Component") {
      if (rest[0] !== "Entity") return null;
      row = at("Component.Entity");
      rest = rest.slice(1);
    } else {
      if (typeof raw === "string" && raw.startsWith("Placeholder:")) return rest.at(-1) === "Plural" ? `${words(key).toLowerCase()}s` : `this ${words(key).toLowerCase()}`;
      row = at(key);
    }
    if (!row) return null;
    if (rest[0] === "DisplayName") {
      if (rest.length === 1) return row.name;
      const d = row.data.DisplayName;
      return d && typeof d === "object" ? d[rest[1]] ?? null : null;
    }
    if (rest.length === 1 && typeof row.data[rest[0]] === "string" && !/^\w+:\w+$/.test(row.data[rest[0]])) return row.data[rest[0]];
    return null;
  }

  function fill(template, value, m, from, base) {
    let ok = true;
    const text = template.replace(/\{([^{}:]+)(?::([^{}]*))?\}/g, (_, path, spec) => {
      let out = null;
      if (path === "Value") out = formatValue(value, spec);
      else if (path === "0" && spec?.startsWith("combatStatModifier")) {
        // SmartFormatExtensions.CombatStats/CombatStatModifierFormatter: "+" when positive,
        // then the combat stat's own NumberFormat.
        const stat = refAt.get(`${from.type}\t${from.id}\t${base}.LocalContext.CombatStat`);
        const f = stat?.data?.NumberFormat ?? "";
        const body = f.includes("intervaltime") ? `${value / 1000}s` : f.includes(":P") ? `${Math.round(value * 1e4) / 100}%` : value.toLocaleString("en-GB");
        out = stat ? `${value > 0 ? "+" : ""}${body}` : null;
      } else {
        const segs = path.split(".");
        if (segs[0] === "LocalContext") out = resolvePath(segs.slice(1), m.LocalContext, (k) => refAt.get(`${from.type}\t${from.id}\t${base}.LocalContext.${k}`));
        else if (segs[0] === "FromContext") out = resolvePath(segs.slice(1), m.FromContext?.Data, (k) => refAt.get(`${from.type}\t${from.id}\t${base}.FromContext.Data.${k}`));
      }
      if (out === null || out === undefined) ok = false;
      return out ?? "";
    });
    return ok ? text.replace(/\s+/g, " ").trim() : null;
  }

  const fallback = (value, name) => `${value > 0 ? "+" : ""}${Math.round(value * 1e6) / 1e6} ${words(name).toLowerCase()}`;
  const suffix = (m) => (m.Condition ? " (conditional)" : "") + (m.Scaling ? " (scales)" : "");

  function describeComponent(from, base, m) {
    if (!m?.Stat) return null;
    const key = [m.Stat.StatsType, m.Stat.Name, combo(m.LocalContext), m.FromContext?.Type ?? "", m.FromContext ? combo(m.FromContext.Data) : ""].join("|");
    const template = byKey.get(key);
    if (!template) {
      note("modifier without a description", `${short(m.Stat.StatsType)}.${m.Stat.Name} [${combo(m.LocalContext)}]`, `${from.type}:${from.id} ${base}`);
      return fallback(m.Value, m.Stat.Name) + suffix(m);
    }
    const text = fill(template, m.Value, m, from, base);
    if (text === null) {
      note("modifier description not formatted", template, `${from.type}:${from.id} ${base}`);
      return fallback(m.Value, m.Stat.Name) + suffix(m);
    }
    return text + suffix(m);
  }

  // bonuses: {Global, Component, CombatEffect} or a bare list of component modifiers.
  function describe(from, base, bonuses) {
    if (!bonuses) return [];
    const out = [];
    const component = Array.isArray(bonuses) ? bonuses : Array.isArray(bonuses.Component) ? bonuses.Component : [];
    const cBase = Array.isArray(bonuses) ? base : `${base}.Component`;
    for (const [i, g] of (Array.isArray(bonuses) ? [] : bonuses.Global ?? []).entries()) {
      const template = globals.get(g.StatGroup);
      const text = template ? fill(template, g.Value, g, from, `${base}.Global[${i}]`) : null;
      if (text === null) note("modifier without a description", `global ${g.StatGroup}`, `${from.type}:${from.id} ${base}`);
      out.push((text ?? fallback(g.Value, g.StatGroup)) + suffix(g));
    }
    component.forEach((m, i) => {
      const t = describeComponent(from, `${cBase}[${i}]`, m);
      if (t) out.push(t);
    });
    for (const [i, e] of (Array.isArray(bonuses) ? [] : bonuses.CombatEffect ?? []).entries()) {
      const effect = refAt.get(`${from.type}\t${from.id}\t${base}.CombatEffect[${i}].Modifier.Effect.Data.Effect`);
      const trigger = words(short(e.Modifier?.Trigger?.Type ?? "")).toLowerCase();
      const chance = typeof e.Chance === "number" && e.Chance < 1 ? `${Math.round(e.Chance * 1e4) / 100}% chance: ` : "";
      out.push(`${chance}applies ${effect?.name ?? words(short(e.Modifier?.Effect?.Type ?? "an effect"))}${trigger ? ` ${trigger}` : ""}`);
    }
    return out;
  }
  return { describe };
}
