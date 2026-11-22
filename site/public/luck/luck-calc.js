// The sums behind the luck page. Plain numbers in, probabilities out: no save, no DOM, so a
// form that asks for the numbers can call the same functions. Data: luck-data.json
// (tools/lib/luck.mjs). Checked by tools/test-luck.mjs.
//
// Every result is one "thing" with:
//   tries     how many rolls it had (xp for a pet)
//   p         the chance per roll (per xp for a pet)
//   expected  tries x p
//   got       how many times it came up (a pet: 0 or 1)
//   worse     the chance of doing this badly or worse: P(X <= got)
//   better    the chance of doing this well or better: P(X >= got)

// ---- binomial -----------------------------------------------------------------------------------

const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function logGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = LANCZOS[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
function logPmf(n, p, k) {
  if (p <= 0) return k === 0 ? 0 : -Infinity;
  if (p >= 1) return k === n ? 0 : -Infinity;
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1) + k * Math.log(p) + (n - k) * Math.log1p(-p);
}
// Sum of the pmf from k outwards (step -1 or +1). The terms only shrink once past the mode, so
// stop when they no longer change the sum.
function sumFrom(n, p, k, step) {
  const mode = Math.floor((n + 1) * p);
  let sum = 0;
  for (let i = k; i >= 0 && i <= n; i += step) {
    const term = Math.exp(logPmf(n, p, i));
    sum += term;
    if ((step < 0 ? i < mode : i > mode) && term < sum * 1e-16) break;
  }
  return Math.min(1, sum);
}

// X ~ Binomial(n, p): { le: P(X <= k), ge: P(X >= k) }. Each tail is summed on its own side of
// the mean, so a tiny tail keeps its precision.
export function binomial(n, p, k) {
  n = Math.max(0, Math.floor(n));
  k = Math.max(0, Math.round(k));
  if (k > n) return { le: 1, ge: 0 };
  const below = k <= n * p;
  const le = below ? sumFrom(n, p, k, -1) : 1 - (k + 1 > n ? 0 : sumFrom(n, p, k + 1, 1));
  const ge = below ? 1 - (k === 0 ? 0 : sumFrom(n, p, k - 1, -1)) : sumFrom(n, p, k, 1);
  return { le: Math.min(1, Math.max(0, le)), ge: Math.min(1, Math.max(0, ge)) };
}

// ---- the two kinds of roll ----------------------------------------------------------------------

// A pet: every xp gain rolls (gain / scale), so the chance of still not having it after `xp` is
// the product of the misses, exp(-xp / scale) when each gain is small next to the scale
// (it is: the scale is the xp for level 99 or more).
export function petLuck(xp, scale, owned) {
  const expected = Math.max(0, xp) / scale;
  const none = Math.exp(-expected);
  return { tries: Math.max(0, xp), p: 1 / scale, expected, got: owned ? 1 : 0, worse: owned ? 1 : none, better: owned ? 1 - none : 1 };
}

// An item from one or more sources, each { tries, p }. `events` is how many times it dropped
// (null when it can't be known: then only "never" can be judged, and the result has no `got`).
// Never getting it is exact: the product of every miss. A count is judged as one binomial over
// all the tries at their average chance - exact for a single source, and with several it has a
// little more spread than the truth, so it never overstates how odd a count is.
export function dropLuck(sources, events) {
  let tries = 0, expected = 0, logNone = 0;
  for (const s of sources) {
    const n = Math.max(0, Math.floor(s.tries));
    tries += n;
    expected += n * s.p;
    logNone += n * Math.log1p(-Math.min(s.p, 1 - 1e-12));
  }
  const p = tries ? expected / tries : 0;
  if (events === 0) return { tries, p, expected, got: 0, worse: Math.exp(logNone), better: 1 };
  if (events == null) return { tries, p, expected, got: null, worse: null, better: null };
  const t = binomial(tries, p, events);
  return { tries, p, expected, got: Math.round(events), worse: t.le, better: t.ge };
}

