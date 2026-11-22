// Build the game database import for one game version: every object, every resolved
// reference between objects, and their icons.
//
// Usage: node tools/build-db.mjs --version <buildid> [--label <text>]
//          [--data extracted/data/Data/Packages/MelvorBase.json] [--project extracted/project]
//          [--schema build/db/ref-schema.json]
// Writes build/db/import-<version>.sql (replaces that version's rows; other versions are
// untouched) and build/db/report-<version>.txt (every reference that isn't a link, and why).
// It also fills the derived tables behind the item and skill page templates (actions,
// item_links, page_data): see tools/lib/derive.mjs for the formulas.
// Images go to build/assets/ for tools/upload-assets.sh. Normally run via tools/db-pipeline.sh.
//
// Reference resolution uses build/db/ref-schema.json (tools/gen-ref-schema.mjs), which says
// which field of which data shape points at which object type. Ids are only unique per type
// (MelvorBase:StoneSword is an Item and an ArtisanRecipe), so the field decides the type.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { exportImage } from "./lib/assets.mjs";
import { derive } from "./lib/derive.mjs";
import { buildGpData } from "./lib/gp.mjs";
import { buildLuckData } from "./lib/luck.mjs";

const { values: args } = parseArgs({
  options: {
    version: { type: "string" },
    label: { type: "string", default: "" },
    data: { type: "string", default: "extracted/data/Data/Packages/MelvorBase.json" },
    project: { type: "string", default: "extracted/project" },
    schema: { type: "string", default: "build/db/ref-schema.json" },
    // The demo's data package, to tell which drops were added to things the demo already had.
    demo: { type: "string", default: "backups/extracted-26316041/data/Data/Packages/MelvorDemo.json" },
  },
});
if (!args.version || !/^[\w.-]+$/.test(args.version)) throw new Error("--version <buildid> is required");
const VERSION = args.version;

const pkg = JSON.parse(readFileSync(args.data, "utf8"));
const schema = JSON.parse(readFileSync(args.schema, "utf8"));
const NS = pkg.Namespace;
const short = (id) => id.replace(/^[^:]+:/, "");

// --- object index: type -> Map(shortId -> object). Entities are EntityConfig's keys.
const objects = new Map();
for (const [type, arr] of Object.entries(pkg.Objects)) {
  if (!arr.length) continue;
  objects.set(type, new Map(arr.map((o) => [o.Id, o])));
}
objects.set("Entity", new Map(Object.entries(pkg.EntityConfig).map(([id, cfg]) => [short(id), { Id: short(id), ...cfg }])));
const byId = new Map(); // shortId -> [types]
for (const [type, m] of objects) for (const id of m.keys()) (byId.get(id) ?? byId.set(id, []).get(id)).push(type);

// Types a ref to class T may land on: T itself, or object types deriving from T.
const targetCache = new Map();
function targetTypes(T) {
  if (!targetCache.has(T)) {
    const out = [];
    for (const [type, anc] of Object.entries(schema.ancestors)) if (type === T || anc.includes(T)) out.push(type);
    targetCache.set(T, out);
  }
  return targetCache.get(T);
}

// --- walking: emit refs and notes.
const refs = []; // rows
const notes = new Map(); // "kind\tdetail" -> {count, example}
function note(kind, detail, where) {
  const k = `${kind}\t${detail}`;
  const n = notes.get(k);
  if (n) n.count++;
  else notes.set(k, { count: 1, example: where });
}
// Statistic classes (ValueStatistic, ItemStatistic…) are defined in code, not data: they're tags.
const isCodeOnly = (T) => /Statistic$/.test(T);

function fieldsOf(formName) {
  const out = {};
  const chain = [];
  for (let f = formName; f && schema.forms[f]; f = schema.forms[f].base) chain.unshift(f);
  for (const f of chain) Object.assign(out, schema.forms[f].fields);
  return out;
}

