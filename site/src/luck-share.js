// Shared luck cards, on the main host.
//   POST /api/luck/share?<numbers>   -> {code, url}
//   GET  /luck/<code>                the luck page, opened on that card
//   GET  /luck/<code>.png            the card as an image
// The page (public/luck/luck.js) posts the numbers its headline card was made from. They go
// to D1 (luck_shares, migration 0007). The image is drawn here from those numbers the first
// time it is asked for (luck-card.js) and kept in R2 at luck/<code>.png; it is the page's
// og:image, so a pasted link shows the card.
//
// What is kept is only what is on the card: which pet or item, tries, chance, how many were
// got, how many things were checked, which of the two cards it is (unluckiest or luckiest), which source, and the character name if the visitor
// ticked the box. Everything but that name is checked against the game data
// (public/luck/luck-data.json): the pet or item and its source have to exist, and their
// names and icons come from the data. The name is the one typed string, and it is only ever
// drawn or set as text.
//
// Limits: the LUCK_SHARE rate limiter per visitor (wrangler.jsonc), SHARES_PER_DAY
// site-wide, and the same numbers get the same code.
// Taking one down: /admin/luck on the database host (db/admin-luck.js), or by hand
// UPDATE luck_shares SET hidden = 1 WHERE code = '<code>' (the page and the image then 404;
// browsers and the edge may keep the image for up to an hour).
import { MAIN_SITE } from "./header.js";
import { CARD } from "./luck-card-svg.js";
import { cardWords, sharedRow, SOURCE_TYPES } from "../public/luck/luck-save.js";

export { CARD };
const SHARES_PER_DAY = 500;
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz123456789"; // 32, so a byte maps evenly
const CODE_LENGTH = 5;
export const SHARE_PATH = /^\/luck\/([a-z1-9]{5})(\.png)?$/;
const ID = /^[A-Za-z0-9_]{1,64}$/;
export const SHARE_CODE = /^[a-z1-9]{5}$/;
export const imageKey = (code) => `luck/${code}.png`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (status, error) => json({ error }, status);

// Control characters out, trimmed, cut to length.
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);

// The card's numbers in one fixed form (a query string, keys in this order), or null when
// they can't be a card of this game data. The page reads the same keys (sharedRow()).
export function canonical(q, data) {
  const k = q.get("k"), g = q.get("g") ?? "", id = q.get("id") ?? "";
  if (k !== "pet" && k !== "drop") return null;
  if (!ID.test(g) || !ID.test(id)) return null;
  const n = Number(q.get("n")), p = Number(q.get("p")), got = Number(q.get("got")), c = Number(q.get("c"));
  if (!Number.isInteger(n) || n < 1 || n > 1e12) return null;
  if (!(p > 0) || !(p < 1)) return null;
  if (!Number.isInteger(got) || got < 0 || got > 1e9 || (k === "pet" && got > 1)) return null;
  if (!Number.isInteger(c) || c < 1 || c > 1e5) return null;
  const out = new URLSearchParams();
  out.set("k", k); out.set("g", g); out.set("id", id);
  out.set("n", String(n)); out.set("p", String(Number(p.toPrecision(8)))); out.set("got", String(got)); out.set("c", String(c));
  const row = sharedRow(data, q);
  if (!row) return null;
  // The luckiest card: only for something that was got.
  if (q.get("s") === "lucky") {
    if (!(row.better < 1)) return null;
    out.set("s", "lucky");
  }
  // The source is kept only when it is one the data lists for this item.
  if (k === "drop" && row.sources.length === 1 && SOURCE_TYPES.includes(row.sources[0].t)) { out.set("st", row.sources[0].t); out.set("sn", row.sources[0].n); }
  const who = text(q.get("who"), 30);
  if (who) out.set("who", who);
  return out.toString();
}

// The game data the page uses, read from the static assets and kept for the isolate's life.
let gameData = null;
export async function loadData(request, env) {
  if (!gameData) {
    const res = await env.ASSETS.fetch(new Request(new URL("/luck/luck-data.json", request.url)));
    if (!res.ok) throw new Error(`luck-data.json: ${res.status}`);
    gameData = await res.json();
  }
  return gameData;
}

