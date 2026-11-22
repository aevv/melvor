// Checks for the combat simulator (site/public/combat/sim.js).
// Usage: node tools/test-combat-sim.mjs
// 1. Formula checks against values worked out by hand from the game's code.
// 2. A plain fight (no effects, no special attacks) compared with its closed-form expectation.
// 3. Bonuses: one hand-worked case per kind of source (toolbelt, pet, guild, astrology) and per
//    condition a modifier can carry.
// 4. A smoke run of every enemy and dungeon with each combat style and every bonus on, looking
//    for crashes and stalls.
import { readFileSync } from "node:fs";
import { CombatSim, expectedLoot, mulberry32, roundHalfEven } from "../site/public/combat/sim.js";

const data = JSON.parse(readFileSync("site/public/combat/combat-data.json", "utf8"));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(Math.abs(b), 1e-9);
const levels = (n) => ({ Hitpoints: n, Attack: n, Strength: n, Defence: n, Ranged: n, Magic: n, Prayer: n, Slayer: n });
const HOUR = 3600 * data.ticksPerSecond;

// ---- 1. formulas ------------------------------------------------------------------------------

check("banker's rounding", roundHalfEven(0.5) === 0 && roundHalfEven(1.5) === 2 && roundHalfEven(2.5) === 2 && roundHalfEven(2.4) === 2);
{
  // Level 1, fists: max hit floor(22 + 1 + 18*0/64) = 23, accuracy floor((1+9)*(0+64)) = 640, 4.0s turns, 10 hitpoints.
  const s = new CombatSim(data, { levels: levels(1), equipment: {}, enemy: "Golbin" }).snapshot();
  check("unarmed level 1 stats", s.player.maxHit === 23 && s.player.minHit === 1 && s.player.accuracy === 640 && s.player.interval === 4000 && s.player.maxHp === 10,
    JSON.stringify([s.player.maxHit, s.player.minHit, s.player.accuracy, s.player.interval, s.player.maxHp]));
  // Golbin: Attack 2, Stab bonus 11 -> floor(11*75) = 825; Strength 1, bonus -50 -> floor(23 + 18*-50/64) = 8; Hitpoints 2 -> 20.
  check("Golbin stats", s.enemy.accuracy === 825 && s.enemy.maxHit === 8 && s.enemy.maxHp === 20 && s.enemy.interval === 2400,
    JSON.stringify([s.enemy.accuracy, s.enemy.maxHit, s.enemy.maxHp, s.enemy.interval]));
  // Golbin stab evasion: floor((1+9)*(4+64)) = 680 > 640, so the player hits 640/2/680 of the time.
  check("hit chance below evasion", near(s.player.hitChance, 640 / 2 / 680, 1e-12), String(s.player.hitChance));
  // Player stab evasion 640 < 825, so the Golbin hits 1 - 640/2/825.
  check("hit chance above evasion", near(s.enemy.hitChance, 1 - 640 / 2 / 825, 1e-12), String(s.enemy.hitChance));
  // Resistance: protection / (power + protection). Golbin 1 protection against the fists' minimum power of 1.
  check("resistance", near(s.player.targetResistance, 0.5, 1e-12), String(s.player.targetResistance));
}
{
  // Stone Sword (Slash 20, Strength 12, 2.7s), level 10, Slash stance.
  const s = new CombatSim(data, { levels: levels(10), equipment: { Weapon: "StoneSword" }, stance: "Slash", enemy: "Golbin" }).snapshot();
  check("sword stats", s.player.maxHit === Math.floor(22 + 10 + (27 * 12) / 64) && s.player.accuracy === 19 * 84 && s.player.interval === 2700,
    JSON.stringify([s.player.maxHit, s.player.accuracy, s.player.interval]));
}

// ---- 2. a plain fight against its expectation -------------------------------------------------

