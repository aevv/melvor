// gp/hour ranking page: filters and settings on top, one ranked table underneath. All the
// sums are in gp-calc.js; the data comes from gp-data.json (tools/lib/gp.mjs).
import { rate, rateKey, levelFor } from "./gp-calc.js";
import { readLastSave, writeLastSave } from "../last-save.js";

const STORAGE_KEY = "melvor2-gp-v1";
const LEVEL_CAP = 99;
const DB = "https://db.melvor.aevv.net";
// Game images are served from R2 by the Worker; a plain local file server has none, so borrow production's.
const ASSETS = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.host) && location.port !== "8787" ? "https://melvor.aevv.net" : "";

const $ = (id) => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid);
  return el;
}
const icon = (src) => (src
  ? h("img", { src: ASSETS + src, alt: "", class: "icon", loading: "lazy", onerror: (e) => e.target.replaceWith(h("span", { class: "icon none" })) })
  : h("span", { class: "icon none" }));
const fmt = (n, digits = 0) => (Number.isFinite(n) ? n.toLocaleString("en-GB", { maximumFractionDigits: digits }) : "–");
const fmtAuto = (n) => fmt(n, Math.abs(n) >= 100 ? 0 : Math.abs(n) >= 10 ? 1 : Math.abs(n) >= 0.1 ? 2 : 4);
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2").toLowerCase();
const dbHref = (type, id) => `${DB}/${kebab(type)}/${encodeURIComponent(id)}`;

let data;
// A filter is a skill id, or one of these for the rows that aren't a skill action.
const KINDS = { enemy: "monsters", dungeon: "dungeons" };
const filterOf = (row) => (KINDS[row.k] ? row.k : row.g);
const state = { off: [], q: "", level: "", kills: "60", rates: {}, inputs: "gather", open: false, mods: [], modTab: "", sort: "gp", desc: true };
const INPUTS = ["gather", "sell", "free"]; // what to do about the items an action uses (gp-calc.js)
const expanded = new Set();

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (saved && typeof saved === "object") {
      for (const k of Object.keys(state)) if (typeof saved[k] === typeof state[k] && Array.isArray(saved[k]) === Array.isArray(state[k])) state[k] = saved[k];
      // The old "take off what the action uses" box, when it was unticked.
      if (saved.inputs == null && saved.subtract === false) state.inputs = "free";
    }
  } catch { /* no storage: start from the defaults */ }
  state.q = "";
  if (!INPUTS.includes(state.inputs)) state.inputs = "gather";
}
function save() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* fine without */ }
}
const num = (v, lo, hi) => {
  const n = Number(v);
  return v === "" || v == null || !Number.isFinite(n) ? null : Math.min(hi, Math.max(lo, n));
};
const opts = () => ({ level: num(state.level, 1, LEVEL_CAP), kills: num(state.kills, 0, 1e6) ?? 0, rates: state.rates, inputs: state.inputs, open: state.open, mods: state.mods });

// ---- filters ----------------------------------------------------------------------------------

function filters() {
  const list = [];
  for (const [id, g] of Object.entries(data.groups)) if (id !== "Combat") list.push({ id, name: g.n.toLowerCase(), icon: g.i });
  list.sort((a, b) => a.name.localeCompare(b.name));
  for (const [id, name] of Object.entries(KINDS)) list.push({ id, name, icon: data.groups.Combat?.i ?? "/assets/skills/Combat.webp" });
  return list;
}
function renderFilters() {
  const all = filters();
  $("filters").replaceChildren(
    ...all.map((f) => h("label", { class: "chip" },
      h("input", { type: "checkbox", checked: !state.off.includes(f.id), onchange: (e) => {
        state.off = e.target.checked ? state.off.filter((x) => x !== f.id) : [...state.off, f.id];
        update();
      } }), icon(f.icon), f.name)),
  );
  $("all").onclick = () => { state.off = []; renderFilters(); update(); };
  $("none").onclick = () => { state.off = all.map((f) => f.id); renderFilters(); update(); };
}

