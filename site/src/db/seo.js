// robots.txt and sitemap.xml for the database host (default version only).
import { DB_SITE, esc } from "./html.js";

export function robots() {
  const body = `User-agent: *
Disallow: /search
Disallow: /api/
Disallow: /v/

Sitemap: ${DB_SITE}/sitemap.xml
`;
  return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" } });
}

// Every page of the default version (~6,000 URLs; the limit per sitemap is 50,000).
export async function sitemap(site) {
  const { results } = await site.db.prepare("SELECT type, id FROM objects WHERE version = ? ORDER BY type, id").bind(site.version).all();
  const lastmod = site.current.imported_at.slice(0, 10);
  const urls = ["/", "/live", "/live/trends", ...site.types.map((t) => site.typeHref(t.type)), ...results.map((o) => site.objHref(o.type, o.id))];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${esc(DB_SITE + u)}</loc><lastmod>${lastmod}</lastmod></url>`).join("\n")}
</urlset>
`;
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
}
