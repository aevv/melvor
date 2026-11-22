// Checks for the mod registry (site/src/mods/: zip.js, manifest.js, auth.js, registry.js,
// and the review queue in site/src/db/admin-mods.js): reading and writing archives, what
// a manifest and a package are refused for, sign-in against a stand-in for GitHub, an
// upload from start to finish, the direct link and its download, the queue's actions, and
// a release of the mod host itself.
// Usage: node tools/test-mods.mjs [--cli]
// Runs against an in-memory database made from the migration, a stand-in bucket and a key
// made here; nothing touches the network and no game files are needed. python3 reads the
// archives back as a second opinion. With --cli (needs modding/build.sh --host) a
// downloaded release is also unpacked and checked by `umitoo verify`, the host's own code.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { serveAdmin } from "../site/src/db/admin.js";
import { modsAdmin } from "../site/src/db/admin-mods.js";
import { requestKind } from "../site/src/stats.js";
import { checkFiles, checkHostFiles, codeKind, compareVersions, HOST_ID, isRange, readManifest, sourceRepo } from "../site/src/mods/manifest.js";
import { archiveKey, MAX_ARCHIVE, serveMods, upload } from "../site/src/mods/registry.js";
import { parseRelease, verify } from "../site/src/mods/release.js";
import { find as findRevoked, parseRevocations, verify as verifyRevocations } from "../site/src/mods/revocations.js";
import { crc32, readZip, unpack, writeZip, ZipError } from "../site/src/mods/zip.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n     ${detail}`}`);
};
const bytes = (text) => new TextEncoder().encode(text);
const tmp = mkdtempSync(join(tmpdir(), "mods-test-"));

// ---- archives ---------------------------------------------------------------------------------
const deflated = (path, data) => ({ path, method: 8, crc: crc32(data), size: data.length, packed: new Uint8Array(deflateRawSync(data)) });
const zipOf = (files) => writeZip(Object.entries(files).map(([path, data]) => {
  const b = typeof data === "string" ? bytes(data) : data;
  return b.length > 20 ? deflated(path, b) : { path, bytes: b };
}));
const zipError = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof ZipError) return e.message;
    throw e;
  }
};

check("crc32", crc32(bytes("123456789")) === 0xcbf43926 && crc32(new Uint8Array(0)) === 0);
const big = bytes("melvor ".repeat(5000));
const sample = zipOf({ "mod.json": "{}", "A.dll": big, "data/é.json": "[1]" });
const read = readZip(sample);
check("an archive reads back", read.map((e) => e.path).join("|") === "mod.json|A.dll|data/é.json" && read[1].method === 8 && read[0].method === 0);
check("files unpack to what went in", Buffer.from(await unpack(read[1])).equals(Buffer.from(big)) && new TextDecoder().decode(await unpack(read[2])) === "[1]");
check("writing it again gives the same bytes", Buffer.from(writeZip(read)).equals(Buffer.from(sample)));
writeFileSync(join(tmp, "sample.zip"), sample);
const py = (code, ...args) => execFileSync("python3", ["-I", "-c", code, ...args], { encoding: "utf8" });
const listed = py("import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print('|'.join(z.namelist()))", join(tmp, "sample.zip")).trim();
check("python reads it too", listed === "mod.json|A.dll|data/é.json", listed);
// an archive python wrote, with a directory entry and a comment
py(`import sys,zipfile
z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.comment=b'hello'
z.writestr('dir/',''); z.writestr('dir/a.txt','a'*1000); z.writestr('b.txt','b'); z.close()`, join(tmp, "py.zip"));
const fromPy = readZip(new Uint8Array(readFileSync(join(tmp, "py.zip"))));
check("an archive python wrote reads here, directories left out", fromPy.map((e) => e.path).join("|") === "dir/a.txt|b.txt" && (await unpack(fromPy[0])).length === 1000);