// ---- modifiers --------------------------------------------------------------------------------
// data.mods.sources is every source of a modifier that changes a row (tools/lib/gp-model-data.mjs).
// state.mods holds the ids that are switched on. A tab per skill lists the sources that touch
// it: toolbelt slots and other one-at-a-time picks as a select, the rest as tick boxes.

const KIND_LABEL = { shop: "shop upgrades", astrology: "astrology", guild: "mastery guild", pet: "pets", equipment: "equipment", set: "set bonuses", crop: "crops grown" };
const PICK_LABEL = { bonfire: "bonfire", bait: "bait", food: "food" };
const sourcesFor = (skill) => (data.mods?.sources ?? []).filter((s) => s.for.includes(skill));
// One-at-a-time groups: a toolbelt slot type, or a `pick`.
const groupOf = (s) => (s.slot ? `slot:${s.slot}` : s.pick ? `pick:${s.pick}` : null);
const modTabs = () => {
  const skills = new Set((data.mods?.sources ?? []).flatMap((s) => s.for));
  return Object.entries(data.groups).filter(([id]) => skills.has(id)).map(([id, g]) => ({ id, name: g.n.toLowerCase(), icon: g.i }))
    .sort((a, b) => a.name.localeCompare(b.name));
};
const isOn = (id) => state.mods.includes(id);
function setMods(next) {
  window.ev?.("gp:mods"); // public/ev.js
  state.mods = [...new Set(next)];
  renderMods();
  update();
}
const describe = (s) => s.d.join(", ");

function renderMods() {
  const box = $("mods");
  if (!data.mods?.sources.length) { box.hidden = true; return; }
  box.hidden = false;
  const tabs = modTabs();
  if (!tabs.some((t) => t.id === state.modTab)) state.modTab = tabs[0].id;
  const known = new Set(data.mods.sources.map((s) => s.id));
  state.mods = state.mods.filter((id) => known.has(id));
  $("mods-count").textContent = state.mods.length ? `${state.mods.length} on` : "none on";

  const onIn = (skill) => sourcesFor(skill).filter((s) => isOn(s.id)).length;
  $("mods-tabs").replaceChildren(...tabs.map((t) => {
    const n = onIn(t.id);
    return h("button", { type: "button", class: "chip tab", role: "tab", "aria-selected": String(t.id === state.modTab), onclick: () => { state.modTab = t.id; renderMods(); save(); } },
      icon(t.icon), t.name, n ? h("span", { class: "unit" }, ` ${n}`) : null);
  }));

  const skill = state.modTab, list = sourcesFor(skill);
  const ticks = list.filter((s) => !groupOf(s));
  const groups = new Map();
  for (const s of list) {
    const g = groupOf(s);
    if (g) (groups.get(g) ?? groups.set(g, []).get(g)).push(s);
  }
  const parts = [h("div", { class: "row" },
    h("span", { class: "label" }, data.groups[skill]?.n.toLowerCase() ?? skill),
    h("button", { type: "button", class: "link", onclick: () => setMods([...state.mods, ...ticks.map((s) => s.id)]) }, "tick all"),
    h("button", { type: "button", class: "link", onclick: () => { const ids = new Set(list.map((s) => s.id)); setMods(state.mods.filter((id) => !ids.has(id))); } }, "clear"))];

  // One select per slot; a slot type a skill has twice (utility) gets two.
  const picks = [];
  for (const [g, items] of groups) {
    const count = items[0].slot ? data.mods.slots?.[items[0].slot] ?? 1 : 1;
    const chosen = items.filter((s) => isOn(s.id)).map((s) => s.id);
    for (let n = 0; n < count; n++) {
      const label = (items[0].slot ? items[0].sub ?? items[0].slot : PICK_LABEL[items[0].pick] ?? items[0].pick).toLowerCase().replace(new RegExp(`^${skill.toLowerCase()} `), "");
      picks.push(h("label", { class: "field" },
        h("span", { class: "label" }, count > 1 ? `${label} ${n + 1}` : label),
        h("select", { onchange: (e) => {
          const others = chosen.filter((_, i) => i !== n), ids = new Set(items.map((s) => s.id));
          setMods([...state.mods.filter((id) => !ids.has(id)), ...others, ...(e.target.value ? [e.target.value] : [])]);
        } },
          h("option", { value: "" }, "none"),
          items.map((s) => h("option", { value: s.id, selected: chosen[n] === s.id, disabled: chosen.includes(s.id) && chosen[n] !== s.id }, `${s.n} - ${describe(s)}`)))));
    }
  }
  if (picks.length) parts.push(h("div", { class: "fields picks" }, picks));

  const kinds = new Map();
  for (const s of ticks) (kinds.get(s.k) ?? kinds.set(s.k, []).get(s.k)).push(s);
  for (const [kind, items] of kinds) {
    const ids = items.map((s) => s.id);
    parts.push(h("div", { class: "kind" },
      h("div", { class: "row" }, h("span", { class: "label" }, KIND_LABEL[kind] ?? kind),
        h("button", { type: "button", class: "link", onclick: () => setMods(ids.every(isOn) ? state.mods.filter((id) => !ids.includes(id)) : [...state.mods, ...ids]) }, ids.every(isOn) ? "none" : "all")),
      h("ul", { class: "sources" }, items.map((s) => h("li", {}, h("label", { class: "check" },
        h("input", { type: "checkbox", checked: isOn(s.id), onchange: (e) => setMods(e.target.checked ? [...state.mods, s.id] : state.mods.filter((id) => id !== s.id)) }),
        h("span", {}, h("a", { class: "obj", href: dbHref(s.t, s.tid) }, s.n), h("span", { class: "unit" }, ` ${describe(s)}`))))))));
  }
  $("mods-panel").replaceChildren(...parts);
}

