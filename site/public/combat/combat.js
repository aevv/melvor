// Combat calculator page: collects the setup, shows both sides' stats, and keeps a background
// simulation (worker.js) running for the current setup.
import { CombatSim } from "./sim.js";
import { readLastSave, writeLastSave } from "../last-save.js";

const STORAGE_KEY = "melvor2-combat-calculator-v1";
const SIM_HOURS = 300;
const SKILLS = ["Attack", "Strength", "Defence", "Hitpoints", "Ranged", "Magic", "Prayer", "Slayer"];
const LEVEL_CAP = 99;
// Game images are served from R2 by the Worker; a plain local file server has none, so borrow production's.
const DB = "https://db.melvor.aevv.net";
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2").toLowerCase();
const dbLink = (type, id, text) => h("a", { class: "obj", href: `${DB}/${kebab(type)}/${encodeURIComponent(id)}` }, text);
const ASSETS = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.host) && location.port !== "8787" ? "https://melvor.aevv.net" : "";

const $ = (id) => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}
// An image the game does not have (or that fails to load) leaves an empty box of the same size.
const icon = (src, cls = "") => (src
  ? h("img", { src: ASSETS + src, alt: "", class: `icon ${cls}`, loading: "lazy", onerror: (e) => e.target.replaceWith(h("span", { class: `icon none ${cls}` })) })
  : h("span", { class: `icon none ${cls}` }));
const fmt = (n, digits = 0) => (Number.isFinite(n) ? n.toLocaleString("en-GB", { maximumFractionDigits: digits, minimumFractionDigits: 0 }) : "–");
const fmtAuto = (n) => fmt(n, n >= 100 ? 0 : n >= 10 ? 1 : 2);
const pct = (n, digits = 1) => `${fmt(n * 100, digits)}%`;
const secs = (ms) => `${fmt(ms / 1000, 2)}s`;
function duration(hours) {
  if (!Number.isFinite(hours)) return "–";
  if (hours < 1 / 60) return `${fmt(hours * 3600)} s`;
  if (hours < 1) return `${fmt(hours * 60)} min`;
  if (hours < 48) return `${fmt(hours, 1)} h`;
  return `${fmt(hours / 24, 1)} days`;
}

let data = null;
let state = null;
let worker = null;
let runId = 0;
let lastResult = null;
let picker = null;

const firstArea = () => data.areas.find((a) => a.cat === "CombatAreas") ?? data.areas[0];
const defaults = () => ({
  levels: Object.fromEntries(SKILLS.map((s) => [s, s === "Hitpoints" ? 10 : 1])),
  equipment: {}, toolbelt: {}, stance: null, spell: null, imbuement: null, prayerSlots: {}, food: null, extras: [], guild: {}, slayerTask: false,
  bonusTab: "toolbelt",
  area: firstArea().id, enemy: null, hours: 8, onlyUsable: true,
});

// ---- state ------------------------------------------------------------------------------------

const weaponOf = (s = state) => data.items[s.equipment.Weapon]?.weapon ? data.items[s.equipment.Weapon] : data.items.DefaultWeapon;
const meetsReq = (item) => (item.eq?.req ?? []).every(([skill, lvl]) => (state.levels[skill] ?? 1) >= lvl);
const usesSpells = () => data.styles[data.stances[state.stance].style].usesSpells;
const usableSpells = () => data.spells.filter((s) => weaponOf().weapon.elements.includes(s.element));
const usableImbuements = () => data.imbuements.filter((s) => weaponOf().weapon.elements.includes(s.element));
// Prayer slots a character could ever have (one more sits behind a level nobody can reach).
const prayerSlots = () => data.prayerSlots.filter((s) => s.level <= LEVEL_CAP);
const prayerIn = (slot) => data.prayers.find((p) => p.id === state.prayerSlots[slot.id]);

// Bonuses: toolbelt items sit in slots, mastery guild bonuses follow from a rank per skill, the
// rest (shop upgrades, astrology nodes, pets) are ticked one by one and kept in state.extras.
const BONUS_TABS = [["toolbelt", "toolbelt"], ["shop", "shop"], ["astrology", "astrology"], ["guild", "mastery guild"], ["pet", "pets"]];
const extrasOf = (kind) => data.extras.filter((x) => x.kind === kind);
const extraOn = (x) => (x.kind === "guild" ? (state.guild[x.group] ?? 0) >= x.rank : state.extras.includes(x.id));
const bonusCount = (kind) => (kind === "toolbelt" ? Object.keys(state.toolbelt).length : extrasOf(kind).filter(extraOn).length);