const corrupt = (at, value) => { const c = sample.slice(); c[at] = value; return c; };
const refusals = [
  ["not a zip", () => readZip(bytes("hello, this is not an archive at all")), /not a zip/],
  ["a path that leaves the directory", () => readZip(zipOf({ "../x": "1" })), /can't be in a package/],
  ["an absolute path", () => readZip(zipOf({ "/etc/x": "1" })), /can't be in a package/],
  ["a backslash", () => readZip(zipOf({ "a\\b": "1" })), /can't be in a package/],
  ["the same file twice", () => readZip(zipOf({ "a": "1", "A": "2" })), /twice/],
  ["too many files", () => readZip(sample, { files: 2 }), /more than 2 files/],
  ["too big unpacked", () => readZip(sample, { unpacked: 1000 }), /unpacks to more/],
  ["a changed byte", async () => unpack(readZip(corrupt(sample.indexOf(read[1].packed[10], 60) + 4, 0xff))[1]), /damaged/],
  ["a size that lies", async () => unpack({ ...read[1], size: 100 }), /damaged/],
  ["an encrypted file", () => { const c = sample.slice(); const v = new DataView(c.buffer); const cd = v.getUint32(c.length - 6, true); v.setUint16(cd + 8, 0x0801, true); return readZip(c); }, /encrypted/],
];
for (const [name, fn, want] of refusals) {
  const said = await zipError(fn);
  check(`zip refuses: ${name}`, said != null && want.test(said), String(said));
}

// ---- the manifest and the files -----------------------------------------------------------------
const MOD = {
  schema: 1, id: "tester.speed", version: "1.2.0", name: "Speed", author: "tester", description: "goes faster",
  license: "MIT", source: "https://github.com/Tester/speed", game: ">=26724394", host: ">=0.3", assembly: "Speed.dll", tags: ["cheat"],
};
const paths = new Set(["mod.json", "Speed.dll"]);
const problemsOf = (change, has = paths) => readManifest(typeof change === "string" ? change : JSON.stringify({ ...MOD, ...change }), has).problems.join("; ");
check("a good manifest passes", problemsOf({}) === "" && readManifest(JSON.stringify(MOD), paths).manifest.assembly === "Speed.dll", problemsOf({}));
for (const [name, change, want] of [
  ["comments", `// hi\n${JSON.stringify(MOD)}`, /not JSON/], ["a list", "[]", /not a JSON object/],
  ["schema 2", { schema: 2 }, /schema must be 1/], ["no schema", { schema: undefined }, /schema must be 1/],
  ["a bad id", { id: "Tester.Speed" }, /owner\.name/], ["an id with no owner", { id: "speed" }, /owner\.name/],
  ["a two-part version", { version: "1.2" }, /three numbers/],
  ["no licence", { license: undefined }, /license is required/], ["no source", { source: undefined }, /source is required/],
  ["a source elsewhere", { source: "https://gitlab.com/a/b" }, /GitHub repository/], ["a source with a path", { source: "https://github.com/a/b/tree/main" }, /GitHub repository/],
  ["a javascript link", { source: "javascript:alert(1)" }, /GitHub repository/],
  ["a field in another case", { Assembly: "Evil.dll" }, /Assembly must be written assembly/],
  ["a missing assembly", { assembly: "Other.dll" }, /Other\.dll is missing/], ["an assembly outside", { assembly: "../Speed.dll" }, /inside the mod's directory/],
  ["an entry with no assembly", { assembly: undefined, entry: "A.B" }, /entry needs an assembly/],
  ["a bad range", { game: "newest" }, /not a version range/], ["a bad dependency", { dependencies: { "a.b": "soon" } }, /must be a version range/],
  ["depending on itself", { dependencies: { "tester.speed": "*" } }, /can't depend on itself/],
  ["two lines of name", { name: "a\nb" }, /one line/], ["a long description", { description: "x".repeat(501) }, /longer than 500/],
  ["a tag with markup", { tags: ["<b>"] }, /tags/], ["a number for a name", { name: 5 }, /name must be text/],
]) check(`manifest refuses: ${name}`, want.test(problemsOf(change)), problemsOf(change));
check("ranges", ["*", "1.2.0", ">=1.2 <2", "^0.3", "~1.2", "26724394"].every(isRange) && !["", "abc", ">=", "1.2.3.4"].some(isRange));
check("versions order as the host orders them", ["1.0.0-beta", "1.0.0", "1.0.1", "1.2.0", "1.10.0", "2.0.0-a", "2.0.0-b", "2.0.0"].every((v, i, all) => i === 0 || (compareVersions(all[i - 1], v) < 0 && compareVersions(v, all[i - 1]) > 0))
  && compareVersions("1.2.0", "1.2.0") === 0);
check("source links", sourceRepo("https://github.com/aevv/speed")?.owner === "aevv" && !sourceRepo("http://github.com/a/b") && !sourceRepo("https://github.com/a/b.git") && !sourceRepo("https://github.com/a"));

// A PE file: with a CLR header (.NET) or without (native).
function pe(clr) {
  const b = new Uint8Array(0x200);
  const v = new DataView(b.buffer);
  b[0] = 0x4d; b[1] = 0x5a;
  v.setUint32(0x3c, 0x80, true);
  v.setUint32(0x80, 0x00004550, true);
  v.setUint16(0x98, 0x20b, true); // PE32+
  v.setUint32(0x98 + 108, 16, true);
  if (clr) v.setUint32(0x98 + 112 + 14 * 8, 0x2000, true);
  return b;
}
const DLL = pe(true), NATIVE = pe(false), ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
check("code kinds", codeKind(DLL) === "dotnet" && codeKind(NATIVE) === "native" && codeKind(ELF) === "native" && codeKind(bytes("{}")) === null && codeKind(bytes("MZ")) === null);
check("files: native code is refused, unless the author is trusted",
  /native code/.test(checkFiles([{ path: "lib/x.so", bytes: ELF }], false).join()) && /native code/.test(checkFiles([{ path: "N.dll", bytes: NATIVE }], false).join())
  && checkFiles([{ path: "N.dll", bytes: NATIVE }], true).length === 0 && checkFiles([{ path: "Speed.dll", bytes: DLL }], false).length === 0);
check("files: the game's own assembly is refused", /belongs to the game/.test(checkFiles([{ path: "GamesByMalcs.Melvor2.dll", bytes: DLL }], true).join())
  && /belongs to the game/.test(checkFiles([{ path: "lib/Umitoo.Api.dll", bytes: DLL }], true).join()));

// ---- the registry -------------------------------------------------------------------------------
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../site/migrations/0008_mods.sql", import.meta.url), "utf8"));
sqlite.exec(readFileSync(new URL("../site/migrations/0009_mod_reviews.sql", import.meta.url), "utf8"));
sqlite.exec(readFileSync(new URL("../site/migrations/0010_mod_revocations.sql", import.meta.url), "utf8"));
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  exec() { return /^\s*SELECT/i.test(sql) ? this.all() : this.run().then(() => ({ results: [] })); },
});
const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.exec())) };
const bucket = new Map();
const GAME_ASSETS = {
  put: async (k, v) => void bucket.set(k, v),
  get: async (k) => (bucket.has(k) ? { body: bucket.get(k), arrayBuffer: async () => bucket.get(k).slice().buffer } : null),
};
const MODS_WRITE = { block: false, keys: [], limit: async ({ key }) => (MODS_WRITE.keys.push(key), { success: !MODS_WRITE.block }) };

// The registry's key, as `umitoo keygen` writes a key file.
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
const PUBLIC = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64");
const KEY_FILE = JSON.stringify({ umitooKey: 1, public: PUBLIC, private: Buffer.from(jwk.d, "base64url").toString("base64") });
const env = { DB, GAME_ASSETS, MODS_WRITE, MODS_REGISTRY_KEY: KEY_FILE, GITHUB_CLIENT_ID: "client-id", GITHUB_CLIENT_SECRET: "client-secret" };
const ctx = { waits: [], waitUntil(p) { this.waits.push(p); } };

// GitHub: device codes that are pending, then belong to a user.
const github = { pending: 1, users: { "dev-tester": { id: 1001, login: "Tester" }, "dev-other": { id: 1002, login: "other" } }, revoked: [], seen: [], dispatched: [], web: [], down: false };
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  github.seen.push(url);
  const form = init.body instanceof URLSearchParams ? init.body : null;
  if (url === "https://github.com/login/device/code") {
    return form.get("client_id") === "client-id" ? Response.json({ device_code: "dev-tester", user_code: "ABCD-1234", verification_uri: "https://evil.example/", interval: 5, expires_in: 900 }) : new Response("", { status: 404 });
  }
  if (url === "https://github.com/login/oauth/access_token") {
    const code = form.get("device_code");
    if (form.get("code")) {
      // the web flow: a code from the callback, with the app's secret
      const web = { "webcode-tester": "dev-tester", "webcode-other": "dev-other" }[form.get("code")];
      github.web.push(Object.fromEntries(form));
      return web && form.get("client_secret") === "client-secret" ? Response.json({ access_token: `gho_${web}`, token_type: "bearer", scope: "" }) : Response.json({ error: "bad_verification_code" });
    }
    if (code === "dev-expired") return Response.json({ error: "expired_token" });
    if (!github.users[code]) return Response.json({ error: "incorrect_device_code" });
    if (github.pending-- > 0) return Response.json({ error: "authorization_pending" });
    return Response.json({ access_token: `gho_${code}`, token_type: "bearer", scope: "" });
  }
  if (url === "https://api.github.com/user") {
    const user = github.users[String(init.headers.authorization).replace("Bearer gho_", "")];
    return user ? Response.json(user) : new Response("", { status: 401 });
  }
  if (url === "https://api.github.com/applications/client-id/token" && init.method === "DELETE") {
    github.revoked.push(JSON.parse(init.body).access_token);
    return new Response(null, { status: 204 });
  }
  // the automatic review's workflow, started by the Worker
  if (url === "https://api.github.com/repos/example/review/actions/workflows/mod-review.yml/dispatches" && init.method === "POST") {
    if (github.down || init.headers.authorization !== "Bearer ghp_review") return new Response("", { status: 401 });
    github.dispatched.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  }
  throw new Error(`unexpected request to ${url}`);
};

const HOST = "https://mods.melvor.aevv.net";
const call = (path, init = {}) => {
  const url = new URL(HOST + path);
  return serveMods(new Request(url, { ...init, headers: { "cf-connecting-ip": "1.2.3.4", ...init.headers } }), env, ctx, url);
};
const form = (fields) => ({ method: "POST", body: new URLSearchParams(fields) });

