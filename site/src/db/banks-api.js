// Bank layouts: the endpoints that take input from visitors.
//   POST /api/banks               {config: "<long string>", code?: "<cloud code>"} -> {id, url}
//   GET  /api/banks/lookup?code=  cloud code -> {config: "<long string>"}
//   POST /api/banks/<id>/copied   counts a copy
// Pages are in banks.js; the format and its checks are in public/bank-config.js.
//
// Every submission is decoded and validated here, whatever the browser previewed, and
// stored as canonical JSON. Nothing is ever written to the game's server: a cloud code is
// only read, with getBankConfigurationFromShareCode (the game's own call for its import
// box: BankConfigurationView.ImportLineEditTextChangedHandler, RPC names in a/V.cs).
//
// Limits:
// - per visitor: the BANK_WRITE and BANK_LOOKUP rate limiters (wrangler.jsonc)
// - site-wide: PUBLISH_PER_DAY layouts a day, LOOKUPS_PER_HOUR requests to the game's
//   server an hour (so walking through codes gets nowhere)
// - a cloud code's answer is kept in bank_lookups and reused (see FRESH_S)
// - any reply from the game's server other than a layout or its two "no such code" errors
//   stops lookups for an hour, as the live counts poller does (presence.js)
// Cloud codes are off unless the var BANK_CLOUD_LOOKUP is "on".
import { BankConfigError, LIMITS, decode, encode, isCloudCode, localId } from "../../public/bank-config.js";
import { dropSession, nakamaConfigured, nakamaRpc, nakamaSession, readState, setState } from "../nakama.js";
import { BANK_ID, cloudLookupOn } from "./banks.js";

const MAX_BODY = LIMITS.string + 1000;
const PUBLISH_PER_DAY = 500;
const LOOKUPS_PER_HOUR = 60;
const BACKOFF_S = 3600;
const PREVIEW_ITEMS = 8;
// How long a stored answer for a cloud code is reused. A code's owner can update or delete
// it, and a code that doesn't exist yet may be created.
const FRESH_S = { found: 86400, deleted: 86400, invalid: 86400, missing: 3600 };
const ID_CHARS = "abcdefghjkmnpqrstuvwxyz123456789"; // 32, so a byte maps evenly

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (status, error) => json({ error }, status);

async function limited(limiter, key) {
  if (!limiter) return false; // not bound (tests, old local state)
  try {
    return !(await limiter.limit({ key })).success;
  } catch {
    return false;
  }
}

const visitor = (request) => request.headers.get("cf-connecting-ip") ?? "local";

export async function banksApi(request, env, url, now = Date.now()) {
  const nowS = Math.floor(now / 1000);
  const path = url.pathname;
  if (path === "/api/banks") return request.method === "POST" ? publish(request, env, nowS) : notAllowed("POST");
  if (path === "/api/banks/lookup") return request.method === "GET" ? lookup(request, env, url, nowS) : notAllowed("GET");
  const copied = /^\/api\/banks\/([^/]+)\/copied$/.exec(path);
  if (copied && BANK_ID.test(copied[1])) return request.method === "POST" ? countCopy(request, env, copied[1]) : notAllowed("POST");
  return fail(404, "not found");
}

const notAllowed = (allow) => new Response("Method Not Allowed", { status: 405, headers: { allow } });

// The request body as text, or null once it passes MAX_BODY.
async function bodyText(request) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => ID_CHARS[b & 31]).join("");

async function publish(request, env, nowS) {
  const db = env.DB;
  if (await limited(env.BANK_WRITE, `publish:${visitor(request)}`)) return fail(429, "slow down - try again in a minute");
  const text = await bodyText(request);
  if (text === null) return fail(413, "too long to be a bank configuration");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "bad request");
  }
  if (!body || typeof body.config !== "string") return fail(400, "bad request");
  let config;
  try {
    config = await decode(body.config);
  } catch (e) {
    if (e instanceof BankConfigError) return fail(400, e.message);
    throw e;
  }
  const canonical = JSON.stringify(config);
  const hash = await sha256(canonical);
  const [existing, recent] = await db.batch([
    db.prepare("SELECT id, hidden FROM bank_configs WHERE hash = ?").bind(hash),
    db.prepare("SELECT COUNT(*) AS n FROM bank_configs WHERE created_at > ?").bind(nowS - 86400),
  ]);
  const done = (row) => (row.hidden ? fail(403, "this layout was taken down") : json({ id: row.id, url: `/banks/${row.id}` }));
  if (existing.results[0]) return done(existing.results[0]);
  if (recent.results[0].n >= PUBLISH_PER_DAY) return fail(429, "too many layouts published today - try again tomorrow");

  // The cloud code is recorded only if the site itself got this same layout from it.
  let shareCode = null;
  if (typeof body.code === "string" && isCloudCode(body.code)) {
    const seen = (await db.prepare("SELECT config FROM bank_lookups WHERE code = ? AND status = 'found'").bind(body.code).all()).results[0];
    if (seen?.config === canonical) shareCode = body.code;
  }
  const preview = [...new Set(config.ItemsInOrder.map((it) => localId(it.Id)).filter(Boolean))].slice(0, PREVIEW_ITEMS);
  await db
    .prepare(
      `INSERT INTO bank_configs (id, hash, name, config, tabs, items, preview, share_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING`,
    )
    .bind(newId(), hash, config.DisplayName, canonical, config.BankTabsInOrder.length, config.ItemsInOrder.length, JSON.stringify(preview), shareCode, nowS)
    .run();
  // Read it back: two people publishing the same layout at once get the same page.
  return done((await db.prepare("SELECT id, hidden FROM bank_configs WHERE hash = ?").bind(hash).all()).results[0]);
}

