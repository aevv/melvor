// Generate the combat calculator's data file from the extracted game data.
// Usage: node tools/build-combat-data.mjs [path/to/MelvorBase.json] [path/to/recovered/project]
// Writes site/public/combat/combat-data.json. Icons are not exported here: the paths point at
// the images tools/build-data.mjs and tools/build-db.mjs already put in build/assets/.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const src = process.argv[2] ?? "extracted/data/Data/Packages/MelvorBase.json";
const project = process.argv[3] ?? "extracted/project";
const pkg = JSON.parse(readFileSync(src, "utf8"));
const O = pkg.Objects;
const short = (id) => (typeof id === "string" ? id.replace(/^[^:]+:/, "") : id);
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const byId = (type) => Object.fromEntries((O[type] ?? []).map((o) => [o.Id, o]));
const nameOf = (o) => (typeof o.DisplayName === "string" ? o.DisplayName : (o.DisplayName?.Singular ?? o.Id));
const demoLocked = (o) => JSON.stringify(o).includes("MelvorBase:DemoLocked");

// Same rule as tools/build-db.mjs iconOf(): /assets/<dir>/<Id>.webp when the game has the image.
function icon(o, dir) {
  for (const field of ["Icon", "Media", "Sprite"]) {
    const res = o[field];
    if (typeof res !== "string" || /missing_artwork|question\.png/.test(res)) continue;
    if (!existsSync(join(project, res.slice("res://".length)))) continue;
    return `/assets/${dir}/${o.Id}.${res.endsWith(".svg") ? "svg" : "webp"}`;
  }
  return null;
}

// ---- Modifiers ------------------------------------------------------------------------------

const EFFECT_TYPES = {
  DamageOverTime: "DamageOverTimeEffect", Stun: "StunEffect", TurnCounting: "TurnCountingEffect",
  Stacking: "StackingEffect", RandomMagnitude: "RandomMagnitudeEffect", AttackCounting: "AttackCountingEffect",
  AttackCharging: "AttackChargingEffect", EndOfTurnDamage: "EndOfTurnDamageEffect", EndOfTurnHealing: "EndOfTurnHealingEffect",
};
// Stats classes the simulator reads. Modifiers on anything else (skilling etc.) are dropped.
const USED = new Set(["Character", "Target", "CombatEffect", "CombatFood", "CombatLoot", "AmmoConsumption",
  "MagicSpell", "Prayer", "CombatAction", "CombatAreas", "Experience", "Toolbelt"]);
// Skills that get experience from a fight (Slayer's comes from tasks, which aren't simulated).
const XP_SKILLS = new Set(["Attack", "Strength", "Defence", "Hitpoints", "Ranged", "Magic", "Prayer"]);
const USED_GLOBAL = /^GlobalFlatAutoEat/;

// Display names for the objects a modifier's context can point at.
const ctxNames = {};
for (const t of ["CombatStat", "CombatStyle", "AttackStance", "CombatLevel", "DamageType", "Element", "AmmoType",
  "Item", "Currency", "MagicSpell", "CombatArea", "Dungeon", "CombatAreaCategory", "ToolbeltSlotCategory", "ToolbeltSlotType", ...Object.values(EFFECT_TYPES)]) {
  for (const o of O[t] ?? []) ctxNames[`${t}:${o.Id}`] = o;
}
const ctxType = { Effect: Object.values(EFFECT_TYPES), Rune: ["Item"], Item: ["Item"], Spell: ["MagicSpell"],
  Area: ["CombatArea", "Dungeon"], Category: ["CombatAreaCategory"], SlotCategory: ["ToolbeltSlotCategory"], SlotType: ["ToolbeltSlotType"] };
function ctxObject(key, id) {
  for (const t of ctxType[key] ?? [key]) if (ctxNames[`${t}:${short(id)}`]) return ctxNames[`${t}:${short(id)}`];
  return null;
}

const templates = new Map();
for (const d of pkg.ComponentModifierDescriptions) {
  if (d.Key.FromContextType) continue;
  const k = `${short(d.Key.Stat.StatsType)}.${d.Key.Stat.Name}|${[...d.Key.LocalContextObjectCombination].sort().join(",")}`;
  templates.set(k, d.TemplateString);
}
const globalTemplates = Object.fromEntries(pkg.GlobalModifierDescriptions.map((d) => [d.StatGroup, d.TemplateString]));