// Bring the state back to something the game would allow after any change (or a stale saved state).
function normalize() {
  const d = defaults();
  state = { ...d, ...state, levels: { ...d.levels, ...state.levels } };
  for (const s of SKILLS) state.levels[s] = Math.min(Math.max(Math.round(Number(state.levels[s]) || 1), 1), LEVEL_CAP);

  const eq = {};
  for (const slot of data.slots) {
    const item = data.items[state.equipment?.[slot.id]];
    if (item?.eq?.type === slot.type) eq[slot.id] = state.equipment[slot.id];
  }
  for (const id of Object.values(eq)) for (const s of data.items[id].eq.occupies ?? []) delete eq[s];
  state.equipment = eq;

  const stances = data.weaponTypes[weaponOf().weapon.type].stances;
  if (!stances.includes(state.stance)) state.stance = stances[0];
  if (usesSpells()) {
    const spells = usableSpells();
    if (!spells.some((s) => s.id === state.spell)) state.spell = spells.filter((s) => s.level <= state.levels.Magic).at(-1)?.id ?? spells[0]?.id ?? null;
  }
  if (!usableImbuements().some((s) => s.id === state.imbuement)) state.imbuement = null;

  // Setups saved before prayers had slots kept a plain list.
  if (Array.isArray(state.prayers)) {
    const free = prayerSlots();
    state.prayerSlots = {};
    for (const id of state.prayers) {
      const p = data.prayers.find((x) => x.id === id), i = free.findIndex((sl) => sl.type === p?.slotType);
      if (i >= 0) state.prayerSlots[free.splice(i, 1)[0].id] = id;
    }
  }
  delete state.prayers;
  const prayers = {};
  for (const slot of prayerSlots()) {
    const p = data.prayers.find((x) => x.id === state.prayerSlots?.[slot.id]);
    if (p && p.slotType === slot.type && slot.level <= state.levels.Prayer && !Object.values(prayers).includes(p.id)) prayers[slot.id] = p.id;
  }
  state.prayerSlots = prayers;

  const belt = {};
  for (const slot of data.toolbeltSlots) {
    const id = state.toolbelt?.[slot.id];
    if (data.items[id]?.tb?.type === slot.type && !Object.values(belt).includes(id)) belt[slot.id] = id;
  }
  state.toolbelt = belt;
  if (!data.items[state.food]?.food) state.food = null;
  // Guild bonuses used to be ticked one by one: turn those into the rank that gives them.
  const guild = {};
  for (const [skill, ranks] of Object.entries(data.guildRanks)) guild[skill] = Math.min(Math.max(Math.round(Number(state.guild?.[skill]) || 0), 0), ranks.length - 1);
  for (const x of extrasOf("guild")) if ((state.extras ?? []).includes(x.id)) guild[x.group] = Math.max(guild[x.group], x.rank);
  state.guild = guild;
  state.extras = [...new Set(state.extras ?? [])].filter((id) => data.extras.some((x) => x.id === id && x.kind !== "guild"));
  if (!BONUS_TABS.some(([id]) => id === state.bonusTab)) state.bonusTab = BONUS_TABS[0][0];

  let area = data.areas.find((a) => a.id === state.area);
  if (!area) { area = firstArea(); state.area = area.id; }
  const pool = area.dungeon ? area.groups.flatMap((g) => g.enemies.map((e) => e[0])) : area.enemies;
  if (!pool.includes(state.enemy)) state.enemy = pool[0];
  state.hours = Math.min(Math.max(Number(state.hours) || 8, 0.5), 1000);
}

function simSetup() {
  const area = data.areas.find((a) => a.id === state.area);
  return {
    levels: { ...state.levels }, equipment: { ...state.equipment }, toolbelt: { ...state.toolbelt }, stance: state.stance, spell: state.spell, imbuement: state.imbuement,
    prayers: prayerSlots().map((sl) => state.prayerSlots[sl.id]).filter(Boolean), food: state.food,
    extras: data.extras.filter(extraOn).map((x) => x.id), slayerTask: state.slayerTask,
    area: state.area, enemy: area.dungeon ? null : state.enemy,
  };
}

function update(change) {
  if (change) { change(); window.ev?.("combat:sim"); } // ev: public/ev.js, counts that a setup was changed
  normalize();
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* private mode: nothing to do */ }
  render();
  startSim();
}

// ---- simulation -------------------------------------------------------------------------------

let simTimer = null;
function startSim() {
  clearTimeout(simTimer);
  lastResult = null;
  $("sim-status").textContent = "simulating…";
  renderResults();
  simTimer = setTimeout(() => worker.postMessage({ type: "run", id: ++runId, setup: simSetup(), hours: SIM_HOURS }), 120);
}

function onWorkerMessage(ev) {
  const msg = ev.data;
  if (msg.id !== runId) return;
  if (msg.type === "error") {
    $("sim-status").textContent = `simulation failed: ${msg.message}`;
    return;
  }
  lastResult = msg;
  $("sim-status").textContent = msg.finished
    ? `averaged over ${fmt(msg.hours)} simulated hours`
    : `simulating… ${fmt(msg.hours)} of ${fmt(msg.target)} hours`;
  renderResults();
}

// ---- rendering: you ---------------------------------------------------------------------------

function renderLevels() {
  const box = $("levels");
  if (!box.children.length) {
    for (const s of SKILLS) {
      box.append(h("label", { class: "level" }, icon(`/assets/skills/${s}.webp`), h("span", {}, s),
        h("input", { type: "number", min: 1, max: LEVEL_CAP, step: 1, id: `lvl-${s}`, "aria-label": `${s} level`,
          onchange: (e) => update(() => { state.levels[s] = e.target.value; }) })));
    }
    box.append(h("label", { class: "level all" }, h("span", {}, "set all"),
      h("input", { type: "number", min: 1, max: LEVEL_CAP, step: 1, placeholder: "–", "aria-label": "set all levels",
        onchange: (e) => { const v = e.target.value; e.target.value = ""; if (v) update(() => { for (const s of SKILLS) state.levels[s] = v; }); } })));
  }
  for (const s of SKILLS) $(`lvl-${s}`).value = state.levels[s];
}

// One item's stats as short lines. Attack and defence bonuses share short names ("Stab"), so they
// are grouped under their own labels.
function statSummary(block) {
  const groups = { other: [], attack: [], defence: [] };
  for (const s of data.stats) {
    const v = block.stats?.[s.id];
    if (!v) continue;
    const text = `${s.short} ${s.pct ? pct(v, 0) : (v > 0 ? "+" : "") + v}`;
    if (s.id === "AttackInterval") groups.other.unshift(`${secs(v)} turns`);
    else if (s.id.endsWith("AttackBonus")) groups.attack.push(text);
    else if (s.id.endsWith("DefenceBonus")) groups.defence.push(text);
    else groups.other.push(text);
  }
  for (const v of Object.values(block.power ?? {})) groups.other.push(`Power ${v}`);
  for (const v of Object.values(block.prot ?? {})) groups.other.push(`Protection ${v}`);
  const lines = [];
  if (groups.other.length) lines.push(groups.other.join(" · "));
  if (groups.attack.length) lines.push(`attack: ${groups.attack.join(" · ")}`);
  if (groups.defence.length) lines.push(`defence: ${groups.defence.join(" · ")}`);
  return lines;
}

function modLines(mods) {
  if (!mods) return [];
  return [...(mods.c ?? []), ...(mods.g ?? []), ...(mods.e ?? [])].map((m) => m.d);
}