// A result from the numbers a share link carries (see luck.js): kind "pet" has tries = xp and
// p = 1 / scale.
export function fromNumbers(kind, tries, p, got) {
  if (kind === "pet") return petLuck(tries, 1 / p, got > 0);
  return dropLuck([{ tries, p }], got);
}

// ---- everything in a save -------------------------------------------------------------------------

// input: {
//   xp:     { Woodcutting: 343080.7, ... }           total xp per skill
//   pets:   { Woody: false, ... }                    the pets the save knows, and whether each is owned
//   tables: { CombatEnemyKilled: { Golbin: 12 }, ... } the dictionary statistics, ids without namespace
// }
// opts.petXpOffset: xp per skill that never rolled for a pet (the demo had none), taken off first.
// opts.demo: the save was played in the demo. A source that only started giving an item after it
// (`late` in the data) has tries from before, and the save doesn't say how many: with none of the
// item, the source is left out (fewer tries can only make the row look less unlucky); with some,
// the row is skipped. Without opts.demo such a row is marked `late` so the page can say so.
// Returns one row per thing that has been tried at least once:
//   { kind: "pet" | "drop", id, name, icon, group, from, sources: [{t, id, n, tries, p}], approx, ...result }
export function evaluate(data, input, opts = {}) {
  const out = [];
  const stat = (name, key) => input.tables?.[name]?.[key] ?? 0;

  for (const pet of data.pets) {
    if (!(pet.id in (input.pets ?? {}))) continue;
    const xp = Math.max(0, (input.xp?.[pet.skill] ?? 0) - (opts.petXpOffset ?? 0));
    if (!(xp > 0)) continue;
    out.push({
      kind: "pet", id: pet.id, name: pet.n, icon: pet.i, group: pet.skill, from: `${pet.sn} xp`,
      sources: [{ t: "Entity", id: pet.skill, n: `${pet.sn} xp`, tries: xp, p: 1 / pet.scale }],
      approx: false, ...petLuck(xp, pet.scale, !!input.pets[pet.id]),
    });
  }

  for (const roll of data.rolls) {
    const sources = [];
    let approx = false, certain = false, late = false;
    for (const s of roll.src) {
      let tries = stat(s.by[1], s.id);
      if (!(tries > 0)) continue;
      if (s.late) { late = true; if (opts.demo) continue; }
      for (const [dungeon, kills] of s.less ?? []) {
        const clears = stat("CombatDungeonCompleted", dungeon);
        if (clears > 0) { tries -= clears * kills; approx = true; }
      }
      if (s.per > 1) { tries /= s.per; approx = true; }
      tries = Math.floor(tries);
      if (tries <= 0) continue;
      if (s.p >= 1) { certain = true; break; }
      sources.push({ t: s.t, id: s.id, n: s.n, tries, p: s.p });
    }
    if (certain || !sources.length) continue;
    const got = stat(roll.got[1], roll.item);
    if (late && opts.demo) {
      if (got > 0) continue;
      approx = true;
    }
    const result = dropLuck(sources, got === 0 ? 0 : roll.q ? got / roll.q : null);
    if (result.got == null) continue;
    out.push({
      kind: "drop", id: roll.item, name: roll.n, icon: roll.i, group: roll.g,
      from: sources.length === 1 ? sources[0].n : `${sources.length} sources`,
      sources, approx, late: late && !opts.demo, qty: roll.q, ...result,
    });
  }
  return out;
}

// Which rows may be the headline. With a few hundred things checked something always looks odd,
// so a row needs a real number of tries first.
export const MIN_TRIES = { pet: 1000, drop: 20 };
export const eligible = (row) => row.tries >= MIN_TRIES[row.kind];

// The unluckiest and the luckiest eligible rows (either may be null).
export function extremes(rows) {
  let unlucky = null, lucky = null;
  for (const r of rows) {
    if (!eligible(r)) continue;
    if (r.worse < 1 && (!unlucky || r.worse < unlucky.worse)) unlucky = r;
    if (r.better < 1 && (!lucky || r.better < lucky.better)) lucky = r;
  }
  return { unlucky, lucky, checked: rows.length };
}
