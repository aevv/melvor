-- Bank layouts shared by players (src/db/banks.js, src/db/banks-api.js). Like the presence
-- tables these are not keyed by game version: a layout is joined to the default version's
-- items when it is shown.

-- One row per published layout. The same layout published twice is stored once (hash).
CREATE TABLE bank_configs (
  id         TEXT PRIMARY KEY,     -- short random slug, the page is /banks/<id>
  hash       TEXT NOT NULL UNIQUE, -- sha-256 (hex) of `config`
  name       TEXT NOT NULL,        -- DisplayName, typed by the player
  config     TEXT NOT NULL,        -- canonical JSON (validate() in public/bank-config.js)
  tabs       INTEGER NOT NULL,
  items      INTEGER NOT NULL,
  preview    TEXT NOT NULL,        -- JSON array: local ids of the first few items, for the list
  share_code TEXT,                 -- the game's cloud code it was looked up from, if any
  created_at INTEGER NOT NULL,     -- unix seconds
  copies     INTEGER NOT NULL DEFAULT 0,
  hidden     INTEGER NOT NULL DEFAULT 0  -- 1 takes it off the site (/admin/banks, src/db/admin.js)
);
CREATE INDEX bank_configs_created ON bank_configs (created_at DESC);

-- Cloud codes already asked of the game's server, so each is asked rarely. The number of
-- rows checked in the last hour is also the site-wide limit on those requests.
CREATE TABLE bank_lookups (
  code       TEXT PRIMARY KEY,
  status     TEXT NOT NULL,        -- 'found', 'missing', 'deleted', 'invalid' (not a layout the site accepts)
  config     TEXT,                 -- canonical JSON when found
  checked_at INTEGER NOT NULL      -- unix seconds
);
CREATE INDEX bank_lookups_checked ON bank_lookups (checked_at);