function renderEquipment() {
  const grid = $("equip");
  grid.replaceChildren();
  const occupied = new Set(Object.values(state.equipment).flatMap((id) => data.items[id].eq.occupies ?? []));
  for (const slot of data.slots) {
    const id = state.equipment[slot.id], item = data.items[id];
    const blocked = occupied.has(slot.id);
    const unmet = item && !meetsReq(item);
    grid.append(h("button", {
      type: "button", class: `slot${item ? " filled" : ""}${blocked ? " blocked" : ""}${unmet ? " unmet" : ""}`,
      style: `grid-column:${slot.x + 1};grid-row:${slot.y + 1}`, disabled: blocked,
      title: blocked ? `${slot.name}: taken up by another item` : item ? `${item.name}${unmet ? " (level too low)" : ""}` : `${slot.name}: empty`,
      "aria-label": `${slot.name}: ${item ? item.name : "empty"}`,
      onclick: () => openPicker(equipPicker(slot)),
    }, item ? icon(item.icon) : icon(slot.icon, "placeholder")));
  }

  const weapon = weaponOf();
  const type = data.weaponTypes[weapon.weapon.type];
  $("stances").replaceChildren(
    h("div", { class: "label" }, `stance (${weapon.name})`),
    h("div", { class: "chips" }, type.stances.map((id) => {
      const st = data.stances[id];
      return h("button", { type: "button", class: `chip${id === state.stance ? " on" : ""}`, "aria-pressed": String(id === state.stance),
        title: `${st.style}. XP: ${st.xp.map(([s]) => s).join(", ")}${modLines(st.mods).length ? `. ${modLines(st.mods).join("; ")}` : ""}`,
        onclick: () => update(() => { state.stance = id; }) }, icon(st.icon, "small"), st.name);
    })),
  );

  const magic = $("magic");
  magic.replaceChildren();
  if (usesSpells()) {
    const spells = usableSpells();
    magic.append(h("label", { class: "field" }, h("span", { class: "label" }, "spell"),
      h("select", { onchange: (e) => update(() => { state.spell = e.target.value; }) },
        spells.map((s) => h("option", { value: s.id, selected: s.id === state.spell },
          `${s.name} (Magic ${s.level}, max hit ${s.stats.SpellMaxHit ?? "?"})${s.level > state.levels.Magic ? " – level too low" : ""}`)))));
    const spell = spells.find((s) => s.id === state.spell);
    if (spell) magic.append(h("p", { class: "hint" }, `runes per cast: ${spell.runes.map(([r, n]) => `${n} ${data.items[r]?.name ?? r}`).join(", ")}`));
  }
  const imbs = usableImbuements();
  if (imbs.length) {
    magic.append(h("label", { class: "field" }, h("span", { class: "label" }, "imbuement"),
      h("select", { onchange: (e) => update(() => { state.imbuement = e.target.value || null; }) },
        h("option", { value: "" }, "none"),
        imbs.map((s) => h("option", { value: s.id, selected: s.id === state.imbuement }, `${s.name} (Magic ${s.level})${s.level > state.levels.Magic ? " – level too low" : ""}`)))));
    const imb = imbs.find((s) => s.id === state.imbuement);
    if (imb) magic.append(h("p", { class: "hint" }, `${modLines(imb.mods).join("; ")}. Runes per turn: ${imb.runes.map(([r, n]) => `${n} ${data.items[r]?.name ?? r}`).join(", ")}`));
  }

  // Bonuses from what is worn, including complete sets.
  const notes = [];
  const worn = Object.values(state.equipment);
  for (const id of worn) {
    const item = data.items[id];
    if (!meetsReq(item)) notes.push(h("p", { class: "warn" }, `${item.name} needs ${item.eq.req.map(([s, l]) => `${s} ${l}`).join(", ")}`));
    for (const line of modLines(item.eq.mods)) notes.push(h("p", {}, h("b", {}, `${item.name}: `), line));
    for (const [atk, chance] of item.eq.attacks ?? []) notes.push(h("p", {}, h("b", {}, `${item.name}: `), `${pct(chance, 0)} chance to use ${data.attacks[atk]?.name ?? atk}`));
  }
  for (const set of data.setBonuses) {
    const n = set.items.filter((i) => worn.includes(i)).length;
    for (const b of set.bonuses) if (n >= b.count) for (const line of modLines(b.mods)) notes.push(h("p", {}, h("b", {}, `${set.name} set: `), line));
  }
  $("equip-notes").replaceChildren(...notes);
}

function renderFood() {
  const foods = Object.entries(data.items).filter(([, i]) => i.food).sort((a, b) => a[1].food.heal - b[1].food.heal);
  const box = $("food");
  box.replaceChildren(h("select", { "aria-label": "food", onchange: (e) => update(() => { state.food = e.target.value || null; }) },
    h("option", { value: "" }, "no food"),
    foods.map(([id, i]) => h("option", { value: id, selected: id === state.food }, `${i.name} (heals ${i.food.heal})`))));
  const food = data.items[state.food];
  if (food) for (const line of modLines(food.food.mods)) box.append(h("p", { class: "hint" }, `while selected: ${line}`));
}

const prayerCost = (p) => `${p.cost} prayer point${p.cost === 1 ? "" : "s"} per ${p.on === "Enemy" ? "enemy" : "own"} turn`;

function renderPrayers() {
  const slots = prayerSlots().map((slot, i) => {
    const p = prayerIn(slot), locked = slot.level > state.levels.Prayer;
    const unmet = p && p.level > state.levels.Prayer;
    return h("button", { type: "button", class: `slot${p ? " filled" : ""}${unmet ? " unmet" : ""}`, disabled: locked,
      title: locked ? `prayer slot ${i + 1}: opens at Prayer ${slot.level}` : p ? `${p.name}${unmet ? " (level too low)" : ""}` : `prayer slot ${i + 1}: empty`,
      "aria-label": `prayer slot ${i + 1}: ${locked ? `opens at Prayer ${slot.level}` : p ? p.name : "empty"}`,
      onclick: () => openPicker(prayerPicker(slot, i)) }, p ? icon(p.icon) : icon("/assets/skills/Prayer.webp", "placeholder"));
  });
  const lines = prayerSlots().map(prayerIn).filter(Boolean).map((p) => h("p", { class: p.level > state.levels.Prayer ? "warn" : null },
    h("b", {}, dbLink("Prayer", p.id, p.name), ": "), `${modLines(p.mods).join("; ")} · ${prayerCost(p)}${p.level > state.levels.Prayer ? ` · needs Prayer ${p.level}` : ""}`));
  const next = prayerSlots().find((sl) => sl.level > state.levels.Prayer);
  if (!lines.length) lines.push(h("p", {}, next ? `no prayers on. slot 2 opens at Prayer ${next.level}` : "no prayers on"));
  $("prayers").replaceChildren(h("div", { class: "slot-row" }, h("div", { class: "slots" }, slots), h("div", { class: "notes" }, lines)));
}

