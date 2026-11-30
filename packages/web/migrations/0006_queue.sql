-- The merge queue. Each base's Durable Object is the only writer of its rows below, except `own_pulls`.

-- A pull request the control plane opened itself, at the head it pushed: the only PRs the queue lands with no person's
-- pick, and only at that head. Whatever opens one writes its row; no branch name, author, or diff makes a PR one.
CREATE TABLE own_pulls (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	-- What it is, as the queue page names it, such as `quest pin bump`.
	kind TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number)
);

-- A base some pick targets, and whether the queue serves it: only a base whose rules require the `quest land` check,
-- so GitHub never merges a pick itself, and let the App bypass them, so it can fast-forward the base.
CREATE TABLE queues (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	base TEXT NOT NULL,
	-- The base requires the `quest land` check, which hands it to a queue.
	gated INTEGER NOT NULL,
	-- Why a gated base is not served, or why the last pass failed; null while it runs.
	error TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base)
);

-- A pull request in a base's queue, or how it last left it.
CREATE TABLE queue_entries (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	base TEXT NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	-- The head the pick names, the only one it may land.
	head TEXT NOT NULL,
	-- A person's pick, the auto-merge `quest merge` pins to the head, or the control plane's own pull request.
	source TEXT NOT NULL CHECK (source IN ('pick', 'own')),
	-- Who picked it, or for its own pull request, what kind it is.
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
	-- How far a landing or drop has been told on GitHub: 0 not yet, 1 commented, 2 its head moved to its commit, 3 done.
	told INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base, number)
);

-- A set of picks tested together: their heads squashed onto the base in order, on a staging branch.
CREATE TABLE queue_candidates (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	base TEXT NOT NULL,
	n INTEGER NOT NULL,
	-- The pull request numbers, in landing order, as JSON.
	numbers TEXT NOT NULL,
	-- pending: half of a failed candidate, waiting its turn; building: its commits are made and it is being pushed;
	-- testing: pushed, its checks running; then landed, failed, or abandoned when a pick left or the base moved.
	state TEXT NOT NULL CHECK (state IN ('pending', 'building', 'testing', 'landed', 'failed', 'abandoned')),
	base_sha TEXT,
	sha TEXT,
	-- The base's required checks on it, as { passed, failing, pending } names.
	checks TEXT,
	-- 1 once the Actions runs of a failed or abandoned candidate are cancelled, so a failed cancel is tried again.
	cancelled INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base, n)
);
CREATE INDEX queue_candidates_sha ON queue_candidates (repository_id, sha);