// The small part of SmartFormat / .NET number formats the game's templates use.
function fmtValue(v, spec) {
  if (spec.startsWith("cond:")) {
    const [neg, pos] = spec.slice(5).split("|").map((s) => s.replace(/^[<>]=?0\?/, ""));
    return v < 0 ? neg : pos;
  }
  if (spec.startsWith("intervaltime")) return `${v > 0 ? "+" : ""}${(v / 1000).toFixed(2)}s`;
  const [pos, neg] = spec.split(";");
  const fmt = v < 0 && neg ? neg : pos;
  const pct = fmt.includes("%");
  let n = Math.abs(pct ? v * 100 : v);
  const text = String(Math.round(n * 100) / 100);
  const sign = v < 0 ? "-" : fmt.startsWith("+") ? "+" : "";
  return sign + text + (pct ? "%" : "");
}
function render(template, value, ctx) {
  return template.replace(/\{([^}]*)\}/g, (_, expr) => {
    if (expr.startsWith("Value:")) return fmtValue(value, expr.slice(6));
    if (expr === "Value") return String(value);
    if (expr.startsWith("0:combatStatModifier")) {
      // The game formats the value with the stat's own number format (percent, interval or plain).
      const stat = ctxObject("CombatStat", ctx.CombatStat);
      if (stat?.IsPercent) return fmtValue(value, "+0.##%;-#.##%");
      if (/intervaltime/.test(stat?.NumberFormat ?? "")) return fmtValue(value, "intervaltime");
      return fmtValue(value, "+0;-#");
    }
    const m = expr.match(/^LocalContext\.(\w+)\.(\w+)/);
    if (m) {
      // The component's entity: a skill for experience modifiers, otherwise Combat.
      if (m[1] === "Component") return ctx.$entity ?? "Combat";
      const o = ctx[m[1]] && ctxObject(m[1], ctx[m[1]]);
      return o ? (o[m[2]] ?? nameOf(o)).toString().replace("[object Object]", nameOf(o)) : short(ctx[m[1]] ?? "");
    }
    return "";
  }).replace(/\s+/g, " ").trim();
}
function describe(stat, value, ctx) {
  const keys = Object.keys(ctx).filter((k) => k !== "Component");
  if (stat.startsWith("Experience.")) ctx = { ...ctx, $entity: ctx.Component };
  // Most specific template first, then fall back to fewer context objects.
  for (let n = keys.length; n >= 0; n--) {
    for (const combo of combos(keys, n)) {
      const t = templates.get(`${stat}|${["Component", ...combo].sort().join(",")}`) ?? templates.get(`${stat}|${[...combo].sort().join(",")}`);
      if (t) return render(t, value, ctx) + (n < keys.length ? ` (${keys.filter((k) => !combo.includes(k)).map((k) => short(ctx[k])).join(", ")})` : "");
    }
  }
  return `${value > 0 ? "+" : ""}${value} ${stat.split(".")[1]}${keys.length ? ` (${keys.map((k) => short(ctx[k])).join(", ")})` : ""}`;
}
function combos(arr, n) {
  if (n === 0) return [[]];
  if (n > arr.length) return [];
  const out = [];
  arr.forEach((x, i) => combos(arr.slice(i + 1), n - 1).forEach((c) => out.push([x, ...c])));
  return out;
}

// Conditions the simulator can check (sim.condition). `stat` is set for a condition on a stat
// modifier: computed stats are cached per character, so those may only depend on the player's
// own setup, which doesn't change during a run.
const unknownConditions = new Set();
function condition(c, stat = true) {
  if (!c) return undefined;
  const type = short(c.Type), data = c.Data;
  if (data.IsOr) throw new Error(`"or" condition ${c.Type}: not handled`);
  const who = data.Component?.Component;
  const own = () => { if (stat && who !== "Player") throw new Error(`${c.Type} on ${who} in a stat modifier: not handled`); return who; };
  if (type === "FightingSlayerTask") return { t: "slayer" };
  if (type === "CombatInArea") return { t: "area", area: short(data.Area) ?? undefined, cat: short(data.Category) ?? undefined };
  if (type === "EquipmentSlotEquipped") return { t: "slot", slot: short(data.Slot) };
  if (type === "PrayerActive") return { t: "prayer", prayer: short(data.Prayer) ?? undefined };
  if (type === "CharacterUsingStance") return { t: "stance", who: own(), stance: short(data.Stance) };
  if (type === "CharacterUsingCombatStyle") return { t: "style", who: own(), style: short(data.Style) };
  if (type === "UsingSpell") return { t: "spell", spell: short(data.Spell) };
  if (type === "CharacterHasWard" && !stat) return { t: "ward", who, min: data.MinWard ?? undefined, max: data.MaxWard ?? undefined };
  unknownConditions.add(type);
  return { t: "unknown", type };
}
const condNames = (type, id) => { const o = (O[type] ?? []).find((x) => x.Id === id); return o ? nameOf(o) : id; };
const condText = (c) => !c ? "" : c.t === "slayer" ? " (on Slayer task)" : c.t === "area" ? ` (in ${c.area ? condNames("CombatArea", c.area) : condNames("CombatAreaCategory", c.cat)})`
  : c.t === "slot" ? ` (with ${c.slot} equipped)`
  : c.t === "prayer" ? (c.prayer ? ` (with ${condNames("Prayer", c.prayer)} active)` : " (with a prayer active)")
  : c.t === "stance" ? ` (in ${condNames("AttackStance", c.stance)} stance)`
  : c.t === "style" ? ` (using ${condNames("CombatStyle", c.style)})`
  : c.t === "spell" ? ` (casting ${condNames("MagicSpell", c.spell)})`
  : c.t === "ward" ? " (enemy has ward)" : " (conditional)";

