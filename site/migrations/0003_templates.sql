-- Derived tables for the hand-made item and skill pages (site/src/db/templates/).
-- Filled per version by tools/build-db.mjs from tools/lib/derive.mjs, where every formula
-- is written down next to the decompiled file it comes from. The Worker only renders these.

-- One row per skill action (recipe, rock, tree, fishing spot, thieving target…).
-- Numbers are base values, before any player bonuses.
CREATE TABLE actions (
  version         TEXT NOT NULL,
  entity          TEXT NOT NULL,     -- the skill: 'Smithing'
  type            TEXT NOT NULL,     -- 'ArtisanRecipe', 'MiningRecipe', …
  id              TEXT NOT NULL,
  name            TEXT NOT NULL,
  icon            TEXT,
  flags           TEXT,
  cat_type        TEXT,              -- category object (RecipeCategory, FishingLocation, …)
  cat_id          TEXT,
  cat_name        TEXT,
  cat_order       INTEGER NOT NULL,  -- position in the skill's category list
  sort            INTEGER NOT NULL,  -- position in the skill's own recipe list
  level           INTEGER,           -- required skill level; NULL when locked another way
  xp              REAL,              -- base XP per grant
  interval_ms     REAL,              -- one timer interval (the minimum, when it's a range)
  interval_max_ms REAL,              -- set when the interval is rolled between two values
  steps           INTEGER,           -- timer intervals per XP grant, when fixed
  time_ms         REAL,              -- expected time per XP grant
  xp_per_hour     REAL,              -- NULL when the skill isn't a simple timed loop
  extra           TEXT,              -- JSON: type-specific numbers (chances, difficulty, …)
  inputs          TEXT,              -- JSON: [{t,id,n,i,q}]
  outputs         TEXT,              -- JSON: [{t,id,n,i,q,q2,c,k}]
  PRIMARY KEY (version, entity, type, id)
);

-- Where an item comes from (dir 'source') and what it's used for (dir 'use').
CREATE TABLE item_links (
  version   TEXT NOT NULL,
  item      TEXT NOT NULL,
  dir       TEXT NOT NULL,   -- 'source' | 'use'
  kind      TEXT NOT NULL,   -- action, shop, drop, thieving, open, upgrade, quest, dungeon, …
  src_type  TEXT NOT NULL,
  src_id    TEXT NOT NULL,
  src_name  TEXT NOT NULL,
  src_icon  TEXT,
  src_flags TEXT,
  entity    TEXT,            -- skill, for actions
  level     INTEGER,
  qty_min   REAL,
  qty_max   REAL,
  chance    REAL,
  weight    REAL,
  detail    TEXT             -- JSON, by kind (costs, xp/interval, the other side of a recipe)
);
CREATE INDEX item_links_item ON item_links (version, item, dir);

-- Pre-resolved facts for a templated page: equipment/food/tool blocks for items,
-- mastery-guild ranks, bonuses and tasks for skills.
CREATE TABLE page_data (
  version TEXT NOT NULL,
  type    TEXT NOT NULL,
  id      TEXT NOT NULL,
  data    TEXT NOT NULL,
  PRIMARY KEY (version, type, id)
);
