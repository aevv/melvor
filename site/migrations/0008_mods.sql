-- The mod registry (src/mods/). Not keyed by game
-- version. Archives are in R2 at mods/<id>/<version>.zip (the uploaded files, without
-- release.json: that is kept here and added when a release is downloaded).
-- IF NOT EXISTS: this one may be applied by hand with `wrangler d1 execute --file`.

-- Authors sign in with GitHub. The id is GitHub's, which survives a renamed login.
CREATE TABLE IF NOT EXISTS mod_authors (
  id         INTEGER PRIMARY KEY,  -- GitHub user id
  login      TEXT NOT NULL,        -- GitHub login, as of the last sign-in
  created_at INTEGER NOT NULL,     -- unix seconds
  trusted    INTEGER NOT NULL DEFAULT 0,  -- 1: may publish native code (set by hand)
  banned     INTEGER NOT NULL DEFAULT 0   -- 1: can't sign in or publish
);

-- A signed-in command line. The token itself is never kept, only its SHA-256.
CREATE TABLE IF NOT EXISTS mod_sessions (
  token_hash TEXT PRIMARY KEY,     -- sha-256 (hex) of the token
  author_id  INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mod_sessions_author ON mod_sessions (author_id);

-- One owner per id prefix: the "owner" of owner.name belongs to whoever published
-- under it first.
CREATE TABLE IF NOT EXISTS mod_owners (
  prefix     TEXT PRIMARY KEY,
  author_id  INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- A release is one version of one mod, and is never replaced.
--   queued    waiting for review: installable from its direct link, as unreviewed
--   approved  reviewed: release_json says "reviewed"
--   rejected  looked at and not approved: still only an unreviewed direct link
--   blocked   taken down: the link and the download are gone
CREATE TABLE IF NOT EXISTS mod_releases (
  mod_id       TEXT NOT NULL,      -- owner.name
  version      TEXT NOT NULL,
  author_id    INTEGER NOT NULL,
  code         TEXT NOT NULL UNIQUE,  -- the direct link is /r/<code>
  state        TEXT NOT NULL DEFAULT 'queued',
  name         TEXT NOT NULL,      -- the manifest's name, or the id
  source       TEXT NOT NULL,      -- the repository, from the manifest
  commit_sha   TEXT NOT NULL,      -- the commit the author says it was built from
  manifest     TEXT NOT NULL,      -- mod.json as uploaded
  files        TEXT NOT NULL,      -- JSON: [[path, sha-256, size], …]
  archive_hash TEXT NOT NULL,      -- sha-256 of the archive in R2
  size         INTEGER NOT NULL,   -- of the archive, in bytes
  upload_hash  TEXT NOT NULL,      -- sha-256 of the signed text's file lines: the same upload twice is one release
  release_json TEXT NOT NULL,      -- the signed release.json for the current state
  created_at   INTEGER NOT NULL,
  reviewed_at  INTEGER,
  reviewed_by  TEXT,               -- the admin's email
  note         TEXT NOT NULL DEFAULT '',
  downloads    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mod_id, version)
);
CREATE INDEX IF NOT EXISTS mod_releases_created ON mod_releases (created_at DESC);
CREATE INDEX IF NOT EXISTS mod_releases_state ON mod_releases (state, created_at DESC);
CREATE INDEX IF NOT EXISTS mod_releases_author ON mod_releases (author_id, created_at DESC);
