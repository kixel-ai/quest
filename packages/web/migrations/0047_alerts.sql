-- Keys that post alerts to `POST /alerts`, each bound to one repository and source, kept as the SHA-256 of the secret,
-- and live only while the repository stays installed on `account_id`, the account it was minted under.
-- `limit_at` is the rate limit's theoretical arrival time (GCRA), epoch ms; null before the first post.
CREATE TABLE alert_keys (
	id INTEGER PRIMARY KEY,
	token_hash TEXT NOT NULL UNIQUE,
	repository_id INTEGER NOT NULL,
	account_id INTEGER NOT NULL,
	source TEXT NOT NULL,
	label TEXT NOT NULL,
	created_by INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	revoked_at INTEGER,
	last_used_at INTEGER,
	limit_at INTEGER
);
CREATE INDEX alert_keys_repository ON alert_keys (repository_id);

-- The repository whose object holds each alert incident, so a link to one routes there; a view of the alerts logs.
CREATE TABLE alert_routes (
	alert_id TEXT NOT NULL PRIMARY KEY,
	repository_id INTEGER NOT NULL
);
CREATE INDEX alert_routes_repository ON alert_routes (repository_id);
