// Checks for the live player count poller (site/src/presence.js), with the game's backend
// replaced by a stub: nothing here touches the network.
// Usage: node tools/test-presence.mjs
// Runs against a copy of the local D1 database (site/.wrangler/state, filled by
// `tools/db-pipeline.sh local` with migrations applied), wrapped to look like a D1 binding.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { liveCounts, pollPresence } from "../site/src/presence.js";

const dir = "site/.wrangler/state/v3/d1/miniflare-D1DatabaseObject";
const tmp = mkdtempSync(join(tmpdir(), "presence-test-"));
let sqlite = null;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      copyFileSync(join(dir, f + ext), join(tmp, f + ext));
    } catch {}
  }
  const db = new DatabaseSync(join(tmp, f));
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);
  if (has("actions") && has("presence_now")) sqlite = db;
  else db.close();
}
if (!sqlite) {
  console.error("No local D1 database with the actions and presence tables. Run tools/db-pipeline.sh local and `wrangler d1 migrations apply melvor-db --local` first.");
  process.exit(1);
}
for (const t of ["presence_now", "presence_hourly", "presence_state"]) sqlite.exec(`DELETE FROM ${t}`);

// The parts of the D1 API the poller uses.
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => sqlite.prepare(sql).run(...args),
});
const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
const version = sqlite.prepare("SELECT version FROM versions ORDER BY imported_at DESC").get().version;
const env = { DB, DATA_VERSION: version, NAKAMA_HOST: "backend.test", NAKAMA_SERVER_KEY: "key", NAKAMA_CUSTOM_ID: "id", PRESENCE_BATCH: "40" };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const state = (key) => sqlite.prepare("SELECT value FROM presence_state WHERE key = ?").get(key)?.value;
const rows = (t) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

// Stub backend: logins hand out a token valid for a day; counts are the label's length,
// so they're stable and mostly non-zero.
const calls = { login: 0, count: 0, labels: [] };
let fail = null; // "login" | "count"
const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
let now = Date.UTC(2026, 10, 15, 12, 0, 0);
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  if (u.host !== "backend.test") throw new Error(`unexpected request to ${u.host}`);
  if (u.pathname === "/v2/account/authenticate/custom") {
    calls.login++;
    if (init.headers.authorization !== `Basic ${btoa("key:")}` || JSON.parse(init.body).id !== "id") return new Response("{}", { status: 401 });
    if (fail === "login") return new Response("{}", { status: 500 });
    return Response.json({ token: jwt(Math.floor(now / 1000) + 86400) });
  }
  if (u.pathname === "/v2/rpc/getPresenceStreamCount") {
    calls.count++;
    if (fail === "count") return new Response("{}", { status: 503 });
    const { label, subject, subcontext } = JSON.parse(JSON.parse(init.body));
    if (subject !== null || subcontext !== null || !/^MelvorBase:\w+-MelvorBase:\w+$/.test(label)) return new Response("{}", { status: 400 });
    calls.labels.push(label);
    return Response.json({ payload: JSON.stringify({ count: label.length % 7 }) });
  }
  return new Response("{}", { status: 404 });
};

check("does nothing without secrets", (await pollPresence({ ...env, NAKAMA_CUSTOM_ID: undefined }, now)).skipped === "not configured" && calls.login === 0);

const first = await pollPresence(env, now);
check("first run logs in once and polls one batch", calls.login === 1 && calls.count === 40 && first.polled === 40, JSON.stringify(first));
check("labels are the game's", calls.labels.every((l) => l.startsWith("MelvorBase:")) && new Set(calls.labels).size === 40, calls.labels[0]);
check("counts stored", rows("presence_now") === 40);
check("hourly history only for non-zero counts", rows("presence_hourly") === sqlite.prepare("SELECT COUNT(*) AS n FROM presence_now WHERE count > 0").get().n);
check("no farming or ranching", !calls.labels.some((l) => /MelvorBase:(Farming|Ranching)-/.test(l)));

now += 60_000;
const firstLabels = new Set(calls.labels);
await pollPresence(env, now);
check("second run reuses the session and takes unpolled actions", calls.login === 1 && calls.count === 80 && calls.labels.slice(40).every((l) => !firstLabels.has(l)));
const firstAt = () => sqlite.prepare("SELECT MIN(first_at) AS lo, MAX(first_at) AS hi, COUNT(first_at) AS n FROM presence_now").get();
check("each action records when it was first polled", firstAt().lo === (now - 60_000) / 1000 && firstAt().hi === now / 1000 && firstAt().n === 80);
const h = sqlite.prepare("SELECT MAX(samples) AS s FROM presence_hourly").get().s;
check("one sample per action so far", h === 1);

