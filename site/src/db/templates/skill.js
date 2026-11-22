// Skill page: every action of the skill by category and level with its base XP, interval
// and XP/hour, then the skill's mastery guild. Rows come from the `actions` table and
// page_data; the formulas behind each number are in tools/lib/derive.mjs.
import { esc, fmt, objLink } from "../html.js";
import { dur, parse, pct, ref, stacks, table, xpPerHour } from "./common.js";

// Columns per action type: [title, cell(action), numeric?].
const level = ["level", (a) => a.level ?? `<span class="muted">–</span>`, true];
const xp = ["XP", (a) => (a.xp === null ? "" : fmt(a.xp)), true];
const interval = ["interval", (a) => (a.interval_max_ms ? `${dur(a.interval_ms)}–${dur(a.interval_max_ms)}` : dur(a.interval_ms)), true];
const xph = ["XP/hour", (a) => xpPerHour(a.xp_per_hour), true];
const inputs = (title) => [title, (a, site) => stacks(site, a.inputs)];
const outputs = (title) => [title, (a, site) => stacks(site, a.outputs)];
const chance = (title, key) => [title, (a) => (typeof a.extra?.[key] === "number" ? pct(a.extra[key]) : ""), true];

const COLUMNS = {
  ArtisanRecipe: {
    name: "recipe",
    cols: [level, xp, ["interval", (a) => (a.steps > 1 ? `${dur(a.interval_ms)} × ${a.steps}` : dur(a.interval_ms)), true], xph, inputs("ingredients"), outputs("makes")],
    note: "A recipe takes its interval once per step; ingredients are used and XP is given when the last step finishes.",
  },
  CookingRecipe: {
    name: "recipe",
    cols: [level, xp, interval, chance("success", "success"), xph, inputs("ingredients"), outputs("makes")],
    note: "Success is the chance to cook without burning at the recipe's required level: (69 + Cooking level) ÷ (69 + difficulty). It rises with your level. Failed attempts use the ingredients and give no XP; XP/hour includes that.",
  },
  FiremakingRecipe: { name: "log", cols: [level, xp, interval, xph, inputs("burns"), outputs("gives")] },
  MiningRecipe: {
    name: "rock",
    cols: [
      level, xp, interval, chance("break", "breakChance"),
      ["swings/ore", (a) => (a.extra?.hits ? `${Number(a.extra.hits.toFixed(2))} <span class="muted">(max ${a.extra.maxHits})</span>` : ""), true],
      xph, outputs("gives"),
    ],
    note: "Each swing has the break chance shown of yielding ore and XP. Every miss adds the same amount to the rock's progress, and the rock always breaks once that reaches 100%, so there is a maximum number of swings per ore. XP/hour uses the average.",
  },
  WoodcuttingRecipe: {
    name: "tree",
    cols: [level, xp, interval, ["chops per log", (a) => a.steps ?? "", true], xph, outputs("gives")],
    note: "A log and its XP come when the tree's health reaches zero; each chop does 1 damage.",
  },
  FishingRecipe: {
    name: "fishing spot",
    cols: [level, xp, interval, xph, outputs("catches")],
    note: "Each catch takes a random time within the interval and always gives the XP. XP/hour uses the midpoint.",
  },
  ThievingRecipe: {
    name: "target",
    cols: [
      level, xp, interval, ["stages", (a) => a.steps ?? "", true], chance("success", "success"), xph,
      ["damage", (a) => a.extra?.damage ?? "", true],
      ["loot", (a, site) => stacks(site, a.outputs) + lootNote(a)],
    ],
    note: "Success is the chance per attempt at the target's required level: (100 + Thieving level) ÷ (100 + perception), at most 100%. XP is given after the last stage. A failed attempt deals the damage and stuns you for 2s; XP/hour includes that.",
  },
  AstrologyConstellation: { name: "constellation", cols: [level, xp, interval, xph] },
  FarmingRecipe: {
    name: "crop",
    cols: [level, xp, ["grows in", (a) => dur(a.interval_ms), true], inputs("plant"), outputs("harvest")],
    note: "XP is given on harvest. Plots grow at the same time, so there is no single XP/hour.",
  },
  GrainMillRecipe: { name: "recipe", cols: [level, xp, inputs("mills"), outputs("makes")] },
  HerbloreRecipe: { name: "recipe", cols: [level, xp, ["brew time", (a) => dur(a.interval_ms), true], inputs("ingredients"), outputs("makes")] },
  RanchingAnimal: {
    name: "animal",
    cols: [level, xp, ["produces every", (a) => dur(a.interval_ms), true], inputs("costs"), outputs("products")],
    note: "XP is given when an animal is added to an enclosure.",
  },
  AgilityCourse: {
    name: "course",
    cols: [
      level, xp,
      ["run", (a) => (a.interval_ms ? `${dur(a.interval_ms)} <span class="muted">(${a.steps} obstacles)</span>` : ""), true],
      ["difficulty", (a) => a.extra?.difficulty || "", true],
      ["traps", (a) => a.extra?.traps || "", true],
      ["damage", (a) => a.extra?.damage || "", true],
      xph,
      ["technique XP", (a) => a.extra?.techXp ?? "", true],
      inputs("entry"),
      ["rewards", (a, site) => stacks(site, a.outputs) + pathsNote(a)],
    ],
    note: "A run is every obstacle of the path in order; XP and rewards come after the last one. An obstacle's success chance is 0.95 ^ (d ÷ 2), where d is its difficulty minus your level in its technique, plus 1: 100% once the technique's level is above the difficulty shown (the path's hardest obstacle). Traps succeed 80% of the time at any level. A fail deals up to the damage shown and sends you back to the start. XP/hour assumes only the traps can fail. A timed reward needs the whole run finished within the time shown. Courses with two paths show the first; the other is listed under rewards.",
  },
  HuntingAnimal: {
    name: "animal",
    cols: [level, xp, ["trap interval", interval[1], true], chance("track", "trackChance"), chance("trap", "trapChance"), outputs("gives")],
  },
};
// The paths of an agility course after the first one.
function pathsNote(a) {
  const rest = (a.extra?.paths ?? []).slice(1);
  if (!rest.length) return "";
  return rest
    .map((p) => `<div class="muted">${esc(p.n)}: ${fmt(p.xp)} XP, ${dur(p.clean)}, ${p.obstacles} obstacles, difficulty ${p.difficulty}${p.traps ? `, ${p.traps} traps` : ""}</div>`)
    .join("");
}
const FALLBACK = { name: "action", cols: [level, xp, interval, xph, inputs("uses"), outputs("gives")] };

