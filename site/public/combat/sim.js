// Combat simulator for Melvor Idle 2: a port of the game's combat loop, tick for tick.
// Shared by the page (in a Web Worker) and by the Node tests. No DOM, no imports.
//
// Where the rules come from (decompiled game code, GamesByMalcs.Melvor2.*):
//   Components.Characters/CharacterComponent   turns, attacks, damage modification, reflect, lifesteal
//   Components.Characters/CharacterStats       max hit, accuracy, evasion, interval, hitpoints
//   Entities.Combat/TargetCharacterStats       hit chance, resistance
//   Entities.Combat/CombatActionComponent      spawn timer, fight start/stop, combat triangle
//   Entities.Combat/CombatEntity.Tick          order of work within a tick
//   Components.CombatEffects/*                 effects and their triggers
//   Components.CombatFood/FoodComponent        auto eat
//   Components.Toolbelt/ActiveToolbeltSlot      what uses up a toolbelt item (and the triggers in
//                                               Components.Characters.Triggers, CombatFood.Triggers)
//   Components.CombatExperience/*, Components.Experience/ExperienceStats, Components.Prayers/
//   CombatPrayerComponent + PrayerExperienceStats   experience
//   the *Condition classes named in condition()     conditions on modifiers
// Numbers are truncated/rounded exactly where the game does it; keep that when editing.

const trunc = Math.trunc;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
// .NET Math.Round: midpoints go to the even neighbour.
export function roundHalfEven(v) {
  const f = Math.floor(v), d = v - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

// Seedable generator for reproducible runs (tests); the page uses Math.random.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Stats classes whose modifier context names a character (Player / Enemy). For the others the
// component is fixed (the loot component, the food component…) and is not part of matching.
const CHARACTER_CLASSES = new Set(["Character", "Target", "CombatEffect"]);

// The game's ModifierSystem, reduced to what combat needs: a modifier applies to a query when
// every object in the modifier's context is also in the query's context.
class Mods {
  constructor(sim) {
    this.sim = sim;
    this.byStat = new Map();
    this.sources = new Map();
    this.globals = new Map();
    this.triggers = new Map();
    this.version = 1;
    // Order-independent hash of the active sources. Fights cycle through a handful of modifier
    // states (an effect on, off, on again…), so computed stats are cached by this signature.
    this.h1 = 0;
    this.h2 = 0;
  }

  get signature() {
    return (this.h1 >>> 0) * 2097152 + (this.h2 >>> 11);
  }

  // `self` replaces the placeholder component of effect modifiers with the affected character.
  set(key, bundle, mult = 1, self = null) {
    this.remove(key);
    if (!bundle) return;
    const rec = { c: [], g: [], e: [] };
    for (const m of bundle.c ?? []) {
      const [cls] = m.s.split(".");
      const x = [];
      for (const [k, v] of Object.entries(m.x ?? {})) {
        if (k === "Component") {
          // Experience modifiers name the skill they are for.
          if (CHARACTER_CLASSES.has(cls)) x.push([k, v === "$" ? self : v]);
          else if (cls === "Experience") x.push([k, v]);
        } else x.push([k, v]);
      }
      const scale = m.scale ? (this.sim.setup.levels[m.scale] ?? 1) : 1;
      const entry = { x, cond: m.cond, val: m.v * mult * scale };
      let list = this.byStat.get(m.s);
      if (!list) this.byStat.set(m.s, (list = []));
      list.push(entry);
      rec.c.push([m.s, entry]);
    }
    for (const g of bundle.g ?? []) {
      this.globals.set(g.s, (this.globals.get(g.s) ?? 0) + g.v * mult);
      rec.g.push([g.s, g.v * mult]);
    }
    for (const e of bundle.e ?? []) {
      // The game merges structurally equal effect modifiers into one table and adds up the chances.
      const id = `${e.who}|${e.to}|${JSON.stringify(e.trig)}|${JSON.stringify(e.effect)}|${e.cond ? JSON.stringify(e.cond) : ""}`;
      let table = this.triggers.get(id);
      if (!table) this.triggers.set(id, (table = { who: e.who, to: e.to, trig: e.trig, effect: e.effect, cond: e.cond, chance: 0, n: 0 }));
      table.chance += e.chance * mult;
      table.n++;
      rec.e.push([id, e.chance * mult]);
    }
    const text = `${key}|${mult}|${self}`;
    let a = 0x811c9dc5, b = 0x1b873593;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      a = Math.imul(a ^ ch, 0x01000193);
      b = Math.imul(b + ch, 0x85ebca6b) ^ (b >>> 13);
    }
    rec.h1 = a;
    rec.h2 = b;
    this.h1 ^= a;
    this.h2 ^= b;
    this.sources.set(key, rec);
    this.version++;
  }

  remove(key) {
    const rec = this.sources.get(key);
    if (!rec) return;
    for (const [stat, entry] of rec.c) {
      const list = this.byStat.get(stat);
      list.splice(list.indexOf(entry), 1);
    }
    for (const [group, v] of rec.g) this.globals.set(group, this.globals.get(group) - v);
    for (const [id, chance] of rec.e) {
      const table = this.triggers.get(id);
      table.chance -= chance;
      if (--table.n === 0) this.triggers.delete(id);
    }
    this.h1 ^= rec.h1;
    this.h2 ^= rec.h2;
    this.sources.delete(key);
    this.version++;
  }

  sum(stat, ctx) {
    const list = this.byStat.get(stat);
    if (!list) return 0;
    let total = 0;
    outer: for (const e of list) {
      for (const [k, v] of e.x) if (ctx[k] !== v) continue outer;
      if (e.cond && !this.sim.condition(e.cond)) continue;
      total += e.val;
    }
    return total;
  }

  global(group) {
    return this.globals.get(group) ?? 0;
  }
}

const IDLE = 0, STUN = 1, ATTACK = 2; // also the game's turn priorities (lower wins when turns collide)

export class CombatSim {
  // setup: { levels, equipment: {slot: itemId}, toolbelt: {slot: itemId}, stance, spell, imbuement,
  //          prayers: [id], food, foodQty, extras: [id], slayerTask, area, enemy }
  constructor(data, setup, rng = Math.random) {
    this.data = data;
    this.setup = setup;
    this.rng = rng;
    this.tps = data.ticksPerSecond;
    this.mods = new Mods(this);
    this.tsCache = new Map();
    this.tsLast = {};
    this.foodCache = null;
    this.tick = 0;
    this.warnings = [];

    this.area = data.areas.find((a) => a.id === setup.area) ?? null;
    if (this.area?.dungeon) {
      this.sequence = this.area.groups.flatMap((g) => Array.from({ length: g.count }, () => g.enemies));
      this.progress = 0;
    }

    this.player = this.makeCharacter("Player");
    this.enemy = this.makeCharacter("Enemy");
    this.setupPlayer();

    this.state = "idle";
    this.spawnTimer = 0;
    this.spawnQueued = false;
    this.triangleKey = null;
    this.res = {
      ticks: 0, fightTicks: 0, kills: {}, killCount: 0, dungeons: 0, deaths: [], lastDeathTick: 0,
      damageDealt: 0, damageTaken: 0, largestHitTaken: 0, lowestHp: Infinity,
      playerAttacks: 0, playerHits: 0, enemyAttacks: 0, enemyHits: 0,
      foodEaten: 0, foodPreserved: 0, healed: 0, lifestealHealed: 0, autoEats: 0,
      runes: {}, ammo: 0, ammoItem: null, prayerPoints: 0, toolbelt: {}, toolbeltSaved: {}, xp: {}, effectsOnPlayer: {}, effectsOnEnemy: {},
      ranOutOfFood: null,
    };
  }