async function sha256(s) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const newCode = () => [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((b) => CODE_CHARS[b & 31]).join("");

export async function luckShareApi(request, env, url, now = Date.now(), data = null) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (request.headers.get("origin") !== url.origin) return fail(403, "forbidden");
  const visitor = request.headers.get("cf-connecting-ip") ?? "local";
  if (env.LUCK_SHARE) {
    try {
      if (!(await env.LUCK_SHARE.limit({ key: `share:${visitor}` })).success) return fail(429, "slow down - try again in a minute");
    } catch { /* limiter down: the daily cap still holds */ }
  }
  const numbers = canonical(url.searchParams, data ?? await loadData(request, env));
  if (!numbers) return fail(400, "bad request");

  const db = env.DB, nowS = Math.floor(now / 1000), hash = await sha256(numbers);
  const done = (row) => (row.hidden ? fail(403, "this one was taken down") : json({ code: row.code, url: `/luck/${row.code}` }));
  const [existing, recent] = await db.batch([
    db.prepare("SELECT code, hidden FROM luck_shares WHERE hash = ?").bind(hash),
    db.prepare("SELECT COUNT(*) AS n FROM luck_shares WHERE created_at > ?").bind(nowS - 86400),
  ]);
  if (existing.results[0]) return done(existing.results[0]);
  if (recent.results[0].n >= SHARES_PER_DAY) return fail(429, "too many shared today - try again tomorrow");

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode();
    try {
      await db.prepare("INSERT INTO luck_shares (code, hash, data, created_at) VALUES (?, ?, ?, ?)").bind(code, hash, numbers, nowS).run();
      return json({ code, url: `/luck/${code}` });
    } catch {
      // The code was taken (try another), or the same card arrived twice at once (use that row).
      const row = (await db.prepare("SELECT code, hidden FROM luck_shares WHERE hash = ?").bind(hash).all()).results[0];
      if (row) return done(row);
    }
  }
  return fail(500, "couldn't save that - try again");
}

// GET /luck/<code>.png: the card, drawn from the stored numbers the first time and kept in
// R2 after that. null when there is no such card. `draw` is luck-card.js's cardPng (passed
// in, so tests can run without the WebAssembly renderer).
export async function luckShareImage(request, env, ctx, code, draw, data = null) {
  const row = (await env.DB.prepare("SELECT data FROM luck_shares WHERE code = ? AND hidden = 0").bind(code).all()).results[0];
  if (!row) return null;
  const headers = { "content-type": "image/png", "cache-control": "public, max-age=3600" };
  const kept = await env.GAME_ASSETS.get(imageKey(code));
  if (kept) return new Response(kept.body, { headers });
  const q = new URLSearchParams(row.data);
  const shared = sharedRow(data ?? await loadData(request, env), q);
  if (!shared) return null; // the game data moved on and no longer has this pet or item
  // The icon as a PNG (tools/build-db.mjs writes those next to the WebP ones, under card/).
  const icon = shared.icon ? await env.GAME_ASSETS.get(`card${shared.icon.replace(/^\/assets/, "").replace(/\.\w+$/, ".png")}`) : null;
  const png = await draw({ ...cardWords(shared, q.get("who") ?? "", q.get("s") === "lucky"), icon: icon ? new Uint8Array(await icon.arrayBuffer()) : null });
  const put = env.GAME_ASSETS.put(imageKey(code), png, { httpMetadata: { contentType: "image/png" } });
  if (ctx) ctx.waitUntil(put); else await put;
  return new Response(png, { headers });
}

// GET /luck/<code>: the luck page with the card's numbers and image put into its head, or
// null when there is no such card (the caller then serves its usual 404).
export async function luckSharePage(request, env, code) {
  const row = (await env.DB.prepare("SELECT data FROM luck_shares WHERE code = ? AND hidden = 0").bind(code).all()).results[0];
  if (!row) return null;
  const page = await env.ASSETS.fetch(new Request(new URL("/luck/", request.url), { method: "GET" }));
  if (!page.ok) return null;
  const image = `${MAIN_SITE}/luck/${code}.png`, here = `${MAIN_SITE}/luck/${code}`;
  const attr = (name, value) => ({ element: (el) => el.setAttribute(name, value) });
  const out = new HTMLRewriter()
    .on('link[rel="canonical"]', attr("href", here))
    .on('meta[property="og:url"]', attr("content", here))
    .on("head", {
      element(el) {
        const meta = (key, name, value) => el.append(`<meta ${key}="${name}" content="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}" />\n`, { html: true });
        meta("name", "luck-share", row.data);
        meta("name", "robots", "noindex");
        meta("property", "og:image", image);
        meta("property", "og:image:width", String(CARD.width));
        meta("property", "og:image:height", String(CARD.height));
        meta("name", "twitter:card", "summary_large_image");
      },
    })
    .transform(page);
  const headers = new Headers(out.headers);
  headers.delete("etag");
  headers.set("cache-control", "public, max-age=60");
  return new Response(out.body, { status: 200, headers });
}
