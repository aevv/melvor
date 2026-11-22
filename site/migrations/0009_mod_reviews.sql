-- What the automatic review found in a mod's release (src/mods/review.js; the review
-- itself is run by a private workflow). Not keyed by game version. Every run is kept; the newest one is what the queue shows.
-- IF NOT EXISTS: this one may be applied by hand with `wrangler d1 execute --file`.
CREATE TABLE IF NOT EXISTS mod_reviews (
  mod_id     TEXT NOT NULL,
  version    TEXT NOT NULL,
  created_at INTEGER NOT NULL,     -- unix seconds
  verdict    TEXT NOT NULL,        -- high | medium | low | clean | failed (the review itself didn't finish)
  summary    TEXT NOT NULL,
  findings   TEXT NOT NULL,        -- JSON: [{ severity, kind, by, file, evidence, text }, …]
  model      TEXT NOT NULL,        -- the model that read it
  run        TEXT NOT NULL DEFAULT '',     -- the workflow run's address
  blocked    INTEGER NOT NULL DEFAULT 0,   -- 1: this review took the release's link down
  PRIMARY KEY (mod_id, version, created_at)
);
