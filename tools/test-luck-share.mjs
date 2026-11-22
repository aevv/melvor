// Checks for shared luck cards (site/src/luck-share.js): what the endpoint accepts and
// refuses, that the same card gets the same code, the image route, and the card's SVG.
// Runs against an in-memory database made from the migration, a stand-in for R2 and a
// stand-in for the PNG renderer; nothing touches the network.
// Usage: node tools/test-luck-share.mjs
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { canonical, luckShareApi, luckShareImage, SHARE_PATH } from "../site/src/luck-share.js";
import { cardSvg, wrap } from "../site/src/luck-card-svg.js";

const data = JSON.parse(readFileSync(new URL("../site/public/luck/luck-data.json", import.meta.url), "utf8"));
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../site/migrations/0007_luck_shares.sql", import.meta.url), "utf8"));
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
  run: async () => sqlite.prepare(sql).run(...args),
  exec() { return /^\s*SELECT/i.test(sql) ? this.all() : this.run().then(() => ({ results: [] })); },
});
const DB = { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.exec())) };
const bucket = new Map();
const GAME_ASSETS = {
  put: async (k, v) => void bucket.set(k, v),
  get: async (k) => (bucket.has(k) ? { body: bucket.get(k), arrayBuffer: async () => bucket.get(k).buffer } : null),
};
const LUCK_SHARE = { block: false, keys: [], limit: async ({ key }) => (LUCK_SHARE.keys.push(key), { success: !LUCK_SHARE.block }) };
const env = { DB, GAME_ASSETS, LUCK_SHARE };

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};
const count = () => sqlite.prepare("SELECT COUNT(*) AS n FROM luck_shares").get().n;

// A real roll with one source, and a real pet, from the data file.
const roll = data.rolls.find((r) => r.g === "Thieving" && r.src.length === 1 && r.q === 1);
const src = roll.src[0];
const pet = data.pets[0];
const GOOD = `k=drop&g=${roll.g}&id=${roll.item}&n=9446&p=${src.p}&got=3&c=67&st=${src.t}&sn=${encodeURIComponent(src.n).replace(/%20/g, "+")}`;
const PET = `k=pet&g=${pet.skill}&id=${pet.id}&n=9200000&p=${Number((1 / pet.scale).toPrecision(8))}&got=0&c=40`;
const post = (query, headers = {}) => {
  const url = new URL(`https://melvor.aevv.net/api/luck/share?${query}`);
  return luckShareApi(new Request(url, { method: "POST", headers: { origin: url.origin, "cf-connecting-ip": "1.2.3.4", ...headers } }), env, url, Date.now(), data);
};

// ---- the numbers ------------------------------------------------------------------------------
const q = (s) => new URLSearchParams(s);
check("canonical keeps a good card", canonical(q(GOOD), data) === GOOD, canonical(q(GOOD), data));
check("canonical ignores key order and extras", canonical(q("x=1&c=67&" + GOOD), data) === GOOD);
check("canonical pet", canonical(q(PET + "&st=Enemy&sn=x"), data) === PET, canonical(q(PET), data));
check("canonical drops a source the item doesn't have", canonical(q(GOOD.replace(/sn=[^&]*/, "sn=Somebody")), data) === GOOD.replace(/&st=.*$/, ""));
check("canonical trims the name", new URLSearchParams(canonical(q(GOOD + "&who=" + "a".repeat(80)), data)).get("who").length === 30);
check("canonical strips control characters", new URLSearchParams(canonical(q(GOOD + "&who=a%0Ab%00c"), data)).get("who") === "abc");
for (const [name, bad] of [
  ["kind", GOOD.replace("k=drop", "k=x")], ["id shape", GOOD.replace(`id=${roll.item}`, "id=a/b")], ["no such item", GOOD.replace(`id=${roll.item}`, "id=NotAnItem")],
  ["item in another group", GOOD.replace(`g=${roll.g}`, "g=Nowhere")], ["no tries", GOOD.replace("n=9446", "n=0")],
  ["fraction of a try", GOOD.replace("n=9446", "n=1.5")], ["chance of 1", GOOD.replace(/p=[^&]*/, "p=1")], ["chance of 0", GOOD.replace(/p=[^&]*/, "p=0")],
  ["negative got", GOOD.replace("got=3", "got=-1")], ["nan", GOOD.replace("got=3", "got=abc")], ["nothing checked", GOOD.replace("c=67", "c=0")],
  ["a pet twice", PET.replace("got=0", "got=2")], ["a pet at another chance", PET.replace(/p=[^&]*/, "p=0.5")], ["no such pet", PET.replace(`id=${pet.id}`, "id=Rex")], ["empty", ""],
]) check(`canonical refuses: ${name}`, canonical(q(bad), data) === null);
check("path", SHARE_PATH.exec("/luck/ywg2n")?.[2] === undefined && SHARE_PATH.exec("/luck/ywg2n.png")?.[2] === ".png" && !SHARE_PATH.test("/luck/luck.js") && !SHARE_PATH.test("/luck/") && !SHARE_PATH.test("/luck/abcdef") && !SHARE_PATH.test("/luck/ABCDE") && !SHARE_PATH.test("/luck/ywg2n.jpg"));

