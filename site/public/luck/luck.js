// The luck page: read a save, show the unluckiest thing in it, then everything checked.
// The sums are in luck-calc.js, the words in luck-save.js, the data in luck-data.json
// (tools/lib/luck.mjs). The save is read here in the browser and goes nowhere.
import { evaluate, extremes, eligible } from "./luck-calc.js";
import { inputFromSave, cardWords, sharedRow, percent, odds, compact } from "./luck-save.js";
import { xpForLevel } from "../save-editor/save-format.js";

const DB = "https://db.melvor.aevv.net";
// Game images are served from R2 by the Worker; a plain local file server has none, so borrow production's.
const ASSETS = /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.host) && location.port !== "8787" ? "https://melvor.aevv.net" : "";
const DEMO_LEVEL_CAP = 60;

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
let input = null; // the numbers from the loaded save
let rows = [];
let top = { unlucky: null, lucky: null, checked: 0 };
const view = { sort: "worse", desc: false };
const expanded = new Set();
const keyOf = (r) => `${r.kind}:${r.group}:${r.id}`;

// ---- cards ----------------------------------------------------------------------------------------

const cardOf = (row, name, lucky) => ({ ...cardWords(row, name, lucky), icon: row.icon });
function cardEl(card, kicker) {
  return h("div", { class: `card ${card.tone}` },
    kicker || card.who ? h("p", { class: "kicker" }, [kicker, card.who].filter(Boolean).join(" - ")) : null,
    h("p", { class: "title" }, icon(card.icon), h("span", null, card.title)),
    h("p", { class: "odds" }, card.odds),
    h("p", { class: "sub" }, card.sub));
}
const shareName = () => ($("with-name").checked && input?.name ? input.name : "");

function renderHeadline() {
  const box = $("headline"), lucky = $("lucky");
  if (!top.unlucky) {
    box.replaceChildren(h("div", { class: "card fine" },
      h("p", { class: "title" }, h("span", null, "not enough to go on yet")),
      h("p", { class: "sub" }, "nothing in this save has had enough tries - come back after some more xp and kills")));
  } else {
    box.replaceChildren(cardEl(cardOf(top.unlucky, shareName(), false)), shareBox(top.unlucky, false));
  }
  lucky.replaceChildren();
  if (top.lucky) lucky.append(cardEl(cardOf(top.lucky, shareName(), true), "and the luckiest"), shareBox(top.lucky, true));
  // A drop the demo didn't have yet, from something it did: wrong if the save was played there.
  for (const [el, row] of [[box, top.unlucky], [lucky, top.lucky]]) {
    if (row?.late) el.append(h("p", { class: "hint" }, `${row.name.toLowerCase()} didn't drop in the demo - if this save was played there, tick the demo box below`));
  }
}

// ---- share: a short link --------------------------------------------------------------------------

// The numbers on a card, which is all a shared card is. The Worker keeps them and draws the
// card's image from them at /luck/<code>.png (src/luck-share.js):
// k kind, g group, id, n tries, p chance per try, got, c things checked, s=lucky for the
// luckiest card, the one source's type and name, and who (only when ticked).
function shareQuery(r, lucky) {
  const q = new URLSearchParams();
  q.set("k", r.kind); q.set("g", r.group); q.set("id", r.id);
  q.set("n", String(Math.round(r.tries))); q.set("p", String(Number(r.p.toPrecision(8)))); q.set("got", String(r.got));
  q.set("c", String(top.checked));
  if (lucky) q.set("s", "lucky");
  if (r.kind === "drop" && r.sources.length === 1) { q.set("st", r.sources[0].t); q.set("sn", r.sources[0].n); }
  if (shareName()) q.set("who", shareName());
  return q;
}
// /luck/<code> arrives with the card's numbers in a meta tag (the Worker puts them there).
function renderShared() {
  const q = new URLSearchParams(document.querySelector('meta[name="luck-share"]')?.content ?? "");
  if (!q.has("k")) return;
  const row = sharedRow(data, q);
  if (!row) return;
  const lucky = q.get("s") === "lucky" && row.better < 1;
  $("shared-card").replaceChildren(cardEl(cardOf(row, (q.get("who") ?? "").slice(0, 30), lucky)));
  $("shared").hidden = false;
}

