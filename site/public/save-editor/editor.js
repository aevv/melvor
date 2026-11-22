import {
  parseSave, serializeSave, getComponentData, skills, syncHeader, uuidString,
  xpForLevel, levelFromXp, LEVEL_CAP, SUPPORTED_VERSION,
} from "./save-format.js";

const INT32_MAX = 2147483647;
const INT64_MAX = 9223372036854775807n;
const $ = (id) => document.getElementById(id);

let brotli = null;
let gameData = null;
let save = null;
let original = null; // snapshot for change tracking

async function loadDeps() {
  if (!brotli) {
    const mod = await import("./vendor/brotli-wasm-3.0.1/brotli_wasm.js");
    await mod.default();
    brotli = mod;
  }
  if (!gameData) {
    const res = await fetch("game-data.json");
    if (!res.ok) throw new Error("could not load game data");
    gameData = await res.json();
    gameData.itemName = new Map(gameData.items.map((i) => [i.id, i.name]));
    gameData.itemByName = new Map(gameData.items.map((i) => [i.name.toLowerCase(), i]));
    gameData.currencyName = new Map(gameData.currencies.map((c) => [c.id, c.name]));
    gameData.icon = new Map([...gameData.items, ...gameData.currencies, ...gameData.entities].map((x) => [x.id, x.icon]));
    $("item-list").replaceChildren(...gameData.items.map((i) => new Option(i.name)));
  }
}

// The game takes its bytes before closing the Brotli stream, so saves have no
// end marker; a streaming decoder still returns all the data. brotli-wasm can
// report NeedsMoreInput while output is still pending, so keep pulling until a
// call produces nothing.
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

function setStatus(msg, kind = "") {
  const el = $("status");
  el.textContent = msg;
  el.className = `status ${kind}`;
}

const prettyId = (id) => id.replace(/^MelvorBase:/, "").replace(/([a-z])([A-Z])/g, "$1 $2");
const itemName = (id) => gameData.itemName.get(id) ?? prettyId(id);

// ---- loading ----------------------------------------------------------------

async function openFile(file) {
  try {
    setStatus("reading…");
    await loadDeps();
    const bytes = decompress(new Uint8Array(await file.arrayBuffer()));
    save = parseSave(bytes);
    if (!getComponentData(save, "MelvorBase:Bank", "Inventory") || !getComponentData(save, "MelvorBase:Bank", "Wallet")) {
      throw new Error("couldn't find the bank in this save");
    }
    original = snapshot();
    render();
    $("editor").hidden = false;
    setStatus(`loaded ${file.name}`, "ok");
    window.ev?.("editor:open"); // public/ev.js
  } catch (err) {
    console.error(err);
    save = null;
    $("editor").hidden = true;
    setStatus(`couldn't read that file: ${err.message}`, "error");
  }
}

function snapshot() {
  const bank = new Map();
  for (const tab of getComponentData(save, "MelvorBase:Bank", "Inventory").tabs) {
    for (const s of tab.stacks) bank.set(s.item, s.quantity);
  }
  return {
    xp: new Map(skills(save).map((s) => [s.id, s.exp.xp])),
    wallet: new Map(getComponentData(save, "MelvorBase:Bank", "Wallet").stacks.map((s) => [s.currency, s.quantity])),
    bank,
  };
}

// ---- rendering --------------------------------------------------------------

function render() {
  renderSummary();
  renderSkills();
  renderCurrencies();
  renderBank();
  updateChanges();
}

function renderSummary() {
  const h = save.header;
  const parts = [
    ["character", h.characterName],
    ["mode", h.gamemode],
    ["total level", h.totalLevel],
    ["save version", save.version],
  ];
  const el = $("summary");
  el.replaceChildren(...parts.map(([k, v]) => {
    const div = document.createElement("div");
    div.append(Object.assign(document.createElement("span"), { textContent: `${k} ` }), Object.assign(document.createElement("b"), { textContent: String(v) }));
    return div;
  }));
  if (save.version !== SUPPORTED_VERSION) {
    el.append(Object.assign(document.createElement("div"), {
      className: "warn",
      textContent: `built for save version ${SUPPORTED_VERSION}, this save is version ${save.version} - double-check it in game`,
    }));
  }
}

