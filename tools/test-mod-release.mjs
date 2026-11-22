// Checks for the registry's release.json code (site/src/mods/release.js), the JavaScript
// copy of modding/core/Release.cs and Signing.cs: the signed text against the exact
// example in the host's unit checks (modding/tests/Program.cs, "the signed text is as
// documented"), keys, signing, parsing and what is refused.
// Usage: node tools/test-mod-release.mjs [--cli]
// Needs no game files and no key file: it makes its own keys. With --cli it also runs the
// host's own code (modding/umitoo, built by modding/build.sh --host) on a mod directory:
// a release signed here must pass `umitoo verify`, and one signed by `umitoo sign` must
// pass here. Run that after touching Release.cs, Signing.cs or release.js.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  hashHex, isPath, keyId, makeRelease, openSigningKey, parseRelease, releaseJson, ReleaseError, sign, signedText, verify,
} from "../site/src/mods/release.js";
import * as rev from "../site/src/mods/revocations.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n     ${detail}`}`);
};
const refused = async (fn) => {
  try {
    await fn();
    return null;
  } catch (e) {
    if (e instanceof ReleaseError) return e.message;
    throw e;
  }
};
const bytes = (text) => new TextEncoder().encode(text);
const sha = (text) => createHash("sha256").update(text).digest("hex");
const b64 = (url) => Buffer.from(url, "base64url").toString("base64");

// A key file as `umitoo keygen` writes one.
async function keyFile() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return JSON.stringify({ umitooKey: 1, public: pub.toString("base64"), private: b64(jwk.d) }, null, 2) + "\n";
}

// --- the host's example
const MOD_JSON = `{ "schema": 1, "id": "a.b", "version": "1.0.0", "assembly": "A.dll" }`;
const example = new Map([["mod.json", bytes(MOD_JSON)], ["data/items.json", bytes("{}")], ["A.dll", bytes("code")]]);
const CODE = "5694d08a2e53ffcae0c3103e5ad6f6076abd960eb1f8a56577040bc1028f702b"; // the constant in the host's check
const EMPTY = "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
check("hashes are SHA-256 in lower-case hex", (await hashHex(bytes("code"))) === CODE && sha("{}") === EMPTY);

const release = await makeRelease({ id: "a.b", version: "1.0.0", reviewed: true, files: example });
check("a release lists every file in ordinal order", [...release.files.keys()].join(" ") === "A.dll data/items.json mod.json"
  && release.manifest === sha(MOD_JSON));
const expected = `umitoo release 1\nid a.b\nversion 1.0.0\nreview reviewed\nmanifest ${sha(MOD_JSON)}\n`
  + `file ${CODE} A.dll\nfile ${EMPTY} data/items.json\nfile ${sha(MOD_JSON)} mod.json\n`;
check("the signed text is as documented", signedText(release) === expected, signedText(release));
check("unreviewed is written out", signedText({ ...release, reviewed: false }).includes("\nreview unreviewed\n"));

// --- order: .NET's ordinal order is by UTF-16 code unit, which is not UTF-8 byte order
// (an astral character sorts before U+E000 here, after it in bytes) and not the order an
// object's keys come back in ("10" would come first)
const awkward = ["mod.json", "b", "B", "10", "9", "a b.txt", "é", "\ue000", "\u{1f600}", "data/z", "data-1"];
const mixed = await makeRelease({ id: "a.b", version: "1.0.0", files: awkward.map((p) => [p, bytes(p)]) });
const want = ["10", "9", "B", "a b.txt", "b", "data-1", "data/z", "mod.json", "é", "\u{1f600}", "\ue000"];
check("paths are in UTF-16 ordinal order", [...mixed.files.keys()].join("|") === want.join("|"), [...mixed.files.keys()].join("|"));
check("the text and the file keep that order",
  signedText(mixed).split("\n").filter((l) => l.startsWith("file ")).map((l) => l.slice(70)).join("|") === want.join("|")
  && [...parseRelease(releaseJson({ ...mixed, key: "k", signature: "AAAA" })).files.keys()].join("|") === want.join("|"));