// The share button under a card, and the link it makes (shown once there is one). Each card
// has its own; they are rebuilt with the cards, so a changed name starts again.
function shareBox(row, lucky) {
  const status = h("span", { class: "status", role: "status" });
  const say = (text, error = false) => { status.classList.toggle("error", error); status.textContent = text; };
  const url = h("input", { type: "text", readonly: true, "aria-label": "link to this card" });
  const image = h("a", { href: "#", target: "_blank", rel: "noopener" }, "image");
  const copy = h("button", { type: "button", onclick: async () => {
    url.select();
    try {
      await navigator.clipboard.writeText(url.value);
      say("copied");
    } catch {
      say("couldn't copy - it's selected, copy it by hand", true);
    }
  } }, "copy");
  const linkRow = h("div", { class: "share link", hidden: true }, url, copy, image);
  const btn = h("button", { type: "button", class: "primary", onclick: async () => {
    btn.disabled = true;
    say("making a link…");
    try {
      const res = await fetch(`/api/luck/share?${shareQuery(row, lucky)}`, { method: "POST" });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.code) return say(body?.error ?? "couldn't share that - try again", true);
      url.value = `${location.origin}/luck/${body.code}`;
      image.href = `/luck/${body.code}.png`;
      linkRow.hidden = false;
      window.ev?.("luck:share");
      say("");
      url.select();
    } catch (err) {
      console.error(err);
      say("couldn't share that - try again", true);
    } finally {
      btn.disabled = false;
    }
  } }, "share this");
  return h("div", { class: "sharebox" }, h("div", { class: "share" }, btn, status), linkRow);
}

// ---- table ----------------------------------------------------------------------------------------

const COLS = [
  { id: "name", label: "what", sort: (a, b) => a.name.localeCompare(b.name), desc: false },
  { id: "from", label: "from", sort: (a, b) => a.from.localeCompare(b.from) || a.worse - b.worse, desc: false },
  { id: "tries", label: "tries", cls: "num", sort: (a, b) => a.tries - b.tries, desc: true },
  { id: "p", label: "chance each", cls: "num", sort: (a, b) => a.p - b.p, desc: false },
  { id: "expected", label: "expected", cls: "num", sort: (a, b) => a.expected - b.expected, desc: true },
  { id: "got", label: "got", cls: "num", sort: (a, b) => a.got - b.got, desc: true },
  { id: "worse", label: "this bad or worse", cls: "num", sort: (a, b) => a.worse - b.worse || b.expected - a.expected, desc: false },
  { id: "better", label: "this good or better", cls: "num", sort: (a, b) => a.better - b.better || a.expected - b.expected, desc: false },
];
const link = (type, id, name, src) => (id ? h("a", { class: "obj", href: dbHref(type, id), onclick: (e) => e.stopPropagation() }, src !== undefined ? icon(src) : null, name) : name);
const chanceText = (r) => (r.kind === "pet" ? `1 in ${fmt(1 / r.p)} per xp` : r.p < 0.01 ? `1 in ${fmt(1 / r.p, 1)}` : percent(r.p));

function detail(r) {
  const lines = [];
  if (r.kind === "pet") {
    lines.push(`chance of not having it = e^-(${fmt(r.tries)} xp / ${fmt(1 / r.p)}) = ${percent(Math.exp(-r.expected))}`);
  } else {
    lines.push(r.got === 0
      ? `chance of none = every try missing = ${percent(r.worse)}`
      : `${fmt(r.got)} drops${r.qty > 1 ? ` (${r.qty} at a time)` : ""} against ${fmtAuto(r.expected)} expected${r.sources.length > 1 ? " - counted as one pool at the average chance" : ""}`);
    if (r.approx) lines.push("tries are an estimate: dungeon kills are taken off at the average per clear, thieving runs are pickpockets / stages");
  }
  if (!eligible(r)) lines.push("too few tries to be the headline");
  return h("tr", { class: "detail" }, h("td", { colspan: COLS.length },
    h("table", null,
      h("thead", null, h("tr", null, h("th", null, "from"), h("th", { class: "num" }, r.kind === "pet" ? "xp" : "tries"), h("th", { class: "num" }, "chance each"), h("th", { class: "num" }, "expected"))),
      h("tbody", null, r.sources.map((s) => h("tr", null,
        h("td", null, link(s.t, s.id, s.n)),
        h("td", { class: "num" }, fmt(s.tries)),
        h("td", { class: "num" }, chanceText({ kind: r.kind, p: s.p })),
        h("td", { class: "num" }, fmtAuto(s.tries * s.p)))))),
    lines.map((l) => h("p", null, l))));
}

