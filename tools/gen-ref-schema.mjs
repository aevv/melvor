// Generate the reference schema for the game database: which JSON field of which
// game data shape points at which object type. It is derived from the game's own
// data editor (generated C# forms in the decompiled assembly), so rerunning it after
// a game update picks up new and changed types.
//
// Usage: node tools/gen-ref-schema.mjs [extracted/decompiled] [out.json] [path/to/MelvorBase.json]
// Output (default build/db/ref-schema.json):
//   forms:  { FormName: { base, fields: { JsonKey: Desc } } }
//   poly:   { BaseClass: { TypeId: FormName } }   polymorphic {Type, Data} objects
//   roots:  { Objects: { ObjectType: FormName }, EntityConfig: { Entity: FormName } }
//   ancestors: { ObjectType: [base classes] }   refs to a base class resolve to subtypes
//   statContexts, contexts: modifier context shapes (see below)
// Desc is one of:
//   {ref: "Item"}                     a MelvorBase:<Id> string naming an object of that type
//   {prio: "Item"}                    a priority list [{Priority, Id}] of that type
//   {form: "ItemQuantityForm"}        a nested object with that form's fields
//   {poly: "Condition"}               {Type: "<ns>:<TypeId>", Data: {...}}
//   {typedict: "ItemCapability"}      {"<ns>:<TypeId>": {...}}
//   {dict: [KeyDesc, ValueDesc]}      [{Key, Value}]
//   {component: true}                 {Entity: <entity id>, ...}: a component of an entity
//   {modifiers: "local"}              a modifier's LocalContext; shape from statContexts[StatsType][Name]
//   {modifiers: "from"}               {Type: <context TypeId>, Data}; shape from contexts[TypeId]
//   {none: true}                      holds no object references
//   {list: Desc} / {nullable: Desc}   wrappers; JSON arrays/nulls are walked transparently
// Fields with no reference inside are left out.
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";

const root = process.argv[2] ?? "extracted/decompiled";
const out = process.argv[3] ?? "build/db/ref-schema.json";
const editorDir = join(root, "GamesByMalcs.Melvor2.DataEditor");
if (!existsSync(editorDir)) throw new Error(`no data editor sources in ${editorDir} (decompile the game first)`);

// --- 1. polymorphic registrations: RegisterType<Base, Class, Model>, and each class's TypeId.
const typeIds = new Map(); // class name -> TypeId
const allCs = [];
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".cs")) allCs.push(p);
  }
})(root);
for (const file of allCs) {
  const src = readFileSync(file, "utf8");
  if (!src.includes("TypeId =>")) continue;
  // One class per file in ILSpy output; take the top-level class name.
  const cls = src.match(/^public (?:sealed |abstract |partial )*class (\w+)/m)?.[1];
  const id = src.match(/static string TypeId => "([^"]+)"/)?.[1];
  if (cls && id) typeIds.set(cls, id);
}
// Class hierarchy (bases and interfaces), to resolve refs to base classes such as RareEvent.
const bases = new Map();
const classFile = new Map(); // class name -> file (for `Class.FormFactory` lookups)
for (const file of allCs) {
  const src = readFileSync(file, "utf8");
  const m = src.match(/^public (?:sealed |abstract |partial |static )*(?:class|interface|record) (\w+)(?:<[^>]*>)?\s*(?::\s*([^\n{]+))?/m);
  if (!m) continue;
  classFile.set(m[1], file);
  if (m[2]) bases.set(m[1], m[2].split(",").map((b) => b.trim().replace(/<.*$/, "")).filter(Boolean));
}
function ancestorsOf(cls) {
  const seen = new Set();
  const stack = [...(bases.get(cls) ?? [])];
  while (stack.length) {
    const c = stack.pop();
    if (seen.has(c)) continue;
    seen.add(c);
    stack.push(...(bases.get(c) ?? []));
  }
  return [...seen];
}

const poly = {};
const typeDb = readFileSync(join(root, "GamesByMalcs.Melvor2.Data/TypeDatabase.cs"), "utf8");
for (const [, base, cls] of typeDb.matchAll(/RegisterType<(\w+), (\w+), \w+>\(/g)) {
  const id = typeIds.get(cls);
  if (!id) { console.warn(`warn: no TypeId for registered ${base} ${cls}`); continue; }
  (poly[base] ??= {})[id] = `${cls}Form`;
}

// --- 2. forms.
const forms = {};
const formFiles = readdirSync(editorDir).filter((f) => f.endsWith(".cs"));
const formNames = new Set(formFiles.map((f) => f.slice(0, -3)));
const polyForms = {}; // PolymorphicXForm -> Base
const typeDictForms = {};
for (const f of formFiles) {
  const src = readFileSync(join(editorDir, f), "utf8");
  const m = src.match(/^public (?:sealed |abstract |partial )*class (\w+)(?:<[^>]*>)?\s*:\s*(\w+)(?:<(\w+)[^>]*>)?/m);
  if (!m) continue;
  if (m[2] === "PolymorphicObjectForm") polyForms[m[1]] = m[3];
}

// Body of a method, by brace matching from its signature.
function methodBody(src, startIdx) {
  const open = src.indexOf("{", startIdx);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open + 1, i);
  }
  return "";
}

