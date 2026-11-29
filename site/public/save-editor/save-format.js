// Melvor Idle 2 save format (decompressed body).
//
// Layout, from GamesByMalcs.Melvor2.Saves.SaveWriter / Game.WriteTo:
//   i32 version
//   header (SaveHeader.WriteTo)
//   i32 entityCount, then per entity: string id, region { i32 componentCount,
//     per component: string id, region { component data } , entity tail bytes }
//   trailing bytes (ActionManager, RNG, EventLog, PassiveActionManager, OnboardingSkipped)
// A region is an i32 byte length followed by that many bytes. Strings are .NET
// BinaryWriter strings: 7-bit varint byte length, then UTF-8.
//
// Anything not explicitly decoded is kept as raw bytes, so unedited parts of a
// save round-trip byte-for-byte.

export const SUPPORTED_VERSION = 32; // SaveVersion.Alpha0_11_7
export const MIN_VERSION = 25; // Alpha0_11_1: experience no longer stores a legacy int
const LEVEL_NOT_STORED = 29; // Alpha0_11_5: experience is the xp alone, the level is worked out on load
const TAB_ICON = 32; // Alpha0_11_7: a bank tab may have an icon item

const utf8d = new TextDecoder();
const utf8e = new TextEncoder();

class Reader {
  constructor(bytes, pos = 0) {
    this.b = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.p = pos;
  }
  need(n) {
    if (this.p + n > this.b.length) throw new Error(`unexpected end of data at ${this.p}`);
  }
  i32() { this.need(4); const v = this.dv.getInt32(this.p, true); this.p += 4; return v; }
  i64() { this.need(8); const v = this.dv.getBigInt64(this.p, true); this.p += 8; return v; }
  f64() { this.need(8); const v = this.dv.getFloat64(this.p, true); this.p += 8; return v; }
  bool() { this.need(1); return this.b[this.p++] !== 0; }
  bytes(n) { this.need(n); const r = this.b.slice(this.p, this.p + n); this.p += n; return r; }
  str() {
    let len = 0, shift = 0, byte;
    do {
      this.need(1);
      byte = this.b[this.p++];
      len |= (byte & 0x7f) << shift;
      shift += 7;
    } while (byte & 0x80);
    this.need(len);
    const s = utf8d.decode(this.b.subarray(this.p, this.p + len));
    this.p += len;
    return s;
  }
}

class Writer {
  constructor(size = 1 << 20) {
    this.b = new Uint8Array(size);
    this.dv = new DataView(this.b.buffer);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.b.length) return;
    let size = this.b.length * 2;
    while (size < this.len + n) size *= 2;
    const nb = new Uint8Array(size);
    nb.set(this.b.subarray(0, this.len));
    this.b = nb;
    this.dv = new DataView(nb.buffer);
  }
  i32(v) { this.ensure(4); this.dv.setInt32(this.len, v, true); this.len += 4; }
  i64(v) { this.ensure(8); this.dv.setBigInt64(this.len, BigInt(v), true); this.len += 8; }
  f64(v) { this.ensure(8); this.dv.setFloat64(this.len, v, true); this.len += 8; }
  bool(v) { this.ensure(1); this.b[this.len++] = v ? 1 : 0; }
  bytes(a) { this.ensure(a.length); this.b.set(a, this.len); this.len += a.length; }
  str(s) {
    const enc = utf8e.encode(s);
    let n = enc.length;
    do {
      let byte = n & 0x7f;
      n >>>= 7;
      if (n) byte |= 0x80;
      this.ensure(1);
      this.b[this.len++] = byte;
    } while (n);
    this.bytes(enc);
  }
  region(fn) {
    const at = this.len;
    this.i32(0);
    fn();
    this.dv.setInt32(at, this.len - at - 4, true);
  }
  finish() { return this.b.slice(0, this.len); }
}

// ---- component codecs -------------------------------------------------------

// BaseExperience: f64 xp, then i32 level before Alpha0_11_5. Later saves hold the xp
// alone and the game works the level out from it, so `level` here is derived the same way.
const experienceCodec = {
  decode(r, end, version) {
    const xp = r.f64();
    const v = { xp, level: version < LEVEL_NOT_STORED ? r.i32() : levelFromXp(xp) };
    return r.p === end ? v : null;
  },
  encode(w, v, version) {
    w.f64(v.xp);
    if (version < LEVEL_NOT_STORED) w.i32(v.level);
  },
};

// CurrencyWalletComponent: i32 count, (i64 quantity, string currencyId)*
const walletCodec = {
  decode(r) {
    const n = r.i32();
    const stacks = [];
    for (let i = 0; i < n; i++) stacks.push({ quantity: r.i64(), currency: r.str() });
    return { stacks };
  },
  encode(w, v) {
    w.i32(v.stacks.length);
    for (const s of v.stacks) { w.i64(s.quantity); w.str(s.currency); }
  },
};

