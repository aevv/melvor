// The mod registry, on mods.melvor.aevv.net.
//   POST /api/releases?commit=<sha>   an author's upload (`umitoo publish`): the package as
//                                     a zip, without release.json -> { id, version, state, url }
//   GET  /r/<code>                    a release's direct link: what it is, and the download
//   GET  /r/<code>/download           the package with the registry's signed release.json in it
//   GET  /api/releases/<code>         the same release as JSON, for the manager (list.js, linkJson)
//   /api/login/…, /api/whoami, /api/logout   sign-in (auth.js)
//   GET  /, /m/<id>, /api/mods, /api/mods/<id>   the public list of approved mods (list.js)
//   GET  /me, /login, /auth/github/callback, POST /logout   an author's own page, and signing
//                                     in to it from a browser (author.js, auth.js)
//   GET  /api/revocations             the signed list that switches off installed copies (revocations.js)
//   GET  /api/host                    the newest approved release of the mod host itself (list.js)
// The review queue is on the database host, behind the admin check (../db/admin-mods.js).
//
// An upload is unpacked and checked here (zip.js, manifest.js): the manifest's rules,
// the files it names, no native code, nothing of the game's, one owner per id prefix, and
// a version is never replaced. What is kept is a new archive written from the entries
// (R2, mods/<id>/<version>/<hash>.zip) and a row in mod_releases with every file's hash
// and the release.json, signed as "unreviewed" (release.js). A download is that archive
// with the release.json of the row's state added, so approving a release (which signs it
// again as "reviewed") or blocking it takes effect on the next download.
//
// A queued or rejected release is only reachable by its direct link, which is not listed
// anywhere and noindex. The automatic review that can block a link before a person
// looks is started from here and runs elsewhere (review.js). Blocking only stops new
// downloads: the revocation list (revocations.js) is what reaches copies already installed.
//
// The mod host is a release too, under the id umitoo.host (manifest.js, HOST_ID): the
// manager fetches the newest approved one and starts the game with it
// (modding/core/Hosts.cs). It is taken only from the author who owns the prefix "umitoo",
// and that row of mod_owners is only ever put there by hand, since the prefix is
// reserved. Its files are checked as a host's (checkHostFiles), no automatic review is
// started for it, and it is not on the list of mods. Approving it in the queue is what
// sends it to players, and blocking it is what takes it back (the revocation list).
//
// Settings: the secret MODS_REGISTRY_KEY is the registry's signing key, the text of a key
// file as `umitoo keygen` writes it (`wrangler secret put MODS_REGISTRY_KEY < <key file>`).
// Without it nothing can be uploaded.
// Limits: the MODS_WRITE rate limiter per visitor (wrangler.jsonc), UPLOADS_PER_AUTHOR and
// UPLOADS_PER_DAY, MAX_ARCHIVE, MAX_UNPACKED and MAX_FILES.
import { MODS_SITE } from "../header.js";
import { authorOf, browserCallback, browserLogin, browserLogout, fail, json, limited, loginFinish, loginStart, logout, whoami } from "./auth.js";
import { mePage } from "./author.js";
import { checkFiles, checkHostFiles, HOST_ID, readManifest } from "./manifest.js";
import { FILE_NAME, hashHex, makeRelease, MANIFEST_NAME, openSigningKey, releaseJson, sign, signedText } from "./release.js";
import { archiveName, bytesText, esc, notFound, page, releaseHtml } from "./html.js";
import { hostApi, linkJson, listApi, listPage, MOD_API, MOD_PATH, modApi, modPage } from "./list.js";
import { askForReview } from "./review.js";
import { revocationsApi } from "./revocations.js";
import { readZip, unpack, writeZip, ZipError } from "./zip.js";

export const MAX_ARCHIVE = 8 << 20;
export const MAX_UNPACKED = 32 << 20;
export const MAX_FILES = 256;
const UPLOADS_PER_AUTHOR = 20; // a day
const UPLOADS_PER_DAY = 200; // site-wide
const RESERVED = new Set(["local", "umitoo", "melvor", "mod", "mods", "admin", "api", "registry"]);
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz123456789"; // 32, so a byte maps evenly
const CODE_LENGTH = 10;
export const RELEASE_PATH = /^\/r\/([a-z1-9]{10})(\/download)?$/;
const RELEASE_API = /^\/api\/releases\/([a-z1-9]{10})$/;
const COMMIT = /^[0-9a-f]{40}$/;

