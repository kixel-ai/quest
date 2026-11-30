-- The benchmark's records: what `quest` sends at the end of each agent session, and what the index adds from GitHub.
-- Unlike the index, records cannot be read again, so they keep their repository's id without a cascade and outlive
-- an uninstall; a query shows only those of repositories still indexed and readable.

-- A person's tokens for `quest`'s record sender, by SHA-256: the token itself is shown once and never kept.
CREATE TABLE record_tokens (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	hash TEXT NOT NULL UNIQUE,
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	-- What the person named it, such as the host it is on.
	label TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	used_at INTEGER
);
CREATE INDEX record_tokens_github_id ON record_tokens (github_id);

-- One agent session, as its latest upload sent it; a resend under the same harness and session replaces it.
CREATE TABLE session_records (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	-- The person whose token sent it; only they may replace it.
	sender INTEGER NOT NULL,
	parent TEXT,
	branch TEXT,
	quest TEXT,
	role TEXT NOT NULL,
	-- At API list price in USD, and false when that is a lower bound.
	cost REAL NOT NULL,
	complete INTEGER NOT NULL,
	-- Its first and last request, epoch ms.
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL,
	-- How many PRs share its cost, each an equal part.
	pulls INTEGER NOT NULL,
	-- The record exactly as sent, so a question its columns do not answer still has the data.
	record TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	PRIMARY KEY (harness, session)
);
CREATE INDEX session_records_repository ON session_records (repository_id, started_at);

-- Each PR a session worked on.
CREATE TABLE session_pulls (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	PRIMARY KEY (harness, session, number)
);
CREATE INDEX session_pulls_pull ON session_pulls (repository_id, number);

-- Each model and effort's tokens and cost in a session.
CREATE TABLE session_models (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	model TEXT,
	effort TEXT,
	input INTEGER NOT NULL,
	cache_write INTEGER NOT NULL,
	cache_read INTEGER NOT NULL,
	output INTEGER NOT NULL,
	cost REAL NOT NULL,
	complete INTEGER NOT NULL
);
CREATE INDEX session_models_session ON session_models (harness, session);

-- A session's time on each axis: `wait:<kind>`, the union of its timed waits of that kind, and `split:<category>`,
-- its time and tokens there. A session with no waits or no split has no such rows.
CREATE TABLE session_times (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	axis TEXT NOT NULL,
	ms INTEGER NOT NULL,
	tokens INTEGER,
	PRIMARY KEY (harness, session, axis)
);

-- What a merged PR broke, keyed as Quest keys it: by its incident, else by its culprit and fix.
CREATE TABLE breakages (
	repository_id INTEGER NOT NULL,
	key TEXT NOT NULL,
	-- Null only for an incident whose culprit is not known yet.
	culprit INTEGER,
	fix INTEGER,
	incident TEXT,
	found TEXT,
	-- What the culprit's body records of how it was made and checked, as Quest's `Culprit` JSON.
	culprit_record TEXT,
	-- When it was found, epoch ms.
	at INTEGER NOT NULL,
	sender INTEGER NOT NULL,
	received_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, key)
);
CREATE INDEX breakages_culprit ON breakages (repository_id, culprit);

-- Every PR the index saw close, with what GitHub alone knows of it. Written by its repository's object.
CREATE TABLE closed_pulls (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	author TEXT,
	base TEXT NOT NULL,
	head_ref TEXT NOT NULL,
	-- Its head when it closed, so a run read later on that commit, as a fork's GitHub links to no PR, still finds it.
	head_sha TEXT NOT NULL,
	quest TEXT,
	-- Epoch ms; merged_at and merge_sha are null for a PR closed without merging.
	created_at INTEGER NOT NULL,
	closed_at INTEGER NOT NULL,
	merged_at INTEGER,
	merge_sha TEXT,
	-- Its `## Review` record's risk tier and reason, and its `## Models` size; null where its body records none.
	tier TEXT,
	reason TEXT,
	size TEXT,
	-- Each submitted review, oldest first, as [{ reviewer, state, at, commit }].
	reviews TEXT NOT NULL,
	-- How long it sat picked or queued before it merged or left, in ms.
	queued_ms INTEGER NOT NULL,
	-- What it reverts, as JSON arrays: the PRs its body names, and the commits, whose PRs a query finds by their merge,
	-- so a revert read before its culprit still names it.
	reverts TEXT NOT NULL,
	reverted_commits TEXT NOT NULL,
	PRIMARY KEY (repository_id, number)
);
CREATE INDEX closed_pulls_merge_sha ON closed_pulls (repository_id, merge_sha);
CREATE INDEX closed_pulls_head_sha ON closed_pulls (repository_id, head_sha);

-- Every head the index read a PR at, so a run read after its PR moved on, as a fork's GitHub links to no PR, still
-- finds it. Written by its repository's object; the heads indexed before this table start it.
CREATE TABLE pull_heads (
	repository_id INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	number INTEGER NOT NULL,
	PRIMARY KEY (repository_id, head_sha, number)
);
INSERT INTO pull_heads (repository_id, head_sha, number) SELECT repository_id, head_sha, number FROM pulls;

-- Each stretch the control plane's own PR sat in a base's queue, from its pick to its landing, drop, or leave, in epoch
-- ms. Written by the queue's object as the PR leaves, since its entry is then deleted or later pruned; a person's pick
-- needs none, as GitHub's events keep it. Like the closed PRs it times, it outlives its repository's removal.
CREATE TABLE own_stretches (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	from_at INTEGER NOT NULL,
	to_at INTEGER NOT NULL
);
CREATE INDEX own_stretches_pull ON own_stretches (repository_id, number);

-- Every attempt of an Actions run the index read, with its runner time: the sum of its jobs' running time.
CREATE TABLE runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	workflow TEXT NOT NULL,
	event TEXT NOT NULL,
	head_branch TEXT,
	-- 1 when it ran on its repository's default branch as first read, kept through a later rename of that branch.
	on_default INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	-- Null until the run completes.
	conclusion TEXT,
	-- When the attempt started, epoch ms.
	started_at INTEGER NOT NULL,
	runner_ms INTEGER NOT NULL,
	-- Its jobs, as [{ name, runner, labels, started, completed, conclusion }].
	jobs TEXT NOT NULL,
	PRIMARY KEY (repository_id, id, attempt)
);
CREATE INDEX runs_head ON runs (repository_id, head_sha);

-- The PRs a run names itself as testing, for every attempt of it, since each attempt runs one commit: the PR a GitHub
-- merge queue branch names, every PR of the control plane's queue candidate at its commit, or the PRs GitHub links
-- it to. Only added to, as GitHub stops linking a run once its PR closes. A pull request run with none tests the PRs
-- the index read at its head, which the rollups match as they are queried.
CREATE TABLE run_pulls (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, number)
);
CREATE INDEX run_pulls_pull ON run_pulls (repository_id, number);