function renderBonuses() {
  $("slayer-task").checked = state.slayerTask;
  const total = BONUS_TABS.reduce((a, [kind]) => a + bonusCount(kind), 0) + (state.slayerTask ? 1 : 0);
  $("bonus-count").textContent = total ? `${total} on` : "none on";
  $("bonus-tabs").replaceChildren(...BONUS_TABS.map(([kind, label]) => {
    const n = bonusCount(kind);
    return h("button", { type: "button", class: "chip tab", role: "tab", "aria-selected": String(kind === state.bonusTab),
      onclick: () => update(() => { state.bonusTab = kind; }) }, label, n ? h("span", { class: "unit" }, ` ${n}`) : null);
  }));

  const kind = state.bonusTab, list = extrasOf(kind);
  const setExtras = (ids, on) => update(() => { state.extras = on ? [...state.extras, ...ids] : state.extras.filter((id) => !ids.includes(id)); });
  const allNone = (ids) => [
    h("button", { type: "button", class: "link", onclick: () => setExtras(ids, true) }, "all"),
    h("button", { type: "button", class: "link", onclick: () => setExtras(ids, false) }, "none")];
  const ticks = (items) => h("ul", { class: "sources" }, items.map((x) => h("li", {}, h("label", { class: "check" },
    h("input", { type: "checkbox", checked: extraOn(x), onchange: (e) => setExtras([x.id], e.target.checked) }),
    h("span", {}, dbLink(...x.db, x.name), ` ${modLines(x.mods).join("; ")}`)))));
  const parts = [];

  if (kind === "toolbelt") {
    parts.push(h("div", { class: "row" }, h("span", { class: "label" }, "toolbelt"),
      h("button", { type: "button", class: "link", onclick: () => update(() => { state.toolbelt = {}; }) }, "none")));
    for (const slot of data.toolbeltSlots) {
      const id = state.toolbelt[slot.id], item = data.items[id];
      parts.push(h("div", { class: "slot-row" },
        h("button", { type: "button", class: `slot${item ? " filled" : ""}`, title: item ? item.name : `${slot.name}: empty`,
          "aria-label": `${slot.name}: ${item ? item.name : "empty"}`, onclick: () => openPicker(toolbeltPicker(slot)) },
        item ? icon(item.icon) : icon(slot.icon, "placeholder")),
        h("div", { class: "notes" }, item
          ? [h("p", {}, h("b", {}, dbLink("Item", id, item.name), ": "), modLines(item.tb.mods).join("; ")), h("p", {}, item.tb.used ?? "never used up")]
          : h("p", {}, slot.name.replace(/^Combat /, "").toLowerCase(), slot.shop ? ` - needs ${slot.shop} from the shop` : ""))));
    }
    parts.push(h("p", { class: "hint" }, "counted as always stocked - how many you'd get through is under supplies"));
  } else if (kind === "astrology") {
    parts.push(h("div", { class: "row" }, h("span", { class: "label" }, "astrology"), allNone(list.map((x) => x.id))));
    for (const group of new Set(list.map((x) => x.group))) {
      const items = list.filter((x) => x.group === group);
      parts.push(h("div", { class: "kind" }, h("div", { class: "row" }, h("span", { class: "label" }, group), allNone(items.map((x) => x.id))), ticks(items)));
    }
  } else if (kind === "guild") {
    const setAll = (top) => update(() => { for (const [skill, ranks] of Object.entries(data.guildRanks)) state.guild[skill] = top ? ranks.length - 1 : 0; });
    parts.push(h("div", { class: "row" }, h("span", { class: "label" }, "mastery guild"),
      h("button", { type: "button", class: "link", onclick: () => setAll(true) }, "all"), h("button", { type: "button", class: "link", onclick: () => setAll(false) }, "none")));
    parts.push(h("div", { class: "guilds" }, Object.entries(data.guildRanks).map(([skill, ranks]) => h("div", { class: "kind" },
      h("label", { class: "field" }, h("span", { class: "label" }, icon(`/assets/skills/${skill}.webp`, "small"), skill),
        h("select", { onchange: (e) => update(() => { state.guild[skill] = Number(e.target.value); }) },
          ranks.map((r, i) => h("option", { value: i, selected: i === state.guild[skill] }, r.name)))),
      h("ul", { class: "sources one" }, list.filter((x) => x.group === skill).map((x) => h("li", { class: extraOn(x) ? null : "off" },
        dbLink(...x.db, ranks[x.rank].name), ` ${modLines(x.mods).join("; ")}`)))))));
  } else {
    parts.push(h("div", { class: "row" }, h("span", { class: "label" }, BONUS_TABS.find(([id]) => id === kind)[1]), allNone(list.map((x) => x.id))), ticks(list));
  }
  $("bonus-panel").replaceChildren(...parts);

  // What is on, in one line, for when the section is closed.
  const on = [];
  const belt = data.toolbeltSlots.map((sl) => data.items[state.toolbelt[sl.id]]?.name).filter(Boolean);
  if (belt.length) on.push(belt.join(", "));
  for (const [k, label] of [["shop", "shop"], ["astrology", "astrology"]]) if (bonusCount(k)) on.push(`${bonusCount(k)} ${label}`);
  const ranks = Object.entries(data.guildRanks).filter(([skill]) => state.guild[skill] > 0).map(([skill, r]) => `${skill} ${r[state.guild[skill]].name}`);
  if (ranks.length) on.push(`guild: ${ranks.join(", ")}`);
  const pets = extrasOf("pet").filter(extraOn).map((x) => x.name);
  if (pets.length) on.push(`pets: ${pets.join(", ")}`);
  if (state.slayerTask) on.push("on a Slayer task");
  $("bonus-summary").textContent = on.join(" · ");
}

// ---- rendering: enemy -------------------------------------------------------------------------