function effectRef(e) {
  const type = short(e.Type);
  if (!EFFECT_TYPES[type]) throw new Error(`Unknown effect type ${e.Type}`);
  const cfg = {};
  for (const [k, v] of Object.entries(e.Data.Configuration ?? {})) if (v != null) cfg[k] = v;
  return { id: short(e.Data.Effect), cfg };
}

function effectText(m) {
  const eff = effects[m.effect.id];
  const trig = { AtStartOfFight: "at start of fight", OnDeath: "on death", FoodEaten: "on eating food",
    OnAttack: { OnAttack: "on attack", OnFirstAttack: "on first attack of a turn", OnHit: "on hit", OnFirstHit: "on first hit of a turn",
      OnMiss: "on miss", OnFirstMiss: "on first miss of a turn", OnFirstAttackHit: "if first attack of a turn hits", OnFirstAttackMiss: "if first attack of a turn misses" },
    WhenAttacked: { WhenAttacked: "when attacked", WhenFirstAttacked: "when first attacked", WhenHit: "when hit", WhenFirstHit: "when first hit",
      WhenAttackEvaded: "when an attack is evaded", WhenFirstAttackEvaded: "when first attack is evaded" } }[m.trig.t];
  const when = typeof trig === "string" ? trig : trig?.[m.trig.k] ?? m.trig.t;
  return `${Math.round(m.chance * 1000) / 10}% chance ${when} to apply ${eff?.name ?? m.effect.id} to ${m.to === "Self" ? "self" : "the target"}`;
}

// Normalise a { Global, Component, CombatEffect } bonuses object. Returns null when nothing in it matters to combat.
function bundle(b, { keepAll = true } = {}) {
  if (!b) return null;
  const out = { c: [], g: [], e: [] };
  for (const m of b.Component ?? []) {
    const cls = short(m.Stat.StatsType);
    if (!USED.has(cls)) continue;
    if (m.FromContext) continue;
    // The same class on another entity (Thieving's food, a skill's toolbelt) is not combat's.
    const entity = short(m.LocalContext?.Component?.Entity ?? "");
    if (cls === "Experience" ? !XP_SKILLS.has(entity) : entity && entity !== "Combat" && !entity.startsWith("Placeholder")) continue;
    const x = {};
    for (const [k, v] of Object.entries(m.LocalContext ?? {})) {
      if (v == null) continue;
      // Experience is matched by skill; the other classes by the component's name (Player, Enemy…).
      x[k] = k !== "Component" ? short(v) : cls === "Experience" ? entity : v.Entity?.startsWith("Placeholder") ? "$" : v.Component;
    }
    const stat = `${cls}.${m.Stat.Name}`;
    const cond = condition(m.Condition);
    const mod = { s: stat, v: m.Value, x };
    if (cond) mod.cond = cond;
    if (m.Scaling) mod.scale = short(m.Scaling.Data.Experience.Entity);
    mod.d = describe(stat, m.Value, x) + condText(cond) + (mod.scale ? ` per ${mod.scale} level` : "")
      + (x.Component === "Enemy" ? " (enemy)" : "");
    out.c.push(mod);
  }
  for (const g of b.Global ?? []) {
    if (!USED_GLOBAL.test(g.StatGroup)) continue;
    out.g.push({ s: g.StatGroup, v: g.Value, d: render(globalTemplates[g.StatGroup] ?? `{Value} ${g.StatGroup}`, g.Value, {}) });
  }
  for (const e of b.CombatEffect ?? []) {
    const trig = { t: short(e.Modifier.Trigger.Type) };
    const td = e.Modifier.Trigger.Data ?? {};
    if (td.Type) trig.k = td.Type;
    if (td.IsAutoEat != null) trig.auto = td.IsAutoEat;
    const m = { who: e.Character.Component, effect: effectRef(e.Modifier.Effect), trig, to: e.Modifier.AppliesTo, chance: e.Chance };
    const cond = condition(e.Condition, false);
    if (cond) m.cond = cond;
    if (e.Scaling) throw new Error("scaling on a combat effect modifier: not handled");
    m.d = effectText(m) + condText(cond) + (m.who === "Enemy" ? " (enemy)" : "");
    out.e.push(m);
  }
  if (!out.c.length && !out.g.length && !out.e.length) return null;
  for (const k of ["c", "g", "e"]) if (!out[k].length) delete out[k];
  return out;
}

