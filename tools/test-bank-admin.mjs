// Checks for the admin pages (site/src/db/admin.js: bank layouts, the shared index, and
// the luck cards of admin-luck.js), through the database
// router, with Cloudflare Access replaced by a key pair made here: nothing touches the
// network.
// Usage: node tools/test-bank-admin.mjs
// Runs against a copy of the local D1 database (site/.wrangler/state, with migrations
// applied), wrapped to look like a D1 binding.
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serveDb } from "../site/src/db/router.js";

const dir = "site/.wrangler/state/v3/d1/miniflare-D1DatabaseObject";
const tmp = mkdtempSync(join(tmpdir(), "bank-admin-test-"));
let sqlite = null;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")) {
  for (const ext of ["", "-wal", "-shm"]) {
    try {
      copyFileSync(join(dir, f + ext), join(tmp, f + ext));
    } catch {}
  }
  const db = new DatabaseSync(join(tmp, f));
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t);
  if (has("bank_configs") && has("versions")) sqlite = db;
  else db.close();
}
if (!sqlite) {
  console.error("No local D1 database with the bank tables. Run `wrangler d1 migrations apply melvor-db --local` in site/ first.");
  process.exit(1);
}
sqlite.exec("DELETE FROM bank_configs");
sqlite.exec(readFileSync("site/migrations/0007_luck_shares.sql", "utf8"));
sqlite.exec("DELETE FROM luck_shares");
sqlite.exec(readFileSync("site/migrations/0008_mods.sql", "utf8"));
sqlite.exec(readFileSync("site/migrations/0009_mod_reviews.sql", "utf8"));
const VERSION = "admin-test";
sqlite.prepare("INSERT INTO versions (version, label, imported_at, objects) VALUES (?, 'test', '2026-11-15', 0)").run(VERSION);

// The parts of the D1 API the pages use.
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  exec() {
    return /^\s*SELECT/i.test(sql) ? this.all() : this.run().then(() => ({ results: [] }));
  },
});
const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.exec())) };
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const ctx = { waitUntil() {} };

const TEAM = "team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const ME = "owner@example.com";
// The luck cards' game data comes from the static assets, and their images are in the bucket.
const luckData = readFileSync("site/public/luck/luck-data.json", "utf8");
const ASSETS = { fetch: async () => new Response(luckData, { headers: { "content-type": "application/json" } }) };
const bucket = new Set();
const GAME_ASSETS = { delete: async (k) => void bucket.delete(k) };
const env = { DB, ASSETS, GAME_ASSETS, DATA_VERSION: VERSION, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_EMAILS: `Other@example.com, ${ME}` };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const row = (id) => sqlite.prepare("SELECT * FROM bank_configs WHERE id = ?").get(id);

// Access: a key pair whose public half is served at the certs URL, and one that isn't.
const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const real = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", real.publicKey)), kid: "k1" };
let certFetches = 0;
let certsDown = false;
// The visitor statistics page reads Analytics Engine over Cloudflare's SQL API.
let sqlSeen = [];
let sqlAnswer = () => [];
globalThis.fetch = async (url, init) => {
  if (String(url) === "https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql") {
    sqlSeen.push({ sql: init.body, auth: init.headers.authorization });
    const rows = sqlAnswer(init.body);
    return rows === null ? new Response("bad query <b>", { status: 400 }) : Response.json({ data: rows });
  }
  if (String(url) !== `https://${TEAM}/cdn-cgi/access/certs`) throw new Error(`unexpected request to ${url}`);
  certFetches++;
  return certsDown ? new Response("", { status: 500 }) : Response.json({ keys: [jwk] });
};
const now = Date.UTC(2026, 10, 15, 12, 0, 0);
const realNow = Date.now;
Date.now = () => now;
const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
async function token(claims = {}, { key = real.privateKey, header = {} } = {}) {
  const body = `${b64({ alg: "RS256", kid: "k1", typ: "JWT", ...header })}.${b64({
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: ME,
    type: "app",
    iat: now / 1000 - 60,
    nbf: now / 1000 - 60,
    exp: now / 1000 + 3600,
    ...claims,
  })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(sig).toString("base64url")}`;
}
const good = await token();

const call = async (method, path, { jwt = good, form, origin = "https://db.test", e = env } = {}) => {
  const headers = {};
  if (jwt) headers["cf-access-jwt-assertion"] = jwt;
  const init = { method, headers, redirect: "manual" };
  if (form) {
    init.body = new URLSearchParams(form).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    if (origin) headers.origin = origin;
  }
  const r = await serveDb(new Request(`https://db.test${path}`, init), e, ctx);
  return { status: r.status, headers: r.headers, text: await r.text() };
};

