// Live player counts: how many players are training each action right now.
//
// The game shows "N other players online & training this same action" in its footer. It
// gets that from its Nakama backend: every running action joins a presence stream labelled
// "<entity id>-<action id>" (GamesByMalcs.Melvor2.GameMenus.Footer/PresenceFooterView.cs,
// CreateStream), and the RPC getPresenceStreamCount returns a stream's size over plain HTTP
// without joining it (the Nakama client class in a/V.cs of the decompile).
//
// The cron (every minute, wrangler.jsonc) polls up to PRESENCE_BATCH actions and stores the
// counts in D1 (migrations/0004_presence.sql). It picks what is most overdue: an action
// that had players last time is due again after HOT_S, an empty one after COLD_S, so the
// numbers people look at are at most a quarter of an hour old without asking the game's
// server about a thousand empty actions every time (about 60 requests a minute in all). Each count is a subrequest, so a batch must stay
// under the plan's limit per invocation (50 on the free plan; the account is on Workers Paid).
//
// Configuration and the session are in nakama.js. Without the secrets the cron does nothing.
//
// This is an unofficial use of the game's server, so a failure isn't retried at once: the
// poller pauses for BACKOFF_S, and twice as long after each further failure in a row, up to
// BACKOFF_MAX_S. The first pause is short on purpose: one request timing out (it happens
// with the server otherwise fine) must not leave a hole in the history, and what came due
// during a couple of minutes is caught up by the next batches.

import { dropSession, nakamaConfigured, nakamaRpc, nakamaSession, readState, setState as stateStatement } from "./nakama.js";

const NS = "MelvorBase:";
const BACKOFF_S = 120;
const BACKOFF_MAX_S = 3600;
const PARALLEL = 10;
const HOT_S = 900; // refresh interval for actions that had players at the last check
const COLD_S = 1800; // and for empty ones
const COLD_SHARE = 0.25; // part of each batch kept for empty actions, so busy ones can't starve them

// What the game can put in a stream label, from where each action component sets
// CurrentDescription: skill actions use their recipe (the `actions` table), combat uses
// the selected enemy, or the area or dungeon when none is selected
// (Entities.Combat/CombatActionComponent.cs). Farming and Ranching never set one, so they
// have no streams. Objects locked in the demo are polled too: the demo-locked flag doesn't
// cover everything the demo locks, and other builds share the server.
const TARGETS_SQL = `
  SELECT entity, type, id FROM actions
  WHERE version = ?1 AND entity NOT IN ('Farming', 'Ranching')
  UNION ALL
  SELECT 'Combat', type, id FROM objects
  WHERE version = ?1 AND type IN ('Enemy', 'CombatArea', 'Dungeon')
  ORDER BY 1, 2, 3`;

export const labelOf = (entity, id) => `${entity}-${id}`;

