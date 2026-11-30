-- What `quest` reads from the index at /forge/held and /forge/watch.

-- When a webhook last said someone commented on one of the repository's commits, epoch ms. It names only the commit,
-- so a watch read that began before it may have missed activity on any PR.
ALTER TABLE repositories ADD COLUMN commit_commented_at INTEGER;

-- Each quest branch's claim as the repository's last claim read found it. Empty until that read, which /forge/held
-- asks for.
CREATE TABLE claims (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	branch TEXT NOT NULL,
	-- Its tip upstream; null when there is no such branch.
	tip TEXT,
	-- The earliest open PR from a branch of that name, from any head repository; null when none.
	pull INTEGER,
	-- Someone holds it: that PR, or a tip that is no merged PR's head.
	held INTEGER NOT NULL,
	PRIMARY KEY (repository_id, branch)
);

-- When the last claim read began, and when a webhook last said a claim may have changed, epoch ms; the claims rows are
-- stale while the mark is the later.
ALTER TABLE repositories ADD COLUMN claims_at INTEGER;
ALTER TABLE repositories ADD COLUMN claims_marked_at INTEGER;

-- An open PR as Quest's claim reader lists it, its `OpenPull` as JSON. Null until the PR is next read; each repository's
-- object reads everything again once after this migration.
ALTER TABLE pulls ADD COLUMN open_pull TEXT;
