// The game's Nakama backend: the session and RPC calls shared by the live player counts
// (presence.js) and bank cloud-code lookups (db/banks-api.js).
//
// Configuration: NAKAMA_HOST (var), NAKAMA_SERVER_KEY and NAKAMA_CUSTOM_ID (secrets; the
// custom id is the Melvor Cloud account's "nakamaID" and works like a password, so the
// site uses its own account). The session token is kept in D1 (table presence_state, key
// 'session') and reused until shortly before it expires (they last a day).
//
// This is an unofficial use of the game's server: callers stop for a while after any
// failure rather than retrying. A request that hasn't answered in TIMEOUT_MS is given up on
// (fetch throws), so a hung one fails like any other instead of holding the caller.

const TIMEOUT_MS = 15000;

export const nakamaConfigured = (env) => !!(env.NAKAMA_HOST && env.NAKAMA_SERVER_KEY && env.NAKAMA_CUSTOM_ID);

export async function readState(db) {
  return new Map((await db.prepare("SELECT key, value FROM presence_state").all()).results.map((r) => [r.key, r.value]));
}

// A statement, so callers can batch it.
export const setState = (db, key, value) =>
  db.prepare("INSERT INTO presence_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(key, String(value));

export const dropSession = (db) => db.prepare("DELETE FROM presence_state WHERE key = 'session'");

// {token, exp}. Throws when the login is refused.
export async function nakamaSession(env, state, nowS) {
  let session = null;
  try {
    session = JSON.parse(state.get("session") ?? "null");
  } catch {}
  if (session && session.exp - 300 >= nowS) return session;
  const r = await fetch(`https://${env.NAKAMA_HOST}/v2/account/authenticate/custom?create=false`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${env.NAKAMA_SERVER_KEY}:`)}`, "content-type": "application/json" },
    body: JSON.stringify({ id: env.NAKAMA_CUSTOM_ID }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`login failed (${r.status})`);
  const { token } = await r.json();
  session = { token, exp: JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp };
  await setState(env.DB, "session", JSON.stringify(session)).run();
  return session;
}

// Calls an RPC and returns the HTTP response. A successful reply is {payload: "<json>"}.
export function nakamaRpc(env, session, name, payload) {
  return fetch(`https://${env.NAKAMA_HOST}/v2/rpc/${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
    // Nakama takes an RPC's payload as a JSON string, itself JSON-encoded in the body.
    body: JSON.stringify(JSON.stringify(payload)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}
