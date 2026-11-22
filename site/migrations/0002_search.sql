-- Full-text search over object names (weighted) and other words (id, type, description).
-- One row per object per version; filled by tools/build-db.mjs.
CREATE VIRTUAL TABLE search USING fts5 (
  name,
  words,
  version UNINDEXED,
  type UNINDEXED,
  id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
