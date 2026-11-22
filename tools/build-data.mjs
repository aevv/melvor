// Generate derived data and icons for the site from the extracted game files.
// Usage: node tools/build-data.mjs [path/to/MelvorBase.json] [path/to/recovered/project]
// Icons are converted with ImageMagick (`magick`) to 64px WebP under build/assets/ (then run tools/upload-assets.sh).
import { readFileSync, writeFileSync } from "node:fs";
import { exportImage } from "./lib/assets.mjs";

const src = process.argv[2] ?? "extracted/data/Data/Packages/MelvorBase.json";
const project = process.argv[3] ?? "extracted/project";
const pkg = JSON.parse(readFileSync(src, "utf8"));
const ns = pkg.Namespace;
const full = (id) => (id.includes(":") ? id : `${ns}:${id}`);
const short = (id) => id.replace(/^[^:]+:/, "");

const icon = (resPath, dir, name) => exportImage(project, resPath, dir, name);

const items = pkg.Objects.Item.map((it) => ({
  id: full(it.Id),
  name: it.DisplayName?.Singular ?? it.Id,
  icon: icon(it.Icon, "items", it.Id),
})).sort((a, b) => a.name.localeCompare(b.name));

const currencies = pkg.Objects.Currency.map((c) => ({
  id: full(c.Id),
  name: c.DisplayName?.Singular ?? c.Id.replace(/([a-z])([A-Z])/g, "$1 $2"),
  icon: icon(c.Icon, "currencies", c.Id),
}));

// Entities (skills etc.) use Assets/Icons/<Name>.png; Defence only exists as Defence_64.png.
const entityIcon = (name) => icon(`res://Assets/Icons/${name}.png`, "skills", name) ?? icon(`res://Assets/Icons/${name}_64.png`, "skills", name);
const entities = Object.keys(pkg.EntityConfig).map((id) => ({
  id: full(id),
  icon: entityIcon(short(id)),
}));

const out = { source: src.split("/").pop(), generated: new Date().toISOString().slice(0, 10), items, currencies, entities };
writeFileSync("site/public/save-editor/game-data.json", JSON.stringify(out));
const n = (a) => `${a.filter((x) => x.icon).length}/${a.length}`;
console.log(`items ${n(items)}, currencies ${n(currencies)}, entities ${n(entities)} (with icons)`);