// --- sign-in
let res = await call("/api/login/start", { method: "POST" });
let body = await res.json();
check("login: start hands on GitHub's code, and its own address for it", res.status === 200 && body.user_code === "ABCD-1234" && body.device_code === "dev-tester" && body.verification_uri === "https://github.com/login/device", JSON.stringify(body));
check("login: start is POST only and rate limited per visitor", (await call("/api/login/start")).status === 405 && MODS_WRITE.keys.at(-1) === "login:1.2.3.4");
res = await call("/api/login/finish", form({ device_code: "dev-tester" }));
check("login: pending until the code is typed in", res.status === 202 && (await res.json()).pending === true);
res = await call("/api/login/finish", form({ device_code: "dev-tester" }));
body = await res.json();
const TOKEN = body.token;
check("login: then a token of the registry's own", res.status === 200 && /^umt_[A-Za-z0-9_-]{43}$/.test(TOKEN) && body.login === "Tester", JSON.stringify(body));
check("login: the GitHub token is revoked and not kept", github.revoked.join() === "gho_dev-tester" && !JSON.stringify(sqlite.prepare("SELECT * FROM mod_sessions").all()).includes("gho_"));
check("login: the session is kept as a hash only", !JSON.stringify(sqlite.prepare("SELECT * FROM mod_sessions").all()).includes(TOKEN) && sqlite.prepare("SELECT login FROM mod_authors WHERE id = 1001").get().login === "Tester");
check("login: refusals", (await call("/api/login/finish", form({ device_code: "dev-expired" }))).status === 410 && (await call("/api/login/finish", form({ device_code: "dev-nobody" }))).status === 400
  && (await call("/api/login/finish", form({ device_code: "a b" }))).status === 400 && (await call("/api/login/finish", form({}))).status === 400);
const auth = (token = TOKEN) => ({ authorization: `Bearer ${token}` });
check("whoami", (await (await call("/api/whoami", { headers: auth() })).json()).login === "Tester" && (await call("/api/whoami")).status === 401
  && (await call("/api/whoami", { headers: auth("umt_" + "a".repeat(43)) })).status === 401);
github.pending = 0;
const OTHER = (await (await call("/api/login/finish", form({ device_code: "dev-other" }))).json()).token;
{
  const saved = env.GITHUB_CLIENT_ID;
  env.GITHUB_CLIENT_ID = "";
  check("login: closed without the client id", (await call("/api/login/start", { method: "POST" })).status === 503);
  env.GITHUB_CLIENT_ID = saved;
}

// --- upload
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const pack = (files) => zipOf({ "mod.json": JSON.stringify(MOD), "Speed.dll": DLL, ...files });
const send = (archive, { token = TOKEN, commit = COMMIT, headers = {} } = {}) =>
  call(`/api/releases?commit=${commit}`, { method: "POST", body: archive, headers: { ...(token ? auth(token) : {}), ...headers } });
const releases = () => sqlite.prepare("SELECT COUNT(*) AS n FROM mod_releases").get().n;
const GOOD = pack({ "data/items.json": "{}" });

check("upload: needs a session", (await send(GOOD, { token: null })).status === 401 && (await send(GOOD, { token: "umt_" + "b".repeat(43) })).status === 401 && releases() === 0);
check("upload: needs a commit", (await send(GOOD, { commit: "main" })).status === 400);
check("upload: not a zip", (await send(bytes("x".repeat(100)))).status === 400);
check("upload: too big", (await send(new Uint8Array(MAX_ARCHIVE + 1))).status === 413);
res = await send(pack({ "release.json": "{}" }));
check("upload: release.json is the registry's to write", res.status === 400 && /registry's to write/.test((await res.json()).error));
res = await send(zipOf({ "Speed.dll": DLL }));
check("upload: no mod.json", res.status === 400 && /no mod\.json/.test((await res.json()).error));
res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, license: undefined, assembly: "Gone.dll" }), "lib/native.so": ELF }));
body = await res.json();
check("upload: every problem is named", res.status === 422 && body.problems.length === 3 && /license/.test(body.problems.join()) && /Gone\.dll is missing/.test(body.problems.join()) && /native code/.test(body.problems.join()), JSON.stringify(body));
res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, extensions: ["x.gdextension"] }), "x.gdextension": "[configuration]" }));
check("upload: extensions are refused", res.status === 422 && /extensions/.test((await res.json()).problems.join()));
res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, id: "umitoo.speed" }) }));
check("upload: reserved prefixes", res.status === 403 && releases() === 0 && bucket.size === 0);
{
  const saved = env.MODS_REGISTRY_KEY;
  env.MODS_REGISTRY_KEY = "";
  check("upload: closed without the registry's key", (await send(GOOD)).status === 503);
  env.MODS_REGISTRY_KEY = saved;
}

check("review: nothing is started without the token", github.dispatched.length === 0);
Object.assign(env, { REVIEW_REPO: "example/review", REVIEW_GITHUB_TOKEN: "ghp_review" });
res = await send(GOOD);
body = await res.json();
await Promise.all(ctx.waits);
check("review: an upload starts the workflow for that release", github.dispatched.length === 1 && JSON.stringify(github.dispatched[0]) === JSON.stringify({ ref: "main", inputs: { mod: "tester.speed", version: "1.2.0" } }));
const row = () => sqlite.prepare("SELECT * FROM mod_releases WHERE mod_id = 'tester.speed' AND version = '1.2.0'").get();
const CODE = row()?.code;
check("upload: taken, queued, with a direct link", res.status === 201 && body.id === "tester.speed" && body.version === "1.2.0" && body.state === "queued" && body.url === `${HOST}/r/${CODE}` && /^[a-z1-9]{10}$/.test(CODE), JSON.stringify(body));
check("upload: the row says what was sent", row().commit_sha === COMMIT && row().source === MOD.source && row().name === "Speed" && row().author_id === 1001
  && JSON.parse(row().files).map((f) => f[0]).join("|") === "Speed.dll|data/items.json|mod.json" && JSON.parse(row().files)[0][2] === DLL.length);
const stored = bucket.get(archiveKey(row()));
check("upload: the archive is kept, written again from its entries", stored && readZip(stored).map((e) => e.path).join("|") === "Speed.dll|data/items.json|mod.json" && row().size === stored.length);
check("upload: the prefix now belongs to the author", sqlite.prepare("SELECT author_id FROM mod_owners WHERE prefix = 'tester'").get().author_id === 1001);
const signedNow = () => parseRelease(row().release_json);
check("upload: signed as unreviewed by the registry's key", signedNow().reviewed === false && (await verify(signedNow(), [PUBLIC])) === null);
// junk between the entries of an upload never reaches the stored archive
const padded = new Uint8Array([...bytes("hidden payload"), ...pack({ "data/items.json": "{}" })]);
check("upload: the stored archive holds nothing but the files", !Buffer.from(stored).includes("hidden payload") && (await zipError(() => readZip(padded))) != null);