{
  const setup = { levels: levels(20), equipment: { Weapon: "StoneSword" }, stance: "Slash", area: "GolbinForest", enemy: "Golbin", food: "Shrimp" };
  const sim = new CombatSim(data, setup, mulberry32(1));
  const snap = sim.snapshot();
  const hours = 200;
  sim.run(hours * HOUR);
  const r = sim.res;
  check("player hit rate", near(r.playerHits / r.playerAttacks, snap.player.hitChance, 0.01), `${(r.playerHits / r.playerAttacks).toFixed(4)} vs ${snap.player.hitChance.toFixed(4)}`);
  check("enemy hit rate", near(r.enemyHits / r.enemyAttacks, snap.enemy.hitChance, 0.01), `${(r.enemyHits / r.enemyAttacks).toFixed(4)} vs ${snap.enemy.hitChance.toFixed(4)}`);
  // Every kill removes exactly the enemy's hitpoints.
  check("damage dealt per kill", near(r.damageDealt / r.killCount, snap.enemy.maxHp, 0.01), `${(r.damageDealt / r.killCount).toFixed(2)} vs ${snap.enemy.maxHp}`);
  // Average damage per landed enemy hit: uniform between min and max after reduction (reduction is monotonic).
  const p = sim.player, e = sim.enemy;
  sim.forceEnemy = "Golbin";
  let sum = 0, n = 0;
  const E = sim.S(e);
  p.target = e; e.target = p;
  for (let d = E.minHit; d <= E.maxHit; d++) { sum += sim.modifyAttackDamage(e, d, "Normal"); n++; }
  check("damage taken per enemy hit", near(r.damageTaken / r.enemyHits, sum / n, 0.03), `${(r.damageTaken / r.enemyHits).toFixed(3)} vs ${(sum / n).toFixed(3)}`);
  // Time: a kill costs the spawn delay plus the player's turns.
  const perKillSeconds = (r.ticks / data.ticksPerSecond) / r.killCount;
  check("kill time is plausible", perKillSeconds > 3 + 2.7 && perKillSeconds < 60, `${perKillSeconds.toFixed(2)}s per kill`);
  const loot = expectedLoot(data, sim);
  check("bones per kill", near(loot.items.Bone / r.killCount, 1, 1e-9));
  check("gold per kill", near(loot.currencies.GoldPieces / r.killCount, 25, 1e-9));
  check("food heals what was lost", near(r.healed, r.damageTaken, 0.02), `${r.healed} healed, ${r.damageTaken} taken`);
  check("no deaths against a Golbin", r.deaths.length === 0);
}

// ---- 3. bonuses -------------------------------------------------------------------------------

