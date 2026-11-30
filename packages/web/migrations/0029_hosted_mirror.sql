-- Each hosted repository's GitHub mirror, and how its last attempt to push its default branch and tags there went.
-- Only new columns, which the Worker one deploy back never reads.

-- The GitHub repository, as `owner/name`, its default branch and tags mirror to; null for none.
ALTER TABLE hosted_repositories ADD COLUMN github_mirror TEXT;
-- The default branch's tip on GitHub after the last mirror attempt that reached it; null before one or for none there.
ALTER TABLE hosted_repositories ADD COLUMN mirror_sha TEXT;
-- When the last attempt that mirrored every ref it could began reading the refs it pushed.
ALTER TABLE hosted_repositories ADD COLUMN mirrored_at INTEGER;
-- Why the last attempt left a ref unmirrored, or null when it mirrored them all.
ALTER TABLE hosted_repositories ADD COLUMN mirror_error TEXT;
-- Counts the moves of the refs a mirror pushes, in the batch that records each, and the count the last attempt that
-- mirrored them all read with them: while they differ, the mirror may be behind.
ALTER TABLE hosted_repositories ADD COLUMN mirror_rev INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hosted_repositories ADD COLUMN mirrored_rev INTEGER;
-- One hosted repository per GitHub mirror, so two never push over each other.
CREATE UNIQUE INDEX hosted_repositories_mirror ON hosted_repositories (github_mirror COLLATE NOCASE)
	WHERE github_mirror IS NOT NULL;