  // ---- setup --------------------------------------------------------------------------------

  makeCharacter(name) {
    return {
      name, base: {}, basePower: {}, baseProt: {}, levels: {}, stance: "Stab", element: "Neutral", damageType: "Normal",
      darkness: 0, hp: 0, ward: 0, armourBroken: false, target: null, effects: [], attacks: [],
      turn: this.newTurn(IDLE), nextTurn: null, turnTimer: 0, lastDmg: 0, isAttacking: false, isDying: false,
      input: name, calc: null, calcVersion: -1, calcInput: null, cache: new Map(),
    };
  }

  addStats(c, block) {
    for (const [k, v] of Object.entries(block.stats ?? {})) c.base[k] = (c.base[k] ?? 0) + v;
    for (const [k, v] of Object.entries(block.power ?? {})) c.basePower[k] = (c.basePower[k] ?? 0) + v;
    for (const [k, v] of Object.entries(block.prot ?? {})) c.baseProt[k] = (c.baseProt[k] ?? 0) + v;
  }

  // Items that are actually worn: an item in a slot another item occupies (e.g. a shield under a
  // two-handed weapon) does nothing.
  activeEquipment() {
    const { data, setup } = this;
    const occupied = new Set();
    for (const id of Object.values(setup.equipment ?? {})) for (const s of data.items[id]?.eq?.occupies ?? []) occupied.add(s);
    const out = [];
    for (const slot of data.slots) {
      const id = setup.equipment?.[slot.id];
      if (id && data.items[id]?.eq && !occupied.has(slot.id)) out.push([slot.id, id, data.items[id]]);
    }
    return out;
  }

  setupPlayer() {
    const { data, setup, player: p, mods } = this;
    for (const l of data.levels) p.levels[l] = setup.levels[l] ?? 1;
    const worn = this.activeEquipment();
    this.wornSlots = new Set(worn.map(([slot]) => slot));
    let weapon = data.items.DefaultWeapon;
    for (const [slot, id, item] of worn) {
      if (slot === "Weapon" && item.weapon) weapon = item;
      this.addStats(p, item.eq);
      mods.set(`item:${id}`, item.eq.mods);
    }
    if (weapon === data.items.DefaultWeapon) this.addStats(p, weapon.eq);
    this.weapon = weapon;
    const wornIds = new Set(worn.map(([, id]) => id));
    for (const set of data.setBonuses) {
      const n = set.items.filter((i) => wornIds.has(i)).length;
      set.bonuses.forEach((b, i) => { if (n >= b.count) mods.set(`set:${set.id}:${i}`, b.mods); });
    }

    const type = data.weaponTypes[weapon.weapon.type];
    p.stance = type.stances.includes(setup.stance) ? setup.stance : type.stances[0];
    p.damageType = weapon.weapon.damageType;
    mods.set("stance", data.stances[p.stance].mods);
    const style = data.styles[data.stances[p.stance].style];

    this.spell = null;
    if (style.usesSpells) {
      const usable = data.spells.filter((s) => weapon.weapon.elements.includes(s.element));
      this.spell = usable.find((s) => s.id === setup.spell) ?? null;
      if (this.spell) this.addStats(p, this.spell);
      else this.warnings.push("no spell selected: a magic stance can't attack without one");
      p.element = this.spell?.element ?? "Neutral";
    } else {
      p.element = weapon.weapon.elements[0] ?? "Neutral";
    }
    this.imbuement = data.imbuements.find((i) => i.id === setup.imbuement && weapon.weapon.elements.includes(i.element)) ?? null;
    if (this.imbuement) mods.set("imbuement", this.imbuement.mods);

    this.ammoType = weapon.weapon.ammo ?? null;
    this.ammoItem = null;
    if (this.ammoType) {
      const found = worn.find(([, , item]) => item.eq.ammoType === this.ammoType);
      this.ammoItem = found?.[1] ?? null;
      if (!found) this.warnings.push(`this weapon needs ${this.ammoType} equipped to attack`);
    }

    this.prayers = (setup.prayers ?? []).map((id) => data.prayers.find((x) => x.id === id)).filter(Boolean);
    for (const pr of this.prayers) mods.set(`prayer:${pr.id}`, pr.mods);
    this.prayerCost = this.prayers.reduce((a, pr) => a + pr.cost, 0);
    for (const id of setup.extras ?? []) {
      const ex = data.extras.find((x) => x.id === id);
      if (ex) mods.set(`extra:${id}`, ex.mods);
    }
    // Toolbelt items give their bonuses for as long as one is in the slot (ToolbeltComponent
    // takes the item out when the last one is used). The supply is assumed not to run out; what
    // is used up is counted. The game refuses the same item in two slots.
    this.toolbelt = [];
    for (const slot of data.toolbeltSlots ?? []) {
      const id = setup.toolbelt?.[slot.id], tb = data.items[id]?.tb;
      if (!tb || tb.type !== slot.type || this.toolbelt.some((t) => t.id === id)) continue;
      mods.set(`toolbelt:${id}`, tb.mods);
      this.toolbelt.push({ id, slot, uses: tb.uses ?? [] });
    }

    this.food = setup.food && data.items[setup.food]?.food ? { id: setup.food, ...data.items[setup.food].food } : null;
    this.foodQty = this.food ? (setup.foodQty ?? Infinity) : 0;
    if (this.food && this.foodQty > 0) mods.set("food", this.food.mods);

    if (this.area) {
      p.darkness = this.area.darkness;
      for (const id of this.area.passives) mods.set(`areaPassive:${id}`, data.passives[id]?.mods);
      if (this.area.effect?.mods && !(mods.sum("CombatAreas.DisableAreaEffect", { Area: this.area.id }) > 0)) {
        mods.set("areaEffect", this.area.effect.mods, this.area.effect.magnitude);
      }
    }

    p.attacks = this.normalizeAttacks(this.spell?.attack ? [[this.spell.attack, 1]] : worn.flatMap(([, , item]) => item.eq.attacks ?? []));
    p.hp = this.S(p).maxHp;
  }

  // FightingSlayerTask, CombatInArea, EquipmentSlotEquipped, PrayerActive, UsingAttackStance,
  // UsingCombatStyle, UsingSpell and HasWard conditions. Anything else never holds.
  condition(c) {
    const who = c.who === "Enemy" ? this.enemy : this.player;
    switch (c.t) {
      case "slayer": return !!this.setup.slayerTask;
      case "area": return !!this.area && (c.area ? this.area.id === c.area : this.area.cat === c.cat);
      case "slot": return this.wornSlots.has(c.slot);
      case "prayer": return c.prayer ? this.prayers.some((p) => p.id === c.prayer) : this.prayers.length > 0;
      case "stance": return who.stance === c.stance;
      case "style": return this.data.stances[who.stance].style === c.style;
      case "spell": return this.spell?.id === c.spell;
      case "ward": {
        // The character's ward before modifiers; no limits given means "has any".
        const ward = Math.max(trunc(who.base[this.data.styles[this.data.stances[who.stance].style].wardStat] ?? 0), 0);
        if (c.min == null && c.max == null) return ward > 0;
        return (c.min == null || ward >= c.min) && (c.max == null || ward <= c.max);
      }
      default: return false;
    }
  }