// BankInventoryComponent: i32 defaultNewItemTab, i32 tabCount, BankTabInventory*
// (from Alpha0_11_7 each ends with bool hasIcon [, string iconItem]), then locked items, default item tabs, custom sort order, placeholder items, and
// flags. Everything after the tabs is kept raw; it ends with
// bool configLocked, bool autoSort, bool automaticItemPlaceholder, i32 sortingType.
const bankInventoryCodec = {
  decode(r, end, version) {
    const defaultNewItemTab = r.i32();
    const tabCount = r.i32();
    const tabs = [];
    for (let t = 0; t < tabCount; t++) {
      const tab = {
        maxStacks: r.i32(),
        minStackQuantity: r.i32(),
        maxStackQuantity: r.i32(),
        allowStackCombining: r.bool(),
        allowSameItemStacks: r.bool(),
        stacks: [],
      };
      const n = r.i32();
      for (let s = 0; s < n; s++) {
        tab.stacks.push({ quantity: r.i32(), isPlaceholder: r.bool(), isLocked: r.bool(), item: r.str() });
      }
      tab.label = r.str();
      tab.tags = [];
      const tagCount = r.i32();
      for (let k = 0; k < tagCount; k++) {
        tab.tags.push({ isProduct: r.bool(), isIngredient: r.bool(), bankTag: r.str() });
      }
      tab.iconItem = version >= TAB_ICON && r.bool() ? r.str() : null;
      tabs.push(tab);
    }
    const rest = r.bytes(end - r.p);
    if (rest.length < 7) return null;
    return { defaultNewItemTab, tabs, rest, automaticItemPlaceholder: rest[rest.length - 5] !== 0 };
  },
  encode(w, v, version) {
    w.i32(v.defaultNewItemTab);
    w.i32(v.tabs.length);
    for (const tab of v.tabs) {
      w.i32(tab.maxStacks);
      w.i32(tab.minStackQuantity);
      w.i32(tab.maxStackQuantity);
      w.bool(tab.allowStackCombining);
      w.bool(tab.allowSameItemStacks);
      w.i32(tab.stacks.length);
      for (const s of tab.stacks) {
        w.i32(s.quantity);
        w.bool(s.isPlaceholder);
        w.bool(s.isLocked);
        w.str(s.item);
      }
      w.str(tab.label);
      w.i32(tab.tags.length);
      for (const t of tab.tags) { w.bool(t.isProduct); w.bool(t.isIngredient); w.str(t.bankTag); }
      if (version >= TAB_ICON) {
        w.bool(tab.iconItem != null);
        if (tab.iconItem != null) w.str(tab.iconItem);
      }
    }
    w.bytes(v.rest);
  },
};

// The two codecs below only read: they have no `encode`, so the component is always
// written back from its raw bytes.

// PetsComponent: i32 count, then per pet: string petId, region { bool unlocked,
// bool hasGoal, [string goalId, region goal state] } (ActivePet.WriteTo).
const petsCodec = {
  decode(r, end) {
    const n = r.i32();
    const pets = [];
    for (let i = 0; i < n; i++) {
      const id = r.str();
      const len = r.i32();
      const next = r.p + len;
      pets.push({ id, unlocked: r.bool() });
      r.p = next;
    }
    return r.p === end ? { pets } : null;
  },
};

// StatisticsComponent: i32 count, then per simple statistic: string id, region { f64 value }.
// After that come lists of dictionary statistics until the component ends (item and
// currency statistics for every entity, then the entity's own: enemies, dungeons,
// thieving targets...). Each list is i32 count, then per statistic: string id,
// region { i32 n, (f64 value, string keyId) * n } (DictionaryStatistic.WriteTo).
// Decoded to `values` (statistic id -> number) and `tables` (statistic id -> { key id: number }).
const statisticsCodec = {
  decode(r, end) {
    const values = {};
    const tables = {};
    const n = r.i32();
    for (let i = 0; i < n; i++) {
      const id = r.str();
      const len = r.i32();
      if (len !== 8) return null;
      values[id] = r.f64();
    }
    while (r.p < end) {
      const count = r.i32();
      for (let i = 0; i < count; i++) {
        const id = r.str();
        const len = r.i32();
        const next = r.p + len;
        const table = {};
        const m = r.i32();
        for (let k = 0; k < m; k++) { const v = r.f64(); table[r.str()] = v; }
        if (r.p !== next) return null;
        tables[id] = table;
      }
    }
    return r.p === end ? { values, tables } : null;
  },
};

function codecFor(entityId, componentId) {
  if (componentId === "Experience") return experienceCodec;
  if (componentId === "Pets") return petsCodec;
  if (componentId === "Statistics") return statisticsCodec;
  if (entityId === "MelvorBase:Bank" && componentId === "Wallet") return walletCodec;
  if (entityId === "MelvorBase:Bank" && componentId === "Inventory") return bankInventoryCodec;
  return null;
}

// ---- save -------------------------------------------------------------------