function lootNote(a) {
  const e = a.extra ?? {};
  const parts = [];
  if (e.common) parts.push(`${pct(e.commonChance)} common loot`);
  if (e.rare) parts.push(`${pct(e.rareChance)} rare loot`);
  return parts.length ? `<span class="stack muted">${esc(parts.join(", "))}</span>` : "";
}

export async function skillTemplate({ site, id }) {
  const db = site.db;
  const [actRes, dataRes] = await db.batch([
    db
      .prepare(
        `SELECT type, id, name, icon, flags, cat_type, cat_id, cat_name, cat_order, level, xp, interval_ms, interval_max_ms,
                steps, time_ms, xp_per_hour, extra, inputs, outputs
         FROM actions WHERE version = ? AND entity = ?
         ORDER BY cat_order, cat_name, level IS NULL, level, sort`,
      )
      .bind(site.version, id),
    db.prepare("SELECT data FROM page_data WHERE version = ? AND type = 'Entity' AND id = ?").bind(site.version, id),
  ]);
  const actions = actRes.results.map((a) => ({ ...a, extra: parse(a.extra), inputs: parse(a.inputs) ?? [], outputs: parse(a.outputs) ?? [] }));
  const mastery = parse(dataRes.results[0]?.data)?.mastery;
  if (!actions.length && !mastery) return null;

  let html = "";
  if (actions.length) {
    const groups = new Map();
    for (const a of actions) {
      const k = `${a.type}\t${a.cat_type}\t${a.cat_id}`;
      (groups.get(k) ?? groups.set(k, []).get(k)).push(a);
    }
    html += `<h2>actions</h2><p class="muted small">Base values from the game data, before any bonuses from equipment, upgrades or mastery.</p>`;
    if (groups.size > 3) {
      html += `<p class="jump">${[...groups.values()]
        .map((list) => `<a href="#${esc(anchor(list[0]))}">${esc(list[0].cat_name ?? "other")}</a> <span class="muted">${list.length}</span>`)
        .join(" · ")}</p>`;
    }
    const notes = new Set();
    for (const list of groups.values()) {
      const first = list[0];
      const spec = COLUMNS[first.type] ?? FALLBACK;
      if (spec.note) notes.add(spec.note);
      const title = first.cat_id ? objLink(site, first.cat_type, { id: first.cat_id, name: first.cat_name }) : "other";
      html += `<h3 id="${esc(anchor(first))}">${title} <span class="muted">${list.length}</span></h3>`;
      html += table(
        [spec.name, ...spec.cols.map(([t]) => t)],
        list.map((a) => [ref(site, { t: a.type, id: a.id, n: a.name, i: a.icon, f: a.flags }), ...spec.cols.map(([, cell]) => cell(a, site))]),
        { numeric: spec.cols.flatMap(([, , num], i) => (num ? [i + 1] : [])) },
      );
    }
    if (notes.size) html += [...notes].map((n) => `<p class="muted small">${esc(n)}</p>`).join("");
  }

  if (mastery) html += masteryHtml(site, mastery);

  const facts = [];
  const levels = actions.map((a) => a.level).filter((l) => l !== null);
  if (levels.length) {
    const best = actions.filter((a) => a.xp_per_hour).sort((a, b) => b.xp_per_hour - a.xp_per_hour)[0];
    facts.push(
      `Its ${levels.length} unlockable actions run from level ${Math.min(...levels)} to ${Math.max(...levels)}` +
        (best ? `; the best base XP rate is ${best.name} at ${fmt(Math.round(best.xp_per_hour))} XP/hour.` : "."),
    );
  }
  return { html, facts };
}