// ---- the endpoint -----------------------------------------------------------------------------
let res = await post(GOOD);
let body = await res.json();
check("share: stored", res.status === 200 && /^[a-z1-9]{5}$/.test(body.code) && body.url === `/luck/${body.code}` && count() === 1, JSON.stringify(body));
const first = body.code;
check("share: numbers kept in their fixed form", sqlite.prepare("SELECT data FROM luck_shares WHERE code = ?").get(first).data === GOOD);
check("share: nothing in the bucket yet", bucket.size === 0);
check("share: limiter asked per visitor", LUCK_SHARE.keys.at(-1) === "share:1.2.3.4");
body = await (await post("zz=1&" + GOOD)).json();
check("share: the same card gets the same code", body.code === first && count() === 1);
body = await (await post(GOOD + "&who=aevv")).json();
const named = body.code;
check("share: a name makes it another card", named !== first && count() === 2);
check("canonical: the luckiest card", canonical(q(GOOD + "&s=lucky&who=a"), data) === GOOD.replace("&st=", "&s=lucky&st=") + "&who=a", canonical(q(GOOD + "&s=lucky"), data));
check("canonical refuses: lucky with nothing got", canonical(q(GOOD.replace("got=3", "got=0") + "&s=lucky"), data) === null && canonical(q(PET + "&s=lucky"), data) === null);
check("share: a pet", (await post(PET)).status === 200 && count() === 3);
check("share: bad numbers", (await post(GOOD.replace(/p=[^&]*/, "p=2"))).status === 400 && count() === 3);
check("share: not in the game data", (await post(GOOD.replace(`id=${roll.item}`, "id=NotAnItem"))).status === 400 && count() === 3);
{
  const url = new URL(`https://melvor.aevv.net/api/luck/share?${GOOD}&who=c`);
  const other = await luckShareApi(new Request(url, { method: "POST", headers: { origin: "https://evil.example" } }), env, url, Date.now(), data);
  const none = await luckShareApi(new Request(url, { method: "POST" }), env, url, Date.now(), data);
  check("share: another site's page is refused", other.status === 403 && none.status === 403 && count() === 3);
  check("share: GET", (await luckShareApi(new Request(url), env, url, Date.now(), data)).status === 405);
}
LUCK_SHARE.block = true;
check("share: rate limited", (await post(GOOD + "&who=d")).status === 429 && count() === 3);
LUCK_SHARE.block = false;

