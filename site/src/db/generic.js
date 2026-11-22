// The generic object view: every field of the source JSON, with resolved references as
// links and the common shapes written out in words, and the list of objects that refer to
// this one.
import { bbcode, esc, flagBadges, fmt, objLink, typeLabel, words } from "./html.js";
import { pct, range, table } from "./templates/common.js";

const MAX_REFERRERS = 300; // per role group on an object page

export function referencedBy(site, rows, heading = true) {
  const h2 = heading ? `<h2>referenced by</h2>` : "";
  if (!rows.length) return `${h2}<p class="muted">Nothing in the game data refers to this.</p>`;
  const groups = new Map();
  for (const r of rows) (groups.get(r.role) ?? groups.set(r.role, []).get(r.role)).push(r);
  let html = h2;
  for (const [role, list] of groups) {
    const shown = list.slice(0, MAX_REFERRERS);
    html += `<h3>${esc(role.replace(/-/g, " "))} <span class="muted">${list.length}</span></h3><ul class="refs">`;
    for (const r of shown) {
      const extra = [];
      if (r.qty_min !== null && r.qty_min !== undefined) {
        extra.push(r.qty_min === r.qty_max || r.qty_max === null ? `×${fmt(r.qty_min)}` : `×${fmt(r.qty_min)}–${fmt(r.qty_max)}`);
      }
      if (r.chance !== null && r.chance !== undefined && r.chance !== 1) extra.push(`chance ${fmt(r.chance)}`);
      if (r.n > 1) extra.push(`${r.n} places`);
      html += `<li>${objLink(site, r.from_type, { id: r.from_id, name: r.name, icon: r.icon })} <span class="type">${esc(typeLabel(r.from_type))}</span>${
        extra.length ? ` <span class="muted">${esc(extra.join(", "))}</span>` : ""
      }${flagBadges(r.flags)}</li>`;
    }
    html += `</ul>`;
    if (list.length > shown.length) html += `<p class="muted">…and ${list.length - shown.length} more.</p>`;
  }
  return html;
}

// --- generic data renderer.
// ctx: {site, links, mods}. `links` maps JSON paths to resolved references; `mods` maps
// the path of a block of modifiers to the game's text for it (tools/lib/derive.mjs).
//
// One-line values sit in a key/value grid. Anything bigger gets its own titled block below
// the grid, indented once, so nesting goes down the page and never squeezes the value
// column. Shapes that recur all over the game data are written the way a person would:
//   {Entity, Component}                    -> the skill
//   {Item|Currency, Quantity, Chance, …}   -> "3 × Copper Ore 50%"
//   {Type, Data} (requirements, goals, …)  -> "Smithing level 15", or the type and its fields
//   modifier blocks                        -> the game's own description of each
//   lists of like objects                  -> a table, with a share column for weights

const NS = /^[A-Za-z]\w*:/;
const label = (k) => esc(words(k.replace(NS, "")));
const none = `<span class="muted">none</span>`;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isPoly = (v) => isObj(v) && Object.keys(v).length === 2 && typeof v.Type === "string" && "Data" in v;
const isEntityComponent = (v) => isObj(v) && Object.keys(v).length === 2 && typeof v.Entity === "string" && typeof v.Component === "string";
const STACK_KEYS = new Set(["Item", "Currency", "Quantity", "MinQuantity", "MaxQuantity", "Chance", "Weight"]);
const isStack = (v) =>
  isObj(v) &&
  (typeof v.Item === "string") !== (typeof v.Currency === "string") &&
  (typeof v.Quantity === "number" || typeof v.MinQuantity === "number") &&
  Object.keys(v).every((k) => STACK_KEYS.has(k));

// Nothing worth a row: null, "", and lists/objects holding only such values.
function isEmpty(v) {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.every(isEmpty);
  if (typeof v === "object") return Object.values(v).every(isEmpty);
  return false;
}
const shown = (obj) => Object.entries(obj).filter(([k, x]) => !isEmpty(x) && !(k === "IsOr" && x === false));