export function parseSave(bytes) {
  const r = new Reader(bytes);
  const version = r.i32();
  if (version < MIN_VERSION) {
    throw new Error(`save version ${version} is too old for this editor (needs ${MIN_VERSION}+)`);
  }
  const header = {
    uuid: r.bytes(16),
    characterName: r.str(),
    gamemode: r.str(),
    timestamp: r.i64(),
    activeEntityName: r.str(),
    activeEntityIcon: r.str(),
    activeActionName: r.str(),
    activeActionIcon: r.str(),
    totalLevel: r.i32(),
    gp: r.i64(),
    slayerCoins: r.i64(),
    isDemo: r.bool(),
  };

  const entities = [];
  const entityCount = r.i32();
  for (let i = 0; i < entityCount; i++) {
    const id = r.str();
    const len = r.i32();
    const end = r.p + len;
    const components = [];
    const componentCount = r.i32();
    for (let c = 0; c < componentCount; c++) {
      const cid = r.str();
      const clen = r.i32();
      const cend = r.p + clen;
      if (cend > end) throw new Error(`component ${id}/${cid} overruns its entity`);
      const start = r.p;
      const comp = { id: cid, raw: r.bytes(clen), data: null };
      const codec = codecFor(id, cid);
      if (codec) {
        try {
          comp.data = codec.decode(new Reader(bytes, start), cend, version);
        } catch {
          comp.data = null; // unknown layout: keep raw
        }
      }
      components.push(comp);
    }
    if (r.p > end) throw new Error(`entity ${id} overruns its region`);
    entities.push({ id, components, tail: r.bytes(end - r.p) });
  }

  return { version, header, entities, trailing: r.bytes(bytes.length - r.p) };
}

export function serializeSave(save) {
  const w = new Writer(1 << 21);
  w.i32(save.version);
  const h = save.header;
  w.bytes(h.uuid);
  w.str(h.characterName);
  w.str(h.gamemode);
  w.i64(h.timestamp);
  w.str(h.activeEntityName);
  w.str(h.activeEntityIcon);
  w.str(h.activeActionName);
  w.str(h.activeActionIcon);
  w.i32(h.totalLevel);
  w.i64(h.gp);
  w.i64(h.slayerCoins);
  w.bool(h.isDemo);

  w.i32(save.entities.length);
  for (const e of save.entities) {
    w.str(e.id);
    w.region(() => {
      w.i32(e.components.length);
      for (const c of e.components) {
        w.str(c.id);
        w.region(() => {
          const codec = c.data && codecFor(e.id, c.id);
          if (codec?.encode) codec.encode(w, c.data, save.version);
          else w.bytes(c.raw);
        });
      }
      w.bytes(e.tail);
    });
  }
  w.bytes(save.trailing);
  return w.finish();
}

// ---- helpers ----------------------------------------------------------------

export function getComponentData(save, entityId, componentId) {
  const e = save.entities.find((x) => x.id === entityId);
  return e?.components.find((c) => c.id === componentId)?.data ?? null;
}

export function skills(save) {
  const out = [];
  for (const e of save.entities) {
    const c = e.components.find((x) => x.id === "Experience");
    if (c?.data) out.push({ id: e.id, exp: c.data });
  }
  return out;
}

// Refresh the header fields the save-select screen shows (Game.GetSaveHeader).
export function syncHeader(save) {
  save.header.totalLevel = skills(save).reduce((sum, s) => sum + s.exp.level, 0);
  const wallet = getComponentData(save, "MelvorBase:Bank", "Wallet");
  if (wallet) {
    const q = (id) => wallet.stacks.find((s) => s.currency === id)?.quantity;
    save.header.gp = q("MelvorBase:GoldPieces") ?? save.header.gp;
    save.header.slayerCoins = q("MelvorBase:SlayerCoins") ?? save.header.slayerCoins;
  }
}

export function uuidString(bytes) {
  // .NET Guid.ToByteArray(): first three groups little-endian.
  const h = [...bytes].map((b) => b.toString(16).padStart(2, "0"));
  return [
    h.slice(0, 4).reverse().join(""),
    h.slice(4, 6).reverse().join(""),
    h.slice(6, 8).reverse().join(""),
    h.slice(8, 10).join(""),
    h.slice(10, 16).join(""),
  ].join("-");
}

// ---- experience table (StandardExperienceTable.Default) ---------------------

export const LEVEL_CAP = 99; // ExperienceComponent (60 in the demo)
const xpCache = [0];
let xpSum = 0;
const XP_BASE = Math.pow(2, 1 / 7);

export function xpForLevel(level) {
  if (level < 1) return 0;
  for (let i = xpCache.length; i < level; i++) {
    xpSum += Math.floor(i + 300 * Math.pow(XP_BASE, i));
    xpCache.push(Math.floor(0.25 * xpSum));
  }
  return xpCache[level - 1];
}

export function levelFromXp(xp, cap = LEVEL_CAP) {
  if (xp <= 0) return 1;
  let level = 1;
  while (level < cap && xp >= xpForLevel(level + 1)) level++;
  return level;
}
