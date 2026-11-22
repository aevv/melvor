// Who an author is, for the mod registry: sign-in with GitHub and the registry's own
// sessions. Authors sign in with GitHub, straight from the Worker. Players need no
// account.
//
// The command line signs in with GitHub's device flow, passed through here so that the
// GitHub token never leaves the Worker:
//   POST /api/login/start    -> { user_code, verification_uri, device_code, interval, expires_in }
//   POST /api/login/finish   device_code=…  -> 202 { pending, interval } until the author
//                            has typed the code in at GitHub, then 200 { token, login, expires }
//   GET  /api/whoami         (Authorization: Bearer <token>) -> { login }
//   POST /api/logout         forgets the session
// On success the Worker asks GitHub who the token belongs to, keeps their id and login
// (mod_authors), throws the GitHub token away (and asks GitHub to revoke it) and hands
// back a token of its own (mod_sessions, kept only as a hash). No scopes are asked for:
// all that is wanted is the account's identity.
//
// A browser signs in with the same OAuth app's web flow, for an author's own page
// (author.js):
//   GET  /login                  -> GitHub, with a state kept in a cookie for ten minutes
//   GET  /auth/github/callback   GitHub sends the author back here with a code: the same
//                                steps as above, then a session cookie and on to /me
//   POST /logout                 forgets the session and the cookie
// The cookie (__Host-umt: this host only, HttpOnly, SameSite=Lax) holds a session token
// like the command line's, for 30 days. It is read by pages only (authorOfCookie): every
// /api/ route wants the Authorization header, so another site can't make a signed-in
// browser publish anything. The callback address is the one registered on the OAuth app,
// so the web flow only works on the real host.
//
// Settings: the secrets GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, of the OAuth app (with
// device flow enabled). Without the id, nobody can sign in; the web flow needs the secret too.
import { page } from "./html.js";
import { hashHex } from "./release.js";

const SESSION_DAYS = 90;
const BROWSER_DAYS = 30;
const COOKIE = "__Host-umt";
const STATE_COOKIE = "__Host-umt-state";
const CALLBACK = "/auth/github/callback";
const TOKEN = /^umt_[A-Za-z0-9_-]{43}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{8,200}$/;
const AGENT = "umitoo-registry";

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
export const fail = (status, error) => json({ error }, status);

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const tokenHash = (token) => hashHex(new TextEncoder().encode(token));

// The per-visitor limiter (wrangler.jsonc), shared by sign-in and uploads.
export async function limited(request, env, what) {
  if (!env.MODS_WRITE) return false;
  try {
    return !(await env.MODS_WRITE.limit({ key: `${what}:${request.headers.get("cf-connecting-ip") ?? "local"}` })).success;
  } catch {
    return false; // limiter down: the daily caps still hold
  }
}

async function github(url, form, token) {
  const headers = { accept: "application/json", "user-agent": AGENT };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, form ? { method: "POST", headers, body: new URLSearchParams(form) } : { headers });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function loginStart(request, env) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (!env.GITHUB_CLIENT_ID) return fail(503, "sign-in isn't set up yet");
  if (await limited(request, env, "login")) return fail(429, "slow down - try again in a minute");
  const got = await github("https://github.com/login/device/code", { client_id: env.GITHUB_CLIENT_ID });
  if (typeof got?.device_code !== "string" || typeof got.user_code !== "string") return fail(502, "GitHub didn't answer - try again");
  return json({
    user_code: got.user_code, verification_uri: "https://github.com/login/device", device_code: got.device_code,
    interval: Number(got.interval) || 5, expires_in: Number(got.expires_in) || 900,
  });
}

export async function loginFinish(request, env, ctx, now = Date.now()) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (!env.GITHUB_CLIENT_ID) return fail(503, "sign-in isn't set up yet");
  let code;
  try {
    code = new URLSearchParams((await request.text()).slice(0, 1000)).get("device_code") ?? "";
  } catch {
    code = "";
  }
  if (!DEVICE_CODE.test(code)) return fail(400, "bad request");
  const got = await github("https://github.com/login/oauth/access_token", {
    client_id: env.GITHUB_CLIENT_ID, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  if (!got) return fail(502, "GitHub didn't answer - try again");
  if (got.error === "authorization_pending") return json({ pending: true }, 202);
  if (got.error === "slow_down") return json({ pending: true, interval: Number(got.interval) || 10 }, 202);
  if (got.error === "expired_token") return fail(410, "that code ran out - start again");
  if (got.error === "access_denied") return fail(403, "sign-in was cancelled");
  if (typeof got.access_token !== "string") return fail(400, "GitHub refused that code");
  const session = await openSession(env, ctx, got.access_token, now, SESSION_DAYS);
  return session.error ? fail(session.status, session.error) : json(session);
}

// What both ways of signing in end with: who the GitHub token belongs to, the token
// thrown away, and a session of the registry's own. { token, login, expires }, or
// { status, error }.
async function openSession(env, ctx, githubToken, now, days) {
  const user = await github("https://api.github.com/user", null, githubToken);
  // the token has done its one job
  const revoke = revokeGithubToken(env, githubToken);
  if (ctx) ctx.waitUntil(revoke); else await revoke;
  if (!Number.isSafeInteger(user?.id) || typeof user.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(user.login)) return { status: 502, error: "GitHub didn't say who you are - try again" };

  const db = env.DB, nowS = Math.floor(now / 1000);
  await db.prepare("INSERT INTO mod_authors (id, login, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET login = excluded.login").bind(user.id, user.login, nowS).run();
  const author = (await db.prepare("SELECT banned FROM mod_authors WHERE id = ?").bind(user.id).all()).results[0];
  if (!author || author.banned) return { status: 403, error: "this account can't publish here" };

  const token = "umt_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const expires = nowS + days * 86400;
  await db.batch([
    db.prepare("DELETE FROM mod_sessions WHERE expires_at < ?").bind(nowS),
    db.prepare("INSERT INTO mod_sessions (token_hash, author_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(await tokenHash(token), user.id, nowS, expires),
  ]);
  return { token, login: user.login, expires };
}

// --- the browser

const cookieOf = (request, name) => {
  for (const part of (request.headers.get("cookie") ?? "").split(/;\s*/)) {
    if (part.startsWith(name + "=")) return part.slice(name.length + 1);
  }
  return "";
};
const setCookie = (name, value, seconds) => `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`;
const sameText = (a, b) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};
const loginProblem = (status, text) => page("sign in", `<h1>sign in</h1><p class="note">${text}</p><p><a href="/login">try again</a></p>`, status);

export async function browserLogin(request, env, url) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return loginProblem(503, "sign-in isn't set up yet");
  if (await limited(request, env, "login")) return loginProblem(429, "slow down - try again in a minute");
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const to = new URL("https://github.com/login/oauth/authorize");
  to.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, redirect_uri: url.origin + CALLBACK, state, allow_signup: "false" });
  return new Response(null, { status: 302, headers: { location: to.href, "set-cookie": setCookie(STATE_COOKIE, state, 600), "cache-control": "no-store" } });
}