async function countCopy(request, env, id) {
  if (!(await limited(env.BANK_WRITE, `copied:${id}:${visitor(request)}`))) {
    await env.DB.prepare("UPDATE bank_configs SET copies = copies + 1 WHERE id = ? AND hidden = 0").bind(id).run();
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

const LOOKUP_ERRORS = {
  missing: [404, "that cloud code doesn't exist"],
  deleted: [404, "that cloud code was deleted"],
  invalid: [422, "that cloud code isn't a layout this site can read"],
};
const OFF = "cloud codes don't work here yet - paste the long string instead (copy to clipboard in game)";
const DOWN = "can't look up cloud codes right now - paste the long string instead (copy to clipboard in game)";

async function lookup(request, env, url, nowS) {
  const db = env.DB;
  if (!cloudLookupOn(env) || !nakamaConfigured(env)) return fail(503, OFF);
  const code = url.searchParams.get("code") ?? "";
  if (!isCloudCode(code)) return fail(400, "not a cloud code");
  const answer = async (status, canonical) => (status === "found" ? json({ config: await encode(JSON.parse(canonical)) }) : fail(...LOOKUP_ERRORS[status]));

  const known = (await db.prepare("SELECT status, config, checked_at FROM bank_lookups WHERE code = ?").bind(code).all()).results[0];
  if (known && known.checked_at + FRESH_S[known.status] > nowS) return answer(known.status, known.config);

  if (await limited(env.BANK_LOOKUP, visitor(request))) return fail(429, "slow down - try again in a minute");
  const [state, recent] = await Promise.all([readState(db), db.prepare("SELECT COUNT(*) AS n FROM bank_lookups WHERE checked_at > ?").bind(nowS - 3600).all()]);
  // The poller's back-off counts too: it means the game's server is having trouble.
  if (Math.max(Number(state.get("bank_backoff_until") ?? 0), Number(state.get("backoff_until") ?? 0)) > nowS) return fail(503, DOWN);
  if (recent.results[0].n >= LOOKUPS_PER_HOUR) return fail(429, "too many cloud codes looked up this hour - paste the long string instead");

  const backOff = async (why, extra = []) => {
    console.warn(`bank lookup: ${why}; backing off for ${BACKOFF_S}s`);
    await db.batch([setState(db, "bank_backoff_until", nowS + BACKOFF_S), ...extra]);
    return fail(503, DOWN);
  };
  const store = async (status, canonical = null) => {
    await db
      .prepare("INSERT INTO bank_lookups (code, status, config, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET status = excluded.status, config = excluded.config, checked_at = excluded.checked_at")
      .bind(code, status, canonical, nowS)
      .run();
    return answer(status, canonical);
  };

  let session;
  try {
    session = await nakamaSession(env, state, nowS);
  } catch (e) {
    return backOff(e.message);
  }
  let r;
  try {
    r = await nakamaRpc(env, session, "getBankConfigurationFromShareCode", { shareCode: code });
  } catch (e) {
    return backOff(`request failed (${e.message})`);
  }
  if (r.status === 404) {
    const message = await r.json().then((b) => b?.message, () => null);
    if (message === "Share code does not exist") return store("missing");
    if (message === "Share code was deleted") return store("deleted");
    return backOff("unexpected 404");
  }
  if (!r.ok) return backOff(`lookup failed (${r.status})`, r.status === 401 ? [dropSession(db)] : []);
  let string;
  try {
    string = JSON.parse((await r.json()).payload).configuration;
  } catch {}
  if (typeof string !== "string") return backOff("unexpected reply");
  try {
    return store("found", JSON.stringify(await decode(string)));
  } catch (e) {
    if (e instanceof BankConfigError) return store("invalid");
    throw e;
  }
}