res = await send(GOOD);
check("upload: the same package again is the same release", res.status === 200 && (await res.json()).url === `${HOST}/r/${CODE}` && releases() === 1);
res = await send(pack({ "data/items.json": "[]" }));
check("upload: a version is never replaced", res.status === 409 && /never replaced/.test((await res.json()).error) && releases() === 1);
res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, version: "1.3.0" }) }), { token: OTHER });
check("upload: one owner per prefix", res.status === 403 && /another author/.test((await res.json()).error) && releases() === 1);
res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, id: "other.speed", source: "https://github.com/other/speed" }) }), { token: OTHER });
check("upload: another author under their own prefix", res.status === 201 && releases() === 2);
MODS_WRITE.block = true;
check("upload: rate limited", (await send(GOOD)).status === 429 && MODS_WRITE.keys.at(-1) === "upload:1.2.3.4");
MODS_WRITE.block = false;
sqlite.prepare("UPDATE mod_authors SET banned = 1 WHERE id = 1002").run();
check("upload: a banned author's session stops working", (await send(GOOD, { token: OTHER })).status === 401 && (await call("/api/login/finish", form({ device_code: "dev-other" }))).status === 403);

// --- the direct link
res = await call(`/r/${CODE}`);
let html = await res.text();
check("link: the page says what it is, and that nobody checked it", res.status === 200 && html.includes("tester.speed") && html.includes("<strong>unreviewed</strong>") && html.includes(`/r/${CODE}/download`)
  && /noindex/.test(res.headers.get("x-robots-tag")) && html.includes("https://github.com/Tester/speed"));
check("link: unknown codes and other paths are 404", (await call("/r/aaaaaaaaaa")).status === 404 && (await call("/r/short")).status === 404 && (await call("/nothing")).status === 404 && (await call("/api/nothing")).status === 404);
res = await call(`/api/releases/${CODE}`);
body = await res.json();
check("link: the same release as JSON, for the manager", res.status === 200 && body.id === "tester.speed" && body.version === "1.2.0" && body.reviewed === false && body.author === "Tester"
  && body.download === `${HOST}/r/${CODE}/download` && body.page === `${HOST}/r/${CODE}` && body.tags.join() === "cheat" && body.game === ">=26724394" && body.size === row().size
  && res.headers.get("cache-control") === "no-store", JSON.stringify(body));
check("link: its JSON is GET only, and 404 for a code that isn't one", (await call(`/api/releases/${CODE}`, { method: "POST" })).status === 405 && (await call("/api/releases/aaaaaaaaaa")).status === 404 && (await call("/api/releases/short")).status === 404);
res = await call("/");
check("list: empty while nothing is approved", res.status === 200 && (await res.text()).includes("no mods yet") && (await (await call("/api/mods")).json()).mods.length === 0
  && (await call("/m/tester.speed")).status === 404 && (await call("/api/mods/tester.speed")).status === 404);
const robotsText = await (await call("/robots.txt")).text();
check("link: the list is for search engines, a direct link is not", !res.headers.get("x-robots-tag") && robotsText.includes("Allow: /m/") && robotsText.includes("Disallow: /\n") && robotsText.includes("/sitemap.xml")
  && (await (await call("/sitemap.xml")).text()).includes(`<loc>https://mods.melvor.aevv.net/</loc>`) && /noindex/.test((await call("/me")).headers.get("x-robots-tag") ?? "noindex"));
res = await call(`/r/${CODE}/download`);
const downloaded = new Uint8Array(await res.arrayBuffer());
const inside = readZip(downloaded);
check("download: the package with release.json in it", res.status === 200 && res.headers.get("content-disposition") === `attachment; filename="tester.speed-1.2.0.zip"` && res.headers.get("cache-control") === "no-store"
  && inside.map((e) => e.path).join("|") === "Speed.dll|data/items.json|mod.json|release.json");
// every file is the one the release lists
const unpacked = new Map();
for (const e of inside) unpacked.set(e.path, await unpack(e));
const shipped = parseRelease(new TextDecoder().decode(unpacked.get("release.json")));
const sha = async (b) => Buffer.from(await crypto.subtle.digest("SHA-256", b)).toString("hex");
let match = shipped.files.size === inside.length - 1;
for (const [path, hash] of shipped.files) match &&= (await sha(unpacked.get(path))) === hash;
check("download: its release.json is signed, unreviewed, and lists exactly the files", match && shipped.reviewed === false && shipped.id === "tester.speed" && (await verify(shipped, [PUBLIC])) === null);
check("download: counted", row().downloads === 1);
check("download: recorded as its own kind of request", requestKind(new URL(`${HOST}/r/${CODE}/download`), res) === "mod");
writeFileSync(join(tmp, "download.zip"), downloaded);
check("download: python reads it too", py("import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(len(z.namelist()))", join(tmp, "download.zip")).trim() === "4");

// --- the review queue
const ui = {
  plain: (status, text) => new Response(text, { status }), forbidden: () => new Response("Forbidden", { status: 403 }),
  seeOther: (url, path) => new Response(null, { status: 303, headers: { location: path } }), notAllowed: () => new Response("", { status: 405 }),
  adminPage: (site, name, html) => new Response(html, { headers: { "content-type": "text/html" } }),
};
const DBHOST = "https://db.melvor.aevv.net";
const admin = (path, init = {}, service = false) => {
  const url = new URL(DBHOST + path);
  const request = new Request(url, init);
  const method = request.method === "HEAD" ? "GET" : request.method;
  return modsAdmin(request, env, url, method, method === "GET" ? { home: "/" } : null, service ? "automatic review" : "owner@example.com", ui, service);
};
const runner = (path, init = {}) => admin(path, init, true);
const act = (action, note = "", headers = { origin: DBHOST }) => admin("/admin/mods/tester.speed/1.2.0", { method: "POST", body: new URLSearchParams({ action, note }), headers });

check("admin: closed without Access", (await serveAdmin(new Request(`${DBHOST}/admin/mods`), {}, async () => null)).status === 403
  && (await serveAdmin(new Request(`${DBHOST}/admin/mods/tester.speed/1.2.0`, { method: "POST" }), {}, async () => null)).status === 403);
html = await (await admin("/admin/mods")).text();
check("admin: the list has every release, banned authors' included", html.includes("/admin/mods/tester.speed/1.2.0") && html.includes("/admin/mods/other.speed/1.2.0"));
html = await (await admin("/admin/mods/tester.speed/1.2.0")).text();
check("admin: a release's page", html.includes(COMMIT) && html.includes("Speed.dll") && html.includes(`${HOST}/r/${CODE}`) && html.includes(`value="approve"`) && !html.includes("not under the author"));
html = await (await admin("/admin/mods/other.speed/1.2.0")).text();
check("admin: a banned author is marked", html.includes("banned"));
sqlite.prepare("UPDATE mod_releases SET source = 'https://github.com/someone-else/speed' WHERE mod_id = 'other.speed'").run();
check("admin: a repository under another account is pointed out", (await (await admin("/admin/mods/other.speed/1.2.0")).text()).includes("not under the author"));
res = await admin("/admin/mods/tester.speed/1.2.0/download");
check("admin: the package as uploaded, without release.json", res.status === 200 && readZip(new Uint8Array(await res.arrayBuffer())).length === 3);
check("admin: unknown releases and bad paths", (await admin("/admin/mods/tester.speed/9.9.9")).status === 404 && (await admin("/admin/mods/Tester.Speed/1.2.0")).status === 404 && (await admin("/admin/mods/tester.speed/1.2")).status === 404);
check("admin: posts must come from the same host", (await act("approve", "", { origin: "https://evil.example" })).status === 403 && (await act("approve", "", {})).status === 403 && row().state === "queued");
check("admin: unknown actions", (await act("delete")).status === 400 && row().state === "queued");

