// What the registry asks of a mod.json before a release is taken. The reader the host
// uses is modding/core/Manifest.cs, and the description is modding/docs/making-a-mod.md;
// this is stricter than the host on purpose, the way publishing is meant
// to be:
// - strict JSON (the host forgives comments and trailing commas, for the other loader)
// - field names spelled as documented (the host reads them in any case, so "Assembly"
//   beside "assembly" would mean one thing here and another there)
// - schema 1 only, and a licence and a GitHub repository are required
// - text is one line and of a sensible length, since it ends up on pages
// It also has the rules on what files a package may hold (checkFiles).
//
//   readManifest(text, paths)  -> { manifest, problems }: the fields, and everything wrong
//   checkFiles(files, trusted) -> problems. files: [{ path, bytes }]
//   checkHostFiles(files)      -> problems, for a release of the mod host itself (HOST_ID)
import { isPath } from "./release.js";

const ID = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,32})?$/; // SemVer.IsStrict
const ANY_VERSION = /^\d{1,12}(?:\.\d{1,9})?(?:\.\d{1,9})?(?:-[0-9A-Za-z.-]{1,32})?$/; // SemVer.TryParse
const SOURCE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;
const TAG = /^[a-z0-9][a-z0-9-]{0,23}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const FIELDS = ["schema", "id", "version", "name", "author", "description", "license", "source", "game", "host",
  "dependencies", "conflicts", "loadAfter", "assembly", "entry", "packs", "extensions", "data", "tags"];
const LENGTHS = { name: 60, author: 60, description: 500, license: 60, source: 200, entry: 200, game: 100, host: 100 };
const MAX_LIST = 50;

export const isId = (id) => typeof id === "string" && id.length <= 64 && ID.test(id);
export const isVersion = (version) => typeof version === "string" && VERSION.test(version);

// SemVer.CompareTo, for two versions that pass isVersion: by number, and a prerelease
// below its release and otherwise by its text.
export function compareVersions(a, b) {
  const parts = (v) => {
    const at = v.indexOf("-");
    return [(at < 0 ? v : v.slice(0, at)).split(".").map(Number), at < 0 ? "" : v.slice(at + 1)];
  };
  const [x, xPre] = parts(a), [y, yPre] = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (xPre === yPre) return 0;
  if (xPre === "" || yPre === "") return xPre === "" ? 1 : -1;
  return xPre < yPre ? -1 : 1;
}

// VersionRange.TryParse
export function isRange(text) {
  const words = String(text).trim().split(" ").filter(Boolean);
  return words.length > 0 && words.every((word) => {
    if (word === "*") return true;
    const op = [">=", "<=", ">", "<", "=", "^", "~"].find((o) => word.startsWith(o)) ?? "";
    return ANY_VERSION.test(word.slice(op.length));
  });
}

// The owner and repository of a source link, or null when it isn't one the registry takes.
export function sourceRepo(source) {
  const m = SOURCE.exec(String(source ?? ""));
  return m && !m[2].endsWith(".git") ? { owner: m[1], repo: m[2] } : null;
}