// --- paths
const good = ["a", "a/b.c", ".hidden", "a b", "é", "..a", "a..", "C/x"];
const bad = ["", "/a", "a/", "a//b", ".", "..", "a/../b", "a/./b", "a\\b", "a\nb", "a\u0085b", "a\u007fb", "C:x", "c:/x", 5, null];
check("paths that may be listed", good.every(isPath), good.filter((p) => !isPath(p)).join(" "));
check("paths that may not", !bad.some(isPath), bad.filter(isPath).map(String).join(" "));
const made = (change) => refused(() => makeRelease({ id: "a.b", version: "1.0.0", files: example, ...change }));
check("release.json can't list itself", (await made({ files: [...example, ["release.json", bytes("")]] }))?.includes("release.json"));
check("a path that leaves the directory is refused", (await made({ files: [...example, ["../x", bytes("")]] })) != null);
check("a file given twice is refused", (await made({ files: [...example, ["A.dll", bytes("")]] }))?.includes("twice"));
check("a release needs a mod.json", (await made({ files: [["A.dll", bytes("")]] }))?.includes("mod.json"));
check("an id or version can't hold a line end (it would forge a line of the signed text)",
  (await made({ id: "a.b\nreview reviewed" })) != null && (await made({ version: "1.0.0\nfile x" })) != null && (await made({ version: "" })) != null
  && (await refused(() => signedText({ ...release, id: "a\nb" }))) != null);

// --- keys and signatures
const fileA = await keyFile(), fileB = await keyFile();
const key = await openSigningKey(fileA), other = await openSigningKey(fileB);
const pubBytes = Buffer.from(key.public, "base64");
check("a key's id is the first 8 bytes of its public key's SHA-256",
  key.id === createHash("sha256").update(pubBytes).digest("hex").slice(0, 16) && key.id === (await keyId(pubBytes)) && key.id !== other.id);
check("the public half comes back as the key file has it", key.public === JSON.parse(fileA).public);
const crossed = JSON.stringify({ ...JSON.parse(fileA), public: JSON.parse(fileB).public });
check("a key file whose halves are not a pair is refused", (await refused(() => openSigningKey(crossed)))?.includes("doesn't belong"));
check("what is not a key file is refused",
  (await refused(() => openSigningKey("{}"))) != null && (await refused(() => openSigningKey("nope"))) != null
  && (await refused(() => openSigningKey(JSON.stringify({ umitooKey: 1, public: "AAAA", private: "AAAA" })))) != null
  && (await refused(() => openSigningKey(JSON.stringify({ ...JSON.parse(fileA), private: "AAAA" })))) != null);

await sign(release, key);
check("a signature is 64 bytes in base64, with the key's id", Buffer.from(release.signature, "base64").length === 64 && release.key === key.id);
const trusted = [other.public, key.public];
check("a signed release verifies", (await verify(release, trusted)) === null, String(await verify(release, trusted)));
check("not with a key that isn't trusted", (await verify(release, [other.public]))?.includes("doesn't trust"));

const text = releaseJson(release);
const read = parseRelease(text);
check("the file reads back the same", releaseJson(read) === text && (await verify(read, trusted)) === null);
check("the file is laid out as the host writes it", text.startsWith(`{\n  "schema": 1,\n  "id": "a.b",\n  "version": "1.0.0",\n  "review": "reviewed",\n  "manifest": "`)
  && text.includes(`  "files": {\n    "A.dll": "${CODE}",\n    "data/items.json": "${EMPTY}",\n`) && text.endsWith(`"\n}\n`) && JSON.parse(text).key === key.id);
const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text)).reverse()));
check("the JSON's order and spacing don't matter", (await verify(parseRelease(reordered), trusted)) === null);

const edited = async (change) => {
  const copy = parseRelease(text);
  change(copy);
  return verify(copy, trusted);
};
const mismatch = (problem) => problem?.includes("signature doesn't match") === true;
check("unreviewed can't be edited to reviewed", mismatch(await edited((r) => { r.reviewed = !r.reviewed; })));
check("a hash can't be edited", mismatch(await edited((r) => r.files.set("A.dll", EMPTY))));
check("a file can't be added, taken out or renamed", mismatch(await edited((r) => r.files.set("B.dll", EMPTY)))
  && mismatch(await edited((r) => r.files.delete("A.dll")))
  && mismatch(await edited((r) => { r.files.delete("A.dll"); r.files.set("a.dll", CODE); })));
check("the id, version and manifest are signed", mismatch(await edited((r) => { r.id = "a.c"; }))
  && mismatch(await edited((r) => { r.version = "1.0.1"; })) && mismatch(await edited((r) => { r.manifest = EMPTY; })));