export async function pollPresence(env, now = Date.now()) {
  if (!nakamaConfigured(env)) return { skipped: "not configured" };
  const db = env.DB;
  const nowS = Math.floor(now / 1000);
  const state = await readState(db);
  if (Number(state.get("backoff_until") ?? 0) > nowS) return { skipped: "backing off" };
  const setState = (key, value) => stateStatement(db, key, value);
  // 'backoff_fails' counts failures in a row; a clean batch clears it.
  const fails = Number(state.get("backoff_fails") ?? 0) || 0;
  const backOff = async (why) => {
    const pause = Math.min(BACKOFF_MAX_S, BACKOFF_S * 2 ** Math.min(fails, 10));
    console.warn(`presence: ${why}; backing off for ${pause}s`);
    await db.batch([setState("backoff_until", nowS + pause), setState("backoff_fails", fails + 1), dropSession(db)]);
    return { error: why };
  };

  // Targets, one per label (an enemy and an area with the same id would share a stream).
  const seen = new Set();
  const targets = (await db.prepare(TARGETS_SQL).bind(env.DATA_VERSION).all()).results.filter((t) => {
    const label = labelOf(t.entity, t.id);
    return !seen.has(label) && seen.add(label);
  });
  if (!targets.length) return { skipped: "no actions" };

  let session;
  try {
    session = await nakamaSession(env, state, nowS);
  } catch (e) {
    return backOff(e.message);
  }

  // What to poll: never-polled actions first, then the most overdue busy and empty ones.
  const last = new Map((await db.prepare("SELECT label, count, checked_at FROM presence_now").all()).results.map((r) => [r.label, r]));
  const fresh = [];
  const hot = [];
  const cold = [];
  for (const t of targets) {
    const prev = last.get(labelOf(t.entity, t.id));
    if (!prev) fresh.push(t);
    else if (prev.count > 0 && prev.checked_at + HOT_S <= nowS) hot.push({ t, due: prev.checked_at + HOT_S });
    else if (prev.count === 0 && prev.checked_at + COLD_S <= nowS) cold.push({ t, due: prev.checked_at + COLD_S });
  }
  const byDue = (list) => list.sort((a, b) => a.due - b.due).map((x) => x.t);
  const batch = Math.max(1, Number(env.PRESENCE_BATCH) || 150);
  const slice = fresh.slice(0, batch);
  const room = batch - slice.length;
  const coldN = Math.min(cold.length, Math.max(Math.ceil(room * COLD_SHARE), room - hot.length));
  slice.push(...byDue(hot).slice(0, room - coldN), ...byDue(cold).slice(0, coldN));
  if (!slice.length) return { polled: 0, of: targets.length };

  const count = async (t) => {
    const r = await nakamaRpc(env, session, "getPresenceStreamCount", { subject: null, subcontext: null, label: `${NS}${t.entity}-${NS}${t.id}` });
    if (!r.ok) throw new Error(`count failed (${r.status})`);
    const n = JSON.parse((await r.json()).payload).count;
    if (!Number.isInteger(n) || n < 0) throw new Error("unexpected reply");
    return n;
  };

  // A few at a time; the first failure stops the batch.
  const done = [];
  let failure = null;
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (!failure && next < slice.length) {
        const t = slice[next++];
        try {
          done.push({ ...t, count: await count(t) });
        } catch (e) {
          failure = e.message;
        }
      }
    }),
  );

  const hour = Math.floor(nowS / 3600);
  const statements = done.flatMap((t) => {
    const label = labelOf(t.entity, t.id);
    const rows = [
      db
        .prepare(
          // first_at is set by the first poll only (the history pages need to know when counting began).
          `INSERT INTO presence_now (label, entity, type, id, count, checked_at, first_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
           ON CONFLICT (label) DO UPDATE SET entity = excluded.entity, type = excluded.type, id = excluded.id, count = excluded.count, checked_at = excluded.checked_at`,
        )
        .bind(label, t.entity, t.type, t.id, t.count, nowS),
    ];
    if (t.count > 0) {
      rows.push(
        db
          .prepare(
            `INSERT INTO presence_hourly (hour, label, total, samples, peak) VALUES (?1, ?2, ?3, 1, ?3)
             ON CONFLICT (hour, label) DO UPDATE SET total = total + ?3, samples = samples + 1, peak = MAX(peak, ?3)`,
          )
          .bind(hour, label, t.count),
      );
    }
    return rows;
  });
  for (let i = 0; i < statements.length; i += 100) await db.batch(statements.slice(i, i + 100));
  if (failure) return backOff(failure);
  if (fails) await db.prepare("DELETE FROM presence_state WHERE key = 'backoff_fails'").run();
  return { polled: done.length, of: targets.length };
}

// --- reading

// Counts older than this are not shown: the poller has stopped or the action is gone.
const FRESH_S = 2 * 3600;

export async function liveCounts(db, version, now = Date.now()) {
  const { results } = await db
    .prepare(
      `SELECT p.label, p.entity, p.type, p.id, p.count, p.checked_at, p.first_at, o.name, o.icon, e.name AS entity_name, e.icon AS entity_icon
       FROM presence_now p
       LEFT JOIN objects o ON o.version = ?1 AND o.type = p.type AND o.id = p.id
       LEFT JOIN objects e ON e.version = ?1 AND e.type = 'Entity' AND e.id = p.entity
       WHERE p.count > 0 AND p.checked_at > ?2
       ORDER BY p.count DESC, p.label`,
    )
    .bind(version, Math.floor(now / 1000) - FRESH_S)
    .all();
  return results;
}