const statBlock = (s) => ({
  stats: Object.fromEntries((s?.Stats ?? []).map((x) => [short(x.Stat), x.Value])),
  power: Object.fromEntries((s?.PowerRatings ?? []).map((x) => [short(x.DamageType), x.Value])),
  prot: Object.fromEntries((s?.ProtectionRatings ?? []).map((x) => [short(x.DamageType), x.Value])),
});
const formula = (f) => ({ type: short(f.Type), ...f.Data });
const dmg = (d) => ({ who: d.Character, f: formula(d.Formula) });
const ratios = (l) => l.map((r) => [short(r.Level), r.Ratio]);

// ---- Effects --------------------------------------------------------------------------------

const effects = {};
for (const [kind, type] of Object.entries(EFFECT_TYPES)) {
  for (const e of O[type] ?? []) {
    if (effects[e.Id]) throw new Error(`Duplicate effect id ${e.Id}`);
    effects[e.Id] = { kind, name: nameOf(e), positive: e.IsPositive, raw: e };
  }
}
for (const [id, eff] of Object.entries(effects)) {
  const e = eff.raw;
  delete eff.raw;
  const mods = e.Modifiers ? bundle({ Component: e.Modifiers }) : null;
  if (mods) eff.mods = mods.c;
  for (const k of ["ProcInterval", "ProcCount", "MaxStacks", "DefaultStacksToAdd", "ShouldInterruptTurn", "DefaultTurns",
    "DefaultMinStacks", "DefaultMaxStacks", "DefaultAttacks", "StacksRequired", "RemoveOnMiss"]) if (e[k] != null) eff[k] = e[k];
  if (e.DamagePerProc) eff.damage = dmg(e.DamagePerProc);
  if (e.DamagePerTurn) eff.damage = dmg(e.DamagePerTurn);
  if (e.HealingPerTurn) eff.heal = dmg(e.HealingPerTurn);
  if (e.RemovalEffect) eff.removal = effectRef(e.RemovalEffect);
  effects[id] = eff;
}

// ---- Core tables ----------------------------------------------------------------------------

const stats = O.CombatStat.map((s) => ({ id: s.Id, name: s.DisplayName, short: s.DisplayNameShort ?? s.DisplayName,
  pct: s.IsPercent, neg: s.AllowNegative, cat: short(s.Category) }));
