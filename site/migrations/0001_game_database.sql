-- Game database (db.melvor.aevv.net). Every table is keyed by game version (the Steam
-- buildid), so several versions can be browsed side by side. Imports come from
-- tools/build-db.mjs; a version is only served once its `versions` row exists.

CREATE TABLE versions (
  version     TEXT PRIMARY KEY,  -- Steam buildid, e.g. '26316041'
  label       TEXT,              -- e.g. 'demo'
  source      TEXT,              -- data package file name
  imported_at TEXT NOT NULL,
  objects     INTEGER,
  refs        INTEGER
);

-- Object types present in a version, with their URL slug ('ArtisanRecipe' -> 'artisan-recipe').
CREATE TABLE types (
  version TEXT NOT NULL,
  type    TEXT NOT NULL,
  slug    TEXT NOT NULL,
  count   INTEGER NOT NULL,
  PRIMARY KEY (version, type)
);
CREATE UNIQUE INDEX types_slug ON types (version, slug);

-- Every game object. Entities (skills, Bank, Shop…) are type 'Entity'.
CREATE TABLE objects (
  version  TEXT NOT NULL,
  type     TEXT NOT NULL,
  id       TEXT NOT NULL,  -- without namespace: 'CopperBar'
  name     TEXT NOT NULL,
  icon     TEXT,           -- /assets/… or NULL
  category TEXT,           -- entity id that lists this object (e.g. 'Smithing'), if any
  flags    TEXT,           -- comma list: demo-locked, placeholder, no-art
  data     TEXT NOT NULL,  -- original JSON
  PRIMARY KEY (version, type, id)
);
CREATE INDEX objects_name ON objects (version, name);

-- Every resolved reference between objects: the click-through graph.
CREATE TABLE refs (
  version   TEXT NOT NULL,
  from_type TEXT NOT NULL,
  from_id   TEXT NOT NULL,
  path      TEXT NOT NULL,  -- JSON path in the source object, e.g. 'Ingredients.Items[0].Item'
  role      TEXT NOT NULL,  -- ingredient, product, drop, requirement, cost, category, modifier, …
  to_type   TEXT NOT NULL,
  to_id     TEXT NOT NULL,
  qty_min   REAL,           -- raw values from the reference's parent object, when present
  qty_max   REAL,
  chance    REAL,
  weight    REAL
);
CREATE INDEX refs_to ON refs (version, to_type, to_id);
CREATE INDEX refs_from ON refs (version, from_type, from_id);
