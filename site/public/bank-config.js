// Melvor Idle 2 bank configurations: decode, validate and encode. Shared by the browser
// (db-banks.js), the Worker (src/db/banks.js) and the Node tests.
//
// A configuration is a bank's layout (tabs, tab affinities, item order, placeholder and
// lock marks, sorting settings), with no quantities. The game shares one as a "long
// string": the JSON below, zlib-compressed, then base64
// (GamesByMalcs.Melvor2.Entities.Bank/BankConfiguration.cs, ToBase64String and
// TryParseBase64String). A 6-character "cloud code" is a key the game's server swaps for
// the same long string.
//
//   { Version: 0, DisplayName, AutoSort, AutomaticItemPlaceholder, ItemSortingType: 0-7,
//     BankTabsInOrder: [{ Label, Affinities: [{ TagId, Products, Ingredients }], IconItemId }],
//     ItemsInOrder: [{ Id, BankTabIndex, IsPlaceholder, IsLocked }] }
//
// Ids are full ids ("MelvorBase:OakLog"); a TagId names a BankTagCategory. IconItemId (the
// item the tab shows, from build 26886380) is always written by the game, null when the tab
// has none; the canonical form leaves it out then, so older layouts keep their hash.
//
// validate() is stricter than the game so that everything the site hands out imports
// cleanly. On import (BankInventoryComponent.ImportConfiguration) the game skips items and
// tags it doesn't know, but indexes its tab list with BankTabIndex unchecked, so an index
// past the last tab throws there; it is refused here. Free text (the name and tab labels)
// is shown to other visitors, so it is capped at the lengths the game's own text boxes
// allow and control characters are removed.

export const VERSION = 0; // BankConfigurationVersion.v1

// ItemSortingType, in enum order.
export const SORTING = [
  "default",
  "item value, high to low",
  "item value, low to high",
  "stack value, high to low",
  "stack value, low to high",
  "quantity, high to low",
  "quantity, low to high",
  "custom",
];

export const LIMITS = {
  string: 200_000, // characters of base64
  json: 1_000_000, // bytes once decompressed
  name: 20, // the game's name box (bank_configuration_view.tscn, max_length)
  label: 12, // and its tab label box (tab_button.tscn)
  tabs: 100,
  affinities: 64,
  items: 5000,
  id: 96,
};

const CLOUD_CODE = /^[a-hjkmnp-zA-HJ-NP-Z2-9]{6}$/; // BankConfigurationView.CloudCodeRegex
const FULL_ID = /^[A-Z][A-Za-z0-9]*:[A-Z][A-Za-z0-9]*$/; // NamespacedObject.IdRegex
// Control characters, and the invisible ones that reorder or hide text.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

// Messages are shown to visitors as they are.
export class BankConfigError extends Error {}
const bad = (message) => {
  throw new BankConfigError(message);
};

export const isCloudCode = (s) => CLOUD_CODE.test(s);

// "MelvorBase:OakLog" -> "OakLog", the id the database uses. Null for other namespaces.
export const localId = (id) => (id.startsWith("MelvorBase:") ? id.slice(11) : null);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function fields(o, what, required, optional = []) {
  if (!isObject(o)) bad(`not a bank configuration (${what})`);
  for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) bad(`not a bank configuration (unknown field ${k.slice(0, 40)})`);
  for (const k of required) if (!(k in o)) bad(`not a bank configuration (no ${k})`);
}

function bool(v, what) {
  if (v === undefined) return false;
  if (typeof v !== "boolean") bad(`not a bank configuration (${what})`);
  return v;
}

function text(v, what, max) {
  if (v === undefined) return "";
  if (typeof v !== "string") bad(`not a bank configuration (${what})`);
  const s = v.toWellFormed().replace(UNSAFE, "");
  if ([...s].length > max) bad(`${what} is too long - ${max} characters at most`);
  return s;
}

function id(v, what) {
  if (typeof v !== "string" || v.length > LIMITS.id || !FULL_ID.test(v)) bad(`not a bank configuration (${what})`);
  return v;
}