function scalar(ctx, v, path) {
  if (v === null || v === undefined) return none;
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") return esc(fmt(v));
  const ref = ctx.links.get(path);
  if (ref) return objLink(ctx.site, ref.to_type, { id: ref.to_id, name: ref.name, icon: ref.icon }) + flagBadges(ref.flags);
  if (v.startsWith("res://")) return `<span class="muted">${esc(v.slice(6))}</span>`;
  if (/^[A-Za-z]\w*:[A-Za-z]\w*$/.test(v)) return `<code>${esc(v.replace(NS, ""))}</code>`;
  return v ? bbcode(v) : `<span class="muted">empty</span>`;
}

// "3 × Copper Ore 50%". `total` is the summed weight of the list the stack is in.
function stack(ctx, v, path, total) {
  const key = typeof v.Item === "string" ? "Item" : "Currency";
  const qty = "Quantity" in v ? fmt(v.Quantity) : range(v.MinQuantity, v.MaxQuantity);
  const notes = [];
  if (typeof v.Chance === "number" && v.Chance !== 1) notes.push(pct(v.Chance));
  if (typeof v.Weight === "number") notes.push(total ? `<span title="weight ${esc(fmt(v.Weight))} of ${esc(fmt(total))}">${pct(v.Weight / total)}</span>` : `weight ${esc(fmt(v.Weight))}`);
  return `<span class="stack il"><span class="qty">${esc(qty)}</span> ${scalar(ctx, v[key], join(path, key))}${notes.length ? ` <span class="muted">${notes.join(", ")}</span>` : ""}</span>`;
}

// A value with one obvious one-line form, or null.
function atom(ctx, v, path, total) {
  if (v === null || typeof v !== "object") return scalar(ctx, v, path);
  if (Array.isArray(v)) {
    if (!v.length) return none;
    return v.every((x) => x === null || typeof x !== "object") ? v.map((x, i) => scalar(ctx, x, `${path}[${i}]`)).join(", ") : null;
  }
  const keys = Object.keys(v);
  if (!keys.length) return none;
  if (keys.length === 2 && "Singular" in v && "Plural" in v) return `${esc(v.Singular)} <span class="muted">/ ${esc(v.Plural)}</span>`;
  if (isEntityComponent(v)) return `${scalar(ctx, v.Entity, join(path, "Entity"))} <span class="muted">${label(v.Component).toLowerCase()}</span>`;
  if (isStack(v)) return stack(ctx, v, path, total);
  return null;
}

// {Type, Data} on one line when its data is flat: "Smithing level 15", or the type name
// followed by its fields.
function polyInline(ctx, v, path) {
  const type = v.Type.replace(NS, "");
  const name = `<span class="poly">${esc(words(type).toLowerCase())}</span>`;
  const d = v.Data;
  if (isEmpty(d)) return name;
  if (!isObj(d)) return null;
  const dp = join(path, "Data");
  const or = d.IsOr === true ? ` <span class="badge">or</span>` : "";
  const entity = isEntityComponent(d.Component) ? scalar(ctx, d.Component.Entity, `${dp}.Component.Entity`) : "";
  const fields = shown(d).filter(([k]) => k !== "IsOr" && !(k === "Component" && entity));
  if (type === "Level" && entity && fields.length === 1 && typeof d.Level === "number") return `${entity} <span class="muted">level</span> ${esc(fmt(d.Level))}${or}`;
  const parts = entity ? [entity] : [];
  for (const [k, x] of fields) {
    const a = atom(ctx, x, join(dp, k));
    if (a === null) return null;
    parts.push(`<span class="muted">${label(k).toLowerCase()}</span> ${a}`);
  }
  return `${name}${parts.join(" · ")}${or}`;
}