export async function browserCallback(request, env, ctx, url, now = Date.now()) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return loginProblem(503, "sign-in isn't set up yet");
  if (await limited(request, env, "login")) return loginProblem(429, "slow down - try again in a minute");
  const state = url.searchParams.get("state") ?? "", kept = cookieOf(request, STATE_COOKIE), code = url.searchParams.get("code") ?? "";
  // the state proves this browser started the sign-in it is finishing
  if (!kept || !sameText(state, kept)) return loginProblem(400, "that sign-in didn't start here, or took too long");
  if (url.searchParams.get("error") === "access_denied") return loginProblem(403, "sign-in was cancelled");
  if (!DEVICE_CODE.test(code)) return loginProblem(400, "GitHub sent no code");
  const got = await github("https://github.com/login/oauth/access_token", {
    client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: url.origin + CALLBACK,
  });
  if (!got) return loginProblem(502, "GitHub didn't answer");
  if (typeof got.access_token !== "string") return loginProblem(400, "GitHub refused that code");
  const session = await openSession(env, ctx, got.access_token, now, BROWSER_DAYS);
  if (session.error) return loginProblem(session.status, session.error);
  const headers = new Headers({ location: "/me?in", "cache-control": "no-store" });
  headers.append("set-cookie", setCookie(COOKIE, session.token, BROWSER_DAYS * 86400));
  headers.append("set-cookie", setCookie(STATE_COOKIE, "", 0));
  return new Response(null, { status: 302, headers });
}

export async function browserLogout(request, env, url) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const token = cookieOf(request, COOKIE);
  if (TOKEN.test(token)) await env.DB.prepare("DELETE FROM mod_sessions WHERE token_hash = ?").bind(await tokenHash(token)).run();
  return new Response(null, { status: 303, headers: { location: "/me", "set-cookie": setCookie(COOKIE, "", 0), "cache-control": "no-store" } });
}

async function revokeGithubToken(env, token) {
  if (!env.GITHUB_CLIENT_SECRET) return;
  try {
    await fetch(`https://api.github.com/applications/${encodeURIComponent(env.GITHUB_CLIENT_ID)}/token`, {
      method: "DELETE",
      headers: {
        accept: "application/vnd.github+json", "user-agent": AGENT, "content-type": "application/json",
        authorization: "Basic " + btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`),
      },
      body: JSON.stringify({ access_token: token }),
    });
  } catch { /* it has no scopes and is forgotten here either way */ }
}

const bearer = (request) => {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  return TOKEN.test(token) ? token : null;
};

// The signed-in author of a browser's page request, from its cookie. For pages only:
// nothing that changes anything may go by this (see the header).
export const authorOfCookie = (request, env, now = Date.now()) => authorOfToken(cookieOf(request, COOKIE), env, now);

// The signed-in author of a request: { id, login, trusted }, or null.
export const authorOf = (request, env, now = Date.now()) => authorOfToken(bearer(request), env, now);

async function authorOfToken(token, env, now) {
  if (!token || !TOKEN.test(token)) return null;
  const row = (await env.DB.prepare(
    "SELECT a.id, a.login, a.trusted FROM mod_sessions s JOIN mod_authors a ON a.id = s.author_id WHERE s.token_hash = ? AND s.expires_at > ? AND a.banned = 0",
  ).bind(await tokenHash(token), Math.floor(now / 1000)).all()).results[0];
  return row ? { id: row.id, login: row.login, trusted: !!row.trusted } : null;
}

export async function whoami(request, env, now = Date.now()) {
  const author = await authorOf(request, env, now);
  return author ? json({ login: author.login }) : fail(401, "not signed in");
}

export async function logout(request, env) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  const token = bearer(request);
  if (token) await env.DB.prepare("DELETE FROM mod_sessions WHERE token_hash = ?").bind(await tokenHash(token)).run();
  return json({ ok: true });
}