res = await act("approve", "read every file");
check("admin: approve signs it again as reviewed", res.status === 303 && row().state === "approved" && row().reviewed_by === "owner@example.com" && row().note === "read every file"
  && signedNow().reviewed === true && (await verify(signedNow(), [PUBLIC])) === null);
html = await (await call(`/r/${CODE}`)).text();
const reviewedZip = new Uint8Array(await (await call(`/r/${CODE}/download`)).arrayBuffer());
const reviewedJson = parseRelease(new TextDecoder().decode(await unpack(readZip(reviewedZip).find((e) => e.path === "release.json"))));
check("admin: the link and the download then say reviewed", !html.includes("unreviewed") && html.includes("reviewed") && reviewedJson.reviewed === true && (await verify(reviewedJson, [PUBLIC])) === null);
check("admin: the link's JSON says reviewed too", (await (await call(`/api/releases/${CODE}`)).json()).reviewed === true);
await act("reject", "changed my mind");
check("admin: reject goes back to an unreviewed link", row().state === "rejected" && signedNow().reviewed === false && (await call(`/r/${CODE}/download`)).status === 200);
await act("block", "malware");
check("admin: block takes the link and the download away", row().state === "blocked" && (await call(`/r/${CODE}`)).status === 404 && (await call(`/r/${CODE}/download`)).status === 404
  && (await (await call(`/r/${CODE}`)).text()).includes("taken down"));
check("admin: and its JSON", (await call(`/api/releases/${CODE}`)).status === 404);
res = await send(GOOD);
check("upload: a blocked release can't be sent again", res.status === 409);
await act("requeue");
check("admin: requeue puts it back", row().state === "queued" && (await call(`/r/${CODE}`)).status === 200);
{
  const saved = env.MODS_REGISTRY_KEY;
  env.MODS_REGISTRY_KEY = "";
  check("admin: approving needs the key", (await act("approve")).status === 500 && row().state === "queued");
  env.MODS_REGISTRY_KEY = saved;
}

// --- the automatic review
const ONE = "/admin/mods/tester.speed/1.2.0";
const post = (review, who = runner, path = `${ONE}/review`) => who(path, { method: "POST", body: typeof review === "string" ? review : JSON.stringify(review), headers: { "content-type": "application/json" } });
const reviews = () => sqlite.prepare("SELECT * FROM mod_reviews WHERE mod_id = 'tester.speed' ORDER BY created_at").all();
const finding = (severity, extra = {}) => ({ severity, kind: "network", by: "model", file: "Speed.dll", evidence: "new HttpClient()", text: "calls out", ...extra });
await Promise.all(ctx.waits);
check("review: the same upload again and a refused one start nothing", github.dispatched.filter((d) => d.inputs.mod === "tester.speed").length === 1 && github.dispatched.length === 2);

body = await (await runner("/admin/mods?format=json")).json();
check("runner: the queue as JSON, nothing read yet", body.releases.length === 2 && body.releases.every((r) => r.verdict === null) && body.releases.some((r) => r.id === "tester.speed" && r.state === "queued"), JSON.stringify(body));
body = await (await runner(`${ONE}?format=json`)).json();
check("runner: one release as JSON", body.id === "tester.speed" && body.commit === COMMIT && body.source === MOD.source && body.author === "Tester" && body.trusted === false && body.previous === null && body.files.length === 3, JSON.stringify(body));
check("runner: the package", (await runner(`${ONE}/download`)).status === 200);
check("runner: no pages, and none of a person's actions", (await runner("/admin/mods")).status === 403 && (await runner(ONE)).status === 403
  && (await runner(ONE, { method: "POST", body: new URLSearchParams({ action: "approve" }), headers: { origin: DBHOST } })).status === 403 && row().state === "queued");
check("review: only the runner posts one", (await post({ summary: "", findings: [] }, admin)).status === 403 && reviews().length === 0);
check("review: refused when it isn't one", (await post("not json")).status === 400 && (await post({ summary: "x" })).status === 400 && (await post({ findings: [finding("critical")] })).status === 400
  && (await post({ findings: [] }, runner, "/admin/mods/tester.speed/9.9.9/review")).status === 404 && (await post("x".repeat(300_000))).status === 400 && reviews().length === 0);

const realNow = Date.now;
let clock = realNow();
Date.now = () => (clock += 2000);
res = await post({ summary: "a speed slider", findings: [finding("medium"), finding("low")], model: "claude-opus-5-5", run: "https://github.com/example/review/actions/runs/1", verdict: "clean" });
body = await res.json();
check("review: kept, the verdict worked out here, nothing blocked", res.status === 200 && body.verdict === "medium" && body.blocked === false && reviews().length === 1 && reviews()[0].verdict === "medium" && row().state === "queued", JSON.stringify(body));
html = await (await admin(ONE)).text();
check("admin: the review is on the release's page", html.includes("a speed slider") && html.includes("new HttpClient()") && html.includes("claude-opus-5-5") && html.includes("actions/runs/1") && html.includes(`value="review"`));
check("admin: and its verdict in the list and the JSON", (await (await admin("/admin/mods")).text()).includes(">medium<") && (await (await runner("/admin/mods?format=json")).json()).releases.find((r) => r.id === "tester.speed").verdict === "medium");
await post({ summary: "<script>alert(1)</script>", findings: [finding("low", { file: "<img src=x>", evidence: "</pre><b>", text: "<i>", kind: "<u>" })], run: "javascript:alert(1)" });
html = await (await admin(ONE)).text();
check("admin: what a review says is escaped, and its link must be GitHub's", !html.includes("<script>alert") && !html.includes("<img src=x>") && !html.includes("</pre><b>") && !html.includes("javascript:") && reviews().at(-1).run === "");

await act("approve", "read it");
res = await post({ summary: "steals the token", findings: [finding("high", { kind: "credentials" })] });
check("review: a high finding leaves an approved release up", (await res.json()).blocked === false && row().state === "approved" && reviews().at(-1).verdict === "high" && reviews().at(-1).blocked === 0);
await act("requeue");
res = await post({ summary: "steals the token", findings: [finding("low"), finding("high", { kind: "credentials" })] });
body = await res.json();
check("review: a high finding takes an unapproved release's link down", body.verdict === "high" && body.blocked === true && row().state === "blocked" && row().reviewed_by === "automatic review" && reviews().at(-1).blocked === 1
  && (await call(`/r/${CODE}`)).status === 404 && (await call(`/r/${CODE}/download`)).status === 404);
html = await (await admin(ONE)).text();
check("admin: the page says the review did it, and a person can put it back", html.includes("it took the link down") && html.includes(`value="requeue"`));
await act("requeue");
res = await post({ failed: true, summary: "the review didn't finish: boom", findings: [] });
check("review: one that didn't finish says so and blocks nothing", (await res.json()).verdict === "failed" && row().state === "queued");
Date.now = realNow;

const asked = github.dispatched.length;
res = await act("review");
check("admin: review again starts the workflow", res.status === 303 && github.dispatched.length === asked + 1 && github.dispatched.at(-1).inputs.version === "1.2.0");
github.down = true;
check("admin: and says so when GitHub won't", (await act("review")).status === 502);
github.down = false;