// Any value that fits on one line, or null: atoms, flat {Type, Data}, and small flat objects.
function inline(ctx, v, path, total) {
  const a = atom(ctx, v, path, total);
  if (a !== null || Array.isArray(v)) return a;
  if (isPoly(v)) return polyInline(ctx, v, path);
  const entries = shown(v);
  if (!entries.length) return none;
  if (entries.length <= 4 && entries.every(([, x]) => typeof x !== "object")) {
    return entries.map(([k, x]) => `<span class="muted">${label(k).toLowerCase()}</span> ${scalar(ctx, x, join(path, k))}`).join(" · ");
  }
  return null;
}

const bonuses = (texts) => `<ul class="bonuses">${texts.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
const sumWeights = (list) => (list.length > 1 && list.every((x) => isObj(x) && typeof x.Weight === "number") ? list.reduce((a, x) => a + x.Weight, 0) : 0);

function renderArray(ctx, list, path) {
  const total = sumWeights(list);
  // Stacks, requirements and the like: one per line.
  if (list.every((x) => !isObj(x) || isStack(x) || isPoly(x) || isEntityComponent(x))) {
    const lines = list.map((x, i) => inline(ctx, x, `${path}[${i}]`, total));
    if (lines.every((l) => l !== null)) return `<ul class="plain">${lines.map((l) => `<li>${l}</li>`).join("")}</ul>`;
  }
  // Like objects with one-line fields: a table, one column per field.
  if (list.every((x) => isObj(x) && !isPoly(x))) {
    const keys = [...new Set(list.flatMap((x) => shown(x).map(([k]) => k)))];
    const cells = list.map((x, i) => keys.map((k) => (isEmpty(x[k]) ? "" : inline(ctx, x[k], `${path}[${i}].${k}`))));
    if (keys.length && keys.length <= 7 && cells.every((r) => r.every((c) => c !== null))) {
      const head = keys.map((k) => words(k.replace(NS, "")).toLowerCase());
      const numeric = keys.flatMap((k, i) => (list.every((x) => isEmpty(x[k]) || typeof x[k] === "number") ? [i] : []));
      if (total) {
        head.push("share");
        numeric.push(keys.length);
        list.forEach((x, i) => cells[i].push(pct(x.Weight / total)));
      }
      return table(head, cells, { numeric, cls: "narrow" });
    }
  }
  return `<ol class="items">${list.map((x, i) => `<li>${inline(ctx, x, `${path}[${i}]`) ?? block(ctx, x, `${path}[${i}]`)}</li>`).join("")}</ol>`;
}

// A value too big for one line.
function block(ctx, v, path) {
  const texts = ctx.mods[path];
  if (texts) return bonuses(texts);
  if (Array.isArray(v)) return renderArray(ctx, v, path);
  if (isPoly(v)) return `<span class="poly">${esc(words(v.Type.replace(NS, "")).toLowerCase())}</span>${renderObject(ctx, v.Data, join(path, "Data"))}`;
  return renderObject(ctx, v, path);
}

export function renderObject(ctx, obj, path) {
  const entries = shown(obj);
  if (!entries.length) return none;
  const rows = [];
  const blocks = [];
  for (const [k, x] of entries) {
    let title = label(k);
    let v = x;
    let p = join(path, k);
    const line = ctx.mods[p] ? null : inline(ctx, v, p);
    if (line !== null) {
      rows.push(`<dt>${title}</dt><dd>${line}</dd>`);
      continue;
    }
    // A wrapper around one field ("Bonuses" holding only "Component") shares its title.
    while (!ctx.mods[p] && isObj(v) && !isPoly(v)) {
      const inner = shown(v);
      if (inner.length !== 1) break;
      title += ` › ${label(inner[0][0])}`;
      p = join(p, inner[0][0]);
      v = inner[0][1];
    }
    const count = Array.isArray(v) && !ctx.mods[p] && v.length > 1 ? ` <span class="count">${v.length}</span>` : "";
    blocks.push(`<div class="sub"><div class="sub-title">${title}${count}</div><div class="sub-body">${inline(ctx, v, p) ?? block(ctx, v, p)}</div></div>`);
  }
  return (rows.length ? `<dl class="fields">${rows.join("")}</dl>` : "") + blocks.join("");
}

export const join = (path, key) => (path ? `${path}.${key}` : key);
