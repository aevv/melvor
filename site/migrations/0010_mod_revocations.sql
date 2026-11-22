-- For the registry's revocation list (src/mods/revocations.js): whether a release has
-- ever been approved. One that was and isn't any more has copies out there whose
-- release.json still says "reviewed", and the list tells their readers to stop believing it.
ALTER TABLE mod_releases ADD COLUMN was_approved INTEGER NOT NULL DEFAULT 0;
UPDATE mod_releases SET was_approved = 1 WHERE state = 'approved';