  // An event that may use up toolbelt items: each ConsumesOn trigger that matches takes one,
  // unless the slot's preservation chance saves it (ActiveToolbeltSlot).
  used(kind, c, ev) {
    if (this.toolbelt.length === 0) return;
    for (const t of this.toolbelt) {
      for (const u of t.uses) {
        if (u.t !== kind || (u.who && u.who !== c.name)) continue;
        if (kind === "Attacked") {
          if ((u.hit != null && u.hit !== ev.hit) || (u.n != null && u.n !== ev.totalAttack) || (u.nHit != null && u.nHit !== ev.totalHit)
            || (u.nMiss != null && u.nMiss !== ev.totalMiss)) continue;
        } else if (kind === "FoodEaten") {
          if ((u.auto != null && u.auto !== ev.auto) || (u.item && u.item !== ev.item)) continue;
        } else if (kind === "EnemyKilled") {
          if (u.enemy && u.enemy !== ev.enemy) continue;
        }
        if (u.conds && !u.conds.every((x) => this.condition(x))) continue;
        if (u.chance != null && !this.roll(u.chance)) continue;
        const kept = this.roll(this.mods.sum("Toolbelt.PreservationChance", { SlotType: t.slot.type, SlotCategory: t.slot.cat, Item: t.id }));
        const count = kept ? this.res.toolbeltSaved : this.res.toolbelt;
        count[t.id] = (count[t.id] ?? 0) + 1;
      }
    }
  }

  // ExperienceStats.XpToAdd for one skill.
  xpGain(skill, base) {
    const x = { Component: skill };
    return (base + this.mods.sum("Experience.FlatXPGained", x)) * (1 + this.mods.sum("Experience.PercentXPGained", x));
  }

  normalizeAttacks(list) {
    const byAttack = new Map();
    let total = 0;
    for (const [id, chance] of list) {
      total += chance;
      byAttack.set(id, (byAttack.get(id) ?? 0) + chance);
    }
    const out = [];
    if (total < 1) {
      out.push(["Normal", 1 - total]);
      for (const [id, ch] of byAttack) out.push([id, ch]);
    } else {
      for (const [id, ch] of byAttack) out.push([id, ch / total]);
    }
    return out;
  }

  // ---- stats --------------------------------------------------------------------------------

  ms(interval) {
    return Math.max(roundHalfEven(interval / (1000 / this.tps)), 1);
  }

  levelSum(ratios, levels) {
    let t = 0;
    for (const [lvl, ratio] of ratios) t += levels[lvl] * ratio;
    return t;
  }

  // CharacterStats for one character, recomputed only after a modifier or input changed.
  S(c) {
    const version = this.mods.version;
    if (c.calcVersion === version && c.calcInput === c.input) return c.calc;
    const cacheKey = `${this.mods.signature}|${c.input}`;
    const cached = c.cache.get(cacheKey);
    if (cached) {
      c.calc = cached;
      c.calcVersion = version;
      c.calcInput = c.input;
      return cached;
    }
    const { data, mods } = this;
    const stance = data.stances[c.stance], style = data.styles[stance.style];
    const ctx = { Component: c.name, CombatStyle: stance.style, AttackStance: c.stance, Element: c.element };
    const sum = (stat, extra) => mods.sum(`Character.${stat}`, extra ? { ...ctx, ...extra } : ctx);

    const levels = {};
    for (const l of data.levels) levels[l] = trunc((c.levels[l] ?? 1) + sum("FlatCombatLevel", { CombatLevel: l }));
    const stats = {};
    for (const s of data.stats) {
      const x = { CombatStat: s.id };
      let v = ((c.base[s.id] ?? 0) + sum("FlatCombatStatValue", x)) * (1 + sum("PercentCombatStatValue", x));
      if (!s.pct) v = roundHalfEven(v);
      if (!s.neg) v = Math.max(0, v);
      stats[s.id] = v;
    }
    const power = {}, prot = {};
    for (const dt of data.damageTypes) {
      const x = { DamageType: dt };
      power[dt] = Math.max(trunc(((c.basePower[dt] ?? 0) + sum("FlatPowerRating", x)) * (1 + sum("PercentPowerRating", x))), 1);
      prot[dt] = Math.max(trunc(((c.baseProt[dt] ?? 0) + sum("FlatProtectionRating", x)) * (1 + sum("PercentProtectionRating", x))), 0);
    }

    const mh = style.maxHit, mhLevel = this.levelSum(mh.levels, levels);
    const baseMaxHit = mh.type === "StrengthBonus"
      ? Math.floor(22 + mhLevel + ((mhLevel + 17) * stats[mh.strStat]) / 64)
      : Math.floor(stats[mh.maxHitStat] * (1 + stats[mh.bonusStat]) * (1 + (mhLevel + 1) / 200));
    const maxHit = Math.max(Math.floor((baseMaxHit * (1 + sum("PercentMaxHit")) + sum("FlatMaxHit")) * (1 + sum("MaxHitCombatTriangle"))), 1);
    const minHit = clamp(Math.floor(1 + sum("FlatMinHit") + maxHit * sum("MinHitBasedOnMaxHit")), 1, maxHit);

    const darkness = trunc(c.darkness * (1 + sum("PercentDarkness")) + sum("FlatDarkness") - sum("FlatLight"));
    const dark = 1 - 0.05 * clamp(darkness, 0, 20);
    const baseAccuracy = Math.floor((this.levelSum(style.accLevels, levels) + 9) * (stats[stance.accStat] + 64));
    const accuracy = Math.max(trunc(Math.floor(baseAccuracy * (1 + sum("PercentAccuracyRating"))) * dark), 1);

    // Evasion is rated per attacking stance, with that stance's style and defence stat.
    const evasion = {};
    for (const [id, st] of Object.entries(data.stances)) {
      const x = { Component: c.name, CombatStyle: st.style, AttackStance: id, Element: c.element };
      const base = Math.floor((this.levelSum(data.styles[st.style].evaLevels, levels) + 9) * (stats[st.evaStat] + 64));
      evasion[id] = Math.max(trunc(Math.floor(base * (1 + mods.sum("Character.PercentEvasionRating", x)) + mods.sum("Character.FlatEvasionRating", x)) * dark), 1);
    }

    const interval = Math.max(Math.floor(trunc(stats[style.intervalStat]) * (1 + sum("PercentAttackInterval")) + sum("FlatAttackInterval")), 250);
    const maxHp = Math.max(Math.floor(levels[style.hpLevel] * 10 * (1 + sum("PercentMaxHitpoints")) + sum("FlatMaxHitpoints")), 1);

    c.calc = {
      levels, stats, power, prot, baseMaxHit, maxHit, minHit, darkness, accuracy, evasion, interval, maxHp,
      intervalTicks: this.ms(interval),
      maxWard: trunc(stats[style.wardStat]),
      baseArmour: Math.max(trunc(c.base[style.armourStat] ?? 0), 0),
      armour: Math.max(trunc(stats[style.armourStat]), 0),
      lifesteal: sum("DisableLifesteal") > 0 ? 0 : stats[style.lifestealStat],
      critChance: clamp(sum("FlatCriticalHitChance"), 0, 1),
      critMult: Math.max(1.5 + sum("FlatCriticalHitMultiplier"), 1),
      pctDamageTaken: sum("PercentDamageTaken"),
      pctDamageDealt: sum("PercentDamageDealt"),
      negation: sum("AttackDamageNegationChance"),
      doubleWard: sum("DoubleWardDamageChance"),
      reflect: sum("PercentAttackReflect"),
      style: stance.style,
    };
    c.calcVersion = version;
    c.calcInput = c.input;
    if (c.cache.size > 4000) c.cache.clear();
    c.cache.set(cacheKey, c.calc);
    return c.calc;
  }

