-- Live player counts ("N players training this action"), polled from the game's backend by
-- the Worker's cron (src/presence.js). Unlike the other tables these are not keyed by game
-- version: they describe right now, and are joined to the default version's objects.

-- Latest count per action. `label` is the game's presence stream label without namespaces:
-- '<entity>-<id>', e.g. 'Woodcutting-NormalTree', 'Combat-MindGolbin'.
CREATE TABLE presence_now (
  label      TEXT PRIMARY KEY,
  entity     TEXT NOT NULL,     -- the skill, or 'Combat'
  type       TEXT NOT NULL,     -- object type of the action: 'MiningRecipe', 'Enemy', …
  id         TEXT NOT NULL,
  count      INTEGER NOT NULL,
  checked_at INTEGER NOT NULL   -- unix seconds
);

-- History, one row per action and hour (only hours with someone there): average is
-- total / samples.
CREATE TABLE presence_hourly (
  hour    INTEGER NOT NULL,     -- unix seconds / 3600
  label   TEXT NOT NULL,
  total   INTEGER NOT NULL,     -- sum of the samples
  samples INTEGER NOT NULL,
  peak    INTEGER NOT NULL,
  PRIMARY KEY (hour, label)
) WITHOUT ROWID;

-- Poller state: 'session' (backend session token), 'backoff_until' (unix seconds; set after a failure so the backend isn't retried every minute).
CREATE TABLE presence_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
