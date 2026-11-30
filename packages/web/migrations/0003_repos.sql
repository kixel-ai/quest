-- An installation of the App, and its installation token, sealed, cached until shortly before it expires.
CREATE TABLE installations (
	id INTEGER PRIMARY KEY,
	account TEXT NOT NULL,
	token TEXT,
	token_expires_at INTEGER,
	updated_at INTEGER NOT NULL
);

-- A repository the App is installed on. Its Durable Object is the only writer of this row and the rows below,
-- so removing an installation goes through each repository's object rather than a cascade.
CREATE TABLE repositories (
	id INTEGER PRIMARY KEY,
	installation_id INTEGER NOT NULL REFERENCES installations (id),
	owner TEXT NOT NULL,
	name TEXT NOT NULL,
	default_branch TEXT NOT NULL,
	-- The default branch's commit the quest rows were read from; null until the first read.
	commit_sha TEXT,
	indexed_at INTEGER,
	-- Why the last read failed, until one succeeds.
	error TEXT
);
CREATE INDEX repositories_installation ON repositories (installation_id);

-- Every document in a repository's quest tree on its default branch. JSON columns hold arrays.
CREATE TABLE quests (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	path TEXT NOT NULL,
	-- The `# ` heading as written, size included; null when the document has none.
	title TEXT,
	size TEXT,
	-- An epic still holds other quests, and milestones and the root always do.
	kind TEXT NOT NULL CHECK (kind IN ('quest', 'epic')),
	-- Blocked by its own or an ancestor's `## Required` or a future `## Scheduled`, or for an epic by its children.
	state TEXT NOT NULL CHECK (state IN ('ready', 'blocked')),
	-- Paths it waits on: its `## Required` targets, then an epic's children.
	requires TEXT NOT NULL,
	-- Its `## Waiting` items, as [{ party, text }].
	waits TEXT NOT NULL,
	PRIMARY KEY (repository_id, path)
);

-- Every open pull request. Its body is not kept, only what Quest reads from it.
CREATE TABLE pulls (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	author TEXT,
	base TEXT NOT NULL,
	head_ref TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	-- The quest its head branch claims, when the branch is under `quest/`.
	quest TEXT,
	draft INTEGER NOT NULL,
	-- A session holds it with the `quest:active` label.
	held INTEGER NOT NULL,
	-- A draft whose body has a `## Waiting` section, handing it back, and that section's items as [{ party, text }].
	handed_back INTEGER NOT NULL,
	waits TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (repository_id, number)
);

-- Webhook deliveries already applied, so a redelivery or replay changes nothing.
CREATE TABLE deliveries (
	id TEXT PRIMARY KEY,
	received_at INTEGER NOT NULL
);
CREATE INDEX deliveries_received_at ON deliveries (received_at);