  // TargetCharacterStats for attacker a against defender d (a may equal d: self-inflicted effects).
  T(a, d) {
    const pair = a.name + d.name;
    const version = this.mods.version;
    let t = this.tsLast[pair];
    if (t && t.version === version && t.a === a.input && t.d === d.input) return t.value;
    const cacheKey = `${pair}|${this.mods.signature}|${a.input}|${d.input}`;
    const cached = this.tsCache.get(cacheKey);
    if (cached) {
      this.tsLast[pair] = { version, a: a.input, d: d.input, value: cached };
      return cached;
    }
    const { mods, data } = this;
    const A = this.S(a), D = this.S(d);
    const actx = { Component: a.name, CombatStyle: A.style, AttackStance: a.stance, Element: a.element };
    const from = { Component: d.name, CombatStyle: A.style, AttackStance: a.stance, Element: a.element };
    const eva = D.evasion[a.stance], acc = A.accuracy;
    const hitChance = clamp((acc >= eva ? 1 - eva / 2 / acc : acc / 2 / eva) + mods.sum("Target.FlatHitChance", actx), 0, 1);
    const resistance = {};
    for (const dt of data.damageTypes) {
      const x = { Component: d.name, CombatStyle: D.style, AttackStance: d.stance, Element: d.element, DamageType: dt };
      const p = A.power[dt], r = D.prot[dt];
      resistance[dt] = clamp(clamp((r / (p + r) + mods.sum("Target.FlatResistance", x)) * (1 + mods.sum("Target.PercentResistance", x)), 0, 0.7)
        * (1 + mods.sum("Target.ResistanceCombatTriangle", x)), 0, 1);
    }
    t = {
      hitChance, resistance,
      takenFrom: mods.sum("Target.PercentDamageTakenFrom", from),
      takenFromAttacks: mods.sum("Target.PercentDamageTakenFromAttacks", from),
      immunity: mods.sum("Target.ImmunityFrom", from),
    };
    if (this.tsCache.size > 8000) this.tsCache.clear();
    this.tsCache.set(cacheKey, t);
    this.tsLast[pair] = { version, a: a.input, d: d.input, value: t };
    return t;
  }

  foodStats() {
    const { mods } = this;
    if (this.foodCache?.version === mods.version) return this.foodCache;
    const x = { Item: this.food.id };
    const healing = Math.max(trunc(this.food.heal * (1 + mods.sum("CombatFood.PercentHealing", x)) + mods.sum("CombatFood.FlatHealing", x)), 1);
    const efficiency = Math.max(1 + mods.sum("CombatFood.FlatAutoEatEfficiency", x) + mods.global("GlobalFlatAutoEatEfficiency"), 0.01);
    return this.foodCache = {
      version: mods.version,
      healing,
      autoEatHealing: Math.max(trunc(healing * efficiency), 1),
      threshold: clamp(0.25 + mods.sum("CombatFood.FlatAutoEatThreshold", x) + mods.global("GlobalFlatAutoEatThreshold"), 0, 1),
      limit: clamp(1 + mods.sum("CombatFood.FlatAutoEatLimit", x) + mods.global("GlobalFlatAutoEatLimit"), 0, 1),
      efficiency,
      preservation: mods.sum("CombatFood.FoodPreservationChance", x),
    };
  }

  // ---- random -------------------------------------------------------------------------------

  roll(chance) {
    if (chance <= 0) return false;
    if (chance >= 1) return true;
    return this.rng() < chance;
  }

  randInt(min, max) {
    if (max <= min) return min;
    return min + Math.floor(this.rng() * (max - min + 1));
  }

  rollWeighted(rows, weightIndex) {
    let total = 0;
    for (const r of rows) total += r[weightIndex];
    let x = this.rng() * total;
    for (const r of rows) {
      x -= r[weightIndex];
      if (x < 0) return r;
    }
    return rows[rows.length - 1];
  }

  rollFormula(f, c) {
    switch (f.type) {
      case "NormalDamage": {
        const s = this.S(c);
        return this.randInt(trunc(s.minHit * f.Percent), trunc(s.maxHit * f.Percent));
      }
      case "MaxHit": return trunc(this.S(c).maxHit * f.Percent);
      case "Fixed": return f.Damage;
      case "FixedRange": return this.randInt(f.Minimum, f.Maximum);
      case "CurrentHitpoints": return trunc(c.hp * f.Percent);
      case "MaxHitpoints": return trunc(this.S(c).maxHp * f.Percent);
      case "DamageDealt": return trunc(c.lastDmg * f.Percent);
      default: return 0;
    }
  }

  // ---- health -------------------------------------------------------------------------------

  // Returns the hitpoints actually removed. `source` is the character credited with the damage.
  damage(target, amount, source) {
    const n = Math.min(amount, target.hp);
    target.hp -= n;
    const r = this.res;
    if (target === this.player) {
      r.damageTaken += n;
      if (n > r.largestHitTaken) r.largestHitTaken = n;
      if (target.hp < r.lowestHp) r.lowestHp = target.hp;
      if (n > 0 && target.hp !== 0) this.autoEat();
    } else if (source === this.player) {
      r.damageDealt += n;
    }
    if (target.hp === 0 && n > 0) target.isDying = true;
    // An attacker heals from any damage it causes to its current target (attacks, effects, reflect).
    if (source && source !== target && source.target === target) {
      const ls = this.S(source).lifesteal;
      if (ls > 0 && source.hp > 0) this.heal(source, Math.max(trunc(n * ls), 1), "lifesteal");
    }
    return n;
  }

  heal(c, amount, cause) {
    const n = Math.min(amount, this.S(c).maxHp - c.hp);
    if (n <= 0) return 0;
    c.hp += n;
    if (c === this.player) {
      this.res.healed += n;
      if (cause === "lifesteal") this.res.lifestealHealed += n;
    }
    return n;
  }

  autoEat() {
    if (!this.food) return;
    const p = this.player, max = this.S(p).maxHp, fs = this.foodStats();
    if (p.hp > roundHalfEven(fs.threshold * max)) return;
    if (this.foodQty <= 0) return;
    let n = Math.max(1, Math.floor((fs.limit * max - p.hp) / fs.autoEatHealing));
    n = Math.min(n, this.foodQty);
    this.heal(p, n * fs.autoEatHealing, "food");
    if (this.roll(fs.preservation)) this.res.foodPreserved += n;
    else {
      this.foodQty -= n;
      this.res.foodEaten += n;
      if (this.foodQty <= 0) {
        this.mods.remove("food");
        if (this.res.ranOutOfFood == null) this.res.ranOutOfFood = this.tick;
      }
    }
    this.res.autoEats++;
    this.fire("FoodEaten", null, { auto: true });
    this.used("FoodEaten", null, { auto: true, item: this.food.id });
  }

  // ---- damage modification ------------------------------------------------------------------

  modifyAttackDamage(c, damage, dt) {
    let num = damage * (1 + this.S(c).pctDamageDealt);
    const t = c.target;
    if (!t) return trunc(Math.max(num, 1));
    const ts = this.T(c, t), T = this.S(t);
    num *= 1 + T.pctDamageTaken + ts.takenFrom + ts.takenFromAttacks;
    num *= 1 - ts.resistance[dt];
    if (T.maxWard > 0) num *= 1 - t.ward / T.maxWard;
    if (!t.armourBroken) num -= T.armour;
    return trunc(Math.max(num, 1));
  }