// Role: a normalised name for what a reference means, from its path.
function roleOf(path) {
  const p = path.replace(/\[\d+\]/g, "");
  const rules = [
    [/(^|\.)Ingredients\.Items\./, "ingredient"],
    [/(^|\.)Ingredients\.Currencies\./, "cost"],
    [/(^|\.)(Products?|PrimaryProducts|SecondaryProducts)(\.|$)/, "product"],
    [/(^|\.)Drops(\.|$)|DropTable|ItemTables|RareDrops|FixedItems/, "drop"],
    [/(^|\.)(Display)?(Unlock)?Requirements(\.|$)|SecondaryRequirements/, "requirement"],
    [/(^|\.)(Costs?|Price)(\.|$)/, "cost"],
    [/(^|\.)SellsFor(\.|$)/, "sells-for"],
    [/(^|\.)(Provides|Rewards?)(\.|$)/, "reward"],
    [/(^|\.)Enemies(\.|$)/, "enemy"],
    [/(^|\.)(Category|Subcategory|Categories|Subcategories)$/, "category"],
    [/(^|\.)(Bonuses|Modifiers|PerMinorNodeBonuses)(\.|$)/, "modifier"],
  ];
  for (const [re, role] of rules) if (re.test(p)) return role;
  // Otherwise the last field name, e.g. 'Recipes', 'Attacks.Attack' -> 'attack'.
  const last = p.split(".").filter((s) => !/^(Id|Item|Key|Value|Data|Type|Entity)$/.test(s) && !s.includes(":")).pop() ?? p;
  return last.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase() || "ref";
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function emit(from, path, T, str, parent) {
  if (typeof str !== "string") return;
  const colon = str.indexOf(":");
  if (colon < 0) return note("not-namespaced", `${T}`, `${from.type}:${from.id} ${path} = ${str}`);
  const ns = str.slice(0, colon);
  const id = str.slice(colon + 1);
  // Placeholder:Placeholder means "whatever the context is" (e.g. the skill a bonus applies in).
  if (ns === "Placeholder") return;
  if (ns !== NS) return note("other-namespace", `${ns} (${T})`, `${from.type}:${from.id} ${path} = ${str}`);
  let to;
  if (T === null) {
    // No schema for this field: resolve only when the id is unambiguous.
    const c = byId.get(id) ?? [];
    if (c.length === 1) {
      to = c[0];
      note("unschema'd field, unique id", from.type + " " + path.replace(/\[\d+\]/g, "[]"), `${str} -> ${to}`);
    } else {
      return note(c.length ? "unschema'd field, ambiguous id" : "unschema'd field, unknown id", from.type + " " + path.replace(/\[\d+\]/g, "[]"), `${str} ${c.join("|")}`);
    }
  } else {
    const cands = targetTypes(T).filter((t) => objects.get(t)?.has(id));
    if (cands.length === 0) {
      if (isCodeOnly(T)) return; // statistics: code-defined, rendered as text
      return note("missing target", T, `${from.type}:${from.id} ${path} = ${str}`);
    }
    // The exact type wins (RecipeCategory over its subclass MiningRecipeCategory).
    to = cands.includes(T) ? T : cands[0];
    if (cands.length > 1 && !cands.includes(T)) note("ambiguous subtype (took first)", `${T}: ${cands.join("|")}`, `${from.type}:${from.id} ${path}`);
  }
  const p = parent && typeof parent === "object" && !Array.isArray(parent) ? parent : {};
  refs.push({
    from_type: from.type, from_id: from.id, path, role: roleOf(path), to_type: to, to_id: id,
    qty_min: num(p.Quantity) ?? num(p.MinQuantity) ?? num(p.Min),
    qty_max: num(p.Quantity) ?? num(p.MaxQuantity) ?? num(p.Max),
    chance: num(p.Chance),
    weight: num(p.Weight),
  });
}

// Walk value v (at path) described by desc. parent = the object holding v (for qty/chance).
function walk(from, v, desc, path, parent) {
  if (v === null || v === undefined) return;
  if (Array.isArray(v) && !("dict" in (desc ?? {})) && !("prio" in (desc ?? {}))) {
    v.forEach((x, i) => walk(from, x, desc, `${path}[${i}]`, parent));
    return;
  }
  if (!desc) return walkUnknown(from, v, path, parent);
  if ("list" in desc) return walk(from, v, desc.list, path, parent);
  if ("nullable" in desc) return walk(from, v, desc.nullable, path, parent);
  if ("ref" in desc) {
    if (typeof v === "string") return emit(from, path, desc.ref, v, parent);
    return walkUnknown(from, v, path, parent);
  }
  if ("prio" in desc) {
    for (const [i, e] of (Array.isArray(v) ? v : []).entries()) emit(from, `${path}[${i}].Id`, desc.prio, e?.Id, e);
    return;
  }
  if ("component" in desc) {
    if (v && typeof v === "object") {
      if (v.Entity) emit(from, `${path}.Entity`, "Entity", v.Entity, v);
    } else if (typeof v === "string") emit(from, path, "Entity", v, parent);
    return;
  }
  if ("dict" in desc) {
    for (const [i, e] of (Array.isArray(v) ? v : []).entries()) {
      walk(from, e?.Key, desc.dict[0] ?? { none: true }, `${path}[${i}].Key`, e);
      walk(from, e?.Value, desc.dict[1] ?? { none: true }, `${path}[${i}].Value`, e);
    }
    return;
  }
  if ("poly" in desc) {
    if (!v || typeof v !== "object") return;
    const tag = typeof v.Type === "string" ? short(v.Type) : null;
    const form = tag && schema.poly[desc.poly]?.[tag];
    if (!form) note("unknown polymorphic type", `${desc.poly}:${tag}`, `${from.type}:${from.id} ${path}`);
    return walkObject(from, v.Data, form ?? null, `${path}.Data`);
  }
  if ("typedict" in desc) {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      const form = schema.poly[desc.typedict]?.[short(k)];
      if (!form) note("unknown polymorphic type", `${desc.typedict}:${short(k)}`, `${from.type}:${from.id} ${path}`);
      walkObject(from, x, form ?? null, `${path}.${k}`);
    }
    return;
  }
  if ("modifiers" in desc) {
    if (desc.modifiers === "from") {
      // {Type: <context TypeId>, Data}
      const tag = typeof v?.Type === "string" ? short(v.Type) : null;
      const form = tag && schema.contexts[tag];
      if (!form) note("unknown modifier context", `FromContext ${tag}`, `${from.type}:${from.id} ${path}`);
      return walkObject(from, v?.Data, form ?? null, `${path}.Data`);
    }
    // LocalContext: the shape belongs to the sibling stat {StatsType, Name}.
    const statsType = typeof parent?.Stat?.StatsType === "string" ? short(parent.Stat.StatsType) : null;
    const form = statsType && schema.statContexts[statsType]?.[parent.Stat.Name];
    if (!form) note("unknown modifier context", `${statsType}.${parent?.Stat?.Name}`, `${from.type}:${from.id} ${path}`);
    return walkObject(from, v, form ?? null, path);
  }
  if ("form" in desc) return walkObject(from, v, desc.form, path);
  if ("none" in desc) return;
}

