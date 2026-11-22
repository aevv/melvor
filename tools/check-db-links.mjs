// Crawl the game database site and report every internal link that doesn't return 200.
// Usage: node tools/check-db-links.mjs [base-url]   (default http://127.0.0.1:8787, i.e.
//   `cd site && wrangler dev --local-upstream db.melvor.aevv.net`)
// Exits non-zero if any link is broken. Redirects count as broken: pages should link canonically.
const base = new URL(process.argv[2] ?? "http://127.0.0.1:8787/");
const seen = new Map(); // path -> status
const from = new Map(); // path -> first page linking to it
const queue = ["/"];
let pages = 0;

async function visit(path) {
  const res = await fetch(new URL(path, base), { redirect: "manual" });
  seen.set(path, res.status);
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("text/html")) return;
  pages++;
  const html = await res.text();
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    const u = new URL(href.replace(/&amp;/g, "&"), new URL(path, base));
    if (u.origin !== base.origin) continue;
    const p = u.pathname;
    if (/\.(css|js|ico|png|svg)$/.test(p)) continue;
    if (!seen.has(p) && !from.has(p)) {
      from.set(p, path);
      queue.push(p);
    }
  }
}

const CONCURRENCY = 8;
const running = new Set();
while (queue.length || running.size) {
  while (queue.length && running.size < CONCURRENCY) {
    const p = queue.shift();
    const t = visit(p).catch((e) => seen.set(p, String(e))).finally(() => running.delete(t));
    running.add(t);
  }
  await Promise.race(running);
  if (pages % 500 === 0) process.stdout.write(`\r${pages} pages`);
}
const bad = [...seen].filter(([, s]) => s !== 200);
console.log(`\r${pages} pages crawled, ${seen.size} links checked, ${bad.length} broken`);
for (const [p, s] of bad.slice(0, 50)) console.log(`  ${s} ${p}   (linked from ${from.get(p)})`);
process.exit(bad.length ? 1 : 0);