// --- the public list
const HOUR = 3600_000;
const sendVersion = async (version, extra = {}, at = Date.now()) => {
  const r = await upload(new Request(`${HOST}/api/releases?commit=${COMMIT}`, { method: "POST", body: pack({ "mod.json": JSON.stringify({ ...MOD, version, ...extra }) }), headers: auth() }), env, new URL(`${HOST}/api/releases?commit=${COMMIT}`), null, at);
  return r.status;
};
const approve = (version) => admin(`/admin/mods/tester.speed/${version}`, { method: "POST", body: new URLSearchParams({ action: "approve" }), headers: { origin: DBHOST } });
const mods = async () => (await (await call("/api/mods")).json()).mods;
check("list: a queued release is not on it", row().state === "queued" && (await mods()).length === 0);
await approve("1.2.0");
body = await mods();
check("list: an approved one is, as JSON", body.length === 1 && body[0].id === "tester.speed" && body[0].version === "1.2.0" && body[0].author === "Tester" && body[0].name === "Speed"
  && body[0].description === "goes faster" && body[0].tags.join() === "cheat" && body[0].game === ">=26724394" && body[0].license === "MIT" && body[0].source === MOD.source
  && body[0].page === `${HOST}/m/tester.speed` && body[0].download === `${HOST}/r/${CODE}/download` && body[0].size === row().size && body[0].downloads === row().downloads, JSON.stringify(body));
check("list: the JSON may be kept for a minute, and is GET only", (await call("/api/mods")).headers.get("cache-control") === "public, max-age=60" && (await call("/api/mods", { method: "POST" })).status === 405);
html = await (await call("/")).text();
check("list: and on the page", html.includes(`href="/m/tester.speed"`) && html.includes("goes faster") && html.includes(">cheat<") && !html.includes("other.speed"));
check("list: more versions, the newest approved one offered", (await sendVersion("1.3.0", { dependencies: { "other.speed": ">=1" } }, Date.now() + HOUR)) === 201
  && (await sendVersion("1.10.0", {}, Date.now() + 2 * HOUR)) === 201 && (await sendVersion("2.0.0-beta", {}, Date.now() + 3 * HOUR)) === 201 && (await mods())[0].version === "1.2.0");
await approve("1.3.0");
await approve("2.0.0-beta");
check("list: a prerelease isn't offered over a release", (await mods())[0].version === "1.3.0");
await approve("1.10.0");
body = await (await call("/api/mods/tester.speed")).json();
check("list: versions are ordered by number, not text or date", body.version === "1.10.0" && body.versions.map((v) => v.version).join(" ") === "1.10.0 2.0.0-beta 1.3.0 1.2.0"
  && body.versions[2].dependencies["other.speed"] === ">=1" && body.versions.every((v) => /\/r\/[a-z1-9]{10}\/download$/.test(v.download)), JSON.stringify(body));
res = await call("/m/tester.speed");
html = await res.text();
check("list: a mod's page has the newest and links the rest", res.status === 200 && html.includes("tester.speed-1.10.0.zip") && html.includes(">1.3.0<") && html.includes(">2.0.0-beta<") && html.includes("reviewed") && !html.includes("unreviewed") && !res.headers.get("x-robots-tag") && html.includes('<link rel="canonical" href="https://mods.melvor.aevv.net/m/tester.speed" />')
  && (await (await call("/sitemap.xml")).text()).includes("<loc>https://mods.melvor.aevv.net/m/tester.speed</loc>"));
check("list: an approved release's link points at the mod's page", (await (await call(`/r/${CODE}`)).text()).includes(`href="/m/tester.speed"`));
await admin("/admin/mods/tester.speed/1.10.0", { method: "POST", body: new URLSearchParams({ action: "block" }), headers: { origin: DBHOST } });
await admin("/admin/mods/tester.speed/1.3.0", { method: "POST", body: new URLSearchParams({ action: "reject" }), headers: { origin: DBHOST } });
body = await (await call("/api/mods/tester.speed")).json();
check("list: blocked and rejected versions drop off it", body.version === "1.2.0" && body.versions.map((v) => v.version).join(" ") === "1.2.0 2.0.0-beta");
check("list: a mod with nothing approved has no page", (await call("/m/other.speed")).status === 404 && (await call("/api/mods/other.speed")).status === 404 && (await call("/m/Nope")).status === 404);
await sendVersion("3.0.0", { name: "<i>Speed</i>", description: "<script>alert(1)</script>" }, Date.now() + 4 * HOUR);
await approve("3.0.0");
html = (await (await call("/")).text()) + (await (await call("/m/tester.speed")).text());
check("list: what an author typed is escaped", !html.includes("<i>Speed") && !html.includes("<script>alert") && html.includes("&lt;i&gt;Speed"));

// --- the revocation list
// by now: 1.2.0 approved, 1.3.0 approved then rejected, 1.10.0 approved then blocked,
// 2.0.0-beta and 3.0.0 approved; other.speed 1.2.0 never looked at
const revocations = async (at) => {
  const r = await call("/api/revocations");
  return { res: r, text: await r.clone().text(), list: r.status === 200 ? parseRevocations(await r.text()) : null };
};
let rev = await revocations();
const entries = (list) => list.revoked.map((e) => `${e.what} ${e.id} ${e.version}`).join(" | ");
check("revocations: a signed list of what the queue's state means", rev.res.status === 200 && (await verifyRevocations(rev.list, [PUBLIC])) === null && Math.abs(rev.list.issued - Date.now() / 1000) < 5
  && entries(rev.list) === "review tester.speed 1.3.0 | release tester.speed 1.10.0", rev.text);
check("revocations: a blocked release gives a reason even with no note, and may be kept five minutes", rev.list.revoked[1].reason === "taken down by the registry" && rev.list.revoked[0].reason === "the registry withdrew its review"
  && rev.res.headers.get("cache-control") === "public, max-age=300" && (await call("/api/revocations", { method: "POST" })).status === 405);
check("revocations: what a reader does with a copy", findRevoked(rev.list, "tester.speed", "1.10.0", true).what === "release" && findRevoked(rev.list, "tester.speed", "1.10.0", false).what === "release"
  && findRevoked(rev.list, "tester.speed", "1.3.0", true).what === "review" && findRevoked(rev.list, "tester.speed", "1.3.0", false) === null && findRevoked(rev.list, "tester.speed", "1.2.0", true) === null);
check("revocations: the list can't be edited", (await verifyRevocations({ ...rev.list, revoked: rev.list.revoked.slice(1) }, [PUBLIC]))?.includes("signature doesn't match")
  && (await verifyRevocations({ ...rev.list, issued: rev.list.issued + 1 }, [PUBLIC])) != null && (await verifyRevocations({ ...rev.list, revoked: [{ ...rev.list.revoked[0], what: "release" }, rev.list.revoked[1]] }, [PUBLIC])) != null);
