// Index, type list and object pages. An object page is the header and summary, then a
// hand-made template when the type has one (templates/), then the generic data tree.
import { bbcode, cap, clip, crumbs, esc, flagBadges, fmt, kindOf, notFound, objLink, page, plainText, typeLabel, title, typePlural, versionsBlock, words } from "./html.js";
import { referencedBy, renderObject } from "./generic.js";
import { notesSlot } from "./templates/common.js";
import { templates } from "./templates/index.js";

export async function indexPage(site) {
  // Most useful types first, then everything else alphabetically.
  const featured = ["Item", "Entity", "Enemy", "CombatArea", "Dungeon", "ShopPurchase", "ArtisanRecipe", "ThievingRecipe"];
  const byType = new Map(site.types.map((t) => [t.type, t]));
  const first = featured.filter((t) => byType.has(t)).map((t) => byType.get(t));
  const rest = site.types.filter((t) => !featured.includes(t.type));
  const li = (t) => `<li><a href="${site.typeHref(t.type)}">${esc(typeLabel(t.type))}</a> <span class="muted">${t.count}</span></li>`;
  const body = `
    <h1>melvor idle 2 game database</h1>
    <p class="lede">unofficial</p>
    <h2>start here</h2>
    <ul class="type-list">${first.map(li).join("")}</ul>
    <h2>all types</h2>
    <ul class="type-list cols">${rest.map(li).join("")}</ul>
    ${versionsBlock(site)}`;
  return page(site, {
    title: `melvor db`,
    description: `unofficial Melvor Idle 2 database: every item, skill, recipe, enemy, area and shop purchase, with what makes, uses, drops and unlocks each one`,
    path: "/",
    home: true,
  }, body);
}

