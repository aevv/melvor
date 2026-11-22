-- When each action's player count was first polled. An hour with no presence_hourly row
-- means nobody was there only from this time on; before it the count is unknown
-- (src/db/trends.js leaves those hours out of an action's history).
ALTER TABLE presence_now ADD COLUMN first_at INTEGER;   -- unix seconds

-- Actions polled before this column existed: the first hour they had a player is the
-- earliest they are known to have been polled. Ones that never had a player have no history
-- for it to matter to.
UPDATE presence_now SET first_at = (SELECT MIN(hour) * 3600 FROM presence_hourly h WHERE h.label = presence_now.label);
UPDATE presence_now SET first_at = checked_at WHERE first_at IS NULL;
