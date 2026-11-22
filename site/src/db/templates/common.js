// Helpers shared by the page templates. Derived rows (tools/lib/derive.mjs) carry compact
// links: {t: type, id, n: name, i: icon, f: flags} plus q/q2 (quantity range), c (chance)
// and k (kind, e.g. "per hit").
import { esc, flagBadges, fmt, objLink } from "../html.js";

export const parse = (s) => (s ? JSON.parse(s) : null);

export function ref(site, l) {
  return l ? objLink(site, l.t, { id: l.id, name: l.n, icon: l.i }) + flagBadges(l.f) : "";
}

// 0.0025 -> "0.25%", 0.8 -> "80%", 0.7651 -> "76.5%"
export function pct(c) {
  const v = c * 100;
  const digits = v >= 10 ? 1 : v >= 1 ? 2 : 3;
  return `${Number(v.toFixed(digits))}%`;
}

// 1500 -> "1.5s", 5400000 -> "1h 30m"
export function dur(ms) {
  if (ms === null || ms === undefined) return "";
  const s = ms / 1000;
  if (s < 60) return `${Number(s.toFixed(2))}s`;
  const parts = [];
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = Math.round(s % 60);
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (rest && !d && !h) parts.push(`${rest}s`);
  return parts.join(" ");
}

export function range(min, max) {
  if (min === null || min === undefined) return "";
  return max !== null && max !== undefined && max !== min ? `${fmt(min)}–${fmt(max)}` : fmt(min);
}

// "3 × Copper Ore", with chance and kind when present. Item quantities lead, as in game.
export function stack(site, e) {
  const q = e.q !== undefined ? `<span class="qty">${range(e.q, e.q2)}</span> ` : "";
  const notes = [e.c !== undefined ? pct(e.c) : "", e.k ?? ""].filter(Boolean).join(", ");
  return `<span class="stack">${q}${ref(site, e)}${notes ? ` <span class="muted">${esc(notes)}</span>` : ""}</span>`;
}

export function stacks(site, list) {
  return (list ?? []).map((e) => stack(site, e)).join("");
}

export const xpPerHour = (v) => (v === null || v === undefined ? "" : fmt(Math.round(v)));

// rows: arrays of cell HTML; head: column titles. `numeric`: indexes of right-aligned
// columns. Columns that are empty in every row are left out.
// A table of four or more columns doesn't fit a phone, so there it is drawn as stacked rows
// (class "cards" in db.css): the first cell as the row's title, the others after it with
// their column title (data-label) in front. `cards: false` keeps it a table.
// Every table is "sortable": public/sortable.js turns its column titles into sort buttons.
export function table(head, rows, { numeric = [], cls = "", cards = true } = {}) {
  const keep = head.map((_, i) => rows.some((r) => r[i] !== "" && r[i] !== null && r[i] !== undefined));
  if (cards && keep.filter(Boolean).length >= 4) cls = `${cls} cards`.trim();
  const c = (i) => (numeric.includes(i) ? ` class="num"` : "");
  const label = (tag, i) => (tag === "td" && head[i] ? ` data-label="${esc(head[i])}"` : "");
  const cells = (list, tag, f) => list.map((x, i) => (keep[i] ? `<${tag}${c(i)}${label(tag, i)}>${f(x)}</${tag}>` : "")).join("");
  return `<div class="scroll"><table class="data sortable ${cls}">
    <thead><tr>${cells(head, "th", esc)}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cells(r, "td", (x) => x ?? "")}</tr>`).join("")}</tbody>
  </table></div>`;
}

// Slot for hand-written notes and guides (the planned editable-content layer). Keyed by
// object, not game version. Empty for now.
export function notesSlot(type, id) {
  return `<section class="notes" data-key="${esc(`${type === "Entity" ? "entity" : type.toLowerCase()}/${id}`)}"></section>`;
}