const styles = Object.fromEntries(O.CombatStyle.map((s) => [s.Id, {
  name: s.DisplayName, icon: icon(s, "db/combat-style"), hpLevel: short(s.MaxHitpointsLevel), wardStat: short(s.MaxWardStat),
  armourStat: short(s.ArmourStat), lifestealStat: short(s.LifestealStat), intervalStat: short(s.AttackIntervalStat),
  accLevels: ratios(s.AccuracyRatingLevels), evaLevels: ratios(s.EvasionLevels), usesSpells: s.UsesSpells,
  maxHit: { type: short(s.MaxHitFormula.Type), strStat: short(s.MaxHitFormula.Data.StrengthBonusStat), maxHitStat: short(s.MaxHitFormula.Data.MaxHitStat),
    bonusStat: short(s.MaxHitFormula.Data.DamageBonusStat), levels: ratios(s.MaxHitFormula.Data.Levels) },
}]));
const stances = Object.fromEntries(O.AttackStance.map((s) => [s.Id, {
  name: s.DisplayName, icon: icon(s, "db/attack-stance"), style: short(s.CombatStyle), evaStat: short(s.EvasionStat), accStat: short(s.AccuracyStat),
  xp: s.ExperienceGain.map((g) => [short(g.Component.Entity), g.ExperiencePerDamage]), mods: bundle(s.Bonuses) ?? undefined,
}]));
const weaponTypes = Object.fromEntries(O.WeaponType.map((w) => [w.Id, { name: w.DisplayName, stances: w.Stances.map(short) }]));
const slotOrder = pkg.EntityConfig["MelvorBase:Combat"].EquipmentSlots.map((s) => short(s.Id));
const slotById = byId("EquipmentSlot");
const equipTypes = byId("EquipmentType");
const slots = slotOrder.map((id) => {
  const s = slotById[id];
  return { id, name: s.DisplayName, type: short(s.FitsType), x: s.GridPosition.X, y: s.GridPosition.Y, icon: icon(equipTypes[short(s.FitsType)], "db/equipment-type") };
});

const attacks = Object.fromEntries(O.Attack.map((a) => [a.Id, {
  name: a.DisplayName, avoidable: a.IsAvoidable, damageType: short(a.DamageType) ?? undefined,
  hits: a.Hits.map((h) => ({ count: h.Count, interval: h.Interval, damage: h.Damage.map(dmg) })),
  pre: a.PreHitEffects.map((e) => ({ effect: effectRef(e.Effect), chance: e.Chance, to: e.AppliesTo })),
  onHit: a.OnHitEffects.map((e) => ({ effect: effectRef(e.Effect), chance: e.Chance, to: e.AppliesTo })),
}]));
const attackChances = (l) => (l ?? []).map((a) => [short(a.Attack), a.Chance]);

// ---- Items ----------------------------------------------------------------------------------

// Combat's toolbelt: the slots, and for each item what uses one up (ToolbeltCapability.ConsumesOn).
const C = pkg.EntityConfig["MelvorBase:Combat"];
const slotTypes = byId("ToolbeltSlotType"), toolbeltSlotById = byId("ToolbeltSlot");
const toolbeltSlots = (C.ToolbeltSlots ?? []).map((s) => {
  const slot = toolbeltSlotById[short(s.Id)], type = slotTypes[short(slot.FitsType)];
  const shop = (slot.UnlockRequirements ?? []).find((r) => r.Type === "MelvorBase:ShopPurchase");
  return { id: slot.Id, name: slot.DisplayName, type: type.Id, cat: short(type.Category), icon: icon(type, "db/toolbelt-slot-type"),
    shop: shop ? nameOf(byId("ShopPurchase")[short(shop.Data.ShopPurchase)]) : undefined };
});
const toolbeltTypes = new Set(toolbeltSlots.map((s) => s.type));
// Left in the data by the developers; not obtainable.
const DEV_ITEMS = new Set(["ToolbeltOPnessItem"]);
const USE_TRIGGERS = { CharacterTurnEnded: "TurnEnded", CharacterAttacked: "Attacked", CharacterFightStarted: "FightStarted",
  FoodEaten: "FoodEaten", EnemyKilled: "EnemyKilled" };
function useTrigger(t) {
  const kind = USE_TRIGGERS[short(t.Type)], d = t.Data;
  if (!kind) throw new Error(`toolbelt item used on ${t.Type}: not handled`);
  const u = { t: kind };
  if (["TurnEnded", "Attacked", "FightStarted"].includes(kind)) u.who = d.Component.Component;
  if (d.Chance != null) u.chance = d.Chance;
  if (d.Conditions?.length) u.conds = d.Conditions.map((c) => condition(c, false));
  if (d.Attack != null) throw new Error("toolbelt item used on a named attack: not handled");
  for (const [from, to] of [["WasHit", "hit"], ["TotalAttackCount", "n"], ["TotalHitCount", "nHit"], ["TotalMissCount", "nMiss"], ["IsAutoEat", "auto"]]) if (d[from] != null) u[to] = d[from];
  if (d.Item != null) u.item = short(d.Item);
  if (d.Enemy != null) u.enemy = short(d.Enemy);
  return u;
}
const useText = (u) => ({ TurnEnded: "turn", Attacked: u.nHit === 1 ? "turn with a hit" : u.n === 1 ? "turn" : "attack", FightStarted: "fight",
  FoodEaten: "time you eat", EnemyKilled: u.enemy ? `${condNames("Enemy", u.enemy)} killed` : "kill" }[u.t])
  + (u.conds ?? []).map(condText).join("") + (u.chance != null ? ` (${Math.round(u.chance * 100)}% of the time)` : "");