function renderArea() {
  const sel = $("area");
  if (!sel.children.length) {
    for (const cat of data.areaCategories) {
      sel.append(h("optgroup", { label: cat.name }, data.areas.filter((a) => a.cat === cat.id).map((a) => h("option", { value: a.id }, a.name))));
    }
    sel.addEventListener("change", () => update(() => { state.area = sel.value; state.enemy = null; }));
  }
  sel.value = state.area;
  const area = data.areas.find((a) => a.id === state.area);
  const info = [];
  if (area.dungeon) info.push(h("p", {}, "dungeon - enemies are fought in order and drop nothing, the reward comes at the end of each run"));
  if (area.darkness) info.push(h("p", {}, `darkness ${area.darkness}: each point not cancelled by a light source takes 5% off your accuracy and evasion (up to 20 points)`));
  for (const line of modLines(area.effect?.mods)) info.push(h("p", {}, h("b", {}, "area effect: "), line));
  for (const p of area.passives) for (const line of modLines(data.passives[p]?.mods)) info.push(h("p", {}, h("b", {}, `${data.passives[p].name}: `), line));
  $("area-info").replaceChildren(...info);

  const list = area.dungeon
    ? area.groups.map((g) => [g.enemies[0][0], g.count])
    : area.enemies.map((e) => [e, 0]);
  $("enemies").replaceChildren(...list.map(([id, count]) => {
    const e = data.enemies[id];
    return h("button", { type: "button", class: `enemy${id === state.enemy ? " on" : ""}`, "aria-pressed": String(id === state.enemy),
      title: area.dungeon ? "show this enemy's stats" : "fight this enemy",
      onclick: () => update(() => { state.enemy = id; }) },
    icon(e.icon, "sprite"), h("span", {}, e.name, count > 1 ? ` ×${count}` : ""));
  }));
}

function row(label, a, b, title) {
  return h("tr", { title }, h("th", { scope: "row" }, label), h("td", {}, a), h("td", {}, b));
}

function renderMatchup() {
  const box = $("matchup");
  let snap;
  try {
    snap = new CombatSim(data, { ...simSetup(), enemy: state.enemy }).snapshot(state.enemy);
  } catch (err) {
    box.replaceChildren(h("p", { class: "warn" }, `could not work out stats: ${err.message}`));
    return;
  }
  const p = snap.player, e = snap.enemy, def = data.enemies[state.enemy];
  const out = [];
  for (const w of snap.warnings ?? []) out.push(h("p", { class: "warn" }, w));
  if (p.immune) out.push(h("p", { class: "warn" }, `${def.name} is immune to ${p.style} attacks.`));
  const tri = (snap.triangle ?? []).length;
  const hitRange = (c) => (c.immune ? "immune" : `${fmt(c.minHitAfter)}–${fmt(c.maxHitAfter)}`);
  const dps = (c) => (c.immune ? 0 : (c.hitChance * (c.minHitAfter + c.maxHitAfter)) / 2 / (c.interval / 1000));
  out.push(h("div", { class: "scroll" }, h("table", { class: "matchup" },
    h("thead", {}, h("tr", {}, h("th", {}, ""), h("th", {}, "you"), h("th", {}, def.name))),
    h("tbody", {},
      row("hitpoints", fmt(p.maxHp), fmt(e.maxHp)),
      row("style", `${p.style} (${data.stances[p.stance].name})`, `${e.style} (${data.stances[e.stance].name})`),
      row("element", p.element, e.element),
      row("hit chance", pct(p.hitChance), pct(e.hitChance), "from accuracy rating against the other side's evasion for that stance"),
      row("damage per hit", hitRange(p), hitRange(e), "normal attack, after the other side's resistance and armour"),
      row("max hit before resistance", fmt(p.maxHit), fmt(e.maxHit)),
      row("turn interval", secs(p.interval), secs(e.interval)),
      row("normal attack damage / s", fmtAuto(dps(p)), fmtAuto(dps(e)), "hit chance × average hit ÷ interval; ignores special attacks and effects"),
      row("accuracy rating", fmt(p.accuracy), fmt(e.accuracy)),
      row("evasion vs. their stance", fmt(e.targetEvasion), fmt(p.targetEvasion)),
      row("resistance to their hits", pct(e.targetResistance), pct(p.targetResistance), "protection ÷ (attacker's power + protection), capped at 70%"),
      (p.armour || e.armour) ? row("armour", fmt(p.armour), fmt(e.armour), "taken off every hit until a hit at least that big breaks it") : null,
      (p.ward || e.ward) ? row("ward", fmt(p.ward), fmt(e.ward), "absorbs damage; each hit removes one point") : null,
      (p.lifesteal || e.lifesteal) ? row("lifesteal", pct(p.lifesteal, 0), pct(e.lifesteal, 0)) : null,
      (p.critChance || e.critChance) ? row("critical hit", `${pct(p.critChance, 0)} ×${fmt(p.critMult, 2)}`, `${pct(e.critChance, 0)} ×${fmt(e.critMult, 2)}`) : null,
      (p.reflect || e.reflect) ? row("reflects", pct(p.reflect, 0), pct(e.reflect, 0)) : null,
    ))));
  if (tri) out.push(h("p", { class: "hint" }, "combat triangle or elemental bonus applies to this pairing (included above)"));
  const special = (c) => c.attacks.filter((a) => a.id !== "Normal").map((a) => `${a.name} ${pct(a.chance, 0)}`).join(", ");
  if (special(p)) out.push(h("p", { class: "hint" }, h("b", {}, "your special attacks: "), special(p)));
  if (special(e)) out.push(h("p", { class: "hint" }, h("b", {}, `${def.name}'s special attacks: `), special(e)));
  for (const id of def.passives) {
    const ps = data.passives[id];
    out.push(h("p", { class: "hint" }, h("b", {}, `${ps.name}: `), modLines(ps.mods).map((l) => l.replace(" (enemy)", "")).join("; ")));
  }
  if (snap.food) {
    const f = snap.food, at = Math.round(f.threshold * p.maxHp);
    out.push(h("p", { class: "hint" }, h("b", {}, "auto eat: "),
      `at ${fmt(at)} hitpoints or less (${pct(f.threshold, 0)}), ${fmt(f.autoEatHealing)} per ${data.items[state.food].name}. `,
      e.maxHitAfter >= at && !e.immune ? `${def.name} can hit ${fmt(e.maxHitAfter)}, so a hit just above that line can kill you.` : `${def.name}'s normal hit (${fmt(e.maxHitAfter)}) cannot take you from above that line to zero.`));
  }
  box.replaceChildren(...out);
}

