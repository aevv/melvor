// release.json for the mod registry: the JavaScript copy of modding/core/Release.cs and
// Signing.cs. The host
// reads what this writes, so the two must agree byte for byte on the signed text; the
// header of Release.cs is the description of the file and of that text, and
// tools/test-mod-release.mjs checks this copy against the example in the host's unit
// checks and (with --cli) against the host's own code in both directions.
//
// Used by registry.js. It needs only WebCrypto, so it runs in the Worker and Node.
//
//   signedText(release)            the text a signature is over (Release.SignedText)
//   makeRelease({id, version, reviewed, files})   files: path -> bytes
//   openSigningKey(text)           the registry's key, from the secret (see below)
//   sign(release, signer)          sets key and signature
//   releaseJson(release)           the file's text
//   parseRelease(text)             strict, every field checked (Release.Parse)
//   verify(release, trusted)       signature only: the files are the reader's to hash
//   signText, verifyText, isBase64 the same signing over any text (revocations.js)
//
// A release here is { id, version, reviewed, manifest, files, key?, signature? } with
// `files` a Map of path -> SHA-256 in hex, kept in the order the host signs in. It is a
// Map and not an object on purpose: an object would put a file named "10" before "A.dll"
// whatever order it was given, and has a "__proto__".
//
// The key: the secret is the content of a key file as `umitoo keygen` writes it,
// { "umitooKey": 1, "public": "<base64, 65 bytes>", "private": "<base64, 32 bytes>" },
// so the file goes to `wrangler secret put` as it is.

export const FILE_NAME = "release.json";
export const MANIFEST_NAME = "mod.json";
export const CURRENT_SCHEMA = 1;

const HASH = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/; // .NET's char.IsControl
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const SIGNING = { name: "ECDSA", hash: "SHA-256" };
const PUBLIC_SIZE = 65;
const SIGNATURE_SIZE = 64;