const items = {};
for (const it of O.Item) {
  const eq = it.Capabilities["MelvorBase:Equipment"], wp = it.Capabilities["MelvorBase:Weapon"], food = it.Capabilities["MelvorBase:Food"];
  const o = { name: nameOf(it), icon: icon(it, "items"), sell: it.SellsFor?.Currency === "MelvorBase:GoldPieces" ? it.SellsFor.Quantity : 0 };
  if (it.Capabilities["MelvorBase:Bury"]) o.bury = true;
  if (eq) {
    o.eq = { type: short(eq.Type), ...statBlock(eq.Stats) };
    if (eq.OccupiesSlots?.length) o.eq.occupies = eq.OccupiesSlots.map(short);
    const mods = bundle(eq.Bonuses);
    if (mods) o.eq.mods = mods;
    if (eq.Attacks?.length) o.eq.attacks = attackChances(eq.Attacks);
    if (eq.AmmoType) o.eq.ammoType = short(eq.AmmoType);
    if (eq.CanEquipQuantity) o.eq.qty = true;
    const req = (eq.Requirements ?? []).filter((r) => r.Type === "MelvorBase:Level").map((r) => [short(r.Data.Component.Entity), r.Data.Level]);
    if (req.length) o.eq.req = req;
    if (demoLocked(eq.Requirements ?? [])) o.eq.locked = true;
  }
  if (wp) o.weapon = { type: short(wp.Type), damageType: short(wp.DamageType), elements: wp.Elements.map(short), ammo: short(wp.RequiredAmmoType) ?? undefined };
  const tb = it.Capabilities["MelvorBase:Toolbelt"];
  if (tb && toolbeltTypes.has(short(tb.FitsInSlot)) && !DEV_ITEMS.has(it.Id)) {
    o.tb = { type: short(tb.FitsInSlot) };
    const mods = bundle(tb.Bonuses);
    if (mods) o.tb.mods = mods;
    const uses = (tb.ConsumesOn ?? []).map(useTrigger);
    if (uses.length) { o.tb.uses = uses; o.tb.used = `one used per ${uses.map(useText).join(", and per ")}`; }
    if ((tb.Requirements ?? []).length) throw new Error(`toolbelt item ${it.Id} has requirements: not handled`);
  }
  if (food) {
    o.food = { heal: food.BaseHealing };
    const mods = bundle(food.Bonuses?.Modifiers);
    if (mods) o.food.mods = mods;
  }
  items[it.Id] = o;
}

const setBonuses = O.EquipmentSetBonus.map((s) => ({
  id: s.Id, name: s.DisplayName, items: s.Items.map(short),
  bonuses: s.Bonuses.map((b) => ({ count: b.ItemCount, mods: bundle(b.Modifiers) })).filter((b) => b.mods),
})).filter((s) => s.bonuses.length);

// ---- Enemies and areas ----------------------------------------------------------------------

const drops = (d) => ({
  items: d.FixedItems.map((i) => [short(i.Item), i.MinQuantity, i.MaxQuantity]),
  tables: d.ItemTables.map((t) => ({ chance: t.Chance, rows: t.Table.map((r) => [short(r.Item), r.MinQuantity, r.MaxQuantity, r.Weight]) })),
  currencies: d.FixedCurrencies.map((c) => [short(c.Currency), c.MinQuantity, c.MaxQuantity]),
});
const enemies = Object.fromEntries(O.Enemy.map((e) => [e.Id, {
  name: nameOf(e), icon: icon(e, "db/enemy"), levels: Object.fromEntries(e.Levels.map((l) => [short(l.Key), l.Value])),
  ...statBlock(e.Stats), damageType: short(e.DamageType), element: short(e.Element),
  stances: e.Stances.map((s) => [short(s.Stance), s.Weight]), attacks: attackChances(e.Attacks), passives: e.Passives.map(short), drops: drops(e.Drops),
}]));
const passives = Object.fromEntries(O.CombatPassive.map((p) => [p.Id, { name: nameOf(p), mods: bundle(p.Modifiers) ?? {} }]));

