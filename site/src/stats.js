// Visitor statistics, kept in Workers Analytics Engine (binding STATS, dataset DATASET).
// Read back by /admin/stats (src/db/admin-stats.js).
//
// Two kinds of record go in, in one layout:
// - a request: every page (an HTML response), API call, robots.txt/sitemap.xml and shared
//   luck card image the Worker serves, written by track() after the response is made.
//   Stylesheets, scripts, data files and /assets/ are not recorded.
// - an event: something a browser reports to POST /api/ev (public/ev.js): "view" when a
//   page has loaded, and names like "combat:sim" for things done on a page.
//
// Telling people from bots: Cloudflare's bot score is not on this plan, so
// - `cls` is read from the user agent (and Cloudflare's verified bot list): bot, preview
//   (link unfurlers: Discord, Slack…), tool (curl, python…), browser, or other.
// - a "view" event only comes from something that ran the page's script, which most
//   scrapers calling themselves Chrome don't. Real visits are the view events with
//   cls = browser; browser page requests without one are probably scrapers.
//
// No cookies, and no IP address or user agent is stored. `visitor` is a hash of both with
// the day and the secret STATS_SALT, so it ties one visitor's records together for a day
// and means nothing the next. Without STATS_SALT it is left empty.
//
// A data point (the order is the schema, so only ever add to the end):
//   blobs:   1 kind (page|api|meta|card|mod|event)  2 host (main|db|mods)  3 section  4 path
//            5 cls  6 name (the bot or tool, or the browser family)  7 country
//            8 ref (host of an outside referrer)  9 visitor  10 event  11 device (mobile|desktop)
//            12 network (the AS organisation)
//   doubles: 1 status  2 asn  3 nav (1 = a browser navigation, by its Sec-Fetch headers)
//   index:   host:kind
export const DATASET = "melvor_site";
export const EVENT_PATH = "/api/ev";