// ---- rendering: results -----------------------------------------------------------------------

function tile(label, value, sub) {
  return h("div", { class: "tile" }, h("div", { class: "tile-label" }, label), h("div", { class: "tile-value" }, value), sub ? h("div", { class: "tile-sub" }, sub) : null);
}

function renderResults() {
  const box = $("results");
  const m = lastResult;
  if (!m) {
    box.replaceChildren();
    return;
  }
  const r = m.res, hours = m.hours, trip = state.hours;
  const area = data.areas.find((a) => a.id === state.area);
  const perHour = (v) => v / hours;
  const out = [];
  for (const w of m.warnings ?? []) out.push(h("p", { class: "warn" }, w));

  const kph = perHour(r.killCount);
  const deaths = r.deaths.length, dph = perHour(deaths);
  const gold = perHour(m.loot.currencies.GoldPieces ?? 0);
  const items = Object.entries(m.loot.items).map(([id, qty]) => ({ id, item: data.items[id], qty: perHour(qty), value: perHour(qty) * (data.items[id]?.sell ?? 0) }))
    .sort((a, b) => b.value - a.value || b.qty - a.qty);
  const lootValue = items.reduce((a, i) => a + i.value, 0);
  const xp = Object.entries(r.xp).map(([skill, v]) => [skill, perHour(v)]).sort((a, b) => b[1] - a[1]);
  const xpTotal = xp.reduce((a, [, v]) => a + v, 0);
  const foodPerHour = perHour(r.foodEaten);
  const survive = Math.exp(-dph * trip);

  if (r.killCount === 0) {
    out.push(h("p", { class: "warn" }, deaths
      ? `you die before killing anything: ${fmt(dph, 1)} deaths per hour`
      : m.stalled ? "nothing happens - you can't attack with this setup" : "no kills - you can't get through this enemy's defences"));
  }

  const tiles = [
    area.dungeon
      ? tile("dungeon runs / hour", fmtAuto(perHour(r.dungeons)), r.dungeons ? `${duration(hours / r.dungeons)} per run, ${fmt(kph)} kills / hour` : `${fmt(kph)} kills / hour`)
      : tile("kills / hour", fmtAuto(kph), kph ? `${fmt(3600 / kph, 1)} s per kill, including the 3 s respawn` : null),
    tile("xp / hour", fmt(xpTotal), xp.map(([s, v]) => `${s} ${fmt(v)}`).join(", ")),
    tile("gold / hour", fmt(gold + lootValue), `${fmt(gold)} coins + ${fmt(lootValue)} if all loot is sold`),
    state.food
      ? tile("food / hour", fmtAuto(foodPerHour), `${fmt(Math.ceil(foodPerHour * trip))} ${data.items[state.food].name} for ${duration(trip)}`)
      : tile("food / hour", "none", "no food selected"),
    deaths
      ? tile(`surviving ${duration(trip)}`, pct(survive, survive > 0.99 ? 2 : 0), `a death every ${duration(1 / dph)} on average`)
      : tile(`surviving ${duration(trip)}`, m.finished ? "safe" : "…", `no deaths in ${fmt(hours)} simulated hours`),
  ];
  out.push(h("div", { class: "tiles" }, tiles));

  // What to bring for the trip.
  const supplies = [];
  if (state.food && r.foodEaten) supplies.push([data.items[state.food], foodPerHour]);
  for (const [rune, n] of Object.entries(r.runes)) supplies.push([data.items[rune] ?? { name: rune }, perHour(n)]);
  const sim = m.res;
  const ammoId = Object.values(state.equipment).find((id) => data.items[id].eq.ammoType && data.items[id].eq.ammoType === weaponOf().weapon.ammo);
  if (sim.ammo && ammoId) supplies.push([data.items[ammoId], perHour(sim.ammo)]);
  if (r.prayerPoints) supplies.push([{ name: "Prayer points", icon: "/assets/currencies/PrayerPoints.webp" }, perHour(r.prayerPoints)]);
  for (const [id, n] of Object.entries(r.toolbelt ?? {})) supplies.push([data.items[id], perHour(n)]);
  if (supplies.length) {
    out.push(h("h3", {}, `supplies for ${duration(trip)}`),
      h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "item"), h("th", { class: "num" }, "per hour"), h("th", { class: "num" }, `for ${duration(trip)}`))),
        h("tbody", {}, supplies.map(([item, n]) => h("tr", {}, h("td", {}, icon(item.icon, "small"), item.name), h("td", { class: "num" }, fmtAuto(n)), h("td", { class: "num" }, fmt(Math.ceil(n * trip)))))))));
  }

  const fights = [
    ["your hit rate", r.playerAttacks ? pct(r.playerHits / r.playerAttacks) : "–"],
    ["enemy hit rate", r.enemyAttacks ? pct(r.enemyHits / r.enemyAttacks) : "–"],
    ["damage dealt / hour", fmt(perHour(r.damageDealt))],
    ["damage taken / hour", fmt(perHour(r.damageTaken))],
    ["biggest hit taken", fmt(r.largestHitTaken)],
    ["lowest hitpoints reached", Number.isFinite(r.lowestHp) ? fmt(r.lowestHp) : "–"],
    r.lifestealHealed ? ["healed by lifesteal / hour", fmt(perHour(r.lifestealHealed))] : null,
    r.foodPreserved ? ["food preserved / hour", fmtAuto(perHour(r.foodPreserved))] : null,
    ["time spent fighting", r.ticks ? pct(r.fightTicks / r.ticks, 0) : "–"],
    deaths ? ["deaths / hour", fmtAuto(dph)] : null,
  ].filter(Boolean);
  const effectList = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([id, n]) => `${data.effects[id]?.name ?? id} ${fmtAuto(perHour(n))}/h`).join(", ");
  out.push(h("h3", {}, "the fight"),
    h("div", { class: "scroll" }, h("table", { class: "kv" }, h("tbody", {}, fights.map(([k, v]) => h("tr", {}, h("th", { scope: "row" }, k), h("td", { class: "num" }, v)))))));
  if (effectList(r.effectsOnPlayer)) out.push(h("p", { class: "hint" }, h("b", {}, "effects on you: "), effectList(r.effectsOnPlayer)));
  if (effectList(r.effectsOnEnemy)) out.push(h("p", { class: "hint" }, h("b", {}, "effects on the enemy: "), effectList(r.effectsOnEnemy)));

  if (items.length || gold) {
    out.push(h("h3", {}, area.dungeon ? "dungeon rewards per hour" : "loot per hour"),
      h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "item"), h("th", { class: "num" }, "per hour"), h("th", { class: "num" }, "sells for"), h("th", { class: "num" }, `in ${duration(trip)}`))),
        h("tbody", {},
          gold ? h("tr", {}, h("td", {}, icon("/assets/currencies/GoldPieces.svg", "small"), "Gold"), h("td", { class: "num" }, fmt(gold)), h("td", { class: "num" }, fmt(gold)), h("td", { class: "num" }, fmt(gold * trip))) : null,
          Object.entries(m.loot.currencies).filter(([id]) => id !== "GoldPieces").map(([id, n]) => h("tr", {}, h("td", {}, data.currencies[id]?.name ?? id), h("td", { class: "num" }, fmtAuto(perHour(n))), h("td", { class: "num" }, "–"), h("td", { class: "num" }, fmt(perHour(n) * trip)))),
          items.map((i) => h("tr", {}, h("td", {}, icon(i.item?.icon, "small"), i.item?.name ?? i.id), h("td", { class: "num" }, fmtAuto(i.qty)), h("td", { class: "num" }, i.value ? fmt(i.value) : "–"), h("td", { class: "num" }, fmtAuto(i.qty * trip))))))));
  }
  box.replaceChildren(...out);
}