// Switch on what a save has. Kinds a save doesn't give (mastery guild, set bonuses, bait, crops)
// are left as they were.
const FROM_SAVE = new Set(["shop", "toolbelt", "pet", "astrology", "bonfire", "equipment", "food"]);
function applyMods(found) {
  window.ev?.("gp:save"); // public/ev.js
  const byId = new Map(data.mods.sources.map((s) => [s.id, s]));
  const kept = state.mods.filter((id) => !FROM_SAVE.has(byId.get(id)?.k));
  const on = found.ids.filter((id) => FROM_SAVE.has(byId.get(id)?.k));
  setMods([...kept, ...on]);
  $("mods-save-status").classList.remove("error");
  $("mods-save-status").textContent = `${found.name || "save"}: ${on.length} switched on${found.missed.length ? ` - couldn't read ${found.missed.join(", ")}` : ""}`;
}
// The last save loaded on any of the tools (../last-save.js), offered next to the file box.
function offerLastSave() {
  const last = readLastSave(), btn = $("mods-save-last");
  btn.hidden = !last;
  if (last) btn.title = `${last.name || "save"}, loaded ${new Date(last.at).toLocaleDateString("en-GB")}`;
}
async function useLastSave() {
  const last = readLastSave();
  if (!last) return;
  const { modIds } = await import("./save-import.js");
  applyMods({ name: last.name, ids: modIds(last), missed: (last.missed ?? []).filter((m) => m !== "prayers") });
}
async function loadModsFromSave(input) {
  const file = input.files?.[0], status = $("mods-save-status");
  if (!file) return;
  status.classList.remove("error");
  status.textContent = "reading…";
  try {
    const { importMods } = await import("./save-import.js");
    const found = await importMods(file);
    writeLastSave(found.all);
    offerLastSave();
    applyMods(found);
  } catch (err) {
    console.error(err);
    status.classList.add("error");
    status.textContent = "couldn't read that save";
  }
  input.value = "";
}

// ---- table ------------------------------------------------------------------------------------