function walkObject(from, obj, formName, path) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) return obj.forEach((x, i) => walkObject(from, x, formName, `${path}[${i}]`));
  if (!formName) return walkUnknown(from, obj, path);
  const fields = fieldsOf(formName);
  for (const [k, x] of Object.entries(obj)) {
    const p = path ? `${path}.${k}` : k;
    if (k in fields) walk(from, x, fields[k], p, obj);
    else if (containsRef(x)) {
      // Fields the editor binds outside the form: recognise modifier shapes by their keys.
      const shape = modifierShape(x);
      note(shape ? "field not in schema, modifier shape" : "field not in schema", `${formName}.${k}`, `${from.type}:${from.id} ${p}`);
      walk(from, x, shape, p, obj);
    }
  }
}

// No schema: polymorphic objects still carry their own Type, so treat them by shape.
function walkUnknown(from, v, path, parent) {
  if (typeof v === "string") {
    // Bare Type/StatsType/Statistic values are type tags, not object references.
    if (/(^|\.)(Type|StatsType|Statistic|Name|Component)$/.test(path)) return;
    if (v.startsWith(`${NS}:`)) emit(from, path, null, v, parent);
    return;
  }
  if (Array.isArray(v)) return v.forEach((x, i) => walkUnknown(from, x, `${path}[${i}]`, parent));
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walkUnknown(from, x, path ? `${path}.${k}` : k, v);
}