// ---- item picker ------------------------------------------------------------------------------

// One dialog for everything that goes in a slot. A spec says what to list:
// { title, usable (offer "only what my levels allow"), none (icon for the empty choice),
//   rows(q, onlyUsable) -> [{ id, icon, name, req, ok, sub: [line], bonus, on, disabled }], choose(id) }
function openPicker(spec) {
  picker = spec;
  $("picker-title").textContent = spec.title;
  $("picker-search").value = "";
  $("picker-usable").checked = state.onlyUsable;
  $("picker-usable").parentElement.hidden = !spec.usable;
  renderPicker();
  $("picker").showModal();
  $("picker-search").focus();
}

function renderPicker() {
  const choose = (id) => { $("picker").close(); update(() => picker.choose(id)); };
  const rows = [h("button", { type: "button", class: "pick", onclick: () => choose(null) }, icon(picker.none, "placeholder"), h("span", { class: "pick-main" }, h("b", {}, "nothing")))];
  for (const r of picker.rows($("picker-search").value.trim().toLowerCase(), picker.usable && state.onlyUsable)) {
    rows.push(h("button", { type: "button", class: `pick${r.on ? " on" : ""}${r.ok === false ? " unmet" : ""}`, disabled: r.disabled, onclick: () => choose(r.id) },
      icon(r.icon),
      h("span", { class: "pick-main" },
        h("b", {}, r.name), " ",
        r.req ? h("span", { class: r.ok === false ? "req bad" : "req" }, r.req) : null,
        (r.sub ?? []).filter(Boolean).map((line) => h("span", { class: "pick-sub" }, line)),
        r.bonus ? h("span", { class: "pick-sub bonus" }, r.bonus) : null)));
  }
  if (rows.length === 1) rows.push(h("p", { class: "hint" }, picker.usable && state.onlyUsable ? "nothing your levels allow matches - untick the box above" : "no matches"));
  $("picker-list").replaceChildren(...rows);
}

function equipPicker(slot) {
  const reqLevel = (i) => Math.max(0, ...(i.eq.req ?? []).map(([, l]) => l));
  return {
    title: slot.name, usable: true, none: slot.icon,
    rows(q, onlyUsable) {
      let list = Object.entries(data.items).filter(([id, i]) => i.eq?.type === slot.type && !i.eq.locked && id !== "DefaultWeapon");
      if (onlyUsable) list = list.filter(([, i]) => meetsReq(i));
      if (q) list = list.filter(([, i]) => i.name.toLowerCase().includes(q) || (i.weapon && data.weaponTypes[i.weapon.type].name.toLowerCase().includes(q)));
      list.sort((a, b) => reqLevel(b[1]) - reqLevel(a[1]) || a[1].name.localeCompare(b[1].name));
      return list.map(([id, item]) => {
        const sub = [];
        if (item.weapon) sub.push(`${data.weaponTypes[item.weapon.type].name}${item.weapon.ammo ? `, uses ${item.weapon.ammo}` : ""}${item.eq.occupies ? ", two-handed" : ""}${item.weapon.elements.some((e) => e !== "Neutral") ? `, ${item.weapon.elements.join("/")}` : ""}`);
        sub.push(...statSummary(item.eq));
        const extra = [...modLines(item.eq.mods), ...(item.eq.attacks ?? []).map(([a, c]) => `${pct(c, 0)} ${data.attacks[a]?.name ?? a}`)];
        return { id, icon: item.icon, name: item.name, req: (item.eq.req ?? []).map(([s, l]) => `${s} ${l}`).join(", "), ok: meetsReq(item), sub, bonus: extra.join("; "), on: id === state.equipment[slot.id] };
      });
    },
    choose(id) {
      if (id) {
        state.equipment[slot.id] = id;
        // A new weapon decides which ammo fits; drop ammo of the wrong kind.
        const need = data.items[state.equipment.Weapon]?.weapon?.ammo;
        const ammo = data.items[state.equipment.Ammo];
        if (slot.id === "Weapon" && ammo && ammo.eq.ammoType !== need) delete state.equipment.Ammo;
      } else delete state.equipment[slot.id];
    },
  };
}