const COLS = [
  { id: "rank", label: "#", cls: "num" },
  { id: "name", label: "what", sort: (a, b) => a.row.n.localeCompare(b.row.n), desc: false },
  { id: "from", label: "from", sort: (a, b) => a.from.localeCompare(b.from) || b.r.gp - a.r.gp, desc: false },
  { id: "level", label: "level", cls: "num", sort: (a, b) => (a.row.lv ?? 0) - (b.row.lv ?? 0), desc: false },
  { id: "rate", label: "per hour", cls: "num", sort: (a, b) => a.r.perHour - b.r.perHour, desc: true },
  { id: "gp", label: "gp / hour", cls: "num", sort: (a, b) => a.r.gp - b.r.gp, desc: true },
  { id: "more", label: "" },
  { id: "top", label: "mostly from" },
];
const fromText = (row) => (row.k === "enemy" ? row.c ?? "combat" : row.k === "dungeon" ? "dungeon" : data.groups[row.g]?.n ?? row.g);
const thing = (key) => (key.startsWith("$") ? data.currencies[key.slice(1)] ?? { n: key.slice(1) } : data.items[key] ?? { n: key });
const thingLink = (key) => {
  const t = thing(key);
  return h("a", { class: "obj", href: key.startsWith("$") ? dbHref("Currency", key.slice(1)) : dbHref("Item", key) }, icon(t.i), t.n);
};
const rowLink = (row) => h("a", { class: "obj", href: dbHref(row.t, row.id) }, icon(row.i), row.n);
const mins = (ms) => `${fmtAuto(ms / 60_000)}min`;

function rateCell(e, o) {
  const { row, r } = e;
  if (row.k === "enemy" || row.k === "dungeon") {
    const key = rateKey(row);
    return h("td", { class: "num" }, h("input", {
      type: "number", min: "0", step: "any", inputmode: "decimal", value: state.rates[key] ?? "", placeholder: fmtAuto(r.perHour),
      "aria-label": `${row.n} ${row.k === "enemy" ? "kills" : "clears"} per hour`,
      onchange: (ev) => {
        const v = num(ev.target.value, 0, 1e6);
        if (v == null) delete state.rates[key]; else state.rates[key] = v;
        update();
      },
    }), h("span", { class: "unit" }, row.k === "enemy" ? "kills" : "clears"));
  }
  if (row.k === "farm") return h("td", { class: "num" }, h("span", { class: "unit" }, `per plot, every ${fmtAuto(1 / r.perHour)}h`));
  const chance = r.success ?? 1;
  const title = [
    chance < 1 ? `${fmt(chance * 100, 1)}% success at level ${levelFor(row, o.level)}` : null,
    r.own < 1 ? `${mins(r.own * 3_600_000)} of the hour making it, the rest gathering` : null,
  ].filter(Boolean).join(" · ");
  return h("td", { class: "num", title: title || null }, fmtAuto(r.perHour));
}

