-- Git repositories hosted on Cloudflare Artifacts, and their pull requests, reviews, checks, and activity.
-- Only new tables, which the Worker one deploy back never reads.

CREATE TABLE hosted_repositories (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	owner TEXT NOT NULL,
	name TEXT NOT NULL,
	-- The repository's name in the Artifacts namespace.
	artifact_name TEXT NOT NULL UNIQUE,
	default_branch TEXT NOT NULL,
	private INTEGER NOT NULL,
	-- The next pull request's number.
	next_pull INTEGER NOT NULL DEFAULT 1,
	-- Failed attempts to record its refs since the last rebuild began: while above 0, a read rebuilds them first.
	pending INTEGER NOT NULL DEFAULT 0,
	-- The last batch of journaled pushes its Refs object wrote here, so one written before that object could drop it is
	-- never written twice.
	journal_batch TEXT,
	-- Null once its creator is removed from the allow-list.
	created_by INTEGER REFERENCES people (github_id) ON DELETE SET NULL,
	created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX hosted_repositories_name ON hosted_repositories (owner COLLATE NOCASE, name COLLATE NOCASE);

-- Who may read, write, or administer a repository; anyone reads a public one, and writing always takes a grant.
CREATE TABLE hosted_access (
	repo_id INTEGER NOT NULL REFERENCES hosted_repositories (id) ON DELETE CASCADE,
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	role TEXT NOT NULL CHECK (role IN ('read', 'write', 'admin')),
	granted_at INTEGER NOT NULL,
	PRIMARY KEY (repo_id, github_id)
);
CREATE INDEX hosted_access_person ON hosted_access (github_id);

-- Each branch and tag tip, as the repository's Refs Durable Object, their only writer, last read them from Artifacts.
CREATE TABLE hosted_refs (
	repo_id INTEGER NOT NULL REFERENCES hosted_repositories (id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	sha TEXT NOT NULL,
	-- Who pushed a branch to its tip, when its journal says; null for a tag or a tip nobody reported.
	pushed_by TEXT,
	-- When D1 recorded the tip.
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repo_id, name)
);

CREATE TABLE hosted_pulls (
	repo_id INTEGER NOT NULL REFERENCES hosted_repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	author TEXT NOT NULL,
	author_id INTEGER NOT NULL,
	branch TEXT NOT NULL,
	base TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
	draft INTEGER NOT NULL,
	-- Whether the body has a `## Waiting` heading, which hands a draft back from its starter.
	handed_back INTEGER NOT NULL,
	-- The head `quest merge` picked to land, cleared when the head moves.
	picked_head TEXT,
	picked_by TEXT,
	picked_at INTEGER,
	closed_at INTEGER,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repo_id, number)
);
CREATE INDEX hosted_pulls_branch ON hosted_pulls (repo_id, branch, state);
CREATE INDEX hosted_pulls_state ON hosted_pulls (repo_id, state, number);
-- At most one open pull request claims a quest branch.
CREATE UNIQUE INDEX hosted_pulls_open_quest ON hosted_pulls (repo_id, branch) WHERE state = 'open' AND branch LIKE 'quest/%';

-- The session holding a pull request, at most one at a time.
CREATE TABLE hosted_holds (
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	token TEXT NOT NULL,
	label TEXT NOT NULL,
	holder TEXT NOT NULL,
	taken_at INTEGER NOT NULL,
	PRIMARY KEY (repo_id, number),
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);

CREATE TABLE hosted_comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	author TEXT NOT NULL,
	-- The author's account, whose access decides whether a maintainer decision counts across a change of login.
	author_id INTEGER NOT NULL,
	body TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);
CREATE INDEX hosted_comments_pull ON hosted_comments (repo_id, number, id);

CREATE TABLE hosted_reviews (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	reviewer TEXT NOT NULL,
	-- The reviewer's account, which owns the review across a change of login.
	reviewer_id INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('approved', 'changes_requested', 'commented', 'dismissed')),
	body TEXT NOT NULL,
	-- The head the review read.
	commit_sha TEXT NOT NULL,
	submitted_at INTEGER NOT NULL,
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);
CREATE INDEX hosted_reviews_pull ON hosted_reviews (repo_id, number, id);

-- Review threads on a path and line, each opened by a review's inline comment.
CREATE TABLE hosted_threads (
	id TEXT PRIMARY KEY,
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	path TEXT NOT NULL,
	line INTEGER,
	commit_sha TEXT NOT NULL,
	outdated INTEGER NOT NULL DEFAULT 0,
	resolved INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);
CREATE INDEX hosted_threads_pull ON hosted_threads (repo_id, number, created_at);

CREATE TABLE hosted_thread_comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	thread_id TEXT NOT NULL REFERENCES hosted_threads (id) ON DELETE CASCADE,
	author TEXT NOT NULL,
	body TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX hosted_thread_comments_thread ON hosted_thread_comments (thread_id, id);

-- Check results on a commit.
CREATE TABLE hosted_checks (
	repo_id INTEGER NOT NULL REFERENCES hosted_repositories (id) ON DELETE CASCADE,
	sha TEXT NOT NULL,
	name TEXT NOT NULL,
	required INTEGER NOT NULL,
	result TEXT NOT NULL,
	url TEXT,
	log TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repo_id, sha, name)
);

-- Each pull request's activity in order, which `quest wait` reads from a cursor.
CREATE TABLE hosted_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	point TEXT NOT NULL,
	type TEXT NOT NULL,
	actor TEXT NOT NULL,
	url TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);
CREATE INDEX hosted_events_pull ON hosted_events (repo_id, number, id);

-- The paths a head changes, those it adds, each path's patch, and the quests it adds with their titles' match keys,
-- since its merge base ('' for none), as JSON; or, in `cut`, why it is too large to list.
CREATE TABLE hosted_diffs (
	repo_id INTEGER NOT NULL REFERENCES hosted_repositories (id) ON DELETE CASCADE,
	from_sha TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	files TEXT NOT NULL,
	added TEXT NOT NULL,
	patch TEXT NOT NULL,
	quests TEXT NOT NULL,
	cut TEXT,
	PRIMARY KEY (repo_id, from_sha, head_sha)
);