function numberInput({ value, min, max, step = "1", onChange, label }) {
  const input = document.createElement("input");
  input.type = "number";
  input.min = String(min);
  if (max !== undefined) input.max = String(max);
  input.step = step;
  input.value = String(value);
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => onChange(input));
  return input;
}

// A row is a name (with the game's icon when there is one) followed by controls.
function row(id, name, controls, changed) {
  const tr = document.createElement("tr");
  if (changed) tr.className = "changed";
  const td = document.createElement("td");
  td.className = "name";
  const src = gameData.icon.get(id);
  if (src) td.append(Object.assign(document.createElement("img"), { src, alt: "", width: 24, height: 24, loading: "lazy" }));
  td.append(Object.assign(document.createElement("span"), { textContent: name }));
  tr.append(td);
  for (const c of controls) {
    const cell = document.createElement("td");
    cell.className = "num";
    cell.append(c);
    tr.append(cell);
  }
  return tr;
}

function renderSkills() {
  $("cap").textContent = String(LEVEL_CAP);
  const body = $("skills").tBodies[0];
  body.replaceChildren(...skills(save).map(({ id, exp }) => {
    const name = prettyId(id);
    const level = numberInput({
      value: exp.level, min: 1, max: LEVEL_CAP, label: `${name} level`,
      onChange(input) {
        const v = Math.round(Number(input.value));
        if (!Number.isFinite(v) || v < 1 || v > LEVEL_CAP) { input.value = String(exp.level); return; }
        if (v !== exp.level) { exp.xp = xpForLevel(v); exp.level = v; }
        renderSkills(); updateChanges();
      },
    });
    const xp = numberInput({
      value: exp.xp, min: 0, step: "any", label: `${name} xp`,
      onChange(input) {
        const v = Number(input.value);
        if (!Number.isFinite(v) || v < 0) { input.value = String(exp.xp); return; }
        exp.xp = v; exp.level = levelFromXp(v);
        renderSkills(); updateChanges();
      },
    });
    return row(id, name, [level, xp], original.xp.get(id) !== exp.xp);
  }));
}

function renderCurrencies() {
  const wallet = getComponentData(save, "MelvorBase:Bank", "Wallet");
  $("currencies").tBodies[0].replaceChildren(...wallet.stacks.map((s) => {
    const name = gameData.currencyName.get(s.currency) ?? prettyId(s.currency);
    const input = document.createElement("input");
    input.inputMode = "numeric";
    input.pattern = "[0-9]+";
    input.value = s.quantity.toString();
    input.setAttribute("aria-label", name);
    input.addEventListener("change", () => {
      const text = input.value.trim();
      if (!/^[0-9]+$/.test(text) || BigInt(text) > INT64_MAX) { input.value = s.quantity.toString(); return; }
      s.quantity = BigInt(text);
      renderCurrencies(); updateChanges();
    });
    return row(s.currency, name, [input], original.wallet.get(s.currency) !== s.quantity);
  }));
}

