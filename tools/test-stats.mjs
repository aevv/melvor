// Checks for the visitor statistics (site/src/stats.js): how a client is classified, what
// is recorded of a request, and what POST /api/ev takes and refuses. The dataset is a
// stand-in that keeps what is written. Nothing touches the network.
// Usage: node tools/test-stats.mjs
import { siteHeaderInner } from "../site/src/header.js";
import { classify, eventApi, outsideHost, requestKind, sectionOf, track } from "../site/src/stats.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`);
};

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const cases = [
  [CHROME, {}, "browser", "Chrome"],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", {}, "browser", "Safari"],
  ["Mozilla/5.0 (X11; Linux x86_64; rv:144.0) Gecko/20100101 Firefox/144.0", {}, "browser", "Firefox"],
  [`${CHROME} Edg/141.0.0.0`, {}, "browser", "Edge"],
  ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", { verifiedBotCategory: "Search Engine Crawler" }, "bot", "Googlebot"],
  ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", {}, "bot", "GPTBot"],
  ["Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)", {}, "bot", "AhrefsBot"],
  ["Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", {}, "preview", "Discordbot"],
  ["facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", {}, "preview", "facebookexternalhit"],
  ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/141.0.0.0 Safari/537.36", {}, "bot", "HeadlessChrome"],
  [CHROME, { verifiedBotCategory: "Monitoring & Analytics" }, "bot", "Mozilla"],
  ["curl/8.5.0", {}, "tool", "curl"],
  ["python-requests/2.32.0", {}, "bot", "python-requests"],
  ["Go-http-client/2.0", {}, "tool", "Go-http-client"],
  ["", {}, "other", "none"],
  ["Mozilla/5.0", {}, "other", "Mozilla"],
];
for (const [ua, cf, cls, name] of cases) {
  const got = classify(ua, cf);
  check(`classify: ${name} is a ${cls}`, got.cls === cls && got.name === name, JSON.stringify(got));
}

check("section: first segment, home for /", sectionOf("/") === "home" && sectionOf("/item/CopperBar") === "item" && sectionOf("/save-editor/") === "save-editor");
check("referrer: outside hosts only", outsideHost("https://www.reddit.com/r/x") === "www.reddit.com" && outsideHost("https://db.melvor.aevv.net/item/") === "" && outsideHost("https://melvor.aevv.net/") === "" && outsideHost("nope") === "" && outsideHost(null) === "");

const html = () => new Response("<p>", { headers: { "content-type": "text/html; charset=utf-8" } });
const kind = (path, r = html()) => requestKind(new URL(`https://melvor.aevv.net${path}`), r);
check(
  "kinds: pages, api, meta and cards are kept, the rest isn't",
  kind("/gp/") === "page" && kind("/api/search") === "api" && kind("/robots.txt", new Response("")) === "meta" && kind("/luck/abcde.png", new Response("")) === "card" &&
    kind("/styles.css", new Response("", { headers: { "content-type": "text/css" } })) === null && kind("/assets/items/x.webp") === null && kind("/admin/stats") === null && kind("/api/ev") === null,
);

// A dataset that keeps what it is given, and a ctx that can be waited on.
const made = () => {
  const points = [], waits = [];
  return { points, env: { STATS: { writeDataPoint: (p) => points.push(p) }, STATS_SALT: "salt" }, ctx: { waitUntil: (p) => waits.push(p) }, settle: () => Promise.all(waits) };
};
const req = (url, { ua = CHROME, ip = "203.0.113.5", headers = {}, cf = { country: "GB", asn: 2856, asOrganization: "BT" }, ...init } = {}) => {
  const r = new Request(url, { ...init, headers: { "user-agent": ua, "cf-connecting-ip": ip, ...headers } });
  Object.defineProperty(r, "cf", { value: cf });
  return r;
};
const NOW = Date.UTC(2026, 10, 18, 12);