export class ReleaseError extends Error {}
const fail = (message) => { throw new ReleaseError(message); };

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromBase64(text) {
  // as strict as .NET's Convert.FromBase64String, which the host reads with
  if (typeof text !== "string" || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export const isBase64 = (text) => fromBase64(text) != null;
export const isOneLine = (value) => typeof value === "string" && value !== "" && !CONTROL.test(value);

export async function hashHex(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

// A path a release may list (Release.IsPath): relative, "/" separated, nothing that
// leaves the directory or breaks a line. A drive letter is refused as well: the host on
// Windows calls "C:x" rooted, and a release has to pass on both systems.
export function isPath(path) {
  return typeof path === "string" && path !== "" && !path.includes("\\") && !CONTROL.test(path) && !/^[A-Za-z]:/.test(path)
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

// The host's order is .NET's ordinal one: by UTF-16 code unit, which is what < does on
// JavaScript strings (and not what localeCompare does).
const ordinal = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (files) => [...files].sort((a, b) => ordinal(a[0], b[0]));

// A line of the signed text can't hold a line end, or the fields could be forged.
const oneLine = (what, value) =>
  typeof value === "string" && value !== "" && !CONTROL.test(value) ? value : fail(`${what} must be one line of text`);

export function signedText(release) {
  let text = `umitoo release ${CURRENT_SCHEMA}\n`;
  text += `id ${oneLine("id", release.id)}\n`;
  text += `version ${oneLine("version", release.version)}\n`;
  text += `review ${release.reviewed ? "reviewed" : "unreviewed"}\n`;
  text += `manifest ${release.manifest}\n`;
  for (const [path, hash] of sorted(release.files)) text += `file ${hash} ${path}\n`;
  return text;
}

// The unsigned release of a mod's files (Release.Make). `files` is a Map, or a list of
// pairs, of path -> bytes, mod.json among them and release.json not.
export async function makeRelease({ id, version, reviewed, files }) {
  oneLine("id", id);
  oneLine("version", version);
  const hashes = new Map();
  for (const [path, bytes] of files) {
    if (!isPath(path) || path === FILE_NAME) fail(`a file's name can't be in a release: ${path}`);
    if (hashes.has(path)) fail(`${path} is there twice`);
    hashes.set(path, await hashHex(bytes));
  }
  if (!hashes.has(MANIFEST_NAME)) fail(`a release needs a ${MANIFEST_NAME}`);
  return { id, version, reviewed: !!reviewed, manifest: hashes.get(MANIFEST_NAME), files: new Map(sorted(hashes)) };
}

// A key's id is the first 8 bytes of its public key's SHA-256, in hex.
export async function keyId(publicBytes) {
  return (await hashHex(publicBytes)).slice(0, 16);
}

async function openPublicKey(base64) {
  const bytes = fromBase64(typeof base64 === "string" ? base64.trim() : base64);
  if (!bytes || bytes.length !== PUBLIC_SIZE || bytes[0] !== 4) fail(`a public key is ${PUBLIC_SIZE} bytes in base64, starting with 04`);
  try {
    return { id: await keyId(bytes), key: await crypto.subtle.importKey("raw", bytes, ECDSA, false, ["verify"]), bytes };
  } catch {
    fail("the public key is not a point on P-256");
  }
}

// The registry's key, from the text of a key file. Refuses a file whose halves are not a
// pair, as SigningKey does.
export async function openSigningKey(text) {
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    file = null;
  }
  if (file?.umitooKey !== 1) fail("not a umitoo key file");
  const pub = await openPublicKey(file.public);
  const d = fromBase64(file.private);
  if (!d || d.length !== 32) fail("a private key is 32 bytes in base64");
  const jwk = { kty: "EC", crv: "P-256", d: toBase64Url(d), x: toBase64Url(pub.bytes.slice(1, 33)), y: toBase64Url(pub.bytes.slice(33)) };
  const mismatch = "the key file's public half doesn't belong to its private half";
  let key;
  try {
    key = await crypto.subtle.importKey("jwk", jwk, ECDSA, false, ["sign"]);
  } catch {
    fail(mismatch);
  }
  const probe = new TextEncoder().encode("umitoo");
  const signed = await crypto.subtle.sign(SIGNING, key, probe);
  if (!(await crypto.subtle.verify(SIGNING, pub.key, signed, probe))) fail(mismatch);
  return { id: pub.id, public: toBase64(pub.bytes), key };
}

// A signature over a text: 64 bytes, r then s, in base64, which is what WebCrypto writes
// and what the host reads. Shared with the revocation list (revocations.js).
export async function signText(text, signer) {
  return toBase64(new Uint8Array(await crypto.subtle.sign(SIGNING, signer.key, new TextEncoder().encode(text))));
}

// Whether a text was signed by the trusted key (base64 public keys) with this id. Returns
// null when it was, or what is wrong, in the host's words.
export async function verifyText(text, keyName, signature, trusted) {
  const keys = await Promise.all(trusted.map(openPublicKey));
  const key = keys.find((k) => k.id === keyName);
  if (!key) return `signed with a key this doesn't trust (${keyName})`;
  const bytes = fromBase64(signature);
  const good = bytes?.length === SIGNATURE_SIZE && await crypto.subtle.verify(SIGNING, key.key, bytes, new TextEncoder().encode(text));
  return good ? null : "the signature doesn't match: the file was changed after signing";
}

// Signs in place and returns the release.
export async function sign(release, signer) {
  release.signature = await signText(signedText(release), signer);
  release.key = signer.id;
  return release;
}

// The file's text, laid out as Release.ToJson does (the layout is not signed).
export function releaseJson(release) {
  const s = JSON.stringify;
  const lines = [
    `  "schema": ${CURRENT_SCHEMA}`,
    `  "id": ${s(release.id)}`,
    `  "version": ${s(release.version)}`,
    `  "review": ${s(release.reviewed ? "reviewed" : "unreviewed")}`,
    `  "manifest": ${s(release.manifest)}`,
    `  "files": {\n${sorted(release.files).map(([path, hash]) => `    ${s(path)}: ${s(hash)}`).join(",\n")}\n  }`,
  ];
  if (release.key != null) lines.push(`  "key": ${s(release.key)}`);
  if (release.signature != null) lines.push(`  "signature": ${s(release.signature)}`);
  return `{\n${lines.join(",\n")}\n}\n`;
}

// Strict, every field checked (Release.Parse). A signed file: `key` and `signature` are
// required. Throws ReleaseError. One difference from the host: a path written twice is
// refused there and the later one wins here (JSON.parse never shows the first).
export function parseRelease(text) {
  let root;
  try {
    root = JSON.parse(text);
  } catch (e) {
    fail("not JSON: " + e.message);
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) fail("not a JSON object");
  const own = (object, name) => (Object.hasOwn(object, name) ? object[name] : undefined);
  const str = (name) => (typeof own(root, name) === "string" ? root[name] : fail(`${name} is missing or not text`));

  const schema = own(root, "schema");
  if (!Number.isInteger(schema) || schema < 1) fail("schema must be a whole number, 1 or more");
  if (schema > CURRENT_SCHEMA) fail(`schema ${schema} is newer than this understands (${CURRENT_SCHEMA})`);
  const review = str("review");
  if (review !== "reviewed" && review !== "unreviewed") fail(`review '${review}' must be reviewed or unreviewed`);
  const manifest = str("manifest");
  if (!HASH.test(manifest)) fail("manifest must be a SHA-256 in lower-case hex");

  const listed = own(root, "files");
  if (!listed || typeof listed !== "object" || Array.isArray(listed)) fail("files must be an object of path: hash");
  const files = new Map();
  for (const path of Object.keys(listed)) {
    if (!isPath(path) || path === FILE_NAME) fail(`files: '${path}' must be a path inside the mod's directory`);
    if (typeof listed[path] !== "string" || !HASH.test(listed[path])) fail(`files: ${path} must have a SHA-256 in lower-case hex`);
    files.set(path, listed[path]);
  }
  const signature = str("signature");
  if (!fromBase64(signature)) fail("signature must be base64");
  return {
    id: oneLine("id", str("id")), version: oneLine("version", str("version")), reviewed: review === "reviewed",
    manifest, files: new Map(sorted(files)), key: str("key"), signature,
  };
}

// Whether a release is signed by one of the trusted public keys (base64, as in
// TrustedKeys.Registry). Returns null when it is, or what is wrong, in the host's words.
// The signature only: whether the files are the ones listed is for whoever has them.
export async function verify(release, trusted) {
  return verifyText(signedText(release), release.key, release.signature, trusted);
}