function renderBank() {
  const bank = getComponentData(save, "MelvorBase:Bank", "Inventory");
  $("add-tab").replaceChildren(...bank.tabs.map((t, i) => new Option(t.label || `Tab ${i + 1}`, String(i))));
  $("bank").replaceChildren(...bank.tabs.map((tab, ti) => {
    const section = document.createElement("div");
    section.className = "tab";
    const h3 = document.createElement("h3");
    h3.append(tab.label || `Tab ${ti + 1}`, " ", Object.assign(document.createElement("span"), { textContent: `${tab.stacks.length} items` }));
    const table = document.createElement("table");
    table.innerHTML = "<thead><tr><th>item</th><th>quantity</th><th></th></tr></thead>";
    const body = document.createElement("tbody");
    tab.stacks.forEach((s, si) => {
      const name = itemName(s.item);
      const qty = numberInput({
        value: s.quantity, min: 0, max: INT32_MAX, label: `${name} quantity`,
        onChange(input) {
          const v = Math.round(Number(input.value));
          if (!Number.isFinite(v) || v < 0 || v > INT32_MAX) { input.value = String(s.quantity); return; }
          s.quantity = v;
          renderBank(); updateChanges();
        },
      });
      const remove = Object.assign(document.createElement("button"), { className: "remove", textContent: "×", title: `remove ${name}`, type: "button" });
      remove.setAttribute("aria-label", `remove ${name}`);
      remove.addEventListener("click", () => { tab.stacks.splice(si, 1); renderBank(); updateChanges(); });
      body.append(row(s.item, name, [qty, remove], original.bank.get(s.item) !== s.quantity));
    });
    table.append(body);
    const wrap = Object.assign(document.createElement("div"), { className: "scroll" });
    wrap.append(table);
    section.append(h3, wrap);
    return section;
  }));
}

function countChanges() {
  let n = 0;
  for (const s of skills(save)) if (original.xp.get(s.id) !== s.exp.xp) n++;
  for (const s of getComponentData(save, "MelvorBase:Bank", "Wallet").stacks) if (original.wallet.get(s.currency) !== s.quantity) n++;
  const now = new Map();
  for (const tab of getComponentData(save, "MelvorBase:Bank", "Inventory").tabs) for (const s of tab.stacks) now.set(s.item, s.quantity);
  for (const [item, q] of now) if (original.bank.get(item) !== q) n++;
  for (const item of original.bank.keys()) if (!now.has(item)) n++;
  return n;
}

function updateChanges() {
  const n = countChanges();
  $("changes").textContent = n === 0 ? "no changes yet" : `${n} change${n === 1 ? "" : "s"}`;
}

// ---- actions ----------------------------------------------------------------

$("add-item").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const msg = $("add-msg");
  const item = gameData.itemByName.get($("add-name").value.trim().toLowerCase());
  const qty = Math.round(Number($("add-qty").value));
  if (!item) { msg.textContent = "pick an item from the list"; return; }
  if (!Number.isFinite(qty) || qty < 1) { msg.textContent = "quantity must be at least 1"; return; }

  const bank = getComponentData(save, "MelvorBase:Bank", "Inventory");
  const existing = bank.tabs.flatMap((t) => t.stacks).find((s) => s.item === item.id);
  if (existing) {
    existing.quantity = Math.min(INT32_MAX, existing.quantity + qty);
    msg.textContent = `${item.name} is already in the bank, so ${qty} were added to that stack (now ${existing.quantity}).`;
  } else {
    bank.tabs[Number($("add-tab").value)].stacks.push({
      quantity: Math.min(INT32_MAX, qty), isPlaceholder: bank.automaticItemPlaceholder, isLocked: false, item: item.id,
    });
    msg.textContent = `added ${qty} × ${item.name}`;
  }
  $("add-name").value = "";
  renderBank(); updateChanges();
});

$("download").addEventListener("click", () => {
  try {
    syncHeader(save);
    const body = serializeSave(save);
    parseSave(body); // sanity check before handing it over
    const compressed = brotli.compress(body, { quality: 9 });
    const url = URL.createObjectURL(new Blob([compressed], { type: "application/octet-stream" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `save_${uuidString(save.header.uuid)}.sav` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    renderSummary();
    setStatus(`downloaded ${a.download}`, "ok");
    window.ev?.("editor:download");
  } catch (err) {
    console.error(err);
    setStatus(`couldn't build the save: ${err.message}`, "error");
  }
});

$("file").addEventListener("change", (ev) => { const f = ev.target.files?.[0]; if (f) openFile(f); });
const drop = $("drop");
drop.addEventListener("dragover", (ev) => { ev.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (ev) => {
  ev.preventDefault();
  drop.classList.remove("over");
  const f = ev.dataTransfer?.files?.[0];
  if (f) openFile(f);
});