const config = (name) =>
  JSON.stringify({
    Version: 0,
    DisplayName: name,
    AutoSort: false,
    AutomaticItemPlaceholder: true,
    ItemSortingType: 0,
    BankTabsInOrder: [{ Label: "Main", Affinities: [] }],
    ItemsInOrder: [{ Id: "MelvorBase:OakLog", BankTabIndex: 0, IsPlaceholder: false, IsLocked: false }],
  });
const add = (id, name, hidden, at) =>
  sqlite
    .prepare("INSERT INTO bank_configs (id, hash, name, config, tabs, items, preview, created_at, hidden) VALUES (?, ?, ?, ?, 1, 1, '[\"OakLog\"]', ?, ?)")
    .run(id, `hash-${id}`, name, config(name), at, hidden);
add("aaaaaaa1", "Shown one", 0, 1000);
add("aaaaaaa2", "Hidden <b>one</b>", 1, 2000);
add("aaaaaaa3", "Third", 0, 3000);

// --- who gets in
const refused = async (name, opts, path = "/admin/banks") => {
  const r = await call("GET", path, opts);
  check(`refused: ${name}`, r.status === 403 && !r.text.includes("Shown one"), `status ${r.status}`);
};
await refused("no token", { jwt: null });
await refused("not a token", { jwt: "abc" });
await refused("signed by another key", { jwt: await token({}, { key: other.privateKey }) });
await refused("unknown key id", { jwt: await token({}, { header: { kid: "k2" } }) });
await refused("alg none", { jwt: `${b64({ alg: "none", kid: "k1" })}.${good.split(".")[1]}.` });
await refused("HS256 with the public key", { jwt: await token({}, { header: { alg: "HS256" } }) });
await refused("payload changed after signing", { jwt: good.split(".").map((p, i) => (i === 1 ? b64({ iss: `https://${TEAM}`, aud: [AUD], email: ME, exp: now / 1000 + 3600, x: 1 }) : p)).join(".") });
await refused("wrong aud", { jwt: await token({ aud: ["b".repeat(64)] }) });
await refused("wrong issuer", { jwt: await token({ iss: "https://evil.cloudflareaccess.com" }) });
await refused("expired", { jwt: await token({ exp: now / 1000 - 1 }) });
await refused("no exp", { jwt: await token({ exp: undefined }) });
await refused("not valid yet", { jwt: await token({ nbf: now / 1000 + 3600 }) });
await refused("email not allowed", { jwt: await token({ email: "someone@example.com" }) });
await refused("no email (service token)", { jwt: await token({ email: undefined, common_name: "x" }) });
{
  // the mod review's runner: a service token named by REVIEW_CLIENT_ID gets the mod queue's JSON and nothing else
  const e = { ...env, REVIEW_CLIENT_ID: "runner.access" };
  const jwt = await token({ email: undefined, common_name: "runner.access" });
  const get = async (path, opts = {}) => (await call("GET", path, { jwt, e, ...opts })).status;
  check("runner: reads the mod queue as JSON", (await get("/admin/mods?format=json")) === 200);
  check("runner: no pages and no other admin area", (await get("/admin/mods")) === 403 && (await get("/admin")) === 403 && (await get("/admin/banks")) === 403 && (await get("/admin/banks/aaaaaaa1")) === 403
    && (await get("/admin/luck")) === 403 && (await get("/admin/stats")) === 403 && (await get("/admin/modsx")) !== 200);
  check("runner: can't hide a layout", (await call("POST", "/admin/banks/aaaaaaa1", { jwt, e, form: { action: "hide" } })).status === 403 && row("aaaaaaa1").hidden === 0);
  check("runner: another service token is still refused", (await get("/admin/mods?format=json", { jwt: await token({ email: undefined, common_name: "other.access" }) })) === 403);
  check("runner: a person's token naming the runner is still judged by its email", (await get("/admin/mods?format=json", { jwt: await token({ email: "someone@example.com", common_name: "runner.access" }) })) === 403);
  check("runner: nobody is the runner while REVIEW_CLIENT_ID is unset", (await get("/admin/mods?format=json", { e: env })) === 403 && (await get("/admin/mods?format=json", { jwt: await token({ email: undefined, common_name: undefined }), e: env })) === 403);
}
for (const missing of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ADMIN_EMAILS"]) await refused(`${missing} not set`, { e: { ...env, [missing]: undefined } });
await refused("team domain that isn't Access", { e: { ...env, ACCESS_TEAM_DOMAIN: "evil.example.com" } });
await refused("every admin path, not just the list", { jwt: null }, "/admin/banks/aaaaaaa2");
await refused("/admin itself", { jwt: null }, "/admin");
await refused("unknown admin path", { jwt: null }, "/admin/other");
{
  const r = await call("POST", "/admin/banks/aaaaaaa1", { jwt: null, form: { action: "hide" } });
  check("refused: POST with no token, and nothing changed", r.status === 403 && row("aaaaaaa1").hidden === 0);
}
check("keys fetched once for all of that (plus one retry for the unknown key id)", certFetches <= 2, `${certFetches} fetches`);
{
  const r = await call("GET", "/admin/banks", { jwt: await token({ email: ME.toUpperCase() }) });
  check("email compared without case", r.status === 200);
}

// --- pages
{
  const r = await call("GET", "/admin/banks");
  check("list: shows every layout, hidden included", r.status === 200 && ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3"].every((id) => r.text.includes(`/admin/banks/${id}`)));
  check("list: newest first", r.text.indexOf("aaaaaaa3") < r.text.indexOf("aaaaaaa2") && r.text.indexOf("aaaaaaa2") < r.text.indexOf("aaaaaaa1"));
  check("list: names are escaped", r.text.includes("Hidden &lt;b&gt;one&lt;/b&gt;") && !r.text.includes("<b>one</b>"));
  check("list: never cached, noindex", r.headers.get("cache-control") === "no-store" && r.text.includes('content="noindex') && r.headers.get("x-robots-tag")?.includes("noindex"));
  check("list: counts", r.text.includes("3 layouts, 1 hidden"));
  check("list: hide for shown, unhide for hidden", (r.text.match(/value="hide"/g) ?? []).length === 2 && (r.text.match(/value="unhide"/g) ?? []).length === 1);
  check("list: no delete button", !r.text.includes('value="delete"'));
  const h = await call("GET", "/admin/banks?hidden=1");
  check("list: hidden only", h.text.includes("aaaaaaa2") && !h.text.includes("/admin/banks/aaaaaaa1"));
  const head = await call("HEAD", "/admin/banks");
  check("HEAD works, without a body", head.status === 200 && head.text === "");
}
{
  const r = await call("GET", "/admin/banks/aaaaaaa2");
  check("one: a hidden layout can be looked at", r.status === 200 && r.text.includes("Hidden &lt;b&gt;one&lt;/b&gt;") && r.text.includes("bank-tab") && r.text.includes('value="unhide"') && r.text.includes('value="delete"'));
  check("one: never cached", r.headers.get("cache-control") === "no-store");
  check("one: unknown id is a 404", (await call("GET", "/admin/banks/zzzzzzz9")).status === 404 && (await call("GET", "/admin/banks/nope")).status === 404);
  const root = await call("GET", "/admin");
  check("/admin lists both kinds", root.status === 200 && root.text.includes("/admin/banks/aaaaaaa3") && root.text.includes('href="/admin/banks"') && root.text.includes('href="/admin/luck"') && root.headers.get("cache-control") === "no-store");
  check("unknown admin path is a 404 when signed in", (await call("GET", "/admin/other")).status === 404);
}
// --- visitor statistics (admin-stats.js)
{
  check("stats: refused without a token", (await call("GET", "/admin/stats", { jwt: null })).status === 403 && !sqlSeen.length);
  let r = await call("GET", "/admin/stats");
  check("stats: says so when the secrets aren't set", r.status === 200 && r.text.includes("not set up") && !sqlSeen.length);
  const e = { ...env, STATS_ACCOUNT_ID: "acct", STATS_API_TOKEN: "tok" };
  sqlAnswer = (sql) => {
    if (sql.includes("HAVING")) return null; // one query fails
    if (sql.startsWith("SELECT blob1 AS kind")) return [{ kind: "page", cls: "browser", n: "1500", visitors: "0" }, { kind: "page", cls: "bot", n: "700", visitors: "0" }, { kind: "api", cls: "tool", n: "40", visitors: "0" }];
    if (sql.startsWith("SELECT sum(_sample_interval) AS n, count(DISTINCT blob9)")) return [{ n: "1234", visitors: "321" }];
    if (sql.includes("AS path, sum")) return [{ host: "main", path: "/gp/<i>", n: 5, visitors: 2 }];
    if (sql.includes("AS event")) return [{ event: "combat:sim", n: 9, visitors: 4 }];
    return [];
  };
  r = await call("GET", "/admin/stats?range=28d", { e });
  check("stats: every query is sent with the token and the range", sqlSeen.length >= 10 && sqlSeen.every((q) => q.auth === "Bearer tok" && q.sql.includes("INTERVAL '28' DAY") && q.sql.endsWith("FORMAT JSON")));
  check("stats: the headline counts people apart from bots", r.status === 200 && r.text.includes("1,234") && r.text.includes("321 visitors") && r.text.includes(">266<") && r.text.includes(">700<"));
  check("stats: paths and events are shown, escaped", r.text.includes("/gp/&lt;i&gt;") && !r.text.includes("/gp/<i>") && r.text.includes("combat:sim"));
  check("stats: a failed query shows its error, escaped, and the rest still render", r.text.includes("query failed: 400: bad query &lt;b&gt;") && r.text.includes("no outside referrers yet"));
  check("stats: never cached", r.headers.get("cache-control") === "no-store");
  sqlSeen = [];
  await call("GET", "/admin/stats?range=nope", { e });
  check("stats: an unknown range is 7 days", sqlSeen.every((q) => q.sql.includes("INTERVAL '7' DAY")));
  check("stats: GET only", (await call("POST", "/admin/stats", { e, form: { a: "1" } })).status === 405);
  check("/admin links to it", (await call("GET", "/admin")).text.includes('href="/admin/stats"'));
}

{
  const pub = await call("GET", "/banks/", { jwt: null });
  check("public list: hidden layouts absent", pub.status === 200 && pub.text.includes("/banks/aaaaaaa1") && !pub.text.includes("aaaaaaa2") && !pub.text.includes("/admin"));
  check("public page: hidden layout is a 404", (await call("GET", "/banks/aaaaaaa2", { jwt: null })).status === 404);
  const shown = await call("GET", "/banks/aaaaaaa1", { jwt: null });
  check("public page: kept by browsers for a minute", shown.status === 200 && shown.headers.get("cache-control") === "public, max-age=60");
}

// --- actions
const post = (id, form, opts) => call("POST", `/admin/banks/${id}`, { form, ...opts });
{
  let r = await post("aaaaaaa1", { action: "hide" }, { origin: "https://evil.example" });
  check("POST from another site refused", r.status === 403 && row("aaaaaaa1").hidden === 0);
  r = await post("aaaaaaa1", { action: "hide" }, { origin: null });
  check("POST with no Origin refused", r.status === 403 && row("aaaaaaa1").hidden === 0);
  r = await post("aaaaaaa1", { action: "hide", back: "list" });
  check("hide", r.status === 303 && r.headers.get("location") === "https://db.test/admin/banks" && row("aaaaaaa1").hidden === 1);
  check("hidden layout leaves the public site", (await call("GET", "/banks/aaaaaaa1", { jwt: null })).status === 404 && !(await call("GET", "/banks/", { jwt: null })).text.includes("aaaaaaa1"));
  r = await post("aaaaaaa1", { action: "unhide", back: "one" });
  check("unhide, back to the layout", r.status === 303 && r.headers.get("location") === "https://db.test/admin/banks/aaaaaaa1" && row("aaaaaaa1").hidden === 0);
  check("and it is public again", (await call("GET", "/banks/aaaaaaa1", { jwt: null })).status === 200);
  r = await post("aaaaaaa2", { action: "unhide", back: "hidden" });
  check("back to the hidden list", r.headers.get("location") === "https://db.test/admin/banks?hidden=1");
  r = await post("aaaaaaa3", { action: "delete" });
  check("delete needs its tick box", r.status === 400 && !!row("aaaaaaa3"));
  r = await post("aaaaaaa3", { action: "delete", confirm: "yes", back: "one" });
  check("delete", r.status === 303 && r.headers.get("location") === "https://db.test/admin/banks" && !row("aaaaaaa3"));
  check("unknown action refused", (await post("aaaaaaa1", { action: "drop" })).status === 400 && (await post("aaaaaaa1", {})).status === 400);
  check("bad id is a 404", (await post("x'; DROP", { action: "hide" })).status === 404);
  check("other methods refused", (await call("DELETE", "/admin/banks/aaaaaaa1")).status === 405 && !!row("aaaaaaa1") && (await call("POST", "/admin/banks", { form: { action: "hide" } })).status === 405);
  check("an action on a missing layout does no harm", (await post("zzzzzzz9", { action: "hide" })).status === 303);
}

// --- luck cards (admin-luck.js)
{
  const data = JSON.parse(luckData);
  const roll = data.rolls.find((r) => r.g === "Thieving" && r.src.length === 1 && r.q === 1);
  const numbers = `k=drop&g=${roll.g}&id=${roll.item}&n=9446&p=${roll.src[0].p}&got=3&c=67&st=${roll.src[0].t}&sn=${encodeURIComponent(roll.src[0].n)}`;
  const share = (code, data, hidden, at) => sqlite.prepare("INSERT INTO luck_shares (code, hash, data, created_at, hidden) VALUES (?, ?, ?, ?, ?)").run(code, `h-${code}`, data, at, hidden);
  share("aaaa1", numbers, 0, 1000);
  share("aaaa2", numbers + "&s=lucky&who=" + encodeURIComponent("<i>me</i>"), 0, 2000);
  share("aaaa3", "k=drop&g=Gone&id=Gone&n=5&p=0.5&got=0&c=1", 1, 3000);
  bucket.add("luck/aaaa1.png");
  const luck = (code) => sqlite.prepare("SELECT * FROM luck_shares WHERE code = ?").get(code);

  check("luck: refused without a token", (await call("GET", "/admin/luck", { jwt: null })).status === 403);
  let r = await call("GET", "/admin/luck");
  check("luck list: every card, newest first", r.status === 200 && r.text.indexOf("/admin/luck/aaaa3") < r.text.indexOf("/admin/luck/aaaa2") && r.text.indexOf("/admin/luck/aaaa2") < r.text.indexOf("/admin/luck/aaaa1"));
  check("luck list: what each card says", r.text.includes(roll.n.toLowerCase()) && r.text.includes("unluckiest") && r.text.includes("luckiest") && r.text.includes("chance of doing this well"));
  check("luck list: the name is escaped", r.text.includes("&lt;i&gt;me&lt;/i&gt;") && !r.text.includes("<i>me</i>"));
  check("luck list: a card the data doesn't have still shows", r.text.includes("not in the game data"));
  check("luck list: counts, never cached, noindex", r.text.includes("3 cards, 1 hidden") && r.headers.get("cache-control") === "no-store" && r.headers.get("x-robots-tag")?.includes("noindex"));
  check("luck list: image and link for shown cards only", r.text.includes("https://melvor.aevv.net/luck/aaaa1.png") && r.text.includes('href="https://melvor.aevv.net/luck/aaaa2"') && !r.text.includes("luck/aaaa3.png"));
  check("luck list: hidden only", !(await call("GET", "/admin/luck?hidden=1")).text.includes("/admin/luck/aaaa1"));
  check("/admin shows the cards too", (await call("GET", "/admin")).text.includes("/admin/luck/aaaa2"));

  const act = (code, form, opts) => call("POST", `/admin/luck/${code}`, { form, ...opts });
  r = await act("aaaa1", { action: "hide" }, { origin: "https://evil.example" });
  check("luck: POST from another site refused", r.status === 403 && luck("aaaa1").hidden === 0);
  check("luck: POST with no token refused", (await act("aaaa1", { action: "hide" }, { jwt: null })).status === 403 && luck("aaaa1").hidden === 0);
  r = await act("aaaa1", { action: "hide", back: "list" });
  check("luck: hide", r.status === 303 && r.headers.get("location") === "https://db.test/admin/luck" && luck("aaaa1").hidden === 1 && bucket.has("luck/aaaa1.png"));
  r = await act("aaaa1", { action: "unhide", back: "index" });
  check("luck: unhide, back to the index", r.status === 303 && r.headers.get("location") === "https://db.test/admin" && luck("aaaa1").hidden === 0);
  check("luck: delete needs the tick", (await act("aaaa1", { action: "delete" })).status === 400 && !!luck("aaaa1"));
  r = await act("aaaa1", { action: "delete", confirm: "yes", back: "hidden" });
  check("luck: delete removes the row and the image", r.status === 303 && r.headers.get("location") === "https://db.test/admin/luck?hidden=1" && !luck("aaaa1") && !bucket.has("luck/aaaa1.png"));
  check("luck: unknown action, bad code, GET on a card", (await act("aaaa2", { action: "nuke" })).status === 400 && (await act("NOPE!", { action: "hide" })).status === 404 && (await call("GET", "/admin/luck/aaaa2")).status === 405);
}

// --- keys
{
  certsDown = true;
  const before = certFetches;
  check("known keys are reused while they are fresh", (await call("GET", "/admin/banks")).status === 200 && certFetches === before);
  Date.now = () => now + 2 * 3600_000;
  const late = await token({ exp: now / 1000 + 3 * 3600 });
  check("refused when the keys can't be fetched", (await call("GET", "/admin/banks", { jwt: late })).status === 403 && certFetches > before);
  certsDown = false;
  check("and let in again once they can", (await call("GET", "/admin/banks", { jwt: late })).status === 200);
}

Date.now = realNow;
sqlite.close();
rmSync(tmp, { recursive: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
