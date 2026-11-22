// Zip archives for the mod registry: reading what an author uploads and writing what a
// player downloads. Only what a mod's archive needs (modding/core/Package.cs writes them):
// stored and deflated entries, no encryption, no zip64, no split archives. It needs only
// DecompressionStream, so it runs in the Worker and in Node.
//
//   readZip(bytes, limits)   -> [{ path, method, crc, size, packed (the bytes as stored) }]
//   unpack(entry, limits)    -> the file's bytes, checked against its size and CRC
//   writeZip(entries)        -> bytes. An entry is one from readZip (copied as it is,
//                               nothing is compressed again) or { path, bytes } (stored)
//
// An upload is never passed on as it came: the registry reads the entries and writes a
// new archive from them, so nothing that isn't a listed file (data between entries,
// comments, extra fields, a second central directory) reaches a player.
import { isPath } from "./release.js";

export class ZipError extends Error {}
const fail = (message) => { throw new ZipError(message); };

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const END_SIZE = 22, MAX_COMMENT = 0xffff;
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1; // 2000-01-01, as Package.cs writes
const UTF8 = 0x0800, ENCRYPTED = 0x0001 | 0x0040 | 0x2000;

let table = null;
export function crc32(bytes) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// The entries of an archive, directories left out. limits: { files, unpacked } (the most
// files, and the most bytes they may say they unpack to). Throws ZipError.
export function readZip(bytes, limits = {}) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - END_SIZE; i >= 0 && i >= bytes.length - END_SIZE - MAX_COMMENT; i--) {
    if (view.getUint32(i, true) === END) { end = i; break; }
  }
  if (end < 0) fail("not a zip archive");
  const count = view.getUint16(end + 10, true), size = view.getUint32(end + 12, true), start = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0 || view.getUint16(end + 8, true) !== count) fail("a split archive");
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) fail("a zip64 archive: too big");
  if (start + size > end) fail("the archive's index runs past its end");
  if (limits.files != null && count > limits.files) fail(`more than ${limits.files} files`);

  const entries = [];
  const seen = new Set();
  let at = start, total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || view.getUint32(at, true) !== CENTRAL) fail("the archive's index is damaged");
    const flags = view.getUint16(at + 8, true), method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true), packedSize = view.getUint32(at + 20, true), fileSize = view.getUint32(at + 24, true);
    const nameSize = view.getUint16(at + 28, true), extraSize = view.getUint16(at + 30, true), commentSize = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = bytes.subarray(at + 46, at + 46 + nameSize);
    at += 46 + nameSize + extraSize + commentSize;
    if (at > end) fail("the archive's index is damaged");

    let path;
    try {
      // without the UTF-8 flag a name is in an old code page: only plain ASCII is the same there
      if (!(flags & UTF8) && name.some((b) => b > 0x7e)) throw 0;
      path = new TextDecoder("utf-8", { fatal: true }).decode(name);
    } catch {
      fail("a file's name is not UTF-8");
    }
    if (path.endsWith("/") && fileSize === 0) continue; // a directory
    if (!isPath(path)) fail(`a file's name can't be in a package: ${path}`);
    // one name twice, or two that are the same file where case doesn't matter (Windows)
    if (seen.has(path.toLowerCase())) fail(`${path} is there twice`);
    seen.add(path.toLowerCase());
    if (flags & ENCRYPTED) fail(`${path} is encrypted`);
    if (method !== 0 && method !== 8) fail(`${path} is compressed in a way this can't read`);
    if (packedSize === 0xffffffff || fileSize === 0xffffffff || local === 0xffffffff) fail("a zip64 archive: too big");
    if (method === 0 && packedSize !== fileSize) fail(`${path} is damaged`);
    total += fileSize;
    if (limits.unpacked != null && total > limits.unpacked) fail(`unpacks to more than ${limits.unpacked} bytes`);

    if (local + 30 > start || view.getUint32(local, true) !== LOCAL) fail(`${path} is damaged`);
    const data = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (data + packedSize > start) fail(`${path} is damaged`);
    entries.push({ path, method, crc, size: fileSize, packed: bytes.subarray(data, data + packedSize) });
  }
  return entries;
}

// A file's bytes. Stops as soon as there is more than the entry said (a zip bomb lies).
export async function unpack(entry) {
  let out;
  if (entry.method === 0) out = entry.packed;
  else {
    out = new Uint8Array(entry.size);
    let length = 0;
    try {
      const reader = new Blob([entry.packed]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.length > entry.size) {
          await reader.cancel().catch(() => {});
          throw 0;
        }
        out.set(value, length);
        length += value.length;
      }
    } catch {
      fail(`${entry.path} is damaged`);
    }
    if (length !== entry.size) fail(`${entry.path} is damaged`);
  }
  if (crc32(out) !== entry.crc) fail(`${entry.path} is damaged`);
  return out;
}

// An archive of the entries, in the order given. The same entries give the same bytes.
export function writeZip(entries) {
  const list = entries.map((e) => {
    const stored = e.packed === undefined;
    return {
      name: new TextEncoder().encode(e.path), method: stored ? 0 : e.method, packed: stored ? e.bytes : e.packed,
      crc: stored ? crc32(e.bytes) : e.crc, size: stored ? e.bytes.length : e.size,
    };
  });
  const index = list.reduce((n, e) => n + 46 + e.name.length, 0);
  const out = new Uint8Array(list.reduce((n, e) => n + 30 + e.name.length + e.packed.length, 0) + index + END_SIZE);
  const view = new DataView(out.buffer);
  const header = (at, e, central) => {
    view.setUint32(at, central ? CENTRAL : LOCAL, true);
    if (central) view.setUint16(at + 4, 20, true); // made by
    at += central ? 6 : 4;
    view.setUint16(at, 20, true); // version needed
    view.setUint16(at + 2, UTF8, true);
    view.setUint16(at + 4, e.method, true);
    view.setUint16(at + 6, 0, true); // time
    view.setUint16(at + 8, DOS_DATE, true);
    view.setUint32(at + 10, e.crc, true);
    view.setUint32(at + 14, e.packed.length, true);
    view.setUint32(at + 18, e.size, true);
    view.setUint16(at + 22, e.name.length, true);
    return at + 26; // past the extra field's length, which stays 0
  };
  let at = 0;
  for (const e of list) {
    e.offset = at;
    at = header(at, e, false);
    out.set(e.name, at);
    out.set(e.packed, at + e.name.length);
    at += e.name.length + e.packed.length;
  }
  const start = at;
  for (const e of list) {
    at = header(at, e, true);
    // comment length (2), disk (2) and attributes (2 + 4) stay 0
    view.setUint32(at + 10, e.offset, true);
    out.set(e.name, at + 14);
    at += 14 + e.name.length;
  }
  view.setUint32(at, END, true);
  view.setUint16(at + 8, list.length, true);
  view.setUint16(at + 10, list.length, true);
  view.setUint32(at + 12, index, true);
  view.setUint32(at + 16, start, true);
  return out;
}