{
  const base = { levels: levels(10), equipment: { Weapon: "StoneSword" }, stance: "Slash", area: "GolbinForest", enemy: "Golbin", food: "Shrimp" };
  const snap = (extra) => new CombatSim(data, { ...base, ...extra }).snapshot().player;
  const ran = (extra, hours = 20) => { const sim = new CombatSim(data, { ...base, ...extra }, mulberry32(3)); sim.run(hours * HOUR); return sim; };

  // Toolbelt potion: Melee Potion P1-A is +3% Melee max hit -> floor(37 * 1.03) = 38. One is used per finished turn.
  check("potion bonus", snap({ toolbelt: { CombatPotion: "MeleePotionP1A" } }).maxHit === 38 && snap({}).maxHit === 37);
  check("potion in the wrong slot does nothing", snap({ toolbelt: { CombatUtility1: "MeleePotionP1A" } }).maxHit === 37);
  {
    const r = ran({ toolbelt: { CombatPotion: "MeleePotionP1A", CombatUtility1: "BoneCasing", CombatUtility2: "GreenButterflyinaJar" } }).res;
    // Plain one-hit attacks: a turn is an attack. The last turn of a fight ends when the fight does.
    check("potion used per turn", near(r.toolbelt.MeleePotionP1A, r.playerAttacks, 0.001), `${r.toolbelt.MeleePotionP1A} vs ${r.playerAttacks} attacks`);
    check("casing used per attack", r.toolbelt.BoneCasing === r.playerAttacks, `${r.toolbelt.BoneCasing} vs ${r.playerAttacks}`);
    check("butterfly used per fight", Math.abs(r.toolbelt.GreenButterflyinaJar - r.killCount) <= 1, `${r.toolbelt.GreenButterflyinaJar} vs ${r.killCount} kills`);
  }
  {
    // The same item can't sit in both utility slots: Bone Casing is +5 min hit, once.
    const s = snap({ toolbelt: { CombatUtility1: "BoneCasing", CombatUtility2: "BoneCasing" } });
    check("same item in two slots counts once", s.minHit === 6, String(s.minHit));
  }
  {
    // Qimican's potion preservation node: 8% of doses are kept.
    const r = ran({ toolbelt: { CombatPotion: "MeleePotionP1A" }, extras: ["Astro:QimicanMajor2"] }, 100).res;
    const kept = r.toolbeltSaved.MeleePotionP1A / (r.toolbeltSaved.MeleePotionP1A + r.toolbelt.MeleePotionP1A);
    check("potion preservation", near(kept, 0.08, 0.05), kept.toFixed(4));
  }
  {
    // Slayer potion: +4% max hit, and used, only on a Slayer task. floor(37 * 1.04) = 38.
    const off = ran({ toolbelt: { CombatPotion: "SlayerPotionP1A" } }, 2), on = ran({ toolbelt: { CombatPotion: "SlayerPotionP1A" }, slayerTask: true }, 2);
    check("conditional potion off task", off.S(off.player).maxHit === 37 && !off.res.toolbelt.SlayerPotionP1A);
    check("conditional potion on task", on.S(on.player).maxHit === 38 && on.res.toolbelt.SlayerPotionP1A > 0);
  }
  // Pet: Fen is +1% accuracy rating -> floor(1596 * 1.01) = 1611.
  check("pet bonus", snap({ extras: ["Pet:Fen"] }).accuracy === 1611);
  {
    // Mastery guild: Attack Rank 2 is +10% Attack XP. Experience uses no random numbers, so the same seed gives the same fight.
    const a = ran({}).res, b = ran({ extras: ["Guild:AttackRank2"] }).res;
    check("guild XP bonus", near(b.xp.Attack / a.xp.Attack, 1.1, 1e-9) && near(b.xp.Strength, a.xp.Strength, 1e-12), `${(b.xp.Attack / a.xp.Attack).toFixed(6)}`);
    check("no prayer XP without a prayer", a.xp.Prayer === undefined);
  }
  {
    // Prayer XP for one hit: sqrt(3 + 0.2 x damage x the active prayers' cost).
    const sim = new CombatSim(data, { ...base, prayers: ["Guard", "Evade"] }, mulberry32(5));
    sim.startSpawning(); sim.spawnTimer = 0; sim.startFighting();
    let dealt = 0;
    while (!dealt) { sim.performAttack(sim.player, data.attacks.Normal, 0, 0, 0); dealt = sim.player.lastDmg; }
    check("prayer XP", near(sim.res.xp.Prayer, Math.sqrt(3 + 0.2 * dealt * 2), 1e-12), `${sim.res.xp.Prayer} for a hit of ${dealt}`);
  }

  // Conditions: the modifier counts only when its condition holds.
  const sum = (setup, source, n = 0) => { const sim = new CombatSim(data, { ...base, ...setup }); const m = source.c[n]; return sim.mods.sum(m.s, { ...m.x, Component: "Player" }); };
  {
    const potion = data.items.PrayerPotionP2B.tb.mods; // +5% reflect with a prayer active
    check("condition: prayer active", sum({ toolbelt: { CombatPotion: "PrayerPotionP2B" }, prayers: ["Guard"] }, potion, 1) === 0.05
      && sum({ toolbelt: { CombatPotion: "PrayerPotionP2B" } }, potion, 1) === 0);
  }
  {
    const bow = Object.keys(data.items).find((i) => data.weaponTypes[data.items[i].weapon?.type]?.stances.includes("Powerful")), ammo = Object.keys(data.items).find((i) => data.items[i].eq?.ammoType === data.items[bow].weapon.ammo);
    const kit = { equipment: { Weapon: bow, Ammo: ammo }, toolbelt: { CombatUtility1: "SeaGriffinFeather" } };
    const feather = data.items.SeaGriffinFeather.tb.mods; // +4% of max hit as min hit in Powerful stance
    check("condition: stance", sum({ ...kit, stance: "Powerful" }, feather, 1) === 0.04 && sum({ ...kit, stance: "Accurate" }, feather, 1) === 0);
  }
  {
    const guild = data.extras.find((x) => x.id === "Guild:StrengthRank4").mods; // -10% enemy armour while using Melee
    const n = guild.c.findIndex((m) => m.cond?.style === "Melee"), on = (setup) => { const sim = new CombatSim(data, { ...base, extras: ["Guild:StrengthRank4"], ...setup }); return sim.mods.sum(guild.c[n].s, { ...guild.c[n].x }); };
    check("condition: combat style", on({}) === -0.1 && on({ equipment: { Weapon: "AirStaff" }, spell: "AirStrike" }) === 0);
    // Treant: 55 armour -> banker's round(55 * 0.9) = 50 (49.5 rounds to the even 50).
    const s = new CombatSim(data, { ...base, levels: levels(60), extras: ["Guild:StrengthRank4"], area: data.areas.find((a) => a.enemies?.includes("Treant")).id, enemy: "Treant" }).snapshot("Treant");
    check("enemy armour cut", s.enemy.armour === 50, String(s.enemy.armour));
  }
  {
    const staff = data.items.TornadicStaff.eq.mods; // +3 spell max hit when casting Gust
    const kit = { levels: levels(99), equipment: { Weapon: "TornadicStaff" } };
    check("condition: spell", sum({ ...kit, spell: "Gust" }, staff) === 3 && sum({ ...kit, spell: "AirStrike" }, staff) === 0,
      `${sum({ ...kit, spell: "Gust" }, staff)} / ${sum({ ...kit, spell: "AirStrike" }, staff)}`);
  }
  {
    // Effect modifiers carry conditions too: Gar Belra Ring bleeds on a hit, with Melee only.
    const melee = ran({ equipment: { Weapon: "StoneSword", RingSlot1: "GarBelraRing" } }, 5).res, magic = ran({ equipment: { Weapon: "AirStaff", RingSlot1: "GarBelraRing" }, spell: "AirStrike" }, 5).res;
    check("condition on an effect", melee.effectsOnEnemy.Bleed > 0 && !magic.effectsOnEnemy.Bleed, `${melee.effectsOnEnemy.Bleed} / ${magic.effectsOnEnemy.Bleed}`);
  }
  {
    // Ward Breaker potions are only used against an enemy that has ward.
    const warded = Object.keys(data.enemies).find((id) => data.enemies[id].stats.MaximumWard > 0);
    const area = data.areas.find((a) => a.enemies?.includes(warded));
    const a = ran({ toolbelt: { CombatPotion: "WardBreakerPotionP1A" } }, 2).res;
    const b = ran({ levels: levels(99), toolbelt: { CombatPotion: "WardBreakerPotionP1A" }, area: area.id, enemy: warded }, 2).res;
    check("condition: enemy has ward", !a.toolbelt.WardBreakerPotionP1A && b.toolbelt.WardBreakerPotionP1A > 0, `${warded}: ${b.toolbelt.WardBreakerPotionP1A}`);
  }
}

