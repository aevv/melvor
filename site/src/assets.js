// Game assets (icons etc.) from R2, served at /assets/<key> with edge caching.
// R2 keys are the path after /assets/, e.g. /assets/items/CopperOre.webp -> items/CopperOre.webp.
// Upload with tools/upload-assets.sh.

const CACHE_CONTROL = "public, max-age=86400";

export async function serveAsset(request, env, ctx) {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }

  let key;
  try {
    key = decodeURIComponent(url.pathname.slice("/assets/".length));
  } catch {
    return notFound();
  }
  if (!key || key.endsWith("/") || key.split("/").some((p) => p === "" || p === "." || p === "..")) {
    return notFound();
  }
  // Shared luck cards are kept in this bucket too, but only /luck/<code>.png serves them
  // (luck-share.js), so that taking one down works.
  // Mod packages are here as well, and only the registry serves them (mods/registry.js).
  if (key.startsWith("luck/") || key.startsWith("mods/")) return notFound();

  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/assets/${key}`, { method: "GET" });
  let response = await cache.match(cacheKey);
  if (!response) {
    const object = await env.GAME_ASSETS.get(key);
    if (!object) return notFound();
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("cache-control", CACHE_CONTROL);
    response = new Response(object.body, { headers });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }

  const etag = response.headers.get("etag");
  if (etag && request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { etag, "cache-control": CACHE_CONTROL } });
  }
  if (request.method === "HEAD") return new Response(null, { headers: response.headers });
  return response;
}

function notFound() {
  return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}
