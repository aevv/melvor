// The revocation list of the mod registry: what switches off copies of a release that
// are already installed.
// Taking a release's link down (block) stops new downloads; this is what reaches the
// copies people have. The host fetches it at start and keeps the newest it has seen, and
// the manager will with its update checks. The reader on that side, and the description
// of the format, is modding/core/Revocations.cs: the two must agree byte for byte on the
// signed text (tools/test-mod-release.mjs checks this copy against the host's own code).
//
//   GET /api/revocations  ->
//   {
//     "schema": 1,
//     "issued": 1763700000,            unix seconds: a reader keeps the newest list it has seen
//     "revoked": [
//       { "what": "release", "id": "a.b", "version": "1.0.0", "reason": "…" },
//       { "what": "review",  "id": "a.c", "version": "2.1.0", "reason": "…" }
//     ],
//     "key": "<key id>", "signature": "<base64>"
//   }
//
// what: "release" - every copy of that version is switched off (the release is blocked).
//       "review"  - a copy whose release.json says "reviewed" counts as unreviewed: the
//                   release was approved once and isn't now. Its files are the same ones
//                   the registry still hands out as unreviewed, so it still loads, marked.
// The list is worked out from the queue's state each time it is asked for, so putting a
// release back (requeue, approve) takes its entry off again. Nothing in release.json
// changes for any of this.
//
// What is signed is a text made from the fields, as for a release (release.js), with a
// first line of its own so neither can pass for the other:
//
//     umitoo revocations 1
//     issued 1763700000
//     revoked release a.b 1.0.0 <reason, to the end of the line>
//     revoked review a.c 2.1.0 <reason>
//
// The reason of a blocked release is the note typed when it was blocked (the review
// queue says so beside the box), so players are told why.
import { fail, json } from "./auth.js";
import { isId, isVersion } from "./manifest.js";
import { isBase64, isOneLine, signText, verifyText } from "./release.js";

export const CURRENT_SCHEMA = 1;
export const KINDS = ["release", "review"];
const MAX_REASON = 200;
const TAKEN_DOWN = "taken down by the registry";
const WITHDRAWN = "the registry withdrew its review";

export class RevocationsError extends Error {}
const bad = (message) => { throw new RevocationsError(message); };

function checked(list) {
  if (!Number.isSafeInteger(list.issued) || list.issued < 1) bad("issued must be a whole number of seconds");
  for (const e of list.revoked) {
    if (!KINDS.includes(e.what)) bad(`'${e.what}' must be release or review`);
    if (!isId(e.id) || !isVersion(e.version)) bad(`'${e.id} ${e.version}' is not a mod's id and version`);
    if (!isOneLine(e.reason)) bad("a reason must be one line of text");
  }
  return list;
}

export function signedText(list) {
  checked(list);
  let text = `umitoo revocations ${CURRENT_SCHEMA}\nissued ${list.issued}\n`;
  for (const e of list.revoked) text += `revoked ${e.what} ${e.id} ${e.version} ${e.reason}\n`;
  return text;
}

export async function sign(list, signer) {
  list.signature = await signText(signedText(list), signer);
  list.key = signer.id;
  return list;
}

// The file's text. The layout is not signed.
export function revocationsJson(list) {
  const s = JSON.stringify;
  const entries = list.revoked.map((e) => `    { "what": ${s(e.what)}, "id": ${s(e.id)}, "version": ${s(e.version)}, "reason": ${s(e.reason)} }`);
  const lines = [`  "schema": ${CURRENT_SCHEMA}`, `  "issued": ${list.issued}`, `  "revoked": [${entries.length ? `\n${entries.join(",\n")}\n  ` : ""}]`];
  if (list.key != null) lines.push(`  "key": ${s(list.key)}`);
  if (list.signature != null) lines.push(`  "signature": ${s(list.signature)}`);
  return `{\n${lines.join(",\n")}\n}\n`;
}

// Strict, every field checked (Revocations.Parse). Throws RevocationsError.
export function parseRevocations(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch (e) {
    bad("not JSON: " + e.message);
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) bad("not a JSON object");
  if (!Number.isInteger(root.schema) || root.schema < 1) bad("schema must be a whole number, 1 or more");
  if (root.schema > CURRENT_SCHEMA) bad(`schema ${root.schema} is newer than this understands (${CURRENT_SCHEMA})`);
  if (!Array.isArray(root.revoked)) bad("revoked must be a list");
  if (typeof root.key !== "string" || !isBase64(root.signature)) bad("key and signature are required");
  const revoked = root.revoked.map((e) => (e && typeof e === "object" ? { what: e.what, id: e.id, version: e.version, reason: e.reason } : bad("an entry of revoked must be an object")));
  return checked({ issued: root.issued, revoked, key: root.key, signature: root.signature });
}

// null when the list is signed by one of the trusted public keys, or what is wrong.
export const verify = (list, trusted) => verifyText(signedText(list), list.key, list.signature, trusted);

// What a reader does with a release: { what, reason } of the entry that applies, or null.
// reviewed: what the copy's release.json says.
export function find(list, id, version, reviewed) {
  const of = (what) => list.revoked.find((e) => e.what === what && e.id === id && e.version === version);
  return of("release") ?? (reviewed ? of("review") : null) ?? null;
}

const oneLine = (text) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, MAX_REASON).trim();

// The entries the queue's state means now: every blocked release, and every release that
// was approved once and isn't any more.
export async function revokedNow(env) {
  const found = await env.DB.prepare(
    "SELECT mod_id, version, state, note FROM mod_releases WHERE state = 'blocked' OR (was_approved = 1 AND state <> 'approved') ORDER BY mod_id, created_at, version",
  ).all();
  return found.results.map((r) => (r.state === "blocked"
    ? { what: "release", id: r.mod_id, version: r.version, reason: oneLine(r.note) || TAKEN_DOWN }
    : { what: "review", id: r.mod_id, version: r.version, reason: WITHDRAWN }));
}

// signer: the registry's key, opened (registry.js).
export async function revocationsApi(request, env, signer, now = Date.now()) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  if (!signer) return fail(503, "the registry isn't set up yet");
  const list = await sign({ issued: Math.floor(now / 1000), revoked: await revokedNow(env) }, signer);
  const response = json({});
  return new Response(revocationsJson(list), { headers: { "content-type": response.headers.get("content-type"), "cache-control": "public, max-age=300" } });
}
