// Dump the entity/component structure of a Melvor Idle 2 .sav file.
import { readFileSync } from "node:fs";
import { brotliDecompressSync, constants } from "node:zlib";

const buf = brotliDecompressSync(readFileSync(process.argv[2]), { finishFlush: constants.BROTLI_OPERATION_FLUSH });
const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
let p = 0;
const i32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
const i64 = () => { const v = dv.getBigInt64(p, true); p += 8; return v; };
const u8 = () => buf[p++];
const str = () => {
  let len = 0, shift = 0, b;
  do { b = u8(); len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  const s = buf.toString("utf8", p, p + len); p += len; return s;
};

console.log("decompressed bytes:", buf.length);
console.log("version:", i32());
const uuid = buf.subarray(p, p + 16); p += 16;
console.log("header:", { uuid: uuid.toString("hex"), name: str(), mode: str(), ts: i64(),
  entity: str(), entityIcon: str(), action: str(), actionIcon: str(),
  totalLevel: i32(), gp: i64(), slayer: i64(), demo: u8() });

const n = i32();
console.log("entities:", n);
for (let i = 0; i < n; i++) {
  const id = str(); const len = i32(); const end = p + len;
  const nc = i32(); const comps = [];
  for (let c = 0; c < nc; c++) { const cid = str(); const cl = i32(); comps.push(`${cid}(${cl})`); p += cl; }
  if (p > end) console.log("  !! components overrun the entity region", p, end);
  // Some entities write more after their components (a FirstTime bool, for one).
  console.log(`  ${id} [${len}b]: ${comps.join(", ")}${p < end ? ` + ${end - p}b tail` : ""}`);
  p = end;
}
console.log("trailing bytes after entities:", buf.length - p);