const areaOrder = new Map(pkg.EntityConfig["MelvorBase:Combat"].Areas.map((a, i) => [short(a.Id), a.Priority * 1000 + i]));
const catOrder = pkg.EntityConfig["MelvorBase:Combat"].AreaCategories.map((c) => short(c.Id));
const catById = byId("CombatAreaCategory");
const areaBase = (a) => ({
  id: a.Id, name: nameOf(a), cat: short(a.Category), difficulty: short(a.Difficulty), darkness: a.Darkness || 0,
  passives: (a.Passives ?? []).map(short), effect: a.Effect ? { mods: bundle(a.Effect.Modifiers), magnitude: a.Effect.Magnitude } : undefined,
});
const areas = [
  ...O.CombatArea.map((a) => ({ ...areaBase(a), enemies: a.Enemies.map(short) })),
  ...O.Dungeon.map((a) => ({ ...areaBase(a), dungeon: true,
    groups: a.Enemies.map((g) => ({ count: g.Count, enemies: g.Enemies.map((e) => [short(e.Enemy), e.Weight]) })), rewards: drops(a.Rewards) })),
].sort((a, b) => (areaOrder.get(a.id) ?? 1e12) - (areaOrder.get(b.id) ?? 1e12));
const areaCategories = catOrder.filter((c) => areas.some((a) => a.cat === c)).map((c) => ({ id: c, name: catById[c].DisplayName }));

// ---- Magic and prayer -----------------------------------------------------------------------

const levelReq = (reqs, skill) => (reqs ?? []).find((r) => r.Type === "MelvorBase:Level" && short(r.Data.Component.Entity) === skill)?.Data.Level ?? 1;
const runeCosts = (l) => (l ?? []).map((r) => [short(r.Item), r.Quantity]);
const spellOrder = new Map(pkg.EntityConfig["MelvorBase:Combat"].Spells.map((s, i) => [short(s.Id), i]));
const spells = O.MagicSpell.filter((s) => !demoLocked(s)).map((s) => ({
  id: s.Id, name: nameOf(s), icon: icon(s, "db/magic-spell"), element: short(s.Element), level: levelReq(s.UnlockRequirements, "Magic"),
  ...statBlock(s.Stats), runes: runeCosts(s.RuneCosts), attack: short(s.AttackOverride) ?? undefined,
})).sort((a, b) => (spellOrder.get(a.id) ?? 0) - (spellOrder.get(b.id) ?? 0));
const imbuements = O.Imbuement.filter((s) => !demoLocked(s)).map((s) => ({
  id: s.Id, name: nameOf(s), icon: icon(s, "db/imbuement"), element: short(s.Element), level: levelReq(s.UnlockRequirements, "Magic"),
  runes: runeCosts(s.RuneCosts), mods: bundle(s.Bonuses) ?? {},
}));
const prayerOrder = new Map(pkg.EntityConfig["MelvorBase:Combat"].Prayers.map((s, i) => [short(s.Id), i]));
const prayers = O.Prayer.filter((p) => !demoLocked(p)).map((p) => ({
  id: p.Id, name: nameOf(p), icon: icon(p, "db/prayer"), slotType: short(p.FitsInSlot), level: levelReq(p.UnlockRequirements, "Prayer"),
  cost: p.Cost.Quantity, currency: short(p.Cost.Currency), on: p.ConsumesOn.Data.Character.Component, mods: bundle(p.Bonuses) ?? {},
  // Unlocked by something besides levels (seeing an astrology event).
  special: p.UnlockRequirements.some((r) => r.Type !== "MelvorBase:Level") || undefined,
})).sort((a, b) => (prayerOrder.get(a.id) ?? 0) - (prayerOrder.get(b.id) ?? 0));
const prayerSlots = O.PrayerSlot.map((s) => ({ id: s.Id, type: short(s.FitsType), level: levelReq(s.UnlockRequirements, "Prayer") }));

const triangle = O.CombatTriangleBonus.map((t) => ({ player: short(t.PlayerStyle), enemy: short(t.EnemyStyle), mods: bundle(t.Bonuses) }));
const elemental = O.ElementalBonus.map((t) => ({ player: short(t.PlayerElement), enemy: short(t.EnemyElement), mods: bundle(t.Bonuses) }));

// ---- Other permanent bonuses (shop upgrades, astrology, mastery guild, pets) ------------------
// `kind` is what the page groups them by; `db` is the object's type and id in the database.
// Temporary bonuses (rare events, astrology events) are left out on purpose.