const anchor = (a) => `${a.cat_id ?? "other"}`.replace(/[^\w-]/g, "");

function masteryHtml(site, m) {
  let html = `<h2>mastery guild</h2>`;
  if (m.ranks.length) {
    html += `<h3>ranks</h3>` + table(["rank", "mastery points needed"], m.ranks.map((r) => [ref(site, r), pct(r.pct)]), { numeric: [1], cls: "narrow" });
  }
  if (m.bonuses.length) {
    html += `<h3>rank bonuses</h3>` + table(
      ["bonus", "rank", "effect"],
      m.bonuses.map((b) => [
        ref(site, b),
        b.rank ? ref(site, b.rank) : "",
        [...b.effects.map((e) => `<span class="stack">${esc(e)}</span>`), stacks(site, b.items), b.text && !b.effects.length ? esc(b.text) : ""].join(""),
      ]),
    );
  }
  const total = m.cats.reduce((n, c) => n + c.tasks.length, 0);
  if (total) {
    html += `<h3>tasks <span class="muted">${total}</span></h3>`;
    for (const c of m.cats) {
      html += `<details class="tasks"><summary>${esc(c.n)} <span class="muted">${c.tasks.length} tasks, ${fmt(c.points)} ${c.points === 1 ? "point" : "points"} each</span></summary><ul class="refs">`;
      for (const t of c.tasks) {
        const goals = t.goals
          .map((g) => {
            const targets = g.targets.map((x) => ` ${ref(site, x)}`).join("");
            const conds = (g.conds ?? []).map((c) => `${esc(c.text)}${c.ref ? ` ${ref(site, c.ref)}` : ""}`).join(", ");
            const main = g.what === "reach level" ? `reach${targets} level ${fmt(g.amount)}` : `${esc(g.what)}${targets}${g.amount !== null ? ` <span class="qty">× ${fmt(g.amount)}</span>` : ""}`;
            return main + (conds ? ` <span class="muted">(</span>${conds}<span class="muted">)</span>` : "");
          })
          .join("; ");
        html += `<li><a class="muted" href="${site.objHref("MasteryGuildTask", t.id)}">#</a> ${goals}</li>`;
      }
      html += `</ul></details>`;
    }
  }
  return html;
}