check("an empty or short signature fails", mismatch(await edited((r) => { r.signature = Buffer.alloc(64).toString("base64"); }))
  && mismatch(await edited((r) => { r.signature = "AAAA"; })));
const resigned = await sign(parseRelease(text), other);
check("signed again with another key, it names that key", resigned.key === other.id && (await verify(resigned, [key.public]))?.includes("doesn't trust"));

// --- parsing
const parsed = (change) => refused(() => {
  const object = JSON.parse(text);
  change(object);
  return parseRelease(JSON.stringify(object));
});
const cases = [
  ["a newer schema", (o) => { o.schema = 2; }], ["a schema that isn't a whole number", (o) => { o.schema = 1.5; }],
  ["no schema", (o) => { delete o.schema; }], ["a review that is neither word", (o) => { o.review = "ok"; }],
  ["a manifest that isn't a hash", (o) => { o.manifest = CODE.toUpperCase(); }], ["files as a list", (o) => { o.files = []; }],
  ["a path out of the directory", (o) => { o.files["../x"] = CODE; }], ["release.json in files", (o) => { o.files["release.json"] = CODE; }],
  ["a file with no hash", (o) => { o.files["A.dll"] = 1; }], ["no signature", (o) => { delete o.signature; }],
  ["a signature that isn't base64", (o) => { o.signature = "not base64!"; }], ["no key", (o) => { delete o.key; }],
  ["an id that isn't text", (o) => { o.id = 5; }], ["a version with a line end", (o) => { o.version = "1\n2"; }],
];
for (const [name, change] of cases) check(`refused: ${name}`, (await parsed(change)) != null);
check("refused: not JSON, not an object", (await refused(() => parseRelease("{"))) != null && (await refused(() => parseRelease("[]"))) != null
  && (await refused(() => parseRelease("null"))) != null);
check("a file named __proto__ is a file like any other",
  [...parseRelease(text.replace(`"A.dll"`, `"__proto__"`)).files.keys()].join(" ") === "__proto__ data/items.json mod.json");

// --- the revocation list (the example is the one in the host's unit checks)
const list = { issued: 1763700000, revoked: [
  { what: "release", id: "a.gone", version: "1.0.0", reason: "steals the login token" },
  { what: "review", id: "a.demoted", version: "1.0.0", reason: "the registry withdrew its review" },
] };
check("the revocation list's signed text is as documented", rev.signedText(list) === "umitoo revocations 1\nissued 1763700000\nrevoked release a.gone 1.0.0 steals the login token\n"
  + "revoked review a.demoted 1.0.0 the registry withdrew its review\n", rev.signedText(list));
await rev.sign(list, key);
const listBack = rev.parseRevocations(rev.revocationsJson(list));
check("a signed list reads back and verifies", (await rev.verify(listBack, trusted)) === null && rev.revocationsJson(listBack) === rev.revocationsJson(list) && (await rev.verify(listBack, [other.public]))?.includes("doesn't trust"));
check("an empty list is a list", rev.parseRevocations(rev.revocationsJson(await rev.sign({ issued: 5, revoked: [] }, key))).revoked.length === 0);
check("a release's signature doesn't pass for a list's", (await rev.verify({ ...list, signature: release.signature }, trusted)) != null);
const listRefused = (entry) => {
  try {
    rev.signedText({ issued: 1, revoked: [{ what: "release", id: "a.b", version: "1.0.0", reason: "x", ...entry }] });
    return false;
  } catch (e) {
    return e instanceof rev.RevocationsError;
  }
};
check("an entry that could forge a line is refused", listRefused({ reason: "a\nrevoked release c.d 1.0.0 b" }) && listRefused({ reason: "" }) && listRefused({ id: "a.b 1.0.0 x" }) && listRefused({ version: "1.0" }) && listRefused({ what: "all" }) && !listRefused({}));