function renderTable() {
  const head = $("table").tHead.rows[0];
  head.replaceChildren(...COLS.map((c) => h("th", { class: c.cls, "aria-sort": view.sort === c.id ? (view.desc ? "descending" : "ascending") : null },
    h("button", { type: "button", class: "sort", onclick: () => {
      if (view.sort === c.id) view.desc = !view.desc; else { view.sort = c.id; view.desc = c.desc; }
      renderTable();
    } }, c.label))));
  const col = COLS.find((c) => c.id === view.sort);
  const sorted = [...rows].sort((a, b) => (view.desc ? -1 : 1) * col.sort(a, b));
  const body = $("table").tBodies[0];
  body.replaceChildren();
  for (const r of sorted) {
    const key = keyOf(r);
    body.append(h("tr", { class: `row${eligible(r) ? "" : " few"}`, onclick: () => { expanded.has(key) ? expanded.delete(key) : expanded.add(key); renderTable(); } },
      h("td", null, link(r.kind === "pet" ? "Pet" : "Item", r.id, r.name, r.icon)),
      h("td", { class: "from" }, r.from.toLowerCase()),
      h("td", { class: "num" }, `${r.approx ? "~" : ""}${r.kind === "pet" ? compact(r.tries) : fmt(r.tries)}`),
      h("td", { class: "num" }, chanceText(r)),
      h("td", { class: "num" }, fmtAuto(r.expected)),
      h("td", { class: "num" }, fmt(r.got)),
      h("td", { class: `num worse${r.worse < 0.05 ? " odd" : ""}` }, r.worse < 1 ? odds(r.worse) : "–"),
      h("td", { class: `num better${r.better < 0.05 ? " odd" : ""}` }, r.better < 1 ? odds(r.better) : "–")));
    if (expanded.has(key)) body.append(detail(r));
  }
  $("count").textContent = `${fmt(rows.length)} things checked - click a row for the working. faded rows have too few tries to be the headline`;
}

// ---- save -----------------------------------------------------------------------------------------

function refresh() {
  const demo = $("demo").checked;
  rows = evaluate(data, input, { demo, petXpOffset: demo ? xpForLevel(DEMO_LEVEL_CAP) : 0 });
  top = extremes(rows);
  renderHeadline();
  renderTable();
  $("result").hidden = false;
}

async function loadFile(file) {
  const status = $("status");
  if (!file) return;
  status.classList.remove("error");
  status.textContent = "reading…";
  try {
    const { loadSave } = await import("../combat/save-import.js");
    input = inputFromSave(await loadSave(file));
    if (!Object.keys(input.tables).length && !Object.keys(input.pets).length) throw new Error("no statistics in this save");
    $("demo").checked = input.isDemo;
    $("with-name").checked = false;
    expanded.clear();
    $("shared").hidden = true;
    refresh();
    window.ev?.("luck:save"); // public/ev.js
    status.textContent = input.name ? `${input.name.toLowerCase()}'s save` : "";
  } catch (err) {
    console.error(err);
    status.classList.add("error");
    status.textContent = "couldn't read that save";
  }
}

async function main() {
  try {
    data = await (await fetch("luck-data.json")).json();
  } catch (err) {
    console.error(err);
    $("status").classList.add("error");
    $("status").textContent = "couldn't load the game data - try a refresh";
    return;
  }
  renderShared();
  const drop = $("drop"), file = $("file");
  file.addEventListener("change", () => { loadFile(file.files?.[0]); file.value = ""; });
  for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); });
  drop.addEventListener("drop", (e) => loadFile(e.dataTransfer?.files?.[0]));
  $("demo").addEventListener("change", refresh);
  $("with-name").addEventListener("change", renderHeadline);
}
main();
