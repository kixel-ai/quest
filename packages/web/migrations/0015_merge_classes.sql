-- Merge cards by risk tier: a low PR that merges on its own. Each repository's object re-reads every PR once after
-- this migration, so no row keeps these defaults.

-- Whether it merges on its own, as { class, risk, at }: the class of change in its base's risk file that covers its
-- diff, that file's blob, and when it first qualified at this head; or as { error } when the risk file lists its
-- classes wrongly; null otherwise.
ALTER TABLE pulls ADD COLUMN merges TEXT;

-- The class of change it merged on its own under; null when a person or the control plane picked it.
ALTER TABLE closed_pulls ADD COLUMN merged_class TEXT;

-- A queue entry's source gains `class`, a PR its base's risk file lets merge on its own, so the table is built again
-- with the wider check. Its columns are unchanged, so the Worker one deploy back reads and writes it as before.
CREATE TABLE queue_entries_new (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	base TEXT NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	-- The head the pick names, the only one it may land.
	head TEXT NOT NULL,
	-- A person's pick, the auto-merge `quest merge` pins to the head; the control plane's own pull request; or a class
	-- of change its base's risk file lets merge on its own.
	source TEXT NOT NULL CHECK (source IN ('pick', 'own', 'class')),
	-- Who picked it; for its own pull request, what kind it is; and for a class of change, its name.
	picked_by TEXT,
	-- When it was picked, which orders the queue.
	picked_at TEXT NOT NULL,
	-- waiting: on its own checks, a review, or a hold; queued: ready for the next candidate; testing: in the candidate
	-- under test; landed or dropped: how it left.
	state TEXT NOT NULL CHECK (state IN ('waiting', 'queued', 'testing', 'landed', 'dropped')),
	-- Quest's reason for a drop, as `quest status` reads it from the drop's comment.
	reason TEXT,
	-- What it waits on, or why it dropped.
	detail TEXT,
	-- The candidate it is tested or landed in, and its own commit there.
	candidate INTEGER,
	commit_sha TEXT,
	-- How far a landing or drop has been told on GitHub: 0 not yet, 1 commented, 2 its head moved to its commit, 3 a close
	-- was sent, 4 done.
	told INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base, number)
);
INSERT INTO queue_entries_new SELECT repository_id, base, number, title, url, head, source, picked_by, picked_at, state,
	reason, detail, candidate, commit_sha, told, updated_at FROM queue_entries;
DROP TABLE queue_entries;
ALTER TABLE queue_entries_new RENAME TO queue_entries;