  modifyEffectDamage(source, damage, dt, target, effect) {
    const ts = target === source ? this.T(source, source) : source.target ? this.T(source, source.target) : null;
    let num = damage * (1 + this.S(source).pctDamageDealt);
    let taken = this.S(target).pctDamageTaken + this.mods.sum("CombatEffect.PercentDamageTaken", { Component: target.name, Effect: effect.id });
    if (ts) taken += ts.takenFrom;
    num *= 1 + taken;
    if (ts) num *= 1 - ts.resistance[dt];
    if (!target.armourBroken) num -= this.S(target).armour;
    return trunc(Math.max(num, 1));
  }

  reflect(reflector, attacker, healthDamage) {
    if (healthDamage === 0) return;
    const R = this.S(reflector);
    if (!(R.reflect > 0)) return;
    let num = trunc(healthDamage * R.reflect) * (1 + R.pctDamageDealt);
    const ts = reflector.target ? this.T(reflector, reflector.target) : null;
    num *= 1 + this.S(attacker).pctDamageTaken + (ts ? ts.takenFrom : 0);
    if (ts) num *= 1 - ts.resistance[reflector.damageType];
    if (!attacker.armourBroken) num -= this.S(attacker).armour;
    // Reflected damage cannot kill.
    const val = Math.min(Math.max(trunc(num), 1), attacker.hp - 1);
    if (val > 0) this.damage(attacker, val, reflector);
  }

  // ---- turns --------------------------------------------------------------------------------

  newTurn(kind, extra) {
    return { kind, executing: false, finished: false, exited: false, started: false, attack: null,
      hitIndex: 0, hitCount: 0, totalAttack: 0, totalHit: 0, hitTimer: 0, ...extra };
  }

  rollNextAttack(c) {
    let acc = 0, index = 0;
    const x = this.rng();
    for (let i = 0; i < c.attacks.length; i++) {
      acc += c.attacks[i][1];
      if (x < acc) { index = i; break; }
    }
    return this.data.attacks[c.attacks[index]?.[0] ?? "Normal"];
  }

  startAttackTurn(c) {
    this.setNewTurn(c, this.newTurn(ATTACK, { attack: this.rollNextAttack(c) }));
  }

  // `from` is the turn asking for the change; a turn that was already replaced may not start another.
  nextAttackTurn(c, from, finished) {
    if (from.exited) return;
    from.finished = finished;
    this.startAttackTurn(c);
  }

  stun(c, effect, turns) {
    c.turn.finished = c.turn.finished || c.turn.executing;
    this.setNewTurn(c, this.newTurn(STUN, { effect, turnsLeft: turns }));
  }

  continueStun(c, from, turns, finished) {
    if (from.exited) return;
    from.finished = finished;
    this.stun(c, from.effect, turns);
  }

  interruptTurn(c) {
    if (c.nextTurn) return;
    const t = c.turn;
    if (t.kind === ATTACK) this.nextAttackTurn(c, t, t.executing);
    else if (t.kind === STUN) this.continueStun(c, t, t.turnsLeft, t.executing);
  }

  setNewTurn(c, action) {
    if (c.nextTurn) {
      if (action.kind < c.nextTurn.kind) c.nextTurn = action;
      return;
    }
    c.nextTurn = action;
    const old = c.turn;
    old.started = false;
    old.hitTimer = 0;
    old.executing = false;
    old.exited = true;
    if (old.finished) this.emitTurnEnded(c);
    const next = c.nextTurn;
    c.turnTimer = next.kind === IDLE ? 0 : this.S(c).intervalTicks;
    c.turn = next;
    c.nextTurn = null;
  }

  charTick(c) {
    if (c.turnTimer > 0 && --c.turnTimer === 0) {
      const t = c.turn;
      t.executing = true;
      if (t.kind === ATTACK) this.attackStep(c, t);
      else if (t.kind === STUN) {
        const left = t.turnsLeft - 1;
        if (left <= 0) this.nextAttackTurn(c, t, true);
        else this.continueStun(c, t, left, true);
      }
    }
    const t = c.turn;
    if (t.executing && t.hitTimer > 0 && --t.hitTimer === 0) this.attackStep(c, t);
  }

  canAttack(c, t) {
    if (c !== this.player) return true;
    let ok = true;
    if (this.ammoType && !this.ammoItem) ok = false;
    if (t.totalAttack === 0 && this.data.styles[this.S(c).style].usesSpells) {
      if (!this.spell) return false;
      this.spendRunes(this.spell);
    }
    return ok;
  }

  spendRunes(spell) {
    const { mods, res } = this;
    const ctx = { Spell: spell.id, Element: spell.element };
    if (this.roll(mods.sum("MagicSpell.RunePreservationChance", ctx))) return;
    for (const [rune, qty] of spell.runes) {
      const n = Math.max(qty + trunc(mods.sum("MagicSpell.FlatRuneCost", { ...ctx, Rune: rune })), 1);
      res.runes[rune] = (res.runes[rune] ?? 0) + n;
    }
  }

  attackStep(c, t) {
    if (!this.canAttack(c, t)) return this.nextAttackTurn(c, t, true);
    if (t.totalAttack === 0) {
      t.started = true;
      this.onAttackTurnStarted(c);
    }
    const hit = this.performAttack(c, t.attack, t.hitIndex, t.totalAttack, t.totalHit);
    t.hitCount++;
    t.totalAttack++;
    if (hit) t.totalHit++;
    if (t.hitCount >= t.attack.hits[t.hitIndex].count) {
      t.hitIndex++;
      t.hitCount = 0;
    }
    if (t.hitIndex >= t.attack.hits.length) this.nextAttackTurn(c, t, true);
    else t.hitTimer = this.ms(t.attack.hits[t.hitIndex].interval);
  }

  onAttackTurnStarted(c) {
    for (const pr of this.prayers) {
      if (pr.on !== c.name) continue;
      const ctx = { Prayer: pr.id, SlotType: pr.slotType, Currency: pr.currency };
      const cost = Math.max(trunc(pr.cost * (1 + this.mods.sum("Prayer.PercentPrayerCost", ctx)) + this.mods.sum("Prayer.FlatPrayerCost", ctx)), 1);
      if (!this.roll(this.mods.sum("Prayer.CostPreservationChance", ctx))) this.res.prayerPoints += cost;
    }
    if (c === this.player && this.imbuement) this.spendRunes(this.imbuement);
  }