const actOn = (version, action, note = "") => admin(`/admin/mods/tester.speed/${version}`, { method: "POST", body: new URLSearchParams({ action, note }), headers: { origin: DBHOST } });
await actOn("1.10.0", "requeue");
await actOn("1.3.0", "approve");
rev = await revocations();
check("revocations: putting a release back takes it off, and one that was approved before the block stays unreviewed", entries(rev.list) === "review tester.speed 1.10.0", entries(rev.list));
await actOn("3.0.0", "block", "steals the\nlogin token \u0007" + "x".repeat(300));
rev = await revocations();
check("revocations: the block's note is the reason, as one line of a sensible length", rev.list.revoked.at(-1).what === "release" && rev.list.revoked.at(-1).version === "3.0.0"
  && rev.list.revoked.at(-1).reason.startsWith("steals the login token x") && rev.list.revoked.at(-1).reason.length === 200 && (await verifyRevocations(rev.list, [PUBLIC])) === null, JSON.stringify(rev.list.revoked.at(-1)));
check("revocations: a release nobody approved is not on it until it is blocked", !entries(rev.list).includes("other.speed"));
html = await (await admin("/admin/mods/tester.speed/3.0.0")).text();
check("admin: the page says what a block does to installed copies", html.includes("installed copies are switched off") && (await (await admin("/admin/mods/tester.speed/1.10.0")).text()).includes("count as unreviewed"));
{
  const saved = env.MODS_REGISTRY_KEY;
  env.MODS_REGISTRY_KEY = "";
  check("revocations: closed without the registry's key", (await call("/api/revocations")).status === 503);
  env.MODS_REGISTRY_KEY = saved;
}
const refusedList = (change) => {
  const object = JSON.parse(rev.text);
  change(object);
  try {
    parseRevocations(JSON.stringify(object));
    return false;
  } catch {
    return true;
  }
};
check("revocations: a list that isn't one is refused", refusedList((o) => { o.schema = 2; }) && refusedList((o) => { delete o.signature; }) && refusedList((o) => { o.revoked[0].what = "everything"; })
  && refusedList((o) => { o.revoked[0].reason = "a\nrevoked release x.y 1.0.0 b"; }) && refusedList((o) => { o.revoked[0].id = "Not An Id"; }) && refusedList((o) => { o.issued = "now"; }) && refusedList((o) => { o.revoked = {}; }));

