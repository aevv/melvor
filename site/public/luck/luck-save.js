// Turns a parsed save (../save-editor/save-format.js) into the plain numbers luck-calc.js takes,
// and a result into the words on the card. No DOM, so tools/test-luck.mjs can run it, and the
// Worker uses it to draw a shared card (../../src/luck-share.js).
import { fromNumbers } from "./luck-calc.js";

const short = (id) => String(id).replace(/^[^:]+:/, "");

// { name, isDemo, xp: {skill: xp}, pets: {pet: owned}, tables: {statistic: {key: value}} }
export function inputFromSave(save) {
  const out = { name: save.header.characterName, isDemo: save.header.isDemo, xp: {}, pets: {}, tables: {} };
  for (const e of save.entities) {
    for (const c of e.components) {
      if (!c.data) continue;
      if (c.id === "Experience") out.xp[short(e.id)] = c.data.xp;
      if (c.id === "Pets") for (const p of c.data.pets) out.pets[short(p.id)] = p.unlocked;
      if (c.id === "Statistics") {
        for (const [stat, table] of Object.entries(c.data.tables)) {
          const t = out.tables[short(stat)] = {};
          for (const [key, v] of Object.entries(table)) t[short(key)] = v;
        }
      }
    }
  }
  return out;
}

// ---- words ----------------------------------------------------------------------------------------

const fmt = (n, digits = 0) => n.toLocaleString("en-GB", { maximumFractionDigits: digits });
// 9,214,000 -> "9.2m", 343,080 -> "343k"
export function compact(n) {
  if (n >= 1e6) return `${fmt(n / 1e6, n >= 1e7 ? 0 : 1)}m`;
  if (n >= 1e4) return `${fmt(n / 1e3)}k`;
  return fmt(n);
}
export function percent(p) {
  const v = p * 100;
  if (v > 99.9 && v < 100) return "99.9%+";
  return `${fmt(v, v >= 10 ? 0 : v >= 1 ? 1 : 2)}%`;
}
// A chance as odds: "1 in 250" once it's under 1%, a percentage above that.
export function odds(p) {
  if (!(p > 0)) return "never";
  return p < 0.01 ? `1 in ${compact(Math.round(1 / p))}` : percent(p);
}
const UNITS = { Enemy: "kills", Dungeon: "clears", ThievingRecipe: "pickpockets" };
// "9,446 thug pickpockets", "1,204 kills" (several sources of one kind), "1,204 tries"
export function triesText(row) {
  const kinds = new Set(row.sources.map((s) => s.t));
  const unit = kinds.size === 1 ? UNITS[[...kinds][0]] ?? "tries" : "tries";
  const who = row.sources.length === 1 ? `${row.sources[0].n.toLowerCase()} ` : "";
  return `${fmt(row.tries)} ${who}${unit}`;
}

// The card for the unluckiest row: { tone: "bad" | "fine", title, odds, sub }.
// Under even odds of it being this bad, it isn't bad luck, and the card says so.
export function unluckyWords(row) {
  const name = row.name.toLowerCase();
  const bad = row.worse < 0.5;
  if (row.kind === "pet") {
    const skill = row.sources[0].n.toLowerCase();
    return bad
      ? { tone: "bad", title: `${name} has been dodging you for ${compact(row.tries)} ${skill}`, odds: percent(1 - row.worse), sub: "chance of having it by now" }
      : { tone: "fine", title: "no bad luck yet", odds: percent(1 - row.worse), sub: `closest is ${name}: that's the chance of having it after ${compact(row.tries)} ${skill}` };
  }
  if (row.got === 0) {
    return bad
      ? { tone: "bad", title: `${triesText(row)} and still no ${name}`, odds: percent(1 - row.worse), sub: "chance of having one by now" }
      : { tone: "fine", title: "no bad luck yet", odds: percent(1 - row.worse), sub: `closest is ${name}: that's the chance of having one after ${triesText(row)}` };
  }
  return bad
    ? { tone: "bad", title: `only ${fmt(row.got)} ${name} from ${triesText(row)}`, odds: odds(row.worse), sub: `chance of doing this badly - about ${fmt(row.expected, row.expected < 10 ? 1 : 0)} expected` }
    : { tone: "fine", title: "no bad luck yet", odds: percent(row.worse), sub: `closest is ${name}: ${fmt(row.got)} from ${triesText(row)} - that or worse happens this often` };
}

// The card for the luckiest row: { tone: "good", title, odds, sub }.
export function luckyWords(row) {
  const name = row.name.toLowerCase();
  if (row.kind === "pet") return { tone: "good", title: `${name} turned up within ${compact(row.tries)} ${row.sources[0].n.toLowerCase()}`, odds: odds(row.better), sub: "chance of having it that soon" };
  return { tone: "good", title: `${fmt(row.got)} ${name} from ${triesText(row)}`, odds: odds(row.better), sub: `chance of doing this well - about ${fmt(row.expected, row.expected < 10 ? 1 : 0)} expected` };
}

// ---- a shared card ----------------------------------------------------------------------------------

// What a card says, from a row: { tone, title, odds, sub, who, foot }. `who` is whose save it
// is (empty unless the name was ticked); `foot` is the last line of the image.
// `lucky` picks the luckiest card's words; it needs a row that has got something.
export function cardWords(row, name, lucky = false) {
  return { ...(lucky ? luckyWords(row) : unluckyWords(row)), who: name ? `${name}'s save` : "", foot: "check your luck at melvor.aevv.net" };
}

export const SOURCE_TYPES = ["Enemy", "Dungeon", "ThievingRecipe"];

// The row a shared card's numbers describe (`q`: URLSearchParams with k kind, g group, id,
// n tries, p chance per try, got, and for a drop from one source its type and name, st and sn),
// or null when they don't fit the game data. Names and icons come from the data by id; a
// source has to be one the data lists for that item, and a pet's chance has to be its own.
export function sharedRow(data, q) {
  const kind = q.get("k") === "pet" ? "pet" : "drop", id = q.get("id") ?? "", group = q.get("g") ?? "";
  const n = Number(q.get("n")), p = Number(q.get("p")), got = Number(q.get("got"));
  if (!(n > 0) || !(p > 0) || !(p < 1) || !(got >= 0)) return null;
  const thing = kind === "pet" ? data.pets.find((x) => x.id === id && x.skill === group) : data.rolls.find((x) => x.item === id && x.g === group);
  if (!thing) return null;
  let sources;
  if (kind === "pet") {
    if (Math.abs(p * thing.scale - 1) > 1e-6) return null;
    sources = [{ t: "Entity", id: thing.skill, n: `${thing.sn} xp`, tries: n, p }];
  } else {
    const src = thing.src.find((s) => s.t === q.get("st") && s.n === q.get("sn"));
    // No one source: two stand-ins, so the words say "tries" and name nobody.
    sources = src ? [{ t: src.t, id: src.id, n: src.n, tries: n, p }] : [{ t: "", id: "", n: "", tries: n, p }, { t: "", id: "", n: "", tries: 0, p }];
  }
  return { kind, id, group, name: thing.n, icon: thing.i, sources, ...fromNumbers(kind, n, p, got) };
}