// paths: every file in the package (a Set), to check the files the manifest names.
export function readManifest(text, paths) {
  const problems = [];
  let root;
  try {
    root = JSON.parse(text);
  } catch (e) {
    return { manifest: null, problems: ["mod.json is not JSON: " + e.message] };
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return { manifest: null, problems: ["mod.json is not a JSON object"] };

  for (const key of Object.keys(root)) {
    const known = FIELDS.find((f) => f.toLowerCase() === key.toLowerCase());
    if (known && known !== key) problems.push(`${key} must be written ${known}`);
  }
  const has = (key) => Object.hasOwn(root, key) && root[key] != null;
  const text1 = (key) => {
    if (!has(key)) return null;
    const v = root[key];
    if (typeof v !== "string") return problems.push(`${key} must be text`), null;
    if (CONTROL.test(v)) return problems.push(`${key} must be one line of text`), null;
    if (v.length > (LENGTHS[key] ?? 200)) return problems.push(`${key} is longer than ${LENGTHS[key] ?? 200} characters`), null;
    return v;
  };
  const texts = (key) => {
    if (!has(key)) return [];
    const v = root[key];
    if (!Array.isArray(v) || v.some((e) => typeof e !== "string")) return problems.push(`${key} must be a list of text`), [];
    if (v.length > MAX_LIST) return problems.push(`${key} has more than ${MAX_LIST} entries`), [];
    return v;
  };
  const file = (key, path) => {
    if (path == null) return null;
    if (!isPath(path)) return problems.push(`${key}: '${path}' must be a path inside the mod's directory`), null;
    if (!paths.has(path)) problems.push(`${key}: ${path} is missing`);
    return path;
  };
  const files = (key) => texts(key).map((p) => file(key, p)).filter((p) => p != null);
  const range = (key, value) => {
    if (value != null && !isRange(value)) problems.push(`${key}: '${value}' is not a version range`);
    return value;
  };
  const ids = (key) => texts(key).filter((id) => isId(id) || (problems.push(`${key}: '${id}' is not a mod id`), false));

  if (root.schema !== 1) problems.push(`schema must be 1`);
  const id = text1("id");
  if (id == null) problems.push("id is required");
  else if (!isId(id)) problems.push(`id '${id}' must be owner.name in a-z, 0-9 and '-'`);
  const version = text1("version");
  if (version == null) problems.push("version is required");
  else if (!isVersion(version)) problems.push(`version '${version}' must be three numbers, like 1.0.0`);

  const license = text1("license");
  if (!license?.trim()) problems.push("license is required to publish (an SPDX name, like MIT)");
  const source = text1("source");
  if (!source) problems.push("source is required to publish (the mod's GitHub repository)");
  else if (!sourceRepo(source)) problems.push("source must be a GitHub repository, like https://github.com/owner/repo");

  const dependencies = {};
  if (has("dependencies")) {
    const deps = root.dependencies;
    if (typeof deps !== "object" || Array.isArray(deps)) problems.push("dependencies must be an object of id: range");
    else if (Object.keys(deps).length > MAX_LIST) problems.push(`dependencies has more than ${MAX_LIST} entries`);
    else {
      for (const [dep, wanted] of Object.entries(deps)) {
        if (!isId(dep)) problems.push(`dependencies: '${dep}' is not a mod id`);
        else if (typeof wanted !== "string" || !isRange(wanted)) problems.push(`dependencies.${dep} must be a version range`);
        else dependencies[dep] = wanted;
      }
      if (id != null && Object.hasOwn(deps, id)) problems.push("a mod can't depend on itself");
    }
  }

  const assembly = file("assembly", text1("assembly"));
  const entry = text1("entry");
  if (entry != null && assembly == null) problems.push("entry needs an assembly");
  const tags = texts("tags").filter((t) => TAG.test(t) || (problems.push(`tags: '${t}' must be a-z, 0-9 and '-', 24 characters at most`), false));

  const manifest = {
    id, version, name: text1("name"), author: text1("author"), description: text1("description"), license, source,
    game: range("game", text1("game")), host: range("host", text1("host")),
    dependencies, conflicts: ids("conflicts"), loadAfter: ids("loadAfter"),
    assembly, entry, packs: files("packs"), extensions: files("extensions"), data: files("data"), tags,
  };
  return { manifest, problems };
}

// --- what a package may hold

// The game's own assemblies and the host's: a mod builds against them and never ships them.
const NOT_A_MODS = /^(GamesByMalcs\..*|GodotSharp|GodotSharpEditor|GodotPlugins|Umitoo\.Api|Umitoo\.Core|ModHost\..*)\.dll$/i;

const u16 = (b, at) => b[at] | (b[at + 1] << 8);
const u32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

// What kind of program a file is, by its first bytes: "dotnet" (a PE file with a CLR
// header, which can be decompiled and read), "native" (a PE file without one, an ELF or
// a Mach-O file, which can't), or null for anything else.
export function codeKind(b) {
  if (b.length >= 4) {
    const magic = u32(b, 0);
    if (magic === 0x464c457f) return "native"; // ELF
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic)) return "native"; // Mach-O
  }
  if (b.length < 0x40 || b[0] !== 0x4d || b[1] !== 0x5a) return null; // MZ
  const pe = u32(b, 0x3c);
  if (pe + 24 + 2 > b.length || u32(b, pe) !== 0x00004550) return "native";
  const optional = pe + 24, kind = u16(b, optional);
  const directories = optional + (kind === 0x20b ? 112 : 96); // PE32+ or PE32
  if (kind !== 0x10b && kind !== 0x20b) return "native";
  // data directory 14 is the CLR header
  if (directories + 15 * 8 > b.length || u32(b, directories - 4) < 15) return "native";
  return u32(b, directories + 14 * 8) !== 0 ? "dotnet" : "native";
}

// The mod host's own releases (modding/core/Hosts.cs has the archive's layout): the one
// id that ships the host's assemblies and native code, and that only the owner of its
// prefix can publish (registry.js).
export const HOST_ID = "umitoo.host";
const HOST_NEEDS = ["loader/ModHost.Loader.dll", "loader/Umitoo.Api.dll", "loader/Umitoo.Core.dll"];

export function checkHostFiles(files) {
  const paths = new Set(files.map((f) => f.path));
  const problems = HOST_NEEDS.filter((p) => !paths.has(p)).map((p) => `${p} is missing: not a host`);
  for (const { path } of files) {
    // manager.json: where the manager of this version is, for a manager to update itself
    // (modding/core/ManagerUpdate.cs). Signed with the rest, and a reviewer reads it
    if (path !== "mod.json" && path !== "manager.json" && !path.startsWith("loader/") && !path.startsWith("preload/"))
      problems.push(`${path} is not part of a host: only mod.json, manager.json, loader/ and preload/`);
  }
  return problems;
}

// files: [{ path, bytes }]. trusted: an author allowed to ship native code.
export function checkFiles(files, trusted) {
  const problems = [];
  for (const { path, bytes } of files) {
    const name = path.split("/").pop();
    if (NOT_A_MODS.test(name)) problems.push(`${path} belongs to the game or the mod host: a mod can't ship it`);
    else if (!trusted && codeKind(bytes) === "native") problems.push(`${path} is native code, which can't be reviewed: the registry doesn't take it yet`);
  }
  return problems;
}