function modifierShape(v) {
  const isValue = (e) => e && typeof e === "object" && typeof e.Stat?.StatsType === "string";
  if (Array.isArray(v) && v.length && v.every(isValue)) return { form: "ComponentModifierValueForm" };
  if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length && Object.keys(v).every((k) => ["Global", "Component", "CombatEffect"].includes(k)))
    return { form: "ModifierValuesForm" };
  return null;
}

function containsRef(v) {
  if (typeof v === "string") return /^\w+:[A-Za-z]/.test(v); // "MelvorBase:X", not "res://…"
  if (Array.isArray(v)) return v.some(containsRef);
  if (v && typeof v === "object") return Object.values(v).some(containsRef);
  return false;
}

// --- per-object metadata.
const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
function nameOf(type, o) {
  const d = o.DisplayName;
  if (typeof d === "string" && d.trim()) return d.trim();
  if (d && typeof d === "object" && d.Singular) return d.Singular;
  return words(o.Id);
}
const words_ = (s) => words(s).toLowerCase();
const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2").toLowerCase();

// Image dirs match tools/build-data.mjs for items, currencies and skills, so they're shared.
const imageDir = { Item: "items", Currency: "currencies", Entity: "skills" };
function iconOf(type, o) {
  const dir = imageDir[type] ?? `db/${kebab(type)}`;
  // Defence only exists as Defence_64.png.
  if (type === "Entity") {
    return exportImage(args.project, `res://Assets/Icons/${o.Id}.png`, dir, o.Id) ?? exportImage(args.project, `res://Assets/Icons/${o.Id}_64.png`, dir, o.Id);
  }
  for (const field of ["Icon", "Media", "Sprite"]) {
    const res = o[field];
    if (typeof res !== "string" || /missing_artwork|question\.png/.test(res)) continue;
    const url = exportImage(args.project, res, dir, o.Id, field === "Sprite" ? 128 : 64);
    if (url) return url;
  }
  return null;
}

function flagsOf(type, o) {
  const f = new Set();
  const s = JSON.stringify(o);
  if (s.includes(`"${NS}:DemoLocked"`)) f.add("demo-locked");
  if (/DemoPlaceholder/.test(o.Id)) f.add("placeholder");
  if (type === "Entity" && schema.roots.skills?.includes(o.Id)) f.add("skill");
  if (/missing_artwork|question\.png/.test(o.Icon ?? o.Media ?? "")) f.add("no-art");
  return [...f].join(",");
}

// Category: the object's own category ref, or the skill an EntityConfig lists it under.
const ownerEntity = new Map(); // "type\tid" -> entity id (first EntityConfig that lists it)