// --- against the host's own code
if (process.argv.includes("--cli")) {
  const umitoo = new URL("../modding/umitoo", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "mod-release-"));
  const run = (...args) => {
    try {
      return { code: 0, out: execFileSync(umitoo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (e) {
      return { code: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  };
  try {
    const mod = join(dir, "mod"), keyPath = join(dir, "test.key");
    const files = new Map([...example, ["10", bytes("ten")], ["data/é \u{1f600}.txt", bytes("x")], ["data/\ue000", bytes("y")], [".hidden", bytes("")]]);
    for (const [path, content] of files) {
      mkdirSync(dirname(join(mod, path)), { recursive: true });
      writeFileSync(join(mod, path), content);
    }
    writeFileSync(keyPath, fileA, { mode: 0o600 });
    const releasePath = join(mod, "release.json");

    for (const reviewed of [true, false]) {
      const ours = await sign(await makeRelease({ id: "a.b", version: "1.0.0", reviewed, files }), key);
      writeFileSync(releasePath, releaseJson(ours));
      const result = run("verify", mod, "--trust", keyPath);
      const label = reviewed ? "reviewed release" : "unreviewed release";
      check(`the host passes a release signed here (${label})`, result.code === 0 && result.out.includes(`${label}, signed by ${key.id}`), result.out);
    }
    check("the host doesn't pass it without the key", run("verify", mod).code === 1);
    writeFileSync(releasePath, readFileSync(releasePath, "utf8").replace(`"unreviewed"`, `"reviewed"`));
    const forged = run("verify", mod, "--trust", keyPath);
    check("the host refuses it edited", forged.code === 1 && forged.out.includes("signature doesn't match"), forged.out);

    for (const flags of [["--reviewed"], []]) {
      const signedBy = run("sign", mod, "--key", keyPath, ...flags);
      const theirs = parseRelease(readFileSync(releasePath, "utf8"));
      const ours = await makeRelease({ id: "a.b", version: "1.0.0", reviewed: flags.length > 0, files });
      check(`a release signed by the host passes here (${flags[0] ?? "unreviewed"})`,
        signedBy.code === 0 && (await verify(theirs, [key.public])) === null && theirs.key === key.id
        && signedText(theirs) === signedText(ours), signedBy.out + signedText(theirs));
    }

    // the revocation list, both ways
    const listPath = join(dir, "revocations.json");
    const entry = (what, id, reason) => ({ what, id, version: "1.0.0", reason });
    const ours = await rev.sign({ issued: 1763700000, revoked: [entry("release", "a.gone", "steals the login token"), entry("review", "a.b", "the registry withdrew its réview \u{1f600}")] }, key);
    writeFileSync(listPath, rev.revocationsJson(ours));
    let listed = run("revocations", listPath, "--trust", keyPath);
    check("the host passes a revocation list signed here", listed.code === 0 && listed.out.includes(`signed by ${key.id}`) && listed.out.includes("a.gone 1.0.0  steals the login token") && listed.out.includes("réview"), listed.out);
    check("the host doesn't pass it without the key", run("revocations", listPath).code === 1);
    run("sign", mod, "--key", keyPath, "--reviewed");
    listed = run("verify", mod, "--trust", keyPath, "--revocations", listPath);
    check("the host counts a release as unreviewed once its review is on the list", listed.code === 0 && listed.out.includes("unreviewed release") && listed.out.includes("withdrew its réview"), listed.out);
    writeFileSync(listPath, rev.revocationsJson(await rev.sign({ issued: 1763700001, revoked: [entry("release", "a.b", "malware")] }, key)));
    listed = run("verify", mod, "--trust", keyPath, "--revocations", listPath);
    check("the host refuses a release that is on the list", listed.code === 1 && listed.out.includes("REVOKED by the registry: malware"), listed.out);
    writeFileSync(listPath, readFileSync(listPath, "utf8").replace("malware", "nothing"));
    check("the host refuses the list edited", run("revocations", listPath, "--trust", keyPath).code === 1);
    const made = run("revocations", "--make", listPath, "--key", keyPath, "--issued", "1763700002", "release:a.gone:1.0.0:steals: the token", "review:a.b:1.0.0:withdrawn é");
    const theirs = rev.parseRevocations(readFileSync(listPath, "utf8"));
    check("a revocation list signed by the host passes here", made.code === 0 && (await rev.verify(theirs, [key.public])) === null && theirs.issued === 1763700002
      && theirs.revoked[0].reason === "steals: the token" && rev.find(theirs, "a.b", "1.0.0", true)?.what === "review"
      && rev.signedText(theirs) === "umitoo revocations 1\nissued 1763700002\nrevoked release a.gone 1.0.0 steals: the token\nrevoked review a.b 1.0.0 withdrawn é\n", made.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