  performAttack(c, attack, hitIndex, totalAttack, totalHit) {
    const target = c.target;
    if (!target) return false;
    c.isAttacking = true;
    const ts = this.T(c, target);
    for (const e of attack.pre) this.applyAttackEffect(c, e, target);
    const hit = !(ts.immunity > 0) && (!attack.avoidable || this.roll(this.T(c, target).hitChance));
    let dealt = 0;
    if (hit) {
      const dt = attack.damageType ?? c.damageType;
      let dmg = 0;
      for (const d of attack.hits[hitIndex].damage) dmg += this.rollFormula(d.f, d.who === "Attacker" ? c : target);
      const C = this.S(c);
      if (this.roll(C.critChance)) dmg = trunc(dmg * C.critMult);
      if (this.roll(this.S(target).negation)) dmg = 0;
      if (dmg > 0) {
        const modified = this.modifyAttackDamage(c, dmg, dt);
        dealt = this.damage(target, modified, c);
        this.reflect(target, c, dealt);
        if (target.ward > 0) {
          const wd = this.roll(this.S(c).doubleWard) ? 2 : 1;
          target.ward -= Math.min(wd, target.ward);
        }
        const T = this.S(target);
        if ((T.baseArmour > 0 || T.armour > 0) && modified >= T.armour) target.armourBroken = true;
      }
      c.lastDmg = dealt;
      for (const e of attack.onHit) this.applyAttackEffect(c, e, target);
      totalHit++;
    } else {
      c.lastDmg = 0;
    }
    totalAttack++;
    const ev = { hit, totalAttack, totalHit, totalMiss: totalAttack - totalHit };

    const r = this.res;
    if (c === this.player) {
      r.playerAttacks++;
      if (hit) r.playerHits++;
      if (hit && dealt > 0) {
        for (const [skill, per] of this.data.stances[c.stance].xp) r.xp[skill] = (r.xp[skill] ?? 0) + this.xpGain(skill, per) * dealt;
        // Prayer experience from the damage dealt while any prayer is on.
        if (this.prayers.length) r.xp.Prayer = (r.xp.Prayer ?? 0) + this.xpGain("Prayer", Math.sqrt(3 + 0.2 * dealt * this.prayerCost));
      }
    } else {
      r.enemyAttacks++;
      if (hit) r.enemyHits++;
    }

    // Attacked: the attacker's triggers, then its attack-charging effects.
    this.used("Attacked", c, ev);
    this.fire("OnAttack", c, ev);
    for (const e of [...c.effects]) if (e.kind === "AttackCharging") this.chargingAttacked(e, ev);
    // Defended: the target's triggers, then its attack-counting effects.
    this.fire("WhenAttacked", target, ev);
    for (const e of [...target.effects]) if (e.kind === "AttackCounting") this.countingDefended(e);

    if (c === this.player && this.ammoType && !this.roll(this.mods.sum("AmmoConsumption.AmmoPreservationChance", { AmmoType: this.ammoType }))) r.ammo++;
    c.isAttacking = false;
    return hit;
  }

  applyAttackEffect(c, e, target) {
    if (!this.roll(e.chance)) return;
    this.applyEffect(e.effect, e.to === "Self" ? c : target, c);
  }

  // ---- effect triggers ----------------------------------------------------------------------

  fire(kind, c, ev) {
    if (this.mods.triggers.size === 0) return;
    for (const t of [...this.mods.triggers.values()]) {
      if (t.trig.t !== kind) continue;
      const who = t.who === "Player" ? this.player : this.enemy;
      if (kind === "FoodEaten") {
        if (t.trig.auto != null && t.trig.auto !== ev.auto) continue;
      } else {
        if (who !== c) continue;
        if (ev && !this.triggerMatches(t.trig.k, ev)) continue;
      }
      if (t.cond && !this.condition(t.cond)) continue;
      if (!this.roll(t.chance)) continue;
      if (t.to === "Target") {
        if (who.target) this.applyEffect(t.effect, who.target, who);
      } else this.applyEffect(t.effect, who, who);
    }
  }

  triggerMatches(k, e) {
    switch (k) {
      case "OnAttack": case "WhenAttacked": return true;
      case "OnFirstAttack": case "WhenFirstAttacked": return e.totalAttack === 1;
      case "OnHit": case "WhenHit": return e.hit;
      case "OnFirstHit": case "WhenFirstHit": return e.hit && e.totalHit === 1;
      case "OnMiss": case "WhenAttackEvaded": return !e.hit;
      case "OnFirstMiss": case "WhenFirstAttackEvaded": return !e.hit && e.totalMiss === 1;
      case "OnFirstAttackHit": return e.hit && e.totalAttack === 1 && e.totalHit === 1;
      case "OnFirstAttackMiss": return !e.hit && e.totalAttack === 1 && e.totalMiss === 1;
      default: return true;
    }
  }

  // ---- effects ------------------------------------------------------------------------------

  avoidance(target, id) {
    return this.mods.sum("CombatEffect.AvoidanceChance", { Component: target.name, Effect: id });
  }

  applyEffect(ref, target, source) {
    const def = this.data.effects[ref.id];
    if (!def) return;
    if (!def.positive && target.ward > 0) return;
    if (source.target === target && this.T(source, target).immunity > 0) return;
    const existing = target.effects.find((e) => e.id === ref.id);
    if (existing) {
      if (!this.roll(this.avoidance(target, ref.id))) this.reapplyEffect(existing, ref.cfg);
      return;
    }
    if (this.roll(this.avoidance(target, ref.id))) return;
    const cfg = ref.cfg ?? {};
    const e = { id: ref.id, def, kind: def.kind, target, source, key: `effect:${target.name}:${ref.id}` };
    const count = target === this.player ? this.res.effectsOnPlayer : this.res.effectsOnEnemy;
    count[ref.id] = (count[ref.id] ?? 0) + 1;
    switch (def.kind) {
      case "DamageOverTime":
        e.stacks = Math.min(cfg.StacksToAdd ?? def.DefaultStacksToAdd, def.MaxStacks);
        e.procs = 0;
        e.damageType = source.damageType;
        break;
      case "Stacking":
        e.stacks = Math.min(cfg.StacksToAdd ?? def.DefaultStacksToAdd, def.MaxStacks);
        break;
      case "AttackCharging":
        e.stacks = Math.min(cfg.StacksToAdd ?? def.DefaultStacksToAdd, def.StacksRequired);
        break;
      case "TurnCounting": case "Stun":
        e.turnsLeft = cfg.Turns ?? def.DefaultTurns;
        break;
      case "RandomMagnitude":
        e.turnsLeft = cfg.Turns ?? def.DefaultTurns;
        e.stacks = this.randInt(cfg.MinStacks ?? def.DefaultMinStacks, cfg.MaxStacks ?? def.DefaultMaxStacks);
        break;
      case "AttackCounting":
        e.attacksLeft = cfg.Attacks ?? def.DefaultAttacks;
        break;
      case "EndOfTurnDamage":
        e.damageType = source.damageType;
        break;
    }
    target.effects.push(e);
    const addMods = (mult = 1) => { if (def.mods) this.mods.set(e.key, { c: def.mods }, mult, target.name); };
    switch (def.kind) {
      case "DamageOverTime":
        e.timer = this.ms(def.ProcInterval);
        addMods(e.stacks);
        if (def.ShouldInterruptTurn) this.interruptTurn(target);
        e.damagePerProc = Math.max(this.rollFormula(def.damage.f, def.damage.who === "Source" ? source : target), 1) * e.stacks;
        break;
      case "Stacking": case "RandomMagnitude":
        if (def.kind === "RandomMagnitude") e.duringTurn = target.turn.executing;
        addMods(e.stacks);
        break;
      case "AttackCharging":
        if (e.stacks >= def.StacksRequired) {
          addMods();
          e.whileAttacking = target.isAttacking;
        }
        break;
      case "TurnCounting":
        e.duringTurn = target.turn.executing;
        addMods();
        break;
      case "Stun":
        e.duringTurn = target.turn.executing;
        addMods();
        this.stun(target, e, e.turnsLeft);
        break;
      case "AttackCounting":
        e.duringAttack = !!target.target && target.target.isAttacking;
        addMods();
        break;
    }
  }