const rows = [];
for (const [type, m] of objects) {
  const form = type === "Entity" ? null : schema.roots.Objects[type] ?? null;
  for (const [id, o] of m) {
    const from = { type, id };
    if (type === "Entity") {
      const cfgForm = schema.roots.EntityConfig[`${NS}:${id}`] ?? null;
      const { Id, ...cfg } = o;
      if (!cfgForm) note("no schema for root", `EntityConfig ${id}`, "");
      walkObject(from, cfg, cfgForm, "");
    } else {
      if (!form) note("no schema for root", `Objects ${type}`, "");
      const { Id, ...rest } = o;
      walkObject(from, rest, form, "");
    }
    rows.push({ type, id, name: nameOf(type, o), icon: iconOf(type, o), flags: flagsOf(type, o), data: o });
  }
}
// Entities that list everything (all items, all pages) don't say what an object belongs to.
const catchAll = new Set(["CompletionLog", "Bank", "Layout", "CharacterStatistics"]);
for (const r of refs) {
  if (r.from_type === "Entity" && !catchAll.has(r.from_id)) {
    const k = `${r.to_type}\t${r.to_id}`;
    if (!ownerEntity.has(k) && r.to_type !== "Entity") ownerEntity.set(k, r.from_id);
  }
}
for (const row of rows) row.category = row.type === "Entity" ? null : ownerEntity.get(`${row.type}\t${row.id}`) ?? null;

// --- derived tables for the item and skill templates (formulas in tools/lib/derive.mjs).
const derived = derive({ pkg, rows, refs, note });

// --- SQL. Statements stay well under D1's 100 KB statement limit.
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const MAX_STMT = 90_000;
const sql = [];
function inserts(table, cols, values) {
  let batch = [];
  let size = 0;
  const flush = () => {
    if (batch.length) sql.push(`INSERT INTO ${table} (${cols.join(", ")}) VALUES\n${batch.join(",\n")};`);
    batch = [];
    size = 0;
  };
  for (const v of values) {
    const tuple = `(${v.map(q).join(", ")})`;
    if (size + tuple.length > MAX_STMT) flush();
    batch.push(tuple);
    size += tuple.length + 2;
  }
  flush();
}

const V = VERSION;
const typeCounts = new Map();
for (const r of rows) typeCounts.set(r.type, (typeCounts.get(r.type) ?? 0) + 1);

sql.push(`-- melvor game database import, version ${V}, generated ${new Date().toISOString()}`);
for (const t of ["page_data", "item_links", "actions", "search", "refs", "objects", "types"]) sql.push(`DELETE FROM ${t} WHERE version = ${q(V)};`);
sql.push(`DELETE FROM versions WHERE version = ${q(V)};`);
inserts("types", ["version", "type", "slug", "count"], [...typeCounts].sort().map(([t, n]) => [V, t, kebab(t), n]));
inserts(
  "objects",
  ["version", "type", "id", "name", "icon", "category", "flags", "data"],
  rows.map((r) => [V, r.type, r.id, r.name, r.icon, r.category, r.flags || null, JSON.stringify(r.data)]),
);
inserts(
  "refs",
  ["version", "from_type", "from_id", "path", "role", "to_type", "to_id", "qty_min", "qty_max", "chance", "weight"],
  refs.map((r) => [V, r.from_type, r.from_id, r.path, r.role, r.to_type, r.to_id, r.qty_min, r.qty_max, r.chance, r.weight]),
);
// Search: names, plus id words, type and description so "smithing" or "bar" also match.
const plain = (t) => String(t).replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
inserts(
  "search",
  ["name", "words", "version", "type", "id"],
  rows.map((r) => {
    const desc = typeof r.data.Description === "string" ? plain(r.data.Description) : "";
    const words = [words_(r.id), words_(r.type), r.category ? words_(r.category) : "", desc].filter(Boolean).join(" ");
    return [r.name, words, V, r.type, r.id];
  }),
);
const json = (v) => (v === null || v === undefined || (Array.isArray(v) && !v.length) ? null : JSON.stringify(v));
const actionCols = ["entity", "type", "id", "name", "icon", "flags", "cat_type", "cat_id", "cat_name", "cat_order", "sort", "level", "xp", "interval_ms", "interval_max_ms", "steps", "time_ms", "xp_per_hour"];
inserts(
  "actions",
  ["version", ...actionCols, "extra", "inputs", "outputs"],
  derived.actions.map((a) => [V, ...actionCols.map((c) => a[c]), json(a.extra), json(a.inputs), json(a.outputs)]),
);
const linkCols = ["item", "dir", "kind", "src_type", "src_id", "src_name", "src_icon", "src_flags", "entity", "level", "qty_min", "qty_max", "chance", "weight"];
inserts(
  "item_links",
  ["version", ...linkCols, "detail"],
  derived.itemLinks.map((l) => [V, ...linkCols.map((c) => l[c]), json(l.detail)]),
);
inserts("page_data", ["version", "type", "id", "data"], derived.pageData.map((p) => [V, p.type, p.id, JSON.stringify(p.data)]));
// The version row goes last: until it exists the Worker won't serve this version.
sql.push(
  `INSERT INTO versions (version, label, source, imported_at, objects, refs) VALUES (${[V, args.label, args.data.split("/").pop(), new Date().toISOString(), rows.length, refs.length].map(q).join(", ")});`,
);

