-- The one GitHub App, created from the manifest on a fresh deployment's first visit.
-- Secrets are AES-GCM sealed with the TOKEN_KEY Worker secret.
CREATE TABLE app (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	app_id INTEGER NOT NULL,
	slug TEXT NOT NULL,
	client_id TEXT NOT NULL,
	client_secret TEXT NOT NULL,
	private_key TEXT NOT NULL,
	webhook_secret TEXT NOT NULL,
	-- SHA-256 of the cookie given to the browser that created the App; whoever signs in holding it becomes the first admin.
	seed_hash TEXT,
	created_at INTEGER NOT NULL
);

-- The allow-list: only these GitHub users may sign in.
CREATE TABLE people (
	github_id INTEGER PRIMARY KEY,
	login TEXT NOT NULL,
	admin INTEGER NOT NULL DEFAULT 0,
	added_at INTEGER NOT NULL
);

-- Each person's user access token, sealed. A NULL expiry never expires.
CREATE TABLE tokens (
	github_id INTEGER PRIMARY KEY REFERENCES people (github_id) ON DELETE CASCADE,
	access_token TEXT NOT NULL,
	access_expires_at INTEGER,
	refresh_token TEXT,
	refresh_expires_at INTEGER,
	updated_at INTEGER NOT NULL
);

-- A signed-in browser, keyed by the SHA-256 of its cookie.
CREATE TABLE sessions (
	id_hash TEXT PRIMARY KEY,
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL
);
CREATE INDEX sessions_github_id ON sessions (github_id);
