-- Drops what per-repository access polling, public browsing, and blocking stored, which no Worker since internal-only
-- reads. `repositories.generation` stays until a deploy ships the Worker that stopped reading it.
DROP TABLE readers;
DROP TABLE generations;
DROP TABLE access_epoch;
DROP TABLE github_hosts;
ALTER TABLE people DROP COLUMN access_at;
ALTER TABLE people DROP COLUMN access_unknown;
ALTER TABLE people DROP COLUMN access_epoch;
ALTER TABLE people DROP COLUMN blocked_at;
ALTER TABLE people DROP COLUMN blocks;
ALTER TABLE app DROP COLUMN subscribed;