  reapplyEffect(e, cfg = {}) {
    const def = e.def;
    if (e.kind === "DamageOverTime" || e.kind === "Stacking") {
      if (e.stacks >= def.MaxStacks) return;
      const add = Math.min(def.MaxStacks - e.stacks, cfg.StacksToAdd ?? def.DefaultStacksToAdd);
      e.stacks += add;
      if (e.kind === "DamageOverTime") {
        e.damagePerProc += Math.max(this.rollFormula(def.damage.f, def.damage.who === "Source" ? e.source : e.target), 1) * add;
      }
      if (def.mods) this.mods.set(e.key, { c: def.mods }, e.stacks, e.target.name);
    } else if (e.kind === "AttackCharging") {
      if (e.stacks >= def.StacksRequired) return;
      e.stacks += Math.min(def.StacksRequired - e.stacks, cfg.StacksToAdd ?? def.DefaultStacksToAdd);
      if (e.stacks >= def.StacksRequired) {
        if (def.mods) this.mods.set(e.key, { c: def.mods }, 1, e.target.name);
        e.whileAttacking = e.target.isAttacking;
      }
    }
  }

  removeEffect(e) {
    const i = e.target.effects.indexOf(e);
    if (i === -1) return;
    e.target.effects.splice(i, 1);
    this.mods.remove(e.key);
  }

  clearEffects(c) {
    for (const e of c.effects) this.mods.remove(e.key);
    c.effects.length = 0;
  }

  effectDamage(e, amount) {
    if (e.target.ward > 0) return;
    const modified = this.modifyEffectDamage(e.source, amount, e.damageType, e.target, e);
    const n = this.damage(e.target, modified, e.source);
    const ls = this.mods.sum("CombatEffect.EffectLifesteal", { Component: e.source.name, Effect: e.id });
    if (ls > 0 && e.source.hp > 0) this.heal(e.source, Math.max(trunc(n * ls), 1), "lifesteal");
  }

  effectsTick() {
    for (const c of [this.player, this.enemy]) {
      if (c.effects.length === 0) continue;
      for (const e of [...c.effects]) {
        if (e.kind !== "DamageOverTime" || --e.timer > 0) continue;
        this.effectDamage(e, e.damagePerProc);
        if (++e.procs >= e.def.ProcCount) this.removeEffect(e);
        else e.timer = this.ms(e.def.ProcInterval);
      }
    }
  }

  emitTurnEnded(c) {
    this.used("TurnEnded", c);
    if (c.effects.length === 0) return;
    for (const e of [...c.effects]) {
      if (!c.effects.includes(e)) continue;
      switch (e.kind) {
        case "TurnCounting": case "Stun": case "RandomMagnitude":
          if (e.duringTurn) { e.duringTurn = false; break; }
          if (--e.turnsLeft <= 0) {
            if (e.def.removal) this.applyEffect(e.def.removal, c, c);
            this.removeEffect(e);
          }
          break;
        case "EndOfTurnDamage": {
          const who = e.def.damage.who === "Source" ? e.source : e.target;
          this.effectDamage(e, this.rollFormula(e.def.damage.f, who));
          break;
        }
        case "EndOfTurnHealing": {
          const who = e.def.heal.who === "Source" ? e.source : e.target;
          this.heal(c, this.rollFormula(e.def.heal.f, who), "effect");
          break;
        }
      }
    }
  }

  emitFightEnded(c) {
    // Damage over time is the one kind of effect that outlives the fight.
    for (const e of [...c.effects]) if (e.kind !== "DamageOverTime") this.removeEffect(e);
  }

  chargingAttacked(e, ev) {
    if (e.stacks >= e.def.StacksRequired) {
      if (e.whileAttacking) e.whileAttacking = false;
      else this.removeEffect(e);
    } else if (e.def.RemoveOnMiss && !ev.hit) this.removeEffect(e);
  }

  countingDefended(e) {
    if (e.duringAttack) { e.duringAttack = false; return; }
    if (--e.attacksLeft <= 0) this.removeEffect(e);
  }

  // ---- fight flow ---------------------------------------------------------------------------

  nextEnemyId() {
    if (this.forceEnemy || !this.area?.dungeon) return this.forceEnemy ?? this.setup.enemy;
    if (this.progress === this.sequence.length) {
      this.progress = 0;
      this.res.dungeons++;
    }
    return this.rollWeighted(this.sequence[this.progress++], 1)[0];
  }

  startSpawning() {
    const { data, enemy: e, mods } = this;
    const id = this.nextEnemyId();
    const def = data.enemies[id];
    if (e.id !== id) {
      for (const p of e.passiveKeys ?? []) mods.remove(p);
      e.id = id;
      e.def = def;
      e.base = {}; e.basePower = {}; e.baseProt = {};
      this.addStats(e, def);
      e.levels = { ...def.levels };
      e.passiveKeys = def.passives.map((p) => `passive:${p}`);
      def.passives.forEach((p) => mods.set(`passive:${p}`, data.passives[p]?.mods));
      e.attacks = this.normalizeAttacks(def.attacks);
    }
    e.stance = def.stances.length > 1 ? this.rollWeighted(def.stances, 1)[0] : def.stances[0][0];
    e.damageType = def.damageType;
    e.element = def.element;
    e.input = `${id}/${e.stance}`;
    const E = this.S(e);
    e.hp = E.maxHp;
    e.ward = Math.max(E.maxWard, 0);
    e.armourBroken = false;
    e.isDying = false;
    this.spawnTimer = Math.max(trunc(data.spawnInterval * (1 + mods.sum("CombatAction.PercentSpawnInterval", {})) + mods.sum("CombatAction.FlatSpawnInterval", {})), 250);
    this.spawnTimer = this.ms(this.spawnTimer);
    this.state = "spawning";
    this.updateTriangle();
  }

  startFighting() {
    const { player: p, enemy: e } = this;
    p.target = e;
    this.startAttackTurn(p);
    p.ward = Math.max(this.S(p).maxWard, 0);
    p.armourBroken = false;
    this.fire("AtStartOfFight", p, null);
    this.used("FightStarted", p);
    e.target = p;
    this.startAttackTurn(e);
    this.fire("AtStartOfFight", e, null);
    this.used("FightStarted", e);
    this.state = "fighting";
    this.updateTriangle();
  }

  stopFighting(c) {
    c.target = null;
    this.setNewTurn(c, this.newTurn(IDLE));
    c.lastDmg = 0;
    this.emitFightEnded(c);
  }

  cleanupFighting() {
    this.stopFighting(this.player);
    this.stopFighting(this.enemy);
    this.clearEffects(this.enemy);
  }

  // Combat triangle and elemental bonuses only exist while a fight is on.
  updateTriangle() {
    const { data, mods, player: p, enemy: e } = this;
    let key = null;
    if (this.state === "fighting") key = `${this.S(p).style}|${this.S(e).style}|${p.element}|${e.element}`;
    if (key === this.triangleKey) return;
    for (const k of this.triangleMods ?? []) mods.remove(k);
    this.triangleMods = [];
    this.triangleKey = key;
    if (!key) return;
    const ps = this.S(p).style, es = this.S(e).style;
    data.triangle.forEach((t, i) => {
      if (t.player === ps && t.enemy === es) { mods.set(`triangle:${i}`, t.mods); this.triangleMods.push(`triangle:${i}`); }
    });
    data.elemental.forEach((t, i) => {
      if (t.player === p.element && t.enemy === e.element) { mods.set(`elemental:${i}`, t.mods); this.triangleMods.push(`elemental:${i}`); }
    });
  }

