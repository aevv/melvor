-- Shared luck cards (src/luck-share.js): the numbers on one card of the luck page. The
-- card's image is in R2 at luck/<code>.png. Not keyed by game version.
-- IF NOT EXISTS: this one may be applied by hand with `wrangler d1 execute --file`.
CREATE TABLE IF NOT EXISTS luck_shares (
  code       TEXT PRIMARY KEY,     -- short random code, the page is /luck/<code>
  hash       TEXT NOT NULL UNIQUE, -- sha-256 (hex) of `data`: the same card is stored once
  data       TEXT NOT NULL,        -- the card's numbers as a query string (canonical())
  created_at INTEGER NOT NULL,     -- unix seconds
  hidden     INTEGER NOT NULL DEFAULT 0  -- 1 takes the page down
);
CREATE INDEX IF NOT EXISTS luck_shares_created ON luck_shares (created_at DESC);