const PREVIEW = /discordbot|slackbot|slack-imgproxy|twitterbot|facebookexternalhit|facebot|whatsapp|telegrambot|linkedinbot|embedly|skypeuripreview|iframely|mastodon|bluesky|redditbot|pinterest|vkshare|snapchat|steam/i;
const BOT = /bot\b|bot[/;)_ -]|crawl|spider|slurp|archiver|scan|monitor|lighthouse|pagespeed|gptbot|chatgpt|oai-search|claude|anthropic|perplexity|bytespider|amazonbot|yandex|baidu|duckduck|bingpreview|semrush|ahrefs|petal|feed|uptime|pingdom|statuscake|google-|googleother|mediapartners|meta-external|headless|phantomjs|puppeteer|playwright|selenium|scrapy|python-requests/i;
const TOOL = /^(curl|wget|python|go-http-client|java|okhttp|axios|node|undici|ruby|php|libwww|httpie|postman|insomnia|aiohttp|httpx|got|deno|bun|rust|reqwest|guzzle|apache-httpclient|dart|powershell|lua|perl)\b/i;
const BOT_NAME = /[a-z0-9_.-]*(?:bot|spider|crawler|crawl|slurp|preview|externalhit|fetcher|archiver|search|scan|monitor|headless\w*|lighthouse|scrapy|python-requests|whatsapp|mastodon|bluesky|embedly|iframely|steam)[a-z0-9_.-]*/i;
// Order matters: Edge and Opera also say Chrome, Chrome also says Safari.
const BROWSERS = [["Edge", /\bEdg(e|A|iOS)?\//], ["Opera", /\bOPR\//], ["Firefox", /\b(Firefox|FxiOS)\//], ["Chrome", /\b(Chrome|CriOS)\//], ["Safari", /\bSafari\//]];

// What kind of client this is, from its user agent and Cloudflare's verified bot list.
export function classify(ua, cf) {
  ua = String(ua ?? "");
  const verified = Boolean(cf?.verifiedBotCategory || cf?.botManagement?.verifiedBot);
  const first = ua.split(/[\s/;(]/)[0].slice(0, 40);
  const botName = () => (BOT_NAME.exec(ua)?.[0] ?? first).slice(0, 40) || "unnamed";
  if (PREVIEW.test(ua)) return { cls: "preview", name: botName() };
  if (verified || BOT.test(ua)) return { cls: "bot", name: botName() };
  if (TOOL.test(ua)) return { cls: "tool", name: first };
  if (ua.startsWith("Mozilla/5.0 ")) {
    const family = BROWSERS.find(([, re]) => re.test(ua))?.[0];
    if (family) return { cls: "browser", name: family };
  }
  return { cls: "other", name: first || "none" };
}

const hostOf = (url) => (url.hostname.startsWith("db.") ? "db" : url.hostname.startsWith("mods.") ? "mods" : "main");
const clip = (s, n) => String(s ?? "").slice(0, n);

// The first path segment, as a name for the part of the site. Pinned database versions
// (/v/<buildid>/…) are one section.
export function sectionOf(pathname) {
  return clip(pathname.split("/").filter(Boolean)[0] ?? "home", 30).toLowerCase();
}

// The host of a referrer, when it is somewhere else ("" for this site's own pages).
export function outsideHost(referrer) {
  try {
    const host = new URL(referrer).hostname.toLowerCase();
    return /(^|\.)melvor\.aevv\.net$|^(db\.)?localhost$/.test(host) ? "" : clip(host, 80);
  } catch {
    return "";
  }
}

// What is recorded of a request, or null for one that isn't (assets, scripts, admin pages).
export function requestKind(url, response) {
  const p = url.pathname;
  if (p === EVENT_PATH || p.startsWith("/assets/") || p === "/admin" || p.startsWith("/admin/")) return null;
  if (p.startsWith("/api/")) return "api";
  if (p === "/robots.txt" || p === "/sitemap.xml") return "meta";
  if (/^\/luck\/[^/]+\.png$/.test(p)) return "card";
  // a mod package downloaded from the registry (mods/registry.js)
  if (/^\/r\/[^/]+\/download$/.test(p)) return "mod";
  return (response.headers.get("content-type") ?? "").startsWith("text/html") ? "page" : null;
}

async function visitorId(request, env, now) {
  if (!env.STATS_SALT) return "";
  const day = new Date(now).toISOString().slice(0, 10);
  const who = `${env.STATS_SALT}|${day}|${request.headers.get("cf-connecting-ip") ?? ""}|${request.headers.get("user-agent") ?? ""}`;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(who)));
  return [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function write(request, env, url, now, { kind, path, status, ref, event = "" }) {
  const cf = request.cf ?? {};
  const ua = request.headers.get("user-agent") ?? "";
  const { cls, name } = classify(ua, cf);
  const host = hostOf(url);
  const nav = request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document";
  env.STATS.writeDataPoint({
    blobs: [
      kind,
      host,
      // Paths nobody made (probes for /wp-login.php and the like) would be a section each.
      status === 404 ? "404" : sectionOf(path),
      clip(path, 160),
      cls,
      name,
      clip(cf.country, 2),
      ref,
      await visitorId(request, env, now),
      event,
      /\b(Mobile|Android|iPhone|iPad)\b/.test(ua) ? "mobile" : "desktop",
      clip(cf.asOrganization, 60),
    ],
    doubles: [status, Number(cf.asn) || 0, nav ? 1 : 0],
    indexes: [`${host}:${kind}`],
  });
}

// Records a request the Worker has answered. Never throws, and never waits on the response.
export function track(request, env, ctx, url, response, now = Date.now()) {
  try {
    if (!env.STATS) return;
    const kind = requestKind(url, response);
    if (!kind) return;
    const entry = { kind, path: url.pathname, status: response.status, ref: outsideHost(request.headers.get("referer")) };
    ctx.waitUntil(write(request, env, url, now, entry).catch((e) => console.warn("stats:", e?.message ?? e)));
  } catch (e) {
    console.warn("stats:", e?.message ?? e);
  }
}

// POST /api/ev (public/ev.js): n = the event, p = the page's path, r = its referrer.
// Only this site's own pages may post (Origin), and only names and paths of the expected
// shape are kept: nothing else a visitor sends is stored.
const EVENT_NAME = /^[a-z][a-z0-9-]{0,19}(:[a-z0-9-]{1,20})?$/;
const empty = (status, headers = {}) => new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });

export async function eventApi(request, env, url, now = Date.now()) {
  if (request.method !== "POST") return empty(405, { allow: "POST" });
  if (request.headers.get("origin") !== url.origin) return empty(403);
  let form;
  try {
    form = new URLSearchParams(clip(await request.text(), 1000));
  } catch {
    return empty(400);
  }
  const name = form.get("n") ?? "";
  const path = form.get("p") ?? "";
  if (!EVENT_NAME.test(name) || !path.startsWith("/") || path.length > 160 || path.startsWith("/admin")) return empty(400);
  if (env.EVENTS) {
    try {
      if (!(await env.EVENTS.limit({ key: `ev:${request.headers.get("cf-connecting-ip") ?? "local"}` })).success) return empty(429);
    } catch {}
  }
  if (env.STATS) {
    try {
      await write(request, env, url, now, { kind: "event", path, status: 200, ref: outsideHost(form.get("r")), event: name });
    } catch (e) {
      console.warn("stats:", e?.message ?? e);
    }
  }
  return empty(204);
}
