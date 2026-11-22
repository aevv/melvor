// The site header, shared by every page on both hosts. Edit the nav here and nowhere else.
// - Database pages (src/db/html.js) call siteHeader() when they render.
// - Static pages (site/public/**.html) keep a plain copy of the header so they still look
//   right under `python3 -m http.server`, but the Worker replaces it with this one on the
//   way out (rewriteStaticHeader), so a stale copy never reaches production.

export const MAIN_SITE = "https://melvor.aevv.net";
export const DB_SITE = "https://db.melvor.aevv.net";
export const MODS_SITE = "https://mods.melvor.aevv.net";
// The source of all of this.
export const GITHUB = "https://github.com/aevv/melvor";
// Where to talk about any of it.
export const DISCORD = "https://discord.gg/frWQbWcgsu";

// id: which link is "this page" (aria-current). dbHome: the database index to link to (a
// pinned /v/<buildid>/ version links back into itself). hideLive: pinned versions.
const NAV = [
  { id: "db", label: "database", href: (o) => `${DB_SITE}${o.dbHome ?? "/"}` },
  { id: "live", label: "live", href: () => `${DB_SITE}/live`, hide: (o) => o.hideLive },
  { id: "banks", label: "banks", href: () => `${DB_SITE}/banks/` },
  { id: "combat", label: "combat calculator", href: () => `${MAIN_SITE}/combat/` },
  { id: "gp", label: "gp/hour", href: () => `${MAIN_SITE}/gp/` },
  { id: "luck", label: "luck", href: () => `${MAIN_SITE}/luck/` },
  { id: "save-editor", label: "save editor", href: () => `${MAIN_SITE}/save-editor/` },
  { id: "mods", label: "mods", href: () => `${MODS_SITE}/` },
  { id: "discord", label: "discord", href: () => DISCORD },
  { id: "github", label: "github", href: () => GITHUB },
  { id: "aevv", label: "aevv.net", href: () => "https://aevv.net/" },
];

// Phones: the nav is folded away behind this button (styles.css, max-width: 600px). It only
// toggles a class on the header, so it is written inline instead of needing a script file.
const MENU_BUTTON = `<button class="menu" type="button" aria-label="menu" aria-expanded="false" aria-controls="site-nav" onclick="this.setAttribute('aria-expanded', this.parentNode.classList.toggle('open'))"><span></span></button>`;

// Inner HTML of <header class="site">. It also loads /ev.js (page views and events for
// /admin/stats, see src/stats.js), since this is the one thing every page has.
export function siteHeaderInner(opts = {}) {
  const links = NAV.filter((n) => !n.hide?.(opts))
    .map((n) => `<a href="${n.href(opts)}"${n.id === opts.current ? ` aria-current="page"` : ""}>${n.label}</a>`)
    .join("\n      ");
  return `
    <a class="home" href="${MAIN_SITE}/">melvor.aevv.net</a>
    ${MENU_BUTTON}
    <nav id="site-nav">
      ${links}
    </nav>
    <script src="/ev.js" defer></script>
  `;
}

export function siteHeader(opts = {}) {
  return `<header class="site">${siteHeaderInner(opts)}</header>`;
}

// Static pages on the main host: which nav item each path belongs to.
function currentFor(pathname) {
  if (pathname.startsWith("/combat")) return "combat";
  if (pathname.startsWith("/gp")) return "gp";
  if (pathname.startsWith("/save-editor")) return "save-editor";
  if (pathname.startsWith("/luck")) return "luck";
  return null;
}

// Replaces the header of a static HTML page from ASSETS. Non-HTML responses pass through.
export function rewriteStaticHeader(response, pathname) {
  if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;
  const inner = siteHeaderInner({ current: currentFor(pathname) });
  const out = new HTMLRewriter()
    .on("header.site", { element: (el) => el.setInnerContent(inner, { html: true }) })
    .transform(response);
  // The asset's ETag covers the file, not the header injected into it.
  const headers = new Headers(out.headers);
  headers.delete("etag");
  return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
}