{
  const m = made();
  const url = new URL("https://db.melvor.aevv.net/item/CopperBar?x=1");
  track(req(url, { headers: { referer: "https://www.google.com/search?q=secret", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }), m.env, m.ctx, url, html(), NOW);
  await m.settle();
  const p = m.points[0];
  check("track: one data point, in the documented order", m.points.length === 1 && p.blobs.length === 12 && p.doubles.length === 3 && p.indexes.length === 1, JSON.stringify(p));
  check("track: kind, host, section, path without the query", p.blobs.slice(0, 4).join("|") === "page|db|item|/item/CopperBar" && p.indexes[0] === "db:page");
  check("track: class, country, referrer host only, device, network", p.blobs[4] === "browser" && p.blobs[5] === "Chrome" && p.blobs[6] === "GB" && p.blobs[7] === "www.google.com" && p.blobs[9] === "" && p.blobs[10] === "desktop" && p.blobs[11] === "BT");
  check("track: status, asn, navigation", p.doubles.join() === "200,2856,1");
  check("track: nothing identifying is stored", /^[0-9a-f]{16}$/.test(p.blobs[8]) && !JSON.stringify(p).includes("203.0.113") && !JSON.stringify(p).includes("AppleWebKit") && !JSON.stringify(p).includes("secret"));

  const again = async (opts, now = NOW) => {
    const n = made();
    track(req(url, opts), n.env, n.ctx, url, html(), now);
    await n.settle();
    return n.points[0].blobs[8];
  };
  check("visitor: the same all day, different the next, per address", (await again({})) === p.blobs[8] && (await again({}, NOW + 86400_000)) !== p.blobs[8] && (await again({ ip: "203.0.113.6" })) !== p.blobs[8]);
  const n = made();
  delete n.env.STATS_SALT;
  track(req(url), n.env, n.ctx, url, html(), NOW);
  await n.settle();
  check("visitor: empty without the salt", n.points[0].blobs[8] === "");

  const q = made();
  const junk = new URL("https://melvor.aevv.net/wp-login.php");
  track(req(junk, { ua: "curl/8.5.0" }), q.env, q.ctx, junk, new Response("<p>", { status: 404, headers: { "content-type": "text/html" } }), NOW);
  const css = new URL("https://melvor.aevv.net/styles.css");
  track(req(css), q.env, q.ctx, css, new Response("", { headers: { "content-type": "text/css" } }), NOW);
  await q.settle();
  check("track: a 404 goes in the 404 section, a stylesheet nowhere", q.points.length === 1 && q.points[0].blobs[2] === "404" && q.points[0].blobs[4] === "tool" && q.points[0].doubles[0] === 404);
  let threw = false;
  try {
    track(req(url), { STATS: { writeDataPoint() { throw new Error("down"); } } }, m.ctx, url, html(), NOW);
    track(req(url), {}, m.ctx, url, html(), NOW);
    await m.settle();
  } catch {
    threw = true;
  }
  check("track: a broken or missing dataset never breaks the request", !threw);
}

// --- POST /api/ev
{
  const m = made();
  const url = new URL("https://melvor.aevv.net/api/ev");
  const post = (body, opts = {}) =>
    eventApi(req(url, { method: "POST", body: new URLSearchParams(body), headers: { origin: "https://melvor.aevv.net", ...opts.headers }, ...opts.init }), opts.env ?? m.env, url, NOW);
  let r = await post({ n: "view", p: "/gp/", r: "https://www.reddit.com/r/MelvorIdle/comments/1" });
  let p = m.points.at(-1);
  check("event: a view is kept", r.status === 204 && p.blobs.slice(0, 4).join("|") === "event|main|gp|/gp/" && p.blobs[9] === "view" && p.blobs[7] === "www.reddit.com" && p.blobs[4] === "browser" && p.indexes[0] === "main:event");
  r = await post({ n: "combat:sim", p: "/combat/", r: "" });
  check("event: a named action is kept", r.status === 204 && m.points.at(-1).blobs[9] === "combat:sim" && m.points.at(-1).blobs[7] === "");
  const before = m.points.length;
  const refused = async (name, status, body, opts) => {
    const got = (await post(body, opts)).status;
    check(`event refused: ${name}`, got === status && m.points.length === before, `status ${got}`);
  };
  await refused("another site's page", 403, { n: "view", p: "/" }, { headers: { origin: "https://evil.example" } });
  await refused("no origin", 403, { n: "view", p: "/" }, { headers: { origin: "" } });
  await refused("a name of the wrong shape", 400, { n: "View <b>", p: "/" });
  await refused("a name too long", 400, { n: "a".repeat(30), p: "/" });
  await refused("no path", 400, { n: "view" });
  await refused("a path that isn't one", 400, { n: "view", p: "https://x" });
  await refused("a path too long", 400, { n: "view", p: `/${"a".repeat(200)}` });
  await refused("an admin page", 400, { n: "view", p: "/admin/stats" });
  await refused("over the rate limit", 429, { n: "view", p: "/" }, { env: { ...m.env, EVENTS: { limit: async () => ({ success: false }) } } });
  check("event refused: GET", (await eventApi(req(url), m.env, url, NOW)).status === 405 && m.points.length === before);
}

// The Worker itself (routing /api/ev before the hosts, recording on the way out) only runs
// under wrangler: check it with `wrangler dev`.
check("every page's header loads the script", siteHeaderInner().includes('<script src="/ev.js" defer></script>'));

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
