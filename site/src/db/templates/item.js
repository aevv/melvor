// Item page: where the item comes from, what it's used for, what it does when equipped,
// eaten or opened, and its sell price. Rows come from item_links and page_data
// (tools/lib/derive.mjs); numbers are base values, before bonuses.
import { esc, fmt, words } from "../html.js";
import { dur, parse, pct, range, ref, stack, stacks, table } from "./common.js";

const SOURCE_TITLES = {
  action: "skills",
  shop: "shop",
  drop: "dropped by",
  dungeon: "dungeon rewards",
  thieving: "stolen from",
  open: "found inside",
  upgrade: "upgraded from",
  quest: "quest rewards",
  hunting: "hunting species",
  surveying: "hunting surveys",
};
const USE_TITLES = {
  action: "skills",
  shop: "shop purchases",
  upgrade: "upgrades",
  quest: "quests",
  spell: "spells",
  feed: "ranching feed",
  build: "building",
  automation: "farming automation",
  bait: "hunting bait",
  set: "equipment sets",
};

export async function itemTemplate({ site, id }) {
  const db = site.db;
  const [linkRes, dataRes] = await db.batch([
    db
      .prepare(
        `SELECT dir, kind, src_type, src_id, src_name, src_icon, src_flags, entity, level, qty_min, qty_max, chance, weight, detail
         FROM item_links WHERE version = ? AND item = ?
         ORDER BY dir, kind, level IS NULL, level, src_name COLLATE NOCASE`,
      )
      .bind(site.version, id),
    db.prepare("SELECT data FROM page_data WHERE version = ? AND type = 'Item' AND id = ?").bind(site.version, id),
  ]);
  const links = linkRes.results.map((r) => ({ ...r, detail: parse(r.detail) }));
  const data = parse(dataRes.results[0]?.data) ?? { caps: [] };
  const src = (r) => ref(site, { t: r.src_type, id: r.src_id, n: r.src_name, i: r.src_icon, f: r.src_flags });
  const skill = (r) => (r.entity ? ref(site, { t: "Entity", id: r.entity, n: words(r.entity), i: `/assets/skills/${r.entity}.webp` }) : "");
  const group = (dir) => {
    const m = new Map();
    for (const r of links) if (r.dir === dir) (m.get(r.kind) ?? m.set(r.kind, []).get(r.kind)).push(r);
    return m;
  };

  const sources = group("source");
  let html = "";
  if (sources.size) {
    html += `<h2>where it comes from</h2>`;
    for (const [kind, rows] of sources) {
      html += `<h3>${esc(SOURCE_TITLES[kind] ?? kind)}</h3>`;
      if (kind === "action") {
        html += table(
          ["skill", "action", "level", "amount", "chance", "XP", "time", "uses"],
          rows.map((r) => [
            skill(r),
            src(r) + (r.detail.k ? ` <span class="muted">${esc(r.detail.k)}</span>` : ""),
            r.level ?? "",
            range(r.qty_min, r.qty_max),
            r.chance !== null ? pct(r.chance) : "",
            r.detail.xp ?? "",
            actionTime(r.detail),
            stacks(site, r.detail.inputs),
          ]),
          { numeric: [2, 3, 4, 5] },
        );
      } else if (kind === "shop" || kind === "upgrade") {
        html += table(
          [kind === "shop" ? "purchase" : "upgrade", "amount", "cost"],
          rows.map((r) => [src(r), range(r.qty_min, r.qty_max), stacks(site, r.detail?.costs)]),
          { numeric: [1] },
        );
      } else if (kind === "open") {
        // Chance = weight / total weight of the container's table (derive.mjs).
        html += table(
          ["container", "amount", "chance"],
          rows.map((r) => [src(r), range(r.qty_min, r.qty_max), r.detail?.table === "always" ? "always" : r.chance !== null ? pct(r.chance) : ""]),
          { numeric: [1, 2] },
        );
      } else if (kind === "drop" || kind === "dungeon" || kind === "thieving") {
        const label = (r) => (kind === "thieving" ? `${r.detail?.table ?? ""} loot` : r.detail?.table === "always" ? "always" : "loot table");
        html += table(
          [kind === "thieving" ? "target" : kind === "dungeon" ? "dungeon" : "enemy", "amount", "from"],
          rows.map((r) => [src(r), range(r.qty_min, r.qty_max), `<span class="muted">${esc(label(r))}</span>`]),
          { numeric: [1] },
        );
      } else {
        html += table(["source", "amount"], rows.map((r) => [src(r), range(r.qty_min, r.qty_max)]), { numeric: [1] });
      }
    }
  }

  const uses = group("use");
  if (uses.size) {
    html += `<h2>what it's used for</h2>`;
    for (const [kind, rows] of uses) {
      html += `<h3>${esc(USE_TITLES[kind] ?? kind)}</h3>`;
      if (kind === "action") {
        html += table(
          ["skill", "action", "level", "amount", "XP", "time", "makes"],
          rows.map((r) => [skill(r), src(r), r.level ?? "", range(r.qty_min, r.qty_max), r.detail.xp ?? "", actionTime(r.detail), stacks(site, r.detail.outputs)]),
          { numeric: [2, 3, 4] },
        );
      } else if (kind === "shop") {
        html += table(["purchase", "amount", "gives"], rows.map((r) => [src(r), range(r.qty_min, r.qty_max), stacks(site, r.detail?.gives)]), { numeric: [1] });
      } else if (kind === "upgrade") {
        html += table(["amount", "makes"], rows.map((r) => [range(r.qty_min, r.qty_max), r.detail?.makes ? ref(site, r.detail.makes) : src(r)]), { numeric: [0] });
      } else {
        html += table(
          ["used by", "amount", ""],
          rows.map((r) => [src(r), range(r.qty_min, r.qty_max), r.detail?.as ? `<span class="muted">${esc(r.detail.as)}</span>` : ""]),
          { numeric: [1] },
        );
      }
    }
  }

  for (const cap of data.caps) {
    html += `<h2>${esc(cap.title)}</h2>`;
    const facts = (cap.facts ?? []).map((f) => `<dt>${esc(f.l)}</dt><dd>${f.ref ? ref(site, f.ref) : ""}${f.text ? ` ${esc(f.text)}` : ""}</dd>`);
    if (facts.length) html += `<dl class="fields facts">${facts.join("")}</dl>`;
    if (cap.stats?.length) {
      html += table(["stat", "value"], cap.stats.map((s) => [s.ref ? ref(site, s.ref) : esc(s.l), esc(s.v)]), { numeric: [1], cls: "narrow" });
    }
    if (cap.bonuses?.length) html += `<ul class="bonuses">${cap.bonuses.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>`;
    if (cap.contents?.length) {
      html += table(
        ["item", "amount", "chance"],
        cap.contents.map((e) => [ref(site, e), range(e.q, e.q2), e.k === "always" ? "always" : e.c !== undefined ? pct(e.c) : ""]),
        { numeric: [1, 2], cls: "narrow" },
      );
    }
  }

  if (data.sells) {
    html += `<h2>sells for</h2><p>${stack(site, { ...data.sells.cur, q: data.sells.q })}</p>`;
  }
  if (html) html += `<p class="muted small">Numbers are base values from the game data, before any bonuses.</p>`;

  // Summary sentence: the main way to get it.
  const facts = [];
  const main = links.find((r) => r.dir === "source" && r.kind === "action" && !r.detail.k && r.chance === null) ?? links.find((r) => r.dir === "source" && r.kind === "action" && !r.detail.k);
  if (main) {
    const lvl = main.level !== null ? ` at level ${main.level}` : "";
    const xp = main.detail.xp ? ` for ${fmt(main.detail.xp)} XP` : "";
    facts.push(`It comes from ${words(main.entity)}${lvl}${xp} (${main.src_name}).`);
  }
  const eq = data.caps.find((c) => c.title === "equipment");
  const slot = eq?.facts.find((f) => f.l === "slot")?.ref?.n;
  if (slot) facts.push(`It is equipped in the ${slot} slot.`);
  return html ? { html, facts } : null;
}

// "2s × 3 steps", "4s–8s", "1.5s".
function actionTime(d) {
  if (d.interval === null || d.interval === undefined) return "";
  if (d.intervalMax) return `${dur(d.interval)}–${dur(d.intervalMax)}`;
  if (d.steps && d.steps > 1) return `${dur(d.interval)} × ${d.steps}`;
  return dur(d.interval);
}