// First fill: every target polled once before anything is polled twice. (All runs share
// one timestamp here so nothing comes due again in the meantime.)
const total = first.of;
let guard = 0;
while (rows("presence_now") < total && guard++ < 1000) await pollPresence(env, now);
check("the first fill covers every action once", rows("presence_now") === total && new Set(calls.labels).size === total && calls.labels.length === total, `${total} actions, ${guard + 2} runs`);
check("nothing is polled again before it is due", (await pollPresence(env, now + 60_000)).polled === 0 && calls.labels.length === total);

// Refreshing: busy actions come due after 15 minutes, empty ones after 30; a quarter of a
// batch is kept for empty ones once they are due.
const countOf = (l) => sqlite.prepare("SELECT count FROM presence_now WHERE label = ?").get(l.replaceAll("MelvorBase:", "")).count;
now += 16 * 60_000;
let mark = calls.labels.length;
await pollPresence(env, now);
check("a later poll leaves the first poll's time alone", sqlite.prepare("SELECT COUNT(*) AS n FROM presence_now WHERE first_at >= ?").get(now / 1000).n === 0);
check("after 15 minutes only busy actions are refreshed", calls.labels.length - mark === 40 && calls.labels.slice(mark).every((l) => countOf(l) > 0));
now += 15 * 60_000;
mark = calls.labels.length;
await pollPresence(env, now);
const empties = calls.labels.slice(mark).filter((l) => countOf(l) === 0).length;
check("after 30 minutes empty actions get their share", calls.labels.length - mark === 40 && empties === 10, `${empties} of 40`);
const big = await pollPresence({ ...env, PRESENCE_BATCH: "5000" }, now);
check("a large batch takes everything that is due", big.polled === total - 40, `${big.polled}`);
now += 60 * 60_000;
check("actions locked in the demo are polled", !!sqlite.prepare("SELECT 1 FROM presence_now WHERE entity = 'Herblore'").get());
check("combat covers enemies and areas", ["Enemy", "CombatArea", "Dungeon"].every((t) => sqlite.prepare("SELECT 1 FROM presence_now WHERE entity = 'Combat' AND type = ?").get(t)));

const live = await liveCounts(DB, version, now);
check("live rows have names and skills", live.length > 0 && live.every((r) => r.name && r.count > 0) && live.filter((r) => r.entity !== "Combat").every((r) => r.entity_name), `${live.length} rows`);
check("stale counts are hidden", (await liveCounts(DB, version, now + 3 * 3600_000)).length === 0);

// A failure pauses the poller for two minutes, twice as long after each one in a row (up
// to an hour), and nothing is sent in between.
fail = "count";
now += 60_000;
const before = calls.count;
const bad = await pollPresence(env, now);
check("a failed count backs off", !!bad.error && Number(state("backoff_until")) === Math.floor(now / 1000) + 120 && !state("session"), bad.error);
check("the failing batch stops early", calls.count - before <= 10, `${calls.count - before} requests`);
now += 60_000;
const attempts = calls.count;
check("nothing is sent during the back-off", (await pollPresence(env, now)).skipped === "backing off" && calls.count === attempts);
now += 61_000;
await pollPresence(env, now);
check("a second failure in a row pauses twice as long", calls.count > attempts && Number(state("backoff_until")) === Math.floor(now / 1000) + 240);
for (let i = 0; i < 8; i++) {
  now = (Number(state("backoff_until")) + 1) * 1000;
  await pollPresence(env, now);
}
check("the pause stops growing at an hour", Number(state("backoff_until")) === Math.floor(now / 1000) + 3600, `after ${state("backoff_fails")} failures`);
fail = null;
now += 3601_000;
const logins = calls.login;
const after = await pollPresence(env, now);
check("polling resumes with a new login", after.polled === 40 && calls.login === logins + 1);
check("a clean batch forgets the failures", state("backoff_fails") === undefined);
fail = "count";
now += 60_000;
await pollPresence(env, now);
check("so the next failure is a short pause again", Number(state("backoff_until")) === Math.floor(now / 1000) + 120);
fail = null;
now += 121_000;
await pollPresence(env, now);
fail = "login";
sqlite.exec("DELETE FROM presence_state WHERE key = 'session'");
now += 60_000;
check("a failed login backs off", !!(await pollPresence(env, now)).error && Number(state("backoff_until")) > now / 1000);

sqlite.close();
rmSync(tmp, { recursive: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