export const archiveKey = (row) => `mods/${row.mod_id}/${row.version}/${row.upload_hash.slice(0, 16)}.zip`;
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const newCode = () => [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((b) => CODE_CHARS[b & 31]).join("");

// The registry's key, opened once per isolate.
let opened = null; // { text, signer }
async function signer(env) {
  const text = env.MODS_REGISTRY_KEY;
  if (!text) return null;
  if (opened?.text !== text) opened = { text, signer: await openSigningKey(text) };
  return opened.signer;
}

// The signed release.json of a release, from its file hashes. files: [[path, hash, size], …].
// null when the key isn't set.
export async function signedReleaseJson(env, { id, version, files }, reviewed) {
  const key = await signer(env);
  if (!key) return null;
  const hashes = new Map(files.map(([path, hash]) => [path, hash]));
  return releaseJson(await sign({ id, version, reviewed, manifest: hashes.get(MANIFEST_NAME), files: hashes }, key));
}

export async function serveMods(request, env, ctx, url) {
  const path = url.pathname;
  if (path === "/api/login/start") return loginStart(request, env);
  if (path === "/api/login/finish") return loginFinish(request, env, ctx);
  if (path === "/api/whoami") return whoami(request, env);
  if (path === "/api/logout") return logout(request, env);
  if (path === "/api/releases") return upload(request, env, url, ctx);
  if (path === "/api/revocations") return revocationsApi(request, env, await signer(env));
  if (path === "/api/mods") return listApi(request, env, url);
  if (path === "/api/host") return hostApi(request, env, url);
  if (MOD_API.test(path)) return modApi(request, env, url, MOD_API.exec(path)[1]);
  if (RELEASE_API.test(path)) return releaseApi(request, env, url, RELEASE_API.exec(path)[1]);
  if (path.startsWith("/api/")) return fail(404, "not found");
  if (path === "/logout") return browserLogout(request, env, url);
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  let response;
  const release = RELEASE_PATH.exec(path);
  if (path === "/robots.txt") response = new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  else if (path === "/") response = await listPage(env);
  else if (path === "/me") response = await mePage(request, env);
  else if (path === "/login") response = await browserLogin(request, env, url);
  else if (path === "/auth/github/callback") response = await browserCallback(request, env, ctx, url);
  else if (MOD_PATH.test(path)) response = await modPage(env, MOD_PATH.exec(path)[1]);
  else if (release) response = release[2] ? await download(env, ctx, release[1]) : await releasePage(env, release[1]);
  else response = notFound();
  if (request.method === "HEAD") return new Response(null, { status: response.status, headers: response.headers });
  return response;
}

// --- upload

export async function upload(request, env, url, ctx, now = Date.now()) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  const author = await authorOf(request, env, now);
  if (!author) return fail(401, "not signed in - run umitoo login");
  if (await limited(request, env, "upload")) return fail(429, "slow down - try again in a minute");
  if (!(await signer(env))) return fail(503, "the registry isn't set up yet");
  const commit = url.searchParams.get("commit") ?? "";
  if (!COMMIT.test(commit)) return fail(400, "commit must be the full hash of the commit this was built from");
  if (Number(request.headers.get("content-length")) > MAX_ARCHIVE) return fail(413, `the package is over ${MAX_ARCHIVE >> 20} MB`);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_ARCHIVE) return fail(413, `the package is over ${MAX_ARCHIVE >> 20} MB`);

  let entries, files;
  try {
    entries = readZip(body, { files: MAX_FILES, unpacked: MAX_UNPACKED }).sort((a, b) => ordinal(a.path, b.path));
    if (entries.some((e) => e.path === FILE_NAME)) return fail(400, `${FILE_NAME} is the registry's to write - send the package without it`);
    files = [];
    for (const entry of entries) files.push({ path: entry.path, bytes: await unpack(entry) });
  } catch (e) {
    if (e instanceof ZipError) return fail(400, `the package can't be read: ${e.message}`);
    throw e;
  }
  const modJson = files.find((f) => f.path === MANIFEST_NAME);
  if (!modJson) return fail(400, `no ${MANIFEST_NAME} in the package`);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(modJson.bytes);
  } catch {
    return fail(400, `${MANIFEST_NAME} is not UTF-8`);
  }
  const { manifest, problems } = readManifest(text, new Set(files.map((f) => f.path)));
  // the host's own release: whether this author may send one is settled below, by the prefix
  const isHost = manifest?.id === HOST_ID;
  if (isHost) problems.push(...checkHostFiles(files));
  else {
    if (manifest?.extensions.length && !author.trusted) problems.push("extensions: native code can't be reviewed, so the registry doesn't take it yet");
    problems.push(...checkFiles(files, author.trusted));
  }
  if (problems.length) return json({ error: "the package was refused", problems }, 422);

  const db = env.DB, nowS = Math.floor(now / 1000), { id, version } = manifest;
  const prefix = id.split(".")[0];
  const release = await makeRelease({ id, version, reviewed: false, files: files.map((f) => [f.path, f.bytes]) });
  const uploadHash = await hashHex(new TextEncoder().encode(signedText(release)));

  const [owner, existing, mine, all] = await db.batch([
    db.prepare("SELECT author_id FROM mod_owners WHERE prefix = ?").bind(prefix),
    db.prepare("SELECT mod_id, version, author_id, code, state, upload_hash FROM mod_releases WHERE mod_id = ? AND version = ?").bind(id, version),
    db.prepare("SELECT COUNT(*) AS n FROM mod_releases WHERE author_id = ? AND created_at > ?").bind(author.id, nowS - 86400),
    db.prepare("SELECT COUNT(*) AS n FROM mod_releases WHERE created_at > ?").bind(nowS - 86400),
  ]);
  // a reserved prefix is nobody's to claim: only the host's id, from the owner set by hand
  if (RESERVED.has(prefix) && !(isHost && owner.results[0]?.author_id === author.id)) return fail(403, `mod ids can't start with '${prefix}.'`);
  const taken = `'${prefix}.' belongs to another author - use a prefix of your own`;
  if (owner.results[0] && owner.results[0].author_id !== author.id) return fail(403, taken);
  const answer = (row, status) => json({ id, version, state: row.state, url: `${url.origin}/r/${row.code}`, files: files.length }, status);
  const same = (row) => (row.author_id === author.id && row.upload_hash === uploadHash && row.state !== "blocked"
    ? answer(row, 200)
    : fail(409, `${id} ${version} is already published, and a release is never replaced - raise the version`));
  if (existing.results[0]) return same(existing.results[0]);
  if (mine.results[0].n >= UPLOADS_PER_AUTHOR) return fail(429, "that's a lot of releases for one day - try again tomorrow");
  if (all.results[0].n >= UPLOADS_PER_DAY) return fail(429, "too many releases today - try again tomorrow");

  await db.prepare("INSERT OR IGNORE INTO mod_owners (prefix, author_id, created_at) VALUES (?, ?, ?)").bind(prefix, author.id, nowS).run();
  const claimed = (await db.prepare("SELECT author_id FROM mod_owners WHERE prefix = ?").bind(prefix).all()).results[0];
  if (claimed?.author_id !== author.id) return fail(403, taken);

  const archive = writeZip(entries);
  const row = {
    mod_id: id, version, author_id: author.id, state: "queued", upload_hash: uploadHash,
    files: JSON.stringify(files.map((f) => [f.path, release.files.get(f.path), f.bytes.length])),
  };
  await env.GAME_ASSETS.put(archiveKey(row), archive, { httpMetadata: { contentType: "application/zip" } });
  const signed = releaseJson(await sign(release, await signer(env)));
  for (let attempt = 0; attempt < 5; attempt++) {
    row.code = newCode();
    try {
      await db.prepare(
        `INSERT INTO mod_releases (mod_id, version, author_id, code, name, source, commit_sha, manifest, files, archive_hash, size, upload_hash, release_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, version, author.id, row.code, manifest.name?.trim() || id, manifest.source, commit, text, row.files, await hashHex(archive), archive.length, uploadHash, signed, nowS).run();
      console.log(JSON.stringify({ mods: "upload", id, version, author: author.login, code: row.code, bytes: archive.length }));
      // the automatic review starts now; the release is installable meanwhile, as unreviewed.
      // Not for the host: the review is made for reading a mod
      const asked = isHost ? Promise.resolve(false) : askForReview(env, row);
      if (ctx) ctx.waitUntil(asked); else await asked;
      return answer(row, 201);
    } catch {
      // the code was taken (try another), or the same version arrived twice at once
      const there = (await db.prepare("SELECT author_id, code, state, upload_hash FROM mod_releases WHERE mod_id = ? AND version = ?").bind(id, version).all()).results[0];
      if (there) return same(there);
    }
  }
  return fail(500, "couldn't save that - try again");
}

// --- a release's direct link

const SELECT = `SELECT r.*, a.login FROM mod_releases r JOIN mod_authors a ON a.id = r.author_id WHERE r.code = ?`;
const find = async (env, code) => (await env.DB.prepare(SELECT).bind(code).all()).results[0];

async function download(env, ctx, code) {
  const row = await find(env, code);
  if (!row || row.state === "blocked") return notFound(row && "this release was taken down");
  const object = await env.GAME_ASSETS.get(archiveKey(row));
  if (!object) return notFound();
  const entries = readZip(new Uint8Array(await object.arrayBuffer()));
  const archive = writeZip([...entries, { path: FILE_NAME, bytes: new TextEncoder().encode(row.release_json) }]);
  const counted = env.DB.prepare("UPDATE mod_releases SET downloads = downloads + 1 WHERE code = ?").bind(code).run().catch(() => {});
  if (ctx) ctx.waitUntil(counted); else await counted;
  return new Response(archive, {
    headers: {
      "content-type": "application/zip", "content-disposition": `attachment; filename="${archiveName(row)}"`,
      "content-length": String(archive.length), "cache-control": "no-store", "x-robots-tag": "noindex, nofollow",
    },
  });
}

async function releasePage(env, code) {
  const row = await find(env, code);
  if (!row || row.state === "blocked") return notFound(row && "this release was taken down");
  const listed = row.state === "approved" && row.mod_id !== HOST_ID ? `<p class="small"><a href="/m/${row.mod_id}">every version of ${esc(row.name)}</a></p>` : "";
  return page(row.name, releaseHtml(row, listed));
}

// The release behind a direct link, as JSON. A blocked one is as gone here as its page.
async function releaseApi(request, env, url, code) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const row = await find(env, code);
  if (!row || row.state === "blocked") return fail(404, row ? "this release was taken down" : "not found");
  const response = json(linkJson(row, url.origin));
  response.headers.set("cache-control", "no-store");
  return response;
}

export { archiveName, bytesText, MODS_SITE };
