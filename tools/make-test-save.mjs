// Make an edited copy of a save in a NEW slot (fresh UUID), for checking that the
// game accepts editor output without touching existing saves.
// Usage: node tools/make-test-save.mjs <source.sav> <out-dir>
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { brotliDecompressSync, brotliCompressSync, constants } from "node:zlib";
import { parseSave, serializeSave, skills, getComponentData, syncHeader, uuidString, xpForLevel } from "../site/public/save-editor/save-format.js";

const [src, outDir] = process.argv.slice(2);
const save = parseSave(new Uint8Array(brotliDecompressSync(readFileSync(src), { finishFlush: constants.BROTLI_OPERATION_FLUSH })));

// .NET Guid.ToByteArray(): first three groups little-endian.
const uuid = randomUUID();
const hex = uuid.replace(/-/g, "");
const b = Uint8Array.from(hex.match(/../g).map((x) => parseInt(x, 16)));
save.header.uuid = Uint8Array.from([b[3], b[2], b[1], b[0], b[5], b[4], b[7], b[6], ...b.slice(8)]);
if (uuidString(save.header.uuid) !== uuid) throw new Error("uuid byte order");
save.header.characterName = `${save.header.characterName} (editor test)`;

const wc = skills(save).find((s) => s.id === "MelvorBase:Woodcutting").exp;
wc.level = 30; wc.xp = xpForLevel(30);
getComponentData(save, "MelvorBase:Bank", "Wallet").stacks.find((s) => s.currency === "MelvorBase:GoldPieces").quantity += 100000n;
const bank = getComponentData(save, "MelvorBase:Bank", "Inventory");
bank.tabs[0].stacks.push({ quantity: 500, isPlaceholder: bank.automaticItemPlaceholder, isLocked: false, item: "MelvorBase:WillowLog" });
syncHeader(save);

const out = `${outDir}/save_${uuid}.sav`;
writeFileSync(out, brotliCompressSync(serializeSave(save)));
console.log(out);
