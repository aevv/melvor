// Checks for the bank layout endpoints (site/src/db/banks-api.js), with the game's backend
// replaced by a stub: nothing here touches the network.
// Usage: node tools/test-banks.mjs
// Runs against a copy of the local D1 database (site/.wrangler/state, with migrations
// applied), wrapped to look like a D1 binding. The format itself is covered by
// tools/test-bank-config.mjs.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decode, encode } from "../site/public/bank-config.js";
import { banksApi } from "../site/src/db/banks-api.js";

const dir = "site/.wrangler/state/v3/d1/miniflare-D1DatabaseObject";
const tmp = mkdtempSync(join(tmpdir(), "banks-test-"));
let sqlite = null;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      copyFileSync(join(dir, f + ext), join(tmp, f + ext));
    } catch {}
  }
  const db = new DatabaseSync(join(tmp, f));
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);
  if (has("bank_configs") && has("presence_state")) sqlite = db;
  else db.close();
}
if (!sqlite) {
  console.error("No local D1 database with the bank tables. Run `wrangler d1 migrations apply melvor-db --local` in site/ first.");
  process.exit(1);
}
for (const t of ["bank_configs", "bank_lookups", "presence_state"]) sqlite.exec(`DELETE FROM ${t}`);

// The parts of the D1 API the endpoints use.
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => sqlite.prepare(sql).run(...args),
  exec() {
    return /^\s*SELECT/i.test(sql) ? this.all() : this.run().then(() => ({ results: [] }));
  },
});
const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.exec())) };
const limiter = () => {
  const l = { block: false, keys: [], limit: async ({ key }) => (l.keys.push(key), { success: !l.block }) };
  return l;
};
const BANK_WRITE = limiter();
const BANK_LOOKUP = limiter();
const env = { DB, BANK_WRITE, BANK_LOOKUP, BANK_CLOUD_LOOKUP: "on", NAKAMA_HOST: "backend.test", NAKAMA_SERVER_KEY: "key", NAKAMA_CUSTOM_ID: "id" };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const one = (sql, ...args) => sqlite.prepare(sql).get(...args);
const count = (t) => one(`SELECT COUNT(*) AS n FROM ${t}`).n;
const state = (key) => one("SELECT value FROM presence_state WHERE key = ?", key)?.value;

const config = (name, items = ["OakLog", "NormalLog", "CopperBar"]) => ({
  Version: 0,
  DisplayName: name,
  AutoSort: false,
  AutomaticItemPlaceholder: true,
  ItemSortingType: 0,
  BankTabsInOrder: [{ Label: "Main", Affinities: [] }, { Label: "Logs", Affinities: [{ TagId: "MelvorBase:Woodcutting", Products: true, Ingredients: false }] }],
  ItemsInOrder: items.map((id, i) => ({ Id: `MelvorBase:${id}`, BankTabIndex: i % 2, IsPlaceholder: false, IsLocked: false })),
});
// A long string as it is, without this site's checks (for sending bad ones).
const rawString = async (o) => btoa(String.fromCharCode(...new Uint8Array(await new Response(new Blob([JSON.stringify(o)]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer())));

// Stub backend: logins hand out a token valid for a day; each cloud code has a canned reply.
const calls = { login: 0, lookup: 0 };
const codes = new Map(); // code -> long string | "missing" | "deleted" | "garbage"
let breakBackend = null; // "login" | "lookup" | "odd404"
const jwt = (exp) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
let now = Date.UTC(2026, 10, 15, 12, 0, 0);
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  if (u.host !== "backend.test") throw new Error(`unexpected request to ${u.host}`);
  if (u.pathname === "/v2/account/authenticate/custom") {
    calls.login++;
    if (breakBackend === "login") return new Response("{}", { status: 500 });
    return Response.json({ token: jwt(Math.floor(now / 1000) + 86400) });
  }
  if (u.pathname === "/v2/rpc/getBankConfigurationFromShareCode") {
    calls.lookup++;
    if (init.method !== "POST") return new Response("{}", { status: 405 });
    if (breakBackend === "lookup") return new Response("{}", { status: 500 });
    if (breakBackend === "odd404") return Response.json({ code: 5, message: "RPC function not found" }, { status: 404 });
    const { shareCode } = JSON.parse(JSON.parse(init.body));
    const reply = codes.get(shareCode) ?? "missing";
    if (reply === "missing") return Response.json({ code: 5, message: "Share code does not exist" }, { status: 404 });
    if (reply === "deleted") return Response.json({ code: 5, message: "Share code was deleted" }, { status: 404 });
    return Response.json({ payload: JSON.stringify({ configuration: reply }) });
  }
  throw new Error(`unexpected call to ${u.pathname}`); // the site must never write to the game's server
};

const call = async (method, path, body, e = env) => {
  const url = new URL(`https://db.test${path}`);
  const init = { method, headers: { "cf-connecting-ip": "203.0.113.7" } };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers["content-type"] = "application/json";
  }
  const r = await banksApi(new Request(url, init), e, url, now);
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
};