const extras = [];
for (const s of O.ShopPurchase) {
  const mods = bundle(s.Provides?.Bonuses);
  if (mods && !demoLocked(s)) extras.push({ id: `Shop:${s.Id}`, kind: "shop", name: nameOf(s), icon: icon(s, "db/shop-purchase"), db: ["ShopPurchase", s.Id], mods });
}
for (const c of O.AstrologyConstellation ?? []) {
  const nodes = byId("AstrologyNode");
  // StarNodes is the layout of the star map, which names the major nodes again.
  for (const id of new Set([...c.MinorNodes, ...c.MajorNodes, ...(c.StarNodes ?? [])].map(short))) {
    const n = nodes[id], mods = n && bundle(n.Bonuses);
    if (mods && !demoLocked(n)) extras.push({ id: `Astro:${n.Id}`, kind: "astrology", group: nameOf(c), name: `${nameOf(n)} (${n.NodeType})`, db: ["AstrologyNode", n.Id], mods });
  }
}
// A mastery guild bonus is on once its skill's guild reaches the rank it asks for
// (Components.MasteryGuild/MasteryGuildComponent.LoadBonuses), so the page picks a rank per skill.
const guildRanks = {};
const rankById = byId("MasteryGuildRank");
for (const b of O.MasteryGuildBonus) {
  const mods = bundle(b.Rewards?.Bonuses);
  if (!mods || demoLocked(b)) continue;
  const reqs = b.Requirements ?? [];
  if (reqs.length !== 1 || reqs[0].Type !== "MelvorBase:MasteryGuildRank") throw new Error(`mastery guild bonus ${b.Id}: expected one rank requirement`);
  const skill = short(reqs[0].Data.Component.Entity);
  guildRanks[skill] ??= pkg.EntityConfig[`MelvorBase:${skill}`].MasteryGuildRanks.map((r) => rankById[short(r.Id)])
    .sort((a, b) => a.PointPercentRequired - b.PointPercentRequired).map((r) => ({ id: r.Id, name: r.DisplayName }));
  const rank = guildRanks[skill].findIndex((r) => r.id === short(reqs[0].Data.Rank));
  if (rank < 0) throw new Error(`mastery guild bonus ${b.Id}: rank not in ${skill}'s guild`);
  extras.push({ id: `Guild:${b.Id}`, kind: "guild", group: skill, rank, name: nameOf(b), db: ["MasteryGuildBonus", b.Id], mods });
}
for (const p of O.Pet ?? []) {
  const mods = bundle(p.Bonuses);
  if (mods && !demoLocked(p)) extras.push({ id: `Pet:${p.Id}`, kind: "pet", name: nameOf(p), icon: icon(p, "db/pet"), db: ["Pet", p.Id], mods });
}

const out = {
  source: src.split("/").pop(), generated: new Date().toISOString().slice(0, 10),
  ticksPerSecond: 60, spawnInterval: 3000,
  levels: O.CombatLevel.map((l) => l.Id), stats, styles, stances, weaponTypes, slots,
  damageTypes: O.DamageType.map((d) => d.Id), elements: O.Element.map((e) => ({ id: e.Id, name: nameOf(e), icon: icon(e, "db/element") })),
  items, setBonuses, attacks, effects, passives, enemies, areas, areaCategories,
  spells, imbuements, prayers, prayerSlots, triangle, elemental, extras, guildRanks, toolbeltSlots,
  currencies: Object.fromEntries(O.Currency.map((c) => [c.Id, { name: c.DisplayName?.Singular ?? c.Id.replace(/([a-z])([A-Z])/g, "$1 $2") }])),
};
mkdirSync("site/public/combat", { recursive: true });
writeFileSync("site/public/combat/combat-data.json", JSON.stringify(out));
const size = (JSON.stringify(out).length / 1024).toFixed(0);
console.log(`combat data: ${Object.keys(items).length} items (${Object.values(items).filter((i) => i.eq).length} equipment, ${Object.values(items).filter((i) => i.food).length} food), ` +
  `${Object.keys(enemies).length} enemies, ${areas.length} areas, ${Object.keys(effects).length} effects, ${spells.length} spells, ${prayers.length} prayers, ${Object.values(items).filter((i) => i.tb).length} toolbelt items, ` +
  `${extras.length} other bonuses (${["shop", "astrology", "guild", "pet"].map((k) => `${extras.filter((x) => x.kind === k).length} ${k}`).join(", ")}), ${size} KB`);
if (unknownConditions.size) console.log(`combat data: conditions the simulator never meets (their modifiers are off): ${[...unknownConditions].join(", ")}`);
