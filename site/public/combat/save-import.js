// Read the bits of a save the tools can use: levels, worn equipment, food, toolbelts, prayers,
// shop upgrades, pets, astrology nodes and the bonfire. Shared by the combat calculator and the
// gp/hour page. The save never leaves the browser. Layout notes are in
// ../save-editor/save-format.js; each reader follows the component's WriteTo in the decompiled game.
import { parseSave, skills } from "../save-editor/save-format.js";

let brotli = null;

// Saves have no Brotli end marker (see save-format.js), so pull from the stream until it runs dry.
function decompress(input) {
  const ds = new brotli.DecompressStream();
  const chunks = [];
  let offset = 0;
  try {
    for (;;) {
      const res = ds.decompress(input.subarray(offset), 1 << 20);
      chunks.push(res.buf);
      offset += res.input_offset;
      if (res.code === brotli.BrotliStreamResultCode.ResultSuccess) break;
      if (res.buf.length === 0 && res.input_offset === 0) break;
    }
  } finally {
    ds.free();
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

export class Reader {
  constructor(bytes) {
    this.b = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.p = 0;
  }
  i32() { const v = this.dv.getInt32(this.p, true); this.p += 4; return v; }
  bool() { return this.b[this.p++] !== 0; }
  str() {
    let len = 0, shift = 0, byte;
    do {
      byte = this.b[this.p++];
      len |= (byte & 0x7f) << shift;
      shift += 7;
    } while (byte & 0x80);
    const s = new TextDecoder().decode(this.b.subarray(this.p, this.p + len));
    this.p += len;
    return s;
  }
}

const short = (id) => id.replace(/^[^:]+:/, "");
const raw = (save, component) => save.entities.find((e) => e.id === "MelvorBase:Combat")?.components.find((c) => c.id === component)?.raw;

// EquipmentComponent.WriteTo: count, then per slot: slot id, a region holding quantity,
// isOccupied, hasItem and the item id. Loadouts follow and are ignored.
function readEquipment(bytes) {
  const r = new Reader(bytes);
  const out = {};
  const count = r.i32();
  for (let i = 0; i < count; i++) {
    const slot = short(r.str());
    const end = r.i32() + r.p;
    r.i32(); // quantity
    const occupied = r.bool();
    if (r.bool() && !occupied) out[slot] = short(r.str());
    r.p = end;
  }
  return out;
}

// FoodComponent.WriteTo starts with hasSelected and the selected item id.
function readFood(bytes) {
  const r = new Reader(bytes);
  return r.bool() ? short(r.str()) : null;
}

// Core.TickTimer/TickTimer.WriteTo: AutoRestart, state, wait ticks, ticks left.
const skipTimer = (r) => { r.bool(); r.i32(); r.i32(); r.i32(); };

// Components.Shop/ShopComponent.WriteTo: three view flags, the custom quantity and purchase
// mode, then how many of each upgrade were bought.
function readShop(bytes) {
  const r = new Reader(bytes), out = [];
  r.bool(); r.bool(); r.bool(); r.i32(); r.i32();
  for (let i = r.i32(); i > 0; i--) {
    const bought = r.i32(), id = short(r.str());
    if (bought > 0) out.push(id);
  }
  return out;
}
// Components.Toolbelt/ToolbeltComponent.WriteTo: per slot its id and a region holding the
// quantity, whether something is in it, and the item. Loadouts follow and are ignored.
function readToolbelt(bytes) {
  const r = new Reader(bytes), out = {};
  for (let i = r.i32(); i > 0; i--) {
    const slot = short(r.str()), end = r.i32() + r.p;
    r.i32();
    if (r.bool()) out[slot] = short(r.str());
    r.p = end;
  }
  return out;
}
// Components.Pets/PetsComponent.WriteTo: per pet its id and a region starting with IsUnlocked.
function readPets(bytes) {
  const r = new Reader(bytes), out = [];
  for (let i = r.i32(); i > 0; i--) {
    const id = short(r.str()), end = r.i32() + r.p;
    if (r.bool()) out.push(id);
    r.p = end;
  }
  return out;
}
// Entities.Astrology/AstrologyActionComponent.WriteTo: IsStarted, the action timer, two view
// flags, then per constellation a region that ends with its unlocked minor and major nodes
// (ActiveAstrologyConstellation.WriteTo; the knowledge in front of them is skipped by reading
// the lists from wherever they fit the region exactly).
function readAstrology(bytes) {
  const r = new Reader(bytes), out = [];
  r.bool(); skipTimer(r); r.bool(); r.bool();
  for (let i = r.i32(); i > 0; i--) {
    r.str();
    const len = r.i32(), start = r.p, end = start + len;
    for (const skip of [8, 4]) {
      try {
        r.p = start + skip;
        const nodes = [];
        for (let lists = 0; lists < 2; lists++) for (let n = r.i32(); n > 0; n--) nodes.push(short(r.str()));
        if (r.p === end) { out.push(...nodes); break; }
      } catch { /* try the other width */ }
    }
    r.p = end;
  }
  return out;
}
// Entities.Firemaking/FiremakingBonfireComponent.WriteTo: the duration timer, the current
// bonfire if there is one, then whether it's lit.
function readBonfire(bytes) {
  const r = new Reader(bytes);
  skipTimer(r);
  const id = r.bool() ? short(r.str()) : null;
  return id && r.bool() ? id : null;
}
// Components.Prayers/PrayerComponent.WriteTo: per slot its id and a region
// (ActivePrayerSlot.WriteTo) that starts with whether a prayer is selected, and which.
function readPrayers(bytes) {
  const r = new Reader(bytes), out = {};
  for (let i = r.i32(); i > 0; i--) {
    const slot = short(r.str()), end = r.i32() + r.p;
    if (r.bool()) out[slot] = short(r.str());
    r.p = end;
  }
  return out;
}

// The parsed save.
export async function loadSave(file) {
  if (!brotli) {
    const mod = await import("../save-editor/vendor/brotli-wasm-3.0.1/brotli_wasm.js");
    await mod.default();
    brotli = mod;
  }
  return parseSave(decompress(new Uint8Array(await file.arrayBuffer())));
}

export async function importSave(file) {
  return extract(await loadSave(file));
}

// Everything the tools read, as plain data (it is also what last-save.js keeps):
// { name, levels, equipment, food, toolbelts: {entity: {slot: item}}, prayers: {slot: prayer},
//   shop: [id], pets: [id], astrology: [id], bonfire, thievingFood, missed: [what couldn't be read] }
export function extractAll(save) {
  const out = { ...extract(save), toolbelts: {}, prayers: null, shop: [], pets: [], astrology: [], bonfire: null, thievingFood: null, missed: [] };
  const component = (entity, id) => save.entities.find((e) => e.id === `MelvorBase:${entity}`)?.components.find((c) => c.id === id)?.raw;
  const read = (what, fn) => {
    try { fn(); } catch { out.missed.push(what); }
  };
  read("shop upgrades", () => {
    const bytes = component("Shop", "Shop");
    if (bytes) out.shop = readShop(bytes);
  });
  read("toolbelts", () => {
    for (const e of save.entities) {
      const bytes = e.components.find((c) => c.id === "Toolbelt")?.raw;
      if (bytes) out.toolbelts[short(e.id)] = readToolbelt(bytes);
    }
  });
  read("pets", () => {
    const pets = new Set();
    for (const e of save.entities) {
      const bytes = e.components.find((c) => c.id === "Pets")?.raw;
      if (bytes) for (const id of readPets(bytes)) pets.add(id);
    }
    out.pets = [...pets];
  });
  read("astrology", () => {
    const bytes = component("Astrology", "Action");
    if (bytes) out.astrology = readAstrology(bytes);
  });
  read("bonfire", () => {
    const bytes = component("Firemaking", "Bonfire");
    if (bytes) out.bonfire = readBonfire(bytes);
  });
  read("thieving food", () => {
    const bytes = component("Thieving", "Food");
    if (bytes) out.thievingFood = readFood(bytes);
  });
  read("prayers", () => {
    const bytes = component("Combat", "Prayer");
    if (bytes) out.prayers = readPrayers(bytes);
  });
  return out;
}

export async function importAll(file) {
  return extractAll(await loadSave(file));
}

// Split out so the Node tests can feed it a save decompressed with zlib.
export function extract(save) {
  const levels = {};
  for (const s of skills(save)) levels[short(s.id)] = s.exp.level;
  const out = { name: save.header.characterName, levels, equipment: null, food: null };
  try {
    const eq = raw(save, "Equipment");
    if (eq) out.equipment = readEquipment(eq);
    const food = raw(save, "Food");
    if (food) out.food = readFood(food);
  } catch {
    // Layout changed in a newer game version: levels alone are still useful.
  }
  return out;
}