// --- publishing
const skilling = config("Skilling");
const first = await call("POST", "/api/banks", { config: await encode(skilling) });
check("publishing stores a layout", first.status === 200 && /^[a-z0-9]{8}$/.test(first.body.id) && first.body.url === `/banks/${first.body.id}` && count("bank_configs") === 1, JSON.stringify(first.body));
const row = one("SELECT * FROM bank_configs");
check("stored as canonical JSON with its counts", row.config === JSON.stringify(skilling) && row.name === "Skilling" && row.tabs === 2 && row.items === 3 && row.preview === '["OakLog","NormalLog","CopperBar"]' && row.share_code === null);
check("the visitor's address is the rate limit key", BANK_WRITE.keys.at(-1) === "publish:203.0.113.7");
const again = await call("POST", "/api/banks", { config: await rawString(Object.fromEntries(Object.entries(skilling).reverse())) });
check("the same layout published again gets the same page", again.body.id === first.body.id && count("bank_configs") === 1);

const refused = async (name, body, status, pattern) => {
  const before = count("bank_configs");
  const r = await call("POST", "/api/banks", body);
  check(name, r.status === status && (!pattern || pattern.test(r.body.error)) && count("bank_configs") === before, `${r.status} ${r.body?.error}`);
};
await refused("refuses text that isn't a configuration", { config: "hello" }, 400);
await refused("refuses a body that isn't JSON", "config=abc", 400);
await refused("refuses a body without a string", { config: 5 }, 400);
await refused("refuses a tab index the game would crash on", { config: await rawString({ ...skilling, ItemsInOrder: [{ Id: "MelvorBase:OakLog", BankTabIndex: 7 }] }) }, 400, /tab that isn't there/);
await refused("refuses markup in an id", { config: await rawString({ ...skilling, ItemsInOrder: [{ Id: "<img src=x>" }] }) }, 400);
await refused("refuses an over-long name", { config: await rawString({ ...skilling, DisplayName: "x".repeat(200) }) }, 400, /too long/);
await refused("refuses an oversized body", { config: "A".repeat(300_000) }, 413);
BANK_WRITE.block = true;
await refused("refuses when the visitor is rate limited", { config: await encode(config("Another")) }, 429);
BANK_WRITE.block = false;
sqlite.exec("UPDATE bank_configs SET hidden = 1");
await refused("a layout that was taken down can't be republished", { config: await encode(skilling) }, 403);
sqlite.exec("UPDATE bank_configs SET hidden = 0");
sqlite.exec("BEGIN");
for (let i = 0; i < 499; i++) sqlite.prepare("INSERT INTO bank_configs (id, hash, name, config, tabs, items, preview, created_at) VALUES (?, ?, 'x', '{}', 1, 0, '[]', ?)").run(`fill${String(i).padStart(4, "0")}`, `h${i}`, Math.floor(now / 1000) - 60);
sqlite.exec("COMMIT");
await refused("refuses past the daily limit", { config: await encode(config("One too many")) }, 429, /today/);
check("an existing layout still resolves at the limit", (await call("POST", "/api/banks", { config: await encode(skilling) })).body.id === first.body.id);
now += 25 * 3600_000;
check("publishing resumes the next day", (await call("POST", "/api/banks", { config: await encode(config("Next day")) })).status === 200);

// --- copies
await call("POST", `/api/banks/${first.body.id}/copied`);
check("a copy is counted", one("SELECT copies FROM bank_configs WHERE id = ?", first.body.id).copies === 1 && BANK_WRITE.keys.at(-1) === `copied:${first.body.id}:203.0.113.7`);
BANK_WRITE.block = true;
const quiet = await call("POST", `/api/banks/${first.body.id}/copied`);
check("a rate limited copy isn't", quiet.status === 204 && one("SELECT copies FROM bank_configs WHERE id = ?", first.body.id).copies === 1);
BANK_WRITE.block = false;
check("unknown paths and methods", (await call("POST", "/api/banks/nope/copied")).status === 404 && (await call("GET", "/api/banks")).status === 405 && (await call("POST", "/api/banks/lookup")).status === 405);

// --- cloud codes
const cloudy = config("From the cloud", ["CopperBar", "OakLog"]);
codes.set("abc234", await encode(cloudy));
codes.set("deL234", "deleted");
codes.set("bad234", "bm90IGEgY29uZmln");
codes.set("tab234", await rawString({ ...cloudy, ItemsInOrder: [{ Id: "MelvorBase:OakLog", BankTabIndex: 9 }] }));

const off = await call("GET", "/api/banks/lookup?code=abc234", undefined, { ...env, BANK_CLOUD_LOOKUP: "off" });
const unset = await call("GET", "/api/banks/lookup?code=abc234", undefined, { ...env, NAKAMA_CUSTOM_ID: undefined });
check("lookups are off unless switched on and configured", off.status === 503 && unset.status === 503 && calls.login === 0 && calls.lookup === 0, off.body.error);
check("refuses text that isn't a cloud code", (await call("GET", "/api/banks/lookup?code=abc23l")).status === 400 && (await call("GET", "/api/banks/lookup")).status === 400 && calls.lookup === 0);

const found = await call("GET", "/api/banks/lookup?code=abc234");
check("a cloud code resolves to its layout", found.status === 200 && JSON.stringify(await decode(found.body.config)) === JSON.stringify(cloudy) && calls.login === 1 && calls.lookup === 1);
check("the visitor's address is the lookup limit key", BANK_LOOKUP.keys.at(-1) === "203.0.113.7");
await call("GET", "/api/banks/lookup?code=abc234");
check("a second lookup of the same code is answered from D1", calls.lookup === 1 && BANK_LOOKUP.keys.length === 1);
const viaCode = await call("POST", "/api/banks", { config: found.body.config, code: "abc234" });
check("publishing it records the cloud code", one("SELECT share_code FROM bank_configs WHERE id = ?", viaCode.body.id).share_code === "abc234");
const claimed = await call("POST", "/api/banks", { config: await encode(config("Claimed")), code: "abc234" });
check("a code is not recorded for a different layout", claimed.status === 200 && one("SELECT share_code FROM bank_configs WHERE id = ?", claimed.body.id).share_code === null);

const missing = await call("GET", "/api/banks/lookup?code=zzz234");
const deleted = await call("GET", "/api/banks/lookup?code=deL234");
check("missing and deleted codes say so", missing.status === 404 && /doesn't exist/.test(missing.body.error) && deleted.status === 404 && /deleted/.test(deleted.body.error), `${missing.body.error} / ${deleted.body.error}`);
const garbage = await call("GET", "/api/banks/lookup?code=bad234");
const crashy = await call("GET", "/api/banks/lookup?code=tab234");
check("a code holding something unreadable is refused", garbage.status === 422 && crashy.status === 422 && !state("bank_backoff_until"));
let mark = calls.lookup;
for (const c of ["zzz234", "deL234", "bad234", "tab234"]) await call("GET", `/api/banks/lookup?code=${c}`);
check("those answers are remembered too", calls.lookup === mark);
now += 2 * 3600_000;
await call("GET", "/api/banks/lookup?code=zzz234");
await call("GET", "/api/banks/lookup?code=abc234");
check("a missing code is asked again after an hour, a found one isn't", calls.lookup === mark + 1);
now += 23 * 3600_000;
await call("GET", "/api/banks/lookup?code=abc234");
check("a found code is checked again after a day", calls.lookup === mark + 2 && calls.login === 2);

BANK_LOOKUP.block = true;
mark = calls.lookup;
const slow = await call("GET", "/api/banks/lookup?code=new234");
check("a rate limited visitor doesn't reach the backend", slow.status === 429 && calls.lookup === mark);
check("but still gets answers the site already has", (await call("GET", "/api/banks/lookup?code=abc234")).status === 200);
BANK_LOOKUP.block = false;

// Failures stop lookups for an hour.
breakBackend = "lookup";
const broken = await call("GET", "/api/banks/lookup?code=new234");
check("a failed lookup backs off", broken.status === 503 && Number(state("bank_backoff_until")) === Math.floor(now / 1000) + 3600 && !one("SELECT 1 AS x FROM bank_lookups WHERE code = 'new234'"), broken.body.error);
breakBackend = null;
mark = calls.lookup;
now += 30 * 60_000;
check("nothing is sent during the back-off", (await call("GET", "/api/banks/lookup?code=new234")).status === 503 && calls.lookup === mark);
now += 31 * 60_000;
check("lookups resume afterwards", (await call("GET", "/api/banks/lookup?code=new234")).status === 404 && calls.lookup === mark + 1);
breakBackend = "odd404";
check("a 404 that isn't about the code backs off too", (await call("GET", "/api/banks/lookup?code=xdd234")).status === 503 && Number(state("bank_backoff_until")) > now / 1000);
breakBackend = null;
now += 61 * 60_000;
sqlite.prepare("INSERT INTO presence_state (key, value) VALUES ('backoff_until', ?)").run(String(Math.floor(now / 1000) + 600));
mark = calls.lookup;
check("the poller's back-off stops lookups too", (await call("GET", "/api/banks/lookup?code=xdd234")).status === 503 && calls.lookup === mark);
sqlite.exec("DELETE FROM presence_state WHERE key = 'backoff_until'");
breakBackend = "login";
sqlite.exec("DELETE FROM presence_state WHERE key = 'session'");
check("a failed login backs off", (await call("GET", "/api/banks/lookup?code=xdd234")).status === 503 && calls.lookup === mark && Number(state("bank_backoff_until")) > now / 1000);
breakBackend = null;
now += 61 * 60_000;

// The hourly limit across all visitors.
sqlite.exec("DELETE FROM bank_lookups");
mark = calls.lookup;
const letters = "abcdefghjkmnpqrstuvwxyz";
let last = null;
for (let i = 0; i < 70; i++) last = await call("GET", `/api/banks/lookup?code=q${letters[Math.floor(i / 23)]}${letters[i % 23]}234`);
check("at most 60 codes an hour reach the backend", calls.lookup - mark === 60 && last.status === 429, `${calls.lookup - mark} requests`);
now += 61 * 60_000;
check("and more the next hour", (await call("GET", "/api/banks/lookup?code=qzz234")).status === 404 && calls.lookup - mark === 61);

sqlite.close();
rmSync(tmp, { recursive: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