// ---- the image --------------------------------------------------------------------------------
const drawn = [];
const draw = async (card) => (drawn.push(card), new Uint8Array([1, 2, 3]));
const image = (code) => luckShareImage(new Request(`https://melvor.aevv.net/luck/${code}.png`), env, null, code, draw, data);
bucket.set(`card${roll.i.replace(/^\/assets/, "").replace(/\.webp$/, ".png")}`, new Uint8Array([9, 9]));
res = await image(named);
check("image: drawn from the stored numbers", res?.headers.get("content-type") === "image/png" && drawn.length === 1 && `${drawn[0].title} ${drawn[0].sub}`.includes(roll.n.toLowerCase()) && `${drawn[0].title} ${drawn[0].sub}`.includes(src.n.toLowerCase()) && drawn[0].who === "aevv's save" && drawn[0].foot === "check your luck at melvor.aevv.net", JSON.stringify(drawn[0]));
check("image: with the item's icon", drawn[0].icon?.length === 2);
check("image: kept in the bucket", bucket.get(`luck/${named}.png`)?.length === 3);
res = await image(named);
check("image: served from the bucket after that", res.status === 200 && drawn.length === 1);
check("image: no such code", (await image("zzzzz")) === null && drawn.length === 1);
check("image: a pet has no source in its words", (await image(sqlite.prepare("SELECT code FROM luck_shares WHERE data = ?").get(PET).code)) && `${drawn[1].title} ${drawn[1].sub}`.includes(pet.n.toLowerCase()));

{
  const before = count();
  const code = (await (await post(GOOD + "&s=lucky")).json()).code;
  check("share: the luckiest card is its own card", code !== first && count() === before + 1);
  await image(code);
  check("image: the luckiest card's words", drawn.at(-1).tone === "good" && drawn.at(-1).sub.startsWith("chance of doing this well"), JSON.stringify(drawn.at(-1)));
  sqlite.prepare("DELETE FROM luck_shares WHERE code = ?").run(code);
}
sqlite.prepare("UPDATE luck_shares SET hidden = 1 WHERE code = ?").run(named);
check("hidden: no image, even a kept one", (await image(named)) === null);
check("hidden: sharing it again is refused", (await post(GOOD + "&who=aevv")).status === 403 && count() === 3);

// The daily cap.
const nowS = Math.floor(Date.now() / 1000);
const ins = sqlite.prepare("INSERT INTO luck_shares (code, hash, data, created_at) VALUES (?, ?, ?, ?)");
for (let i = 0; i < 500; i++) ins.run(`x${i}`, `h${i}`, "", nowS - 10);
check("share: daily cap", (await post(GOOD + "&who=e")).status === 429);
check("share: the cap doesn't stop a card that exists", (await post(GOOD)).status === 200);

// ---- the svg ----------------------------------------------------------------------------------
check("wrap: by characters", wrap("aaaa bbbb cccc", 10 * 0.6 * 10, 10, 3).join("|") === "aaaa bbbb|cccc");
check("wrap: too many lines end in an ellipsis", wrap("aaaa bbbb cccc dddd", 5 * 0.6 * 10, 10, 2).join("|") === "aaaa|bbbb…");
check("wrap: a long word is cut", wrap("abcdefghijkl", 5 * 0.6 * 10, 10, 2)[0] === "abcd…");
const svg = cardSvg({ tone: "bad", title: "no <b>tags</b> & \"quotes\"", odds: "99%", sub: "chance of having one by now", who: "<script>'s save", foot: "check your luck at melvor.aevv.net", icon: null });
check("svg: text is escaped", !/<b>|<script>/.test(svg) && svg.includes("&lt;script&gt;") && svg.includes("&amp;"));
check("svg: no icon, no image", !svg.includes("<image"));
check("svg: drawn at 800x420 from a 1200x630 layout", svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="420" viewBox="0 0 1200 630">'));
check("svg: last line and whose save", svg.includes(">check your luck at melvor.aevv.net<") && svg.includes("&lt;script&gt;'s save"));
check("svg: no name, no top line", (cardSvg({ tone: "bad", title: "t", odds: "1%", sub: "s", who: "", foot: "f", icon: null }).match(/<text /g) ?? []).length === 4);
check("svg: an icon is embedded as a png", cardSvg({ tone: "fine", title: "t", odds: "1%", sub: "s", foot: "f", icon: new Uint8Array([1, 2, 3]) }).includes('href="data:image/png;base64,AQID"'));

console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