function toolbeltPicker(slot) {
  return {
    title: slot.name.replace(/^Combat /, ""), none: slot.icon,
    rows(q) {
      const elsewhere = Object.entries(state.toolbelt).filter(([s]) => s !== slot.id).map(([, id]) => id);
      return Object.entries(data.items).filter(([, i]) => i.tb?.type === slot.type)
        .map(([id, item]) => ({ id, icon: item.icon, name: item.name, sub: [item.tb.used ?? "never used up"], bonus: modLines(item.tb.mods).join("; "),
          on: id === state.toolbelt[slot.id], disabled: elsewhere.includes(id), req: elsewhere.includes(id) ? "in your other slot" : "" }))
        .filter((r) => !q || r.name.toLowerCase().includes(q) || r.bonus.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    choose(id) {
      if (id) state.toolbelt[slot.id] = id;
      else delete state.toolbelt[slot.id];
    },
  };
}

function prayerPicker(slot, index) {
  return {
    title: `prayer slot ${index + 1}`, usable: true, none: "/assets/skills/Prayer.webp",
    rows(q, onlyUsable) {
      const elsewhere = Object.entries(state.prayerSlots).filter(([s]) => s !== slot.id).map(([, id]) => id);
      return data.prayers.filter((p) => p.slotType === slot.type && (!onlyUsable || p.level <= state.levels.Prayer))
        .map((p) => {
          const ok = p.level <= state.levels.Prayer, taken = elsewhere.includes(p.id);
          return { id: p.id, icon: p.icon, name: p.name, ok, disabled: !ok || taken, on: p.id === state.prayerSlots[slot.id],
            req: `Prayer ${p.level}${taken ? ", in your other slot" : ""}`,
            sub: [`${prayerCost(p)}${p.special ? " · unlocked by an astrology event" : ""}`], bonus: modLines(p.mods).join("; ") };
        })
        .filter((r) => !q || r.name.toLowerCase().includes(q) || r.bonus.toLowerCase().includes(q));
    },
    choose(id) {
      if (id) state.prayerSlots[slot.id] = id;
      else delete state.prayerSlots[slot.id];
    },
  };
}

// ---- wiring -----------------------------------------------------------------------------------

function render() {
  renderLevels();
  renderEquipment();
  renderFood();
  renderPrayers();
  renderBonuses();
  renderArea();
  renderMatchup();
  $("hours").value = state.hours;
}

// Switch on what a save has. `s` is extractAll()'s result, from a file or from the last save
// loaded on any of the tools. Guild ranks aren't in it (they come from task points).
function applySave(s) {
  const kinds = [["Shop", "shop", s.shop, "shop upgrades"], ["Astro", "astrology", s.astrology, "astrology"], ["Pet", "pet", s.pets, "pets"]];
  const missed = s.missed ?? [];
  update(() => {
    for (const skill of SKILLS) if (s.levels[skill]) state.levels[skill] = s.levels[skill];
    if (s.equipment) state.equipment = s.equipment;
    if (s.food) state.food = s.food;
    if (s.toolbelts?.Combat) state.toolbelt = { ...s.toolbelts.Combat };
    if (s.prayers) { state.prayerSlots = { ...s.prayers }; delete state.prayers; }
    for (const [prefix, kind, ids, what] of kinds) {
      if (missed.includes(what)) continue;
      const known = new Set(extrasOf(kind).map((x) => x.id));
      state.extras = [...state.extras.filter((id) => !known.has(id)), ...(ids ?? []).map((id) => `${prefix}:${id}`).filter((id) => known.has(id))];
    }
    state.stance = null;
  });
  const got = ["levels", s.equipment && "equipment", s.food && "food", s.toolbelts?.Combat && "toolbelt", s.prayers && "prayers", "shop, astrology and pets"].filter(Boolean);
  $("save-msg").className = "hint";
  $("save-msg").textContent = `loaded ${s.name || "save"}: ${got.join(", ")}. guild ranks, stance and spell are yours to set${missed.length ? ` - couldn't read ${missed.join(", ")}` : ""}`;
}

function offerLastSave() {
  const last = readLastSave(), btn = $("save-last");
  btn.hidden = !last;
  if (last) btn.title = `${last.name || "save"}, loaded ${new Date(last.at).toLocaleDateString("en-GB")}`;
}

async function loadSave(file) {
  const msg = $("save-msg");
  msg.className = "hint";
  msg.textContent = "reading save…";
  try {
    const { importAll } = await import("./save-import.js");
    const s = await importAll(file);
    writeLastSave(s);
    offerLastSave();
    applySave(s);
    window.ev?.("combat:save");
  } catch (err) {
    msg.className = "hint warn";
    msg.textContent = `could not read that save: ${err.message}`;
  }
}

async function main() {
  const status = $("status");
  try {
    const res = await fetch("combat-data.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    status.className = "status error";
    status.textContent = `could not load game data: ${err.message}`;
    return;
  }
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => { $("sim-status").textContent = `simulation failed: ${e.message}`; };
  worker.postMessage({ type: "init", data });

  try { state = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {}; } catch { state = {}; }
  if (typeof state !== "object" || !state) state = {};
  state.levels ??= {};
  state.equipment ??= {};

  $("data-version").textContent = `data generated ${data.generated}`;
  $("reset").addEventListener("click", () => update(() => { state = { levels: {}, equipment: {} }; }));
  $("save-file").addEventListener("change", (e) => { if (e.target.files[0]) loadSave(e.target.files[0]); e.target.value = ""; });
  $("save-last").addEventListener("click", () => { const last = readLastSave(); if (last) { applySave(last); window.ev?.("combat:save"); } });
  offerLastSave();
  $("slayer-task").addEventListener("change", (e) => update(() => { state.slayerTask = e.target.checked; }));
  $("bonus-clear").addEventListener("click", () => update(() => { state.toolbelt = {}; state.extras = []; state.guild = {}; state.slayerTask = false; }));
  $("hours").addEventListener("change", (e) => {
    state.hours = e.target.value;
    normalize();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* ignore */ }
    e.target.value = state.hours;
    renderResults(); // the trip length only rescales the numbers
  });
  $("picker-search").addEventListener("input", renderPicker);
  $("picker-usable").addEventListener("change", (e) => { state.onlyUsable = e.target.checked; renderPicker(); });
  $("picker").addEventListener("click", (e) => { if (e.target === $("picker")) $("picker").close(); });

  status.hidden = true;
  $("app").hidden = false;
  update();
}

main();
