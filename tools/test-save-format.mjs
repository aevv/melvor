// Round-trip test: parse each save, serialize it again, and require identical bytes.
// Usage: node tools/test-save-format.mjs <save.sav> [...]
import { readFileSync } from "node:fs";
import { brotliDecompressSync, brotliCompressSync, constants } from "node:zlib";
import { parseSave, serializeSave, skills, syncHeader, uuidString, levelFromXp, getComponentData } from "../site/public/save-editor/save-format.js";

const decompress = (b) => brotliDecompressSync(b, { finishFlush: constants.BROTLI_OPERATION_FLUSH });
let failed = false;
for (const file of process.argv.slice(2)) {
  const raw = new Uint8Array(decompress(readFileSync(file)));
  const save = parseSave(raw);
  const out = serializeSave(save);
  const same = out.length === raw.length && out.every((b, i) => b === raw[i]);
  console.log(`${file.split("/").pop()}: v${save.version} ${save.header.characterName} uuid=${uuidString(save.header.uuid)} entities=${save.entities.length} roundtrip=${same ? "OK" : "MISMATCH"}`);
  if (!same) { failed = true; continue; }

  // Every decoded skill level must match what the game stored (version 28 and older store it,
  // capped at the demo's 60; later saves hold the xp alone).
  const cap = save.version < 29 ? 60 : undefined;
  for (const s of skills(save)) {
    if (levelFromXp(s.exp.xp, cap) !== s.exp.level) { console.log(`  level mismatch ${s.id}: xp ${s.exp.xp} stored ${s.exp.level} computed ${levelFromXp(s.exp.xp)}`); failed = true; }
  }
  const before = { ...save.header };
  syncHeader(save);
  for (const k of ["totalLevel", "gp", "slayerCoins"]) if (before[k] !== save.header[k]) { console.log(`  header ${k} ${before[k]} -> ${save.header[k]}`); failed = true; }

  // Edit, re-serialize, re-parse.
  const wallet = getComponentData(save, "MelvorBase:Bank", "Wallet");
  wallet.stacks[0].quantity += 1000n;
  const bank = getComponentData(save, "MelvorBase:Bank", "Inventory");
  bank.tabs[0].stacks.push({ quantity: 5, isPlaceholder: bank.automaticItemPlaceholder, isLocked: false, item: "MelvorBase:CopperOre" });
  syncHeader(save);
  const edited = parseSave(serializeSave(save));
  const w2 = getComponentData(edited, "MelvorBase:Bank", "Wallet");
  const b2 = getComponentData(edited, "MelvorBase:Bank", "Inventory");
  const ok = w2.stacks[0].quantity === wallet.stacks[0].quantity && b2.tabs[0].stacks.at(-1).item === "MelvorBase:CopperOre" && edited.header.gp === save.header.gp;
  console.log(`  edit+reparse: ${ok ? "OK" : "FAIL"}; compressed ${brotliCompressSync(serializeSave(save)).length} bytes`);
  if (!ok) failed = true;
}
process.exit(failed ? 1 : 0);
