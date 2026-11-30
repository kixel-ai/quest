-- What `quest` reads from the index at /forge/status: an open pull request's whole `quest status` answer as its last
-- read found it, and when that read began, epoch ms. Null until the PR is next read.
ALTER TABLE pulls ADD COLUMN status TEXT;
ALTER TABLE pulls ADD COLUMN status_at INTEGER;
-- When a webhook last said the PR may have changed, epoch ms; a status read that began before it is stale.
ALTER TABLE pulls ADD COLUMN marked_at INTEGER;