function list(v, what, max) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) bad(`not a bank configuration (${what})`);
  if (v.length > max) bad(`too many ${what} - ${max} at most`);
  return v;
}

// Checks a parsed configuration and returns a clean copy with the game's field order, so
// JSON.stringify of the result is the canonical form. Throws BankConfigError.
export function validate(o) {
  fields(o, "not an object", ["Version", "DisplayName", "AutoSort", "AutomaticItemPlaceholder", "ItemSortingType", "BankTabsInOrder", "ItemsInOrder"]);
  if (!Number.isInteger(o.Version)) bad("not a bank configuration (Version)");
  if (o.Version !== VERSION) bad("from a newer version of the game - can't read it yet");
  if (!Number.isInteger(o.ItemSortingType) || o.ItemSortingType < 0 || o.ItemSortingType >= SORTING.length) bad("not a bank configuration (ItemSortingType)");
  if (typeof o.DisplayName !== "string") bad("not a bank configuration (DisplayName)");
  const tabs = list(o.BankTabsInOrder, "tabs", LIMITS.tabs).map((t) => {
    fields(t, "tab", [], ["Label", "Affinities", "IconItemId"]);
    const tab = {
      Label: text(t.Label, "a tab label", LIMITS.label),
      Affinities: list(t.Affinities, "affinities", LIMITS.affinities).map((a) => {
        fields(a, "affinity", ["TagId"], ["Products", "Ingredients"]);
        return { TagId: id(a.TagId, "TagId"), Products: bool(a.Products, "Products"), Ingredients: bool(a.Ingredients, "Ingredients") };
      }),
    };
    if (t.IconItemId != null) tab.IconItemId = id(t.IconItemId, "IconItemId");
    return tab;
  });
  // The game always has a first tab, and puts everything there before it sorts items out.
  if (!tabs.length) bad("not a bank configuration (no tabs)");
  const items = list(o.ItemsInOrder, "items", LIMITS.items).map((i) => {
    fields(i, "item", ["Id"], ["BankTabIndex", "IsPlaceholder", "IsLocked"]);
    const tab = i.BankTabIndex ?? 0;
    if (!Number.isInteger(tab) || tab < 0 || tab >= tabs.length) bad("not a bank configuration (an item is in a tab that isn't there)");
    return { Id: id(i.Id, "item Id"), BankTabIndex: tab, IsPlaceholder: bool(i.IsPlaceholder, "IsPlaceholder"), IsLocked: bool(i.IsLocked, "IsLocked") };
  });
  return {
    Version: VERSION,
    DisplayName: text(o.DisplayName, "the name", LIMITS.name),
    AutoSort: bool(o.AutoSort, "AutoSort"),
    AutomaticItemPlaceholder: bool(o.AutomaticItemPlaceholder, "AutomaticItemPlaceholder"),
    ItemSortingType: o.ItemSortingType,
    BankTabsInOrder: tabs,
    ItemsInOrder: items,
  };
}

// Long string -> validated configuration. Throws BankConfigError.
export async function decode(string) {
  const s = String(string).replace(/\s+/g, "");
  if (!s) bad("nothing to read");
  if (s.length > LIMITS.string) bad("too long to be a bank configuration");
  let bytes;
  try {
    bytes = Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    bad("not a bank configuration - copy the whole string from the game");
  }
  const json = await inflate(bytes);
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    bad("not a bank configuration");
  }
  return validate(parsed);
}

// Configuration -> long string the game imports. Validates first.
export async function encode(config) {
  const bytes = new TextEncoder().encode(JSON.stringify(validate(config)));
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (let i = 0; i < out.length; i += 0x8000) binary += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(binary);
}

// zlib -> text, giving up once the output passes LIMITS.json (a small string can inflate
// to a very large one).
async function inflate(bytes) {
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LIMITS.json) break;
      chunks.push(value);
    }
  } catch {
    bad("not a bank configuration - copy the whole string from the game");
  }
  if (size > LIMITS.json) {
    reader.cancel().catch(() => {});
    bad("too big to be a bank configuration");
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(all);
  } catch {
    bad("not a bank configuration");
  }
}