export async function typePage(site, type) {
  const { results } = await site.db
    .prepare("SELECT id, name, icon, category, flags FROM objects WHERE version = ? AND type = ? ORDER BY name COLLATE NOCASE, id")
    .bind(site.version, type)
    .all();
  const rows = results
    .map(
      (o) => `<tr>
        <td>${objLink(site, type, o)}${flagBadges(o.flags)}</td>
        <td class="muted">${esc(o.id)}</td>
        <td>${o.category ? `<a href="${site.objHref("Entity", o.category)}">${esc(words(o.category))}</a>` : ""}</td>
      </tr>`,
    )
    .join("");
  const body = `
    ${crumbs(site, [])}
    <h1>${esc(typeLabel(type))}</h1>
    <p class="muted">${results.length} objects of type <code>${esc(type)}</code></p>
    <div class="scroll"><table class="objects sortable">
      <thead><tr><th>name</th><th>id</th><th>listed under</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  const plural = typePlural(type);
  return page(site, {
    title: title(plural),
    description: `All ${results.length} ${plural} in Melvor Idle 2: ${results.slice(0, 6).map((o) => o.name).join(", ")}${results.length > 6 ? " and more" : ""}.`,
    path: site.typeHref(type),
    crumbs: [{ name: cap(plural), href: site.typeHref(type) }],
  }, body);
}

export async function objectPage(site, type, id) {
  const db = site.db;
  const v = site.version;
  const [objRes, outRes, inRes, underRes, pageRes] = await db.batch([
    db.prepare("SELECT id, name, icon, category, flags, data FROM objects WHERE version = ? AND type = ? AND id = ?").bind(v, type, id),
    db
      .prepare(
        `SELECT r.path, r.to_type, r.to_id, o.name, o.icon, o.flags FROM refs r
         LEFT JOIN objects o ON o.version = r.version AND o.type = r.to_type AND o.id = r.to_id
         WHERE r.version = ? AND r.from_type = ? AND r.from_id = ?`,
      )
      .bind(v, type, id),
    db
      .prepare(
        `SELECT r.role, r.from_type, r.from_id, COUNT(*) AS n, MIN(r.qty_min) AS qty_min, MAX(r.qty_max) AS qty_max,
                MAX(r.chance) AS chance, o.name, o.icon, o.flags
         FROM refs r JOIN objects o ON o.version = r.version AND o.type = r.from_type AND o.id = r.from_id
         WHERE r.version = ? AND r.to_type = ? AND r.to_id = ?
         GROUP BY r.role, r.from_type, r.from_id
         ORDER BY r.role, r.from_type, o.name COLLATE NOCASE`,
      )
      .bind(v, type, id),
    // What a skill/system lists (its recipes, categories…), for the summary.
    db
      .prepare("SELECT type, COUNT(*) AS n FROM objects WHERE version = ? AND category = ? AND ? = 'Entity' GROUP BY type ORDER BY n DESC")
      .bind(v, id, type),
    // The game's text for each block of modifiers, by JSON path (tools/lib/derive.mjs).
    db.prepare("SELECT data FROM page_data WHERE version = ? AND type = ? AND id = ?").bind(v, type, id),
  ]);
  const obj = objRes.results[0];
  if (!obj) return notFound(null, site);
  const data = JSON.parse(obj.data);
  const links = new Map(outRes.results.map((r) => [r.path, r]));
  const mods = (pageRes.results[0] ? JSON.parse(pageRes.results[0].data).mods : null) ?? {};

  // A hand-made template for this type, if any; null falls back to the generic page.
  const template = (await templates[type]?.({ site, type, id, obj, data, links, referrers: inRes.results })) ?? null;

  // The summary is the meta description only: on the page, the crumbs, data and
  // "referenced by" sections already say the same thing.
  // Without a template, what the object does (its modifiers) is the fact worth leading with.
  const effects = [...new Set(Object.values(mods).flat())];
  const effectFacts = effects.length ? [`Effects: ${effects.slice(0, 3).join("; ")}${effects.length > 3 ? ` and ${effects.length - 3} more` : ""}.`] : [];
  const summary = summarize(type, obj, data, links, inRes.results, underRes.results, template ? template.facts : effectFacts);
  const description = typeof data.Description === "string" && data.Description.trim() ? plainText(data.Description) : "";
  const header = `
    ${crumbs(site, [{ name: cap(typePlural(type)), href: site.typeHref(type) }])}
    <h1 class="obj-title">${obj.icon ? `<img src="${esc(obj.icon)}" alt="" width="48" height="48">` : ""}<span>${esc(obj.name)}</span></h1>
    <p class="meta"><code>${esc(type)}</code> · <code>MelvorBase:${esc(obj.id)}</code>${
      obj.category ? ` · listed under <a href="${site.objHref("Entity", obj.category)}">${esc(words(obj.category))}</a>` : ""
    }${flagBadges(obj.flags)}</p>
    ${obj.flags?.includes("demo-locked") ? `<p class="note">Locked in the demo: this exists in the game data but can't be unlocked in the demo build.</p>` : ""}
    ${liveSlot(site, type, obj)}
    ${description ? `<p class="lede">${bbcode(data.Description)}</p>` : ""}`;

  const skip = new Set(["Id", "DisplayName", "Icon", "Description"]);
  const fields = Object.entries(data).filter(([k]) => !skip.has(k));
  const tree = fields.length ? renderObject({ site, links, mods }, Object.fromEntries(fields), "") : "";
  // With a template the raw views stay on the page, folded away below it.
  const generic = template
    ? `<h2>game data</h2>
       ${tree ? `<details class="raw"><summary>every field of this object</summary>${tree}</details>` : ""}
       <details class="raw"><summary>everything that refers to it <span class="muted">${inRes.results.length}</span></summary>${referencedBy(site, inRes.results, false)}</details>`
    : (tree ? `<h2>data</h2>${tree}` : "") + referencedBy(site, inRes.results);

  const body = header + (template ? notesSlot(type, id) + template.html : "") + generic;
  return page(site, {
    title: title(obj.name),
    description: clip([description, summary].filter(Boolean).join(" "), 160),
    path: site.objHref(type, id),
    image: obj.icon,
    crumbs: [
      { name: cap(typePlural(type)), href: site.typeHref(type) },
      { name: obj.name, href: site.objHref(type, id) },
    ],
  }, body);
}

// Empty slot that public/db-live.js fills with the live player count: a skill's total, or
// one action's count. Labels are '<entity>-<id>' as in src/presence.js; pages that aren't
// actions get a slot too and simply never have a count.
function liveSlot(site, type, obj) {
  if (site.pinned || type === "Item") return "";
  if (type === "Entity") return `<p class="live" data-live-skill="${esc(obj.id)}" hidden></p>`;
  const entity = ["Enemy", "CombatArea", "Dungeon"].includes(type) ? "Combat" : obj.category;
  return entity ? `<p class="live" data-live="${esc(`${entity}-${obj.id}`)}" hidden></p>` : "";
}

// One plain sentence or two about an object, from its references: the page's summary
// line and the basis of its meta description.
export function summarize(type, obj, data, links, referrers, listed = [], extra = []) {
  const kind = kindOf(type, obj);
  let s = `${obj.name} is ${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} in Melvor Idle 2`;
  if (obj.category) s += `, part of ${words(obj.category)}`;
  s += ".";
  const count = (role) => new Set(referrers.filter((r) => r.role === role).map((r) => `${r.from_type}:${r.from_id}`)).size;
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const facts = [];
  const made = count("product");
  const used = count("ingredient");
  const drops = referrers.filter((r) => r.role === "drop");
  const costs = count("cost");
  const rewards = count("reward");
  if (made) facts.push(`made by ${n(made, "recipe", "recipes")}`);
  if (used) facts.push(`an ingredient in ${n(used, "recipe", "recipes")}`);
  if (drops.length) {
    const enemies = new Set(drops.filter((r) => r.from_type === "Enemy").map((r) => r.from_id)).size;
    facts.push(enemies === drops.length ? `dropped by ${n(enemies, "enemy", "enemies")}` : `dropped by ${n(new Set(drops.map((r) => r.from_id)).size, "source", "sources")}`);
  }
  const areas = count("enemy");
  if (areas) facts.push(`found in ${n(areas, "area", "areas")}`);
  if (costs) facts.push(`a cost in ${n(costs, "purchase", "purchases")}`);
  if (rewards) facts.push(`a reward from ${n(rewards, "source", "sources")}`);
  const sells = data.SellsFor;
  const currency = links.get("SellsFor.Currency");
  if (sells && typeof sells.Quantity === "number" && sells.Quantity > 0 && currency) facts.push(`sells for ${fmt(sells.Quantity)} ${currency.name}`);
  if (listed.length) {
    // Recipes and locations first: they're what a skill is about.
    const rank = (t) => (/Recipe$/.test(t) ? 0 : /Location|Area|Animal/.test(t) ? 1 : 2);
    const top = [...listed].sort((a, b) => rank(a.type) - rank(b.type) || b.n - a.n).slice(0, 3);
    const parts = top.map((t) => `${fmt(t.n)} ${t.n === 1 ? typeLabel(t.type) : typePlural(t.type)}`);
    s += ` It has ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}.`;
  }
  if (type === "Entity") facts.length = 0; // their "rewards" are XP grants, not useful here
  if (facts.length) {
    const list = facts.length > 1 ? `${facts.slice(0, -1).join(", ")} and ${facts.at(-1)}` : facts[0];
    s += ` It is ${list}.`;
  } else if (referrers.length && !listed.length) {
    const others = new Set(referrers.map((r) => `${r.from_type}:${r.from_id}`)).size;
    s += ` ${n(others, "other object refers", "other objects refer")} to it.`;
  }
  // Sentences from the page template (e.g. "It comes from Mining at level 5 for 6 XP").
  for (const sentence of extra ?? []) s += ` ${sentence}`;
  if (obj.flags?.includes("demo-locked")) s += " It is locked in the demo.";
  return s;
}