  deathTick() {
    const { player: p, enemy: e, res } = this;
    if (p.isDying) {
      this.clearEffects(p);
      this.fire("OnDeath", p, null);
      res.deaths.push(this.tick - res.lastDeathTick);
      res.lastDeathTick = this.tick;
      p.isDying = false;
      this.playerDied = true;
    }
    if (e.isDying) {
      this.clearEffects(e);
      if (this.state === "fighting") this.spawnQueued = true;
      this.fire("OnDeath", e, null);
      this.used("EnemyKilled", null, { enemy: e.id });
      res.kills[e.id] = (res.kills[e.id] ?? 0) + 1;
      res.killCount++;
      // Bonus experience for armoured and warded enemies.
      const E = this.S(e), bonus = 4 * E.baseArmour + 50 * Math.max(trunc(e.base[this.data.styles[E.style].wardStat] ?? 0), 0);
      if (bonus > 0) for (const [skill, per] of this.data.stances[p.stance].xp) res.xp[skill] = (res.xp[skill] ?? 0) + this.xpGain(skill, per * bonus);
      e.isDying = false;
    }
  }

  actionTick() {
    if (this.spawnTimer > 0 && --this.spawnTimer === 0 && this.state === "spawning") this.startFighting();
    if (this.playerDied) {
      // The game stops combat when the player dies and restores full hitpoints; the simulation
      // walks straight back in so that one run can count several deaths.
      this.playerDied = false;
      this.spawnQueued = false;
      if (this.state === "fighting") this.cleanupFighting();
      this.clearEffects(this.player);
      this.player.hp = this.S(this.player).maxHp;
      if (this.area?.dungeon) this.progress = 0;
      this.startSpawning();
      return;
    }
    if (this.spawnQueued) {
      if (this.state === "fighting") {
        this.cleanupFighting();
        this.startSpawning();
      }
      this.spawnQueued = false;
    }
  }

  // Ticks until the next timer fires, so quiet stretches can be skipped in one step.
  quietTicks() {
    let d = Infinity;
    const { player: p, enemy: e } = this;
    if (this.spawnTimer > 0) d = this.spawnTimer;
    for (const c of [p, e]) {
      if (c.turnTimer > 0 && c.turnTimer < d) d = c.turnTimer;
      if (c.turn.hitTimer > 0 && c.turn.hitTimer < d) d = c.turn.hitTimer;
      for (const ef of c.effects) if (ef.kind === "DamageOverTime" && ef.timer < d) d = ef.timer;
    }
    return d;
  }

  // Run for `ticks` more ticks. Returns false if nothing can happen any more.
  run(ticks, { stopOnDeath = false } = {}) {
    if (this.state === "idle") this.startSpawning();
    const end = this.tick + ticks;
    const { player: p, enemy: e, res } = this;
    const deaths = res.deaths.length;
    while (this.tick < end) {
      const quiet = this.quietTicks();
      if (quiet === Infinity) return false;
      const skip = Math.min(quiet - 1, end - this.tick - 1);
      if (skip > 0) {
        if (this.spawnTimer > 0) this.spawnTimer -= skip;
        for (const c of [p, e]) {
          if (c.turnTimer > 0) c.turnTimer -= skip;
          if (c.turn.hitTimer > 0) c.turn.hitTimer -= skip;
          for (const ef of c.effects) if (ef.kind === "DamageOverTime") ef.timer -= skip;
        }
        this.tick += skip;
        if (this.state === "fighting") res.fightTicks += skip;
      }
      this.tick++;
      if (this.state === "fighting") res.fightTicks++;
      this.effectsTick();
      this.charTick(p);
      this.charTick(e);
      this.deathTick();
      this.actionTick();
      if (stopOnDeath && res.deaths.length > deaths) break;
    }
    res.ticks = this.tick;
    return true;
  }

  // ---- reporting ----------------------------------------------------------------------------

  // The numbers the stats panel shows: both sides as they stand at the start of a fight.
  snapshot(enemyId = this.setup.enemy) {
    const { data, player: p, enemy: e } = this;
    if (!data.enemies[enemyId]) return { player: this.describe(p, null), enemy: null, food: this.food ? this.foodStats() : null, warnings: this.warnings };
    const sim = new CombatSim(data, { ...this.setup, enemy: enemyId }, () => 0.5);
    sim.forceEnemy = enemyId;
    sim.startSpawning();
    sim.spawnTimer = 0;
    sim.startFighting();
    return { player: sim.describe(sim.player, sim.enemy), enemy: sim.describe(sim.enemy, sim.player), food: sim.food ? sim.foodStats() : null,
      triangle: sim.triangleMods ?? [], warnings: sim.warnings };
  }

  describe(c, target) {
    const s = this.S(c);
    const out = {
      stance: c.stance, style: s.style, element: c.element, maxHp: s.maxHp, maxHit: s.maxHit, minHit: s.minHit, accuracy: s.accuracy,
      interval: s.interval, evasion: s.evasion, power: s.power, prot: s.prot, armour: s.armour, ward: Math.max(s.maxWard, 0), lifesteal: s.lifesteal,
      critChance: s.critChance, critMult: s.critMult, reflect: s.reflect, levels: s.levels, stats: s.stats, darkness: s.darkness,
      attacks: c.attacks.map(([id, chance]) => ({ id, name: this.data.attacks[id]?.name ?? id, chance })),
    };
    if (target) {
      const ts = this.T(c, target);
      out.hitChance = ts.hitChance;
      out.immune = ts.immunity > 0;
      out.targetEvasion = this.S(target).evasion[c.stance];
      out.targetResistance = ts.resistance[c.damageType];
      // After the target's resistance and armour, but with its ward down.
      const ward = target.ward;
      target.ward = 0;
      out.maxHitAfter = this.modifyAttackDamage(c, s.maxHit, c.damageType);
      out.minHitAfter = this.modifyAttackDamage(c, s.minHit, c.damageType);
      target.ward = ward;
    }
    return out;
  }
}

// Expected loot for the kills in a result. Drops are independent of how the fight went, so they
// are worked out exactly instead of being rolled.
export function expectedLoot(data, sim) {
  const { mods, res, area } = sim;
  const itemDouble = clamp(mods.sum("CombatLoot.ItemDoublingChance", {}), 0, 1);
  const buryDouble = clamp(mods.sum("CombatLoot.BuriableDoublingChance", {}), 0, 1);
  const currencyDouble = clamp(mods.sum("CombatLoot.CurrencyDoublingChance", {}), 0, 1);
  const items = {}, currencies = {};
  const add = (drops, times) => {
    const item = (id, qty) => {
      const mult = (1 + itemDouble) * (data.items[id]?.bury ? 1 + buryDouble : 1);
      items[id] = (items[id] ?? 0) + qty * mult * times;
    };
    for (const [id, min, max] of drops.items) item(id, (min + max) / 2);
    for (const t of drops.tables) {
      const total = t.rows.reduce((a, r) => a + r[3], 0);
      for (const [id, min, max, w] of t.rows) item(id, (Math.min(t.chance, 1) * w / total) * (min + max) / 2);
    }
    for (const [id, min, max] of drops.currencies) currencies[id] = (currencies[id] ?? 0) + ((min + max) / 2) * (1 + currencyDouble) * times;
  };
  // Enemies inside a dungeon drop nothing; the dungeon pays out on completion instead.
  if (area?.dungeon) add(area.rewards, res.dungeons);
  else for (const [id, n] of Object.entries(res.kills)) add(data.enemies[id].drops, n);
  return { items, currencies };
}