// Describe a widget given its class, SetObjectType target, and value factories.
function describe(widget, objectType, factories, ctx) {
  switch (widget) {
    case "NamespacedReferenceForm":
      return objectType ? { ref: objectType } : null;
    case "NamespacedPriorityListForm":
      return objectType ? { prio: objectType } : null;
    case "ListForm":
    case "NullableForm": {
      const inner = factories[0] && ctx.factory(factories[0]);
      return inner ? { [widget === "ListForm" ? "list" : "nullable"]: inner } : null;
    }
    case "DictionaryForm": {
      const k = factories[0] && ctx.factory(factories[0]);
      const v = factories[1] && ctx.factory(factories[1]);
      return k || v ? { dict: [k, v] } : null;
    }
    case "TypeDictionaryForm":
      return objectType ? { typedict: objectType } : { typedict: ctx.typeDictBase };
    case "AnyComponentReferenceForm":
    case "ComponentReferenceForm":
      return { component: true };
    case "PolymorphicComponentModifierContextForm":
      return { modifiers: "from" };
  }
  if (polyForms[widget]) return { poly: polyForms[widget] };
  if (formNames.has(widget)) return { form: widget };
  return null; // primitives (strings, numbers, colours, audio…)
}

for (const f of formFiles) {
  const name = f.slice(0, -3);
  const src = readFileSync(join(editorDir, f), "utf8");
  const cls = src.match(/^public (?:sealed |abstract |partial )*class (\w+)(?:<[^>]*>)?\s*(?::\s*(\w+)(?:<([^{]*)>)?)?/m);
  if (!cls || cls[1] !== name) continue;
  const base = cls[2] && formNames.has(cls[2]) ? cls[2] : null;

  // Property -> widget class, from `Prop = …Instantiate<W>(` or `Prop = new W(`.
  const widgets = {};
  // Declared property types first (hand-written forms create some widgets from scenes).
  for (const [, w, prop] of src.matchAll(/^\tprivate (\w+)\?? (\w+) \{ get;/gm)) widgets[prop] = w;
  for (const mm of src.matchAll(/^\t\t(\w+) = (?:[^;\n]*?\.Instantiate<(\w+)>|new (\w+)\()/gm)) {
    widgets[mm[1]] = mm[2] ?? mm[3];
  }
  const objTypes = {};
  for (const [, prop, t] of src.matchAll(/^\t\t(\w+)\.SetObjectType<(\w+)(?:<[^>]*>)?>\(\)/gm)) objTypes[prop] = t;
  for (const [, prop] of src.matchAll(/^\t\t(\w+)\.SelectionMode = NamespacedReferenceForm\.SelectionModeEnum\.GameEntity/gm)) objTypes[prop] = "IGameEntity";

  // Factories: static methods returning a widget, `XValueFactory(JsonFoo model, IDataEditor? editor)`.
  const factoryCache = {};
  const ctx = {
    typeDictBase: null,
    factory(fname) {
      if (fname in factoryCache) return factoryCache[fname];
      factoryCache[fname] = null; // recursion guard
      // `XValueFactory` is in this file; `SomeTemplate.FormFactory` is a static method elsewhere.
      let fsrc = src;
      let method = fname;
      if (fname.includes(".")) {
        const [cls, m] = fname.split(".");
        const file = classFile.get(cls);
        if (!file) return null;
        fsrc = readFileSync(file, "utf8");
        method = m;
      }
      const sig = fsrc.match(new RegExp(`(?:private|public|internal) (?:static )?(\\w+) ${method}\\(`));
      if (!sig) return null;
      const body = methodBody(fsrc, sig.index);
      const w = body.match(/Instantiate<(\w+)>/)?.[1] ?? body.match(/= new (\w+)\(/)?.[1] ?? sig[1];
      const t = /SelectionModeEnum\.GameEntity/.test(body) ? "IGameEntity" : body.match(/SetObjectType<(\w+)(?:<[^>]*>)?>\(\)/)?.[1];
      const facs = [...(body.match(/\.Bind\(model(?:, ([\w.]+))?(?:, ([\w.]+))?\)/) ?? [])].slice(1).filter(Boolean);
      return (factoryCache[fname] = describe(w, t, facs, ctx));
    },
  };

  // Bind(JsonXModel model): `Prop.Bind(model.Key[, F1[, F2]])`.
  const fields = {};
  const bindSig = src.match(/public (?:override |virtual |new )*void (?:Bind|OnBind)\(Json\w+ model\)/);
  if (bindSig) {
    const body = methodBody(src, bindSig.index);
    for (const [, prop, key, f1, f2] of body.matchAll(/(\w+)\.Bind\([mM]odel\.(\w+)(?:, ([\w.]+))?(?:, ([\w.]+))?\)/g)) {
      if (widgets[prop] === "TypeDictionaryForm") {
        ctx.typeDictBase = src.match(/TypeDictionaryForm\b[^;]*?<(\w+)>/)?.[1] ?? src.match(/SetTypeRegistry<(\w+)>|GetTypeRegistry<(\w+)>/)?.slice(1).find(Boolean) ?? null;
      }
      const d = describe(widgets[prop], objTypes[prop], [f1, f2].filter(Boolean), ctx);
      if (d) fields[key] = d;
    }
  }
  forms[name] = { base, fields };
}

// Hand-written forms whose fields are built at runtime, so the parser can't see them.
// LocalContext's shape depends on the sibling Stat.StatsType (see build-db.mjs).
Object.assign((forms.ComponentModifierValueForm ??= { base: null, fields: {} }).fields, {
  LocalContext: { modifiers: "local" },
  FromContext: { modifiers: "from" },
  Stat: { none: true }, // {StatsType, Name}: names a stat, not an object
});

// Modifier contexts. A modifier's LocalContext shape comes from its stat: stats classes
// (TypeId = Stat.StatsType) declare `new ModifiableStat("Name", …, typeof(XModifierContext)…)`.
// FromContext is {Type: <context TypeId>, Data}.
const statContexts = {}; // StatsType -> { StatName -> FormName }
const contexts = {}; // context TypeId -> FormName
for (const file of allCs) {
  const src = readFileSync(file, "utf8");
  const id = src.match(/static string TypeId => "([^"]+)"/)?.[1];
  if (!id) continue;
  const cls = src.match(/^public (?:sealed |abstract |partial )*class (\w+)/m)?.[1];
  if (src.includes("new ModifiableStat(")) {
    for (const [, stat, ctx] of src.matchAll(/new ModifiableStat\("(\w+)",[^;]*?typeof\((\w+)\)/g)) {
      if (forms[`${ctx}Form`]) (statContexts[id] ??= {})[stat] = `${ctx}Form`;
    }
  } else if (cls && /ModifierContext$/.test(cls) && forms[`${cls}Form`]) {
    contexts[id] = `${cls}Form`;
  }
}

// TypeDictionaryForm<Base> on Item.Capabilities: find its registry type if the generic lookup missed.
for (const form of Object.values(forms)) {
  for (const d of Object.values(form.fields)) if ("typedict" in d && !d.typedict) d.typedict = "ItemCapability";
}

// --- 3. roots: Objects.<Type> -> <Type>Form, EntityConfig.<ns>:<Entity> -> <Entity>EntityConfigForm.
const pkgPath = process.argv[4] ?? "extracted/data/Data/Packages/MelvorBase.json";
const roots = { Objects: {}, EntityConfig: {} };
const missing = [];
// ancestors: object type -> base classes/interfaces. "Entity" is EntityConfig's entities.
const ancestors = { Entity: ["GameEntity", ...ancestorsOf("GameEntity")] };
// Ref targets that name a class with entity ancestry (BankEntity, CombatEntity…) also mean Entity.
const entityClasses = [...bases.keys()].filter((c) => c === "IGameEntity" || ancestorsOf(c).includes("GameEntity"));
ancestors.Entity.push(...entityClasses);
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  for (const t of Object.keys(pkg.Objects)) {
    ancestors[t] = ancestorsOf(t);
    if (forms[`${t}Form`]) roots.Objects[t] = `${t}Form`;
    else missing.push(`Objects.${t}`);
  }
  // Skills: entities whose class has levels (ILeveledEntity<ExperienceComponent>).
  roots.skills = Object.keys(pkg.EntityConfig)
    .map((e) => e.replace(/^[^:]+:/, ""))
    .filter((e) => ancestorsOf(`${e}Entity`).includes("ILeveledEntity"));
  for (const e of Object.keys(pkg.EntityConfig)) {
    const short = e.replace(/^[^:]+:/, "");
    if (forms[`${short}EntityConfigForm`]) roots.EntityConfig[e] = `${short}EntityConfigForm`;
    else missing.push(`EntityConfig.${e}`);
  }
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ forms, poly, roots, ancestors, statContexts, contexts }, null, 1));
const nf = Object.values(forms).reduce((n, f) => n + Object.keys(f.fields).length, 0);
console.log(`${Object.keys(forms).length} forms, ${nf} reference fields, ${Object.values(poly).reduce((n, p) => n + Object.keys(p).length, 0)} polymorphic types -> ${out}`);
if (missing.length) console.log(`no form for: ${missing.join(", ")}`);