function breakdown(e, o) {
  const { row, r } = e;
  const by = (a, b) => b.value - a.value || b.qty - a.qty;
  const gained = r.lines.filter((l) => l.dir === "out").sort(by);
  const used = r.lines.filter((l) => l.dir === "in").sort(by);
  const got = r.lines.filter((l) => l.dir === "get").sort((a, b) => b.ms - a.ms);
  const line = (l) => h("tr", { class: l.dir },
    h("td", {}, l.dir === "in" ? h("span", { class: "unit" }, got.length ? "buys " : "uses ") : null, thingLink(l.key)),
    h("td", { class: "num" }, fmtAuto(l.qty)),
    h("td", { class: "num" }, l.key === "$GoldPieces" ? "" : l.each ? fmtAuto(l.each) : "–"),
    h("td", { class: "num" }, l.value ? `${l.dir === "in" ? "-" : ""}${fmt(l.value)}` : "–"));
  // One line per thing gathered: where it comes from, the time that takes out of the hour,
  // and what the rest of that source's output sells for.
  const getLine = (l) => h("tr", {},
    h("td", {}, thingLink(l.key)),
    h("td", { class: "num" }, fmtAuto(l.qty)),
    h("td", {}, rowLink(l.src), h("span", { class: "unit" }, ` ${fromText(l.src).toLowerCase()}`)),
    h("td", { class: "num" }, mins(l.ms)),
    h("td", { class: "num" }, l.value >= 0.5 ? `+${fmt(l.value)}` : "–"));
  const notes = [];
  if (got.length) notes.push(`${mins(r.own * 3_600_000)} of the hour making it, ${mins((1 - r.own) * 3_600_000)} gathering`);
  if (r.success != null) notes.push(`${fmt(r.success * 100, 1)}% success at level ${levelFor(row, o.level)}`);
  if (row.k === "dungeon") notes.push(`${row.kills} enemies per clear`);
  if (row.k === "farm" && o.inputs === "gather" && used.length) notes.push("plots grow on their own, so seeds are taken off at sell price");
  if (r.cost && o.inputs === "free") notes.push(`uses ${fmt(r.cost)} gp of items an hour, not taken off`);
  return h("tr", { class: "detail" }, h("td", { colspan: COLS.length },
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "item"), h("th", { class: "num" }, "per hour"), h("th", { class: "num" }, "gp each"), h("th", { class: "num" }, "gp / hour"))),
      h("tbody", {}, [...gained, ...used].map(line))),
    got.length ? h("table", { class: "gather" },
      h("thead", {}, h("tr", {}, h("th", {}, "gathering"), h("th", { class: "num" }, "per hour"), h("th", {}, "from"), h("th", { class: "num" }, "time"),
        h("th", { class: "num", title: "what else you get while gathering, sold" }, "extra gp / hour"))),
      h("tbody", {}, got.map(getLine))) : null,
    notes.length ? h("p", { class: "hint" }, notes.join(" · ")) : null));
}

const PAGE = 100;
let showAll = false;
const rowCache = new Map(); // rateKey -> { sig, nodes }
function buildRow(e, o, key, open) {
  const { row, r } = e;
  const top = r.lines.filter((l) => l.dir === "out" && l.value > 0).sort((a, b) => b.value - a.value)[0];
  const tr = h("tr", { class: r.gp < 0 ? "loss" : null },
    h("td", { class: "num rank" }),
    h("td", {}, rowLink(row)),
    h("td", { class: "from" }, e.from, row.k === "skill" || row.k === "farm" ? (row.c && row.c !== e.from ? h("span", { class: "unit" }, ` · ${row.c}`) : null) : null),
    h("td", { class: "num" }, row.lv ?? ""),
    rateCell(e, o),
    h("td", { class: "num gp" }, fmt(r.gp)),
    h("td", {}, h("button", { type: "button", class: "link", "aria-expanded": String(open), onclick: () => {
      if (open) expanded.delete(key); else { expanded.add(key); window.ev?.("gp:breakdown"); }
      render();
      // the row was rebuilt, so the button that was clicked is gone
      rowCache.get(key)?.nodes[0].querySelector("button.link")?.focus({ preventScroll: true });
    } }, open ? "less" : "more")),
    h("td", { class: "top" }, top ? [thingLink(top.key), r.gain > 0 && top.value < r.gain * 0.995 ? h("span", { class: "unit" }, ` ${fmt((top.value / r.gain) * 100)}%`) : null] : null));
  return open ? [tr, breakdown(e, o)] : [tr];
}