// ---- 4. everything runs -----------------------------------------------------------------------

{
  const kits = [
    { name: "melee", equipment: { Weapon: "StoneSword" }, stance: "Slash" },
    { name: "ranged", equipment: { Weapon: Object.keys(data.items).find((i) => data.items[i].weapon?.type === "Bow"), Ammo: Object.keys(data.items).find((i) => data.items[i].eq?.ammoType === "Arrows") } },
    { name: "magic", equipment: { Weapon: "AirStaff" }, spell: "AirStrike", imbuement: "SuffocateI" },
  ];
  // Every toolbelt item gets its turn across the runs.
  const potions = Object.keys(data.items).filter((i) => data.items[i].tb?.type === "CombatPotion"), utilities = Object.keys(data.items).filter((i) => data.items[i].tb?.type === "CombatUtility");
  let runs = 0, stalled = [], noKills = [];
  const t0 = Date.now();
  for (const kit of kits) {
    for (const area of data.areas) {
      const targets = area.dungeon ? [null] : area.enemies;
      for (const enemy of targets) {
        const toolbelt = { CombatPotion: potions[runs % potions.length], CombatUtility1: utilities[runs % utilities.length], CombatUtility2: utilities[(runs + 7) % utilities.length] };
        const sim = new CombatSim(data, { levels: levels(60), ...kit, toolbelt, slayerTask: runs % 2 === 0, area: area.id, enemy, food: "Lobster", prayers: [data.prayers[0].id], extras: data.extras.map((x) => x.id) }, mulberry32(7));
        const alive = sim.run(2 * HOUR);
        runs++;
        if (!alive) stalled.push(`${kit.name}/${area.id}/${enemy}`);
        for (const v of [...Object.values(sim.res), ...Object.values(sim.res.xp), ...Object.values(sim.res.toolbelt)]) if (typeof v === "number" && Number.isNaN(v)) stalled.push(`NaN ${kit.name}/${area.id}/${enemy}`);
        if (sim.player.hp < 0 || sim.player.hp > sim.S(sim.player).maxHp) stalled.push(`hp ${kit.name}/${area.id}/${enemy}`);
        if (sim.res.killCount === 0 && sim.res.deaths.length === 0) noKills.push(`${kit.name}/${area.id}/${enemy ?? "dungeon"}`);
      }
    }
  }
  check(`${runs} smoke runs complete`, stalled.length === 0, stalled.slice(0, 5).join(", "));
  console.log(`     ${((Date.now() - t0) / runs).toFixed(1)} ms per 2-hour run; ${noKills.length} runs with neither kills nor deaths${noKills.length ? `: ${noKills.slice(0, 8).join(", ")}` : ""}`);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