// --- an author's own page, and signing in to it from a browser
const sessions = () => sqlite.prepare("SELECT COUNT(*) AS n FROM mod_sessions").get().n;
res = await call("/me");
html = await res.text();
check("me: not signed in, it offers to", res.status === 200 && html.includes(`href="/login"`) && !html.includes("tester.speed") && res.headers.get("cache-control") === "no-store");
res = await call("/login");
const to = new URL(res.headers.get("location"));
const stateCookie = res.headers.get("set-cookie");
const STATE = to.searchParams.get("state");
check("login (browser): on to GitHub with a state kept in a cookie", res.status === 302 && to.origin + to.pathname === "https://github.com/login/oauth/authorize" && to.searchParams.get("client_id") === "client-id"
  && to.searchParams.get("redirect_uri") === `${HOST}/auth/github/callback` && !to.searchParams.has("scope") && STATE.length >= 32
  && stateCookie.startsWith(`__Host-umt-state=${STATE};`) && /HttpOnly/.test(stateCookie) && /Secure/.test(stateCookie) && /SameSite=Lax/.test(stateCookie) && /Path=\//.test(stateCookie), stateCookie);
const back = (query, cookie = `__Host-umt-state=${STATE}`) => call(`/auth/github/callback?${query}`, { headers: cookie ? { cookie } : {} });
const before = sessions();
check("login (browser): refused without the state this browser was given", (await back(`code=webcode-tester&state=${STATE}`, "")).status === 400 && (await back(`code=webcode-tester&state=${STATE}`, "__Host-umt-state=other")).status === 400
  && (await back("code=webcode-tester&state=")).status === 400 && (await back("code=webcode-tester", "__Host-umt-state=")).status === 400 && sessions() === before && github.web.length === 0);
check("login (browser): cancelled, a bad code, a banned account", (await back(`error=access_denied&state=${STATE}`)).status === 403 && (await back(`code=nope-nope&state=${STATE}`)).status === 400
  && (await back(`code=webcode-other&state=${STATE}`)).status === 403 && sessions() === before);
res = await back(`code=webcode-tester&state=${STATE}`);
const cookies = res.headers.getSetCookie();
const SESSION = /^__Host-umt=(umt_[A-Za-z0-9_-]{43}); Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax$/.exec(cookies[0])?.[1];
check("login (browser): then a session cookie, and on to the page", res.status === 302 && res.headers.get("location") === "/me?in" && !!SESSION && cookies[1].startsWith("__Host-umt-state=; ") && /Max-Age=0/.test(cookies[1]) && sessions() === before + 1, cookies.join(" | "));
check("login (browser): the code is exchanged with the app's secret, and the GitHub token revoked and not kept", github.web.at(-1).client_secret === "client-secret" && github.web.at(-1).redirect_uri === `${HOST}/auth/github/callback`
  && github.revoked.at(-1) === "gho_dev-tester" && !JSON.stringify(sqlite.prepare("SELECT * FROM mod_sessions").all()).includes(SESSION));
const mine = { cookie: `other=1; __Host-umt=${SESSION}` };
res = await call("/me", { headers: mine });
html = await res.text();
check("me: every release of the author's, with where it stands", res.status === 200 && html.includes("signed in as Tester") && ["1.2.0", "1.3.0", "1.10.0", "2.0.0-beta", "3.0.0"].every((v) => html.includes(`</code> ${v}</span>`))
  && html.includes("waiting for review") && html.includes(">reviewed<") && html.includes("taken down") && html.includes(`href="/r/${CODE}"`) && html.includes(`href="/m/tester.speed"`), html);
check("me: the reviewer's note is shown, nobody else's releases, and what was typed is escaped", html.includes("reviewer's note: steals the") && !html.includes("other.speed") && !html.includes("<i>Speed") && html.includes("&lt;i&gt;Speed"));
check("me: a taken down release has no link", !html.includes(`href="/r/${sqlite.prepare("SELECT code FROM mod_releases WHERE version = '3.0.0'").get().code}"`));
check("me: the cookie is for pages only - the API wants the header", (await call("/api/whoami", { headers: mine })).status === 401 && (await send(GOOD, { token: null, headers: mine })).status === 401
  && (await call("/me", { headers: auth() })).status === 200 && (await (await call("/me", { headers: auth() })).text()).includes(`href="/login"`));
check("logout (browser): a post from this site only", (await call("/logout", { headers: mine })).status === 405 && (await call("/logout", { method: "POST", headers: mine })).status === 403
  && (await call("/logout", { method: "POST", headers: { ...mine, origin: "https://evil.example" } })).status === 403 && sessions() === before + 1);
res = await call("/logout", { method: "POST", headers: { ...mine, origin: HOST } });
check("logout (browser): forgets the session and the cookie", res.status === 303 && /^__Host-umt=; .*Max-Age=0/.test(res.headers.get("set-cookie")) && sessions() === before
  && (await (await call("/me", { headers: mine })).text()).includes(`href="/login"`));
{
  const saved = env.GITHUB_CLIENT_SECRET;
  env.GITHUB_CLIENT_SECRET = "";
  check("login (browser): closed without the app's secret", (await call("/login")).status === 503 && (await back(`code=webcode-tester&state=${STATE}`)).status === 503);
  env.GITHUB_CLIENT_SECRET = saved;
}
check("list: links to the author's page", (await (await call("/")).text()).includes(`href="/me"`));

// --- the mod host's own release
{
  const HOSTMOD = { schema: 1, id: HOST_ID, version: "0.6.1", name: "Umitoo host", license: "MIT", source: "https://github.com/Tester/umitoo", host: ">=0.6.0" };
  const hostPack = (version = "0.6.1", files = {}) => zipOf({
    "mod.json": JSON.stringify({ ...HOSTMOD, version }), "loader/ModHost.Loader.dll": DLL, "loader/Umitoo.Api.dll": DLL, "loader/Umitoo.Core.dll": DLL,
    "preload/linux-x64/libmodhost.so": ELF, "preload/linux-x64/engine-table.txt": "4.6.1 0x1234", ...files,
  });
  const act = (version, action, note = "") => admin(`/admin/mods/${HOST_ID}/${version}`, { method: "POST", body: new URLSearchParams({ action, note }), headers: { origin: DBHOST } });
  const hostRows = () => sqlite.prepare("SELECT COUNT(*) AS n FROM mod_releases WHERE mod_id = ?").get(HOST_ID).n;
  const asked = github.dispatched.length;
  check("host files: what a host must and may hold", checkHostFiles([{ path: "mod.json" }, { path: "manager.json" }, { path: "loader/ModHost.Loader.dll" }, { path: "loader/Umitoo.Api.dll" }, { path: "loader/Umitoo.Core.dll" }, { path: "preload/linux-x64/libmodhost.so" }]).length === 0
    && /Umitoo\.Core\.dll is missing/.test(checkHostFiles([{ path: "mod.json" }, { path: "loader/ModHost.Loader.dll" }, { path: "loader/Umitoo.Api.dll" }]).join())
    && /not part of a host/.test(checkHostFiles([{ path: "mod.json" }, { path: "loader/ModHost.Loader.dll" }, { path: "loader/Umitoo.Api.dll" }, { path: "loader/Umitoo.Core.dll" }, { path: "run.sh" }]).join()));
  res = await send(hostPack());
  check("host: nobody can send one while the prefix has no owner", res.status === 403 && /can't start with 'umitoo\.'/.test((await res.json()).error) && hostRows() === 0);
  sqlite.prepare("INSERT INTO mod_owners (prefix, author_id, created_at) VALUES ('umitoo', 1001, 0)").run();
  sqlite.prepare("UPDATE mod_authors SET banned = 0 WHERE id = 1002").run();
  const other = (await (await call("/api/login/finish", form({ device_code: "dev-other" }))).json()).token;
  res = await send(hostPack(), { token: other });
  check("host: nor anyone but the owner put there by hand", other && res.status === 403 && hostRows() === 0, String(res.status));
  sqlite.prepare("UPDATE mod_authors SET banned = 1 WHERE id = 1002").run();
  res = await send(pack({ "mod.json": JSON.stringify({ ...MOD, id: "umitoo.speed" }) }));
  check("host: the owner can send the host and nothing else under the prefix", res.status === 403);
  res = await send(hostPack("0.6.1", { "run.sh": "#!/bin/sh" }));
  check("host: only a host's files", res.status === 422 && /not part of a host/.test((await res.json()).problems.join()) && hostRows() === 0);
  res = await send(hostPack());
  body = await res.json();
  await Promise.all(ctx.waits);
  const hostRow = (version) => sqlite.prepare("SELECT * FROM mod_releases WHERE mod_id = ? AND version = ?").get(HOST_ID, version);
  check("host: the owner's is taken, native code and the host's assemblies included, and queued", res.status === 201 && body.state === "queued" && hostRows() === 1
    && JSON.parse(hostRow("0.6.1").files).some((f) => f[0] === "preload/linux-x64/libmodhost.so"), JSON.stringify(body));
  check("host: no automatic review is started for it", github.dispatched.length === asked);
  check("host: not offered until a person approves it", (await call("/api/host")).status === 404);
  html = await (await admin(`/admin/mods/${HOST_ID}/0.6.1`)).text();
  check("host: the queue says what approving it does", html.includes("this is the mod host itself"));
  await act("0.6.1", "approve");
  res = await call("/api/host");
  body = await res.json();
  check("host: then it is, in a mod's shape", res.status === 200 && body.id === HOST_ID && body.version === "0.6.1" && body.host === ">=0.6.0" && body.author === "Tester"
    && body.download === `${HOST}/r/${hostRow("0.6.1").code}/download` && body.page === `${HOST}/r/${hostRow("0.6.1").code}` && res.headers.get("cache-control") === "public, max-age=60"
    && (await call("/api/host", { method: "POST" })).status === 405, JSON.stringify(body));
  check("host: it is not a mod on the list", !(await mods()).some((m) => m.id === HOST_ID) && !(await (await call("/")).text()).includes(HOST_ID)
    && (await call(`/m/${HOST_ID}`)).status === 404 && (await call(`/api/mods/${HOST_ID}`)).status === 404
    && !(await (await call(`/r/${hostRow("0.6.1").code}`)).text()).includes(`href="/m/`));
  const got = readZip(new Uint8Array(await (await call(`/r/${hostRow("0.6.1").code}/download`)).arrayBuffer()));
  const hostRelease = parseRelease(new TextDecoder().decode(await unpack(got.find((e) => e.path === "release.json"))));
  check("host: its download is signed as reviewed, every file listed", hostRelease.reviewed && hostRelease.id === HOST_ID && (await verify(hostRelease, [PUBLIC])) === null
    && [...hostRelease.files.keys()].join("|") === "loader/ModHost.Loader.dll|loader/Umitoo.Api.dll|loader/Umitoo.Core.dll|mod.json|preload/linux-x64/engine-table.txt|preload/linux-x64/libmodhost.so", [...hostRelease.files.keys()].join("|"));
  res = await send(hostPack("0.6.2"));
  await act("0.6.2", "approve");
  check("host: the newest approved one is offered", res.status === 201 && (await (await call("/api/host")).json()).version === "0.6.2");
  await act("0.6.2", "block", "broke the shader mods");
  const revokedNow = parseRevocations(await (await call("/api/revocations")).text());
  check("host: blocking one takes it back: the one before it is offered, and installed copies are revoked", (await (await call("/api/host")).json()).version === "0.6.1"
    && findRevoked(revokedNow, HOST_ID, "0.6.2", true)?.reason === "broke the shader mods" && findRevoked(revokedNow, HOST_ID, "0.6.1", true) === null);
}

check("logout forgets the session", (await call("/api/logout", { method: "POST", headers: auth() })).status === 200 && (await call("/api/whoami", { headers: auth() })).status === 401);
check("nothing but GitHub was called", github.seen.every((u) => u.startsWith("https://github.com/login/") || u.startsWith("https://api.github.com/")));

// ---- the host's own check of a download ---------------------------------------------------------
if (process.argv.includes("--cli")) {
  const dir = join(tmp, "mod");
  py("import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", join(tmp, "download.zip"), dir);
  const umitoo = new URL("../modding/umitoo", import.meta.url).pathname;
  let out;
  try {
    out = execFileSync(umitoo, ["verify", dir, "--trust", PUBLIC], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    out = `exit ${e.status}: ${e.stdout}${e.stderr}`;
  }
  check("cli: umitoo verify passes a downloaded release", /unreviewed release, signed by/.test(out) && /every file as signed/.test(out), out);
}

rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nall ok");
process.exit(failed ? 1 : 0);