function render() {
  const o = opts();
  const q = state.q.trim().toLowerCase();
  const entries = [];
  for (const row of data.rows) {
    if (state.off.includes(filterOf(row))) continue;
    if (o.level != null && row.lv != null && row.lv > o.level) continue;
    const from = fromText(row);
    if (q && !`${row.n} ${from} ${row.c ?? ""}`.toLowerCase().includes(q)) continue;
    entries.push({ row, from, r: rate(row, data, o) });
  }
  const col = COLS.find((c) => c.id === state.sort && c.sort) ?? COLS.find((c) => c.id === "gp");
  entries.sort((a, b) => (state.desc ? -1 : 1) * col.sort(a, b) || b.r.gp - a.r.gp || a.row.n.localeCompare(b.row.n));

  const head = h("tr", {}, COLS.map((c) => h("th", { class: c.cls, "aria-sort": c.id === col.id ? (state.desc ? "descending" : "ascending") : null },
    c.sort ? h("button", { type: "button", class: "sort", onclick: () => {
      if (state.sort === c.id) state.desc = !state.desc; else { state.sort = c.id; state.desc = c.desc; }
      update();
    } }, c.label, c.id === col.id ? (state.desc ? " ↓" : " ↑") : "") : c.label)));

  // Building 500 rows is what makes the page slow, so a row's elements are kept and reused
  // until something they show changes. The rank isn't one of those: it's a CSS counter.
  const body = [];
  // ...and only the top of the list is drawn until the rest is asked for.
  const shown = showAll ? entries : entries.slice(0, PAGE);
  for (const e of shown) {
    const { row, r } = e;
    const key = rateKey(row);
    const open = expanded.has(key);
    const sig = [r.gp, r.perHour, r.gain, r.cost, r.extra, r.own, open, o.level, o.kills, o.inputs, o.open, state.rates[key] ?? "", r.success ?? ""].join("|");
    let cached = rowCache.get(key);
    if (cached?.sig !== sig) {
      cached = { sig, nodes: buildRow(e, o, key, open) };
      rowCache.set(key, cached);
    }
    body.push(...cached.nodes);
  }

  // Moving a row drops the focus from anything inside it.
  const focused = document.activeElement;
  const table = $("table");
  if (!table.tHead) table.append(h("thead"), h("tbody"));
  table.tHead.replaceChildren(head);
  const tbody = table.tBodies[0];
  // Patched in place: emptying the tbody and refilling it makes the page short for a moment,
  // and the browser scrolls back up to fit.
  const keep = new Set(body);
  for (const n of [...tbody.children]) if (!keep.has(n)) n.remove();
  body.forEach((n, i) => { if (tbody.children[i] !== n) tbody.insertBefore(n, tbody.children[i] ?? null); });
  const rest = entries.length - shown.length;
  $("more").hidden = rest <= 0;
  $("more").textContent = `show ${fmt(rest)} more`;
  if (focused && focused !== document.activeElement && table.contains(focused)) focused.focus();
  $("status").textContent = entries.length ? `${fmt(entries.length)} of ${fmt(data.rows.length)}` : "nothing matches - tick more boxes or clear the search";
}

function update() {
  save();
  render();
}

// ---- start ------------------------------------------------------------------------------------

async function main() {
  load();
  const res = await fetch("gp-data.json");
  if (!res.ok) throw new Error(`gp-data.json: ${res.status}`);
  data = await res.json();
  const known = new Set(filters().map((f) => f.id));
  state.off = state.off.filter((id) => known.has(id));

  renderFilters();
  renderMods();
  $("mods-clear").onclick = () => setMods([]);
  $("mods-save").onchange = (e) => loadModsFromSave(e.target);
  $("mods-save-last").onclick = useLastSave;
  offerLastSave();
  const bind = (id, key, prop = "value") => {
    const el = $(id);
    el[prop] = state[key];
    el.addEventListener(prop === "checked" ? "change" : "input", () => { state[key] = el[prop]; update(); });
  };
  bind("search", "q");
  bind("level", "level");
  bind("kills", "kills");
  bind("inputs", "inputs");
  bind("open", "open", "checked");
  $("more").onclick = () => { showAll = true; render(); };
  $("reset-rates").onclick = () => { state.rates = {}; update(); };
  $("version").textContent = `game build ${data.version}`;
  $("app").hidden = false;
  render();
}

main().catch((err) => {
  console.error(err);
  $("status").textContent = "couldn't load the game data - try a refresh";
  $("status").classList.add("error");
});