mkdirSync("build/db", { recursive: true });
writeFileSync(`build/db/import-${V}.sql`, sql.join("\n") + "\n");

// --- gp/hour ranking data (site/public/gp/), from the same derived actions.
const gp = buildGpData({ pkg, rows, actions: derived.actions, version: V, note });
mkdirSync("site/public/gp", { recursive: true });
writeFileSync("site/public/gp/gp-data.json", JSON.stringify(gp));

// --- luck page data (site/public/luck/).
mkdirSync("site/public/luck", { recursive: true });
const demoPkg = existsSync(args.demo) && args.demo !== args.data ? JSON.parse(readFileSync(args.demo, "utf8")) : null;
if (!demoPkg) note("luck: no demo package, drops added since the demo are not marked", "Item", args.demo);
const luck = buildLuckData({ pkg, rows, version: V, note, demoPkg });
writeFileSync("site/public/luck/luck-data.json", JSON.stringify(luck));
// The Worker draws shared luck cards (site/src/luck-card.js) and its renderer can't read
// WebP, so the icons those cards can show are also written as PNG, under card/.
for (const icon of new Set([...luck.pets, ...luck.rolls].map((x) => x.i))) {
  const m = /^\/assets\/(.+)\.webp$/.exec(icon ?? "");
  if (!m || !existsSync(`build/assets/${m[1]}.webp`)) continue;
  const out = `build/assets/card/${m[1]}.png`;
  if (existsSync(out)) continue;
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("magick", [`build/assets/${m[1]}.webp`, out]);
}

// --- report.
const lines = [
  `version ${V}: ${rows.length} objects, ${typeCounts.size} types, ${refs.length} references`,
  `derived: ${derived.actions.length} skill actions, ${derived.itemLinks.length} item sources/uses, ${derived.pageData.length} page blocks`,
  "",
];
const byKind = new Map();
for (const [k, n] of notes) {
  const [kind, detail] = k.split("\t");
  (byKind.get(kind) ?? byKind.set(kind, []).get(kind)).push([detail, n]);
}
for (const [kind, list] of [...byKind].sort()) {
  lines.push(`## ${kind}: ${list.reduce((a, [, n]) => a + n.count, 0)}`);
  for (const [detail, n] of list.sort((a, b) => b[1].count - a[1].count)) lines.push(`  ${String(n.count).padStart(5)}  ${detail}   e.g. ${n.example}`);
  lines.push("");
}
writeFileSync(`build/db/report-${V}.txt`, lines.join("\n"));
console.log(lines[0]);
console.log(lines[1]);
for (const [kind, list] of [...byKind].sort()) console.log(`  ${kind}: ${list.reduce((a, [, n]) => a + n.count, 0)}`);
console.log(`-> build/db/import-${V}.sql, build/db/report-${V}.txt`);
