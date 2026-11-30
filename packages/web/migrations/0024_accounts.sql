-- The allow-list of GitHub accounts, users or organizations, whose installations of the App are indexed, by account
-- id, since a login can be renamed. The App is public, so anyone can install it; only these accounts' installations
-- are read.
CREATE TABLE accounts (
	github_id INTEGER PRIMARY KEY,
	login TEXT NOT NULL,
	added_at INTEGER NOT NULL
);
INSERT INTO accounts (github_id, login, added_at) VALUES
	(355263551, 'kixel-ai', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
	(248218914, 'moq-dev', CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- An installation on an account not on the allow-list. Nothing of its repositories is read, and it holds no token.
CREATE TABLE pending_installations (
	id INTEGER PRIMARY KEY,
	account_id INTEGER NOT NULL,
	account TEXT NOT NULL,
	-- GitHub's `target_type`: only a `User` or `Organization` account can be allowed.
	account_type TEXT NOT NULL,
	-- Who installed it, as its `installation` `created` delivery said; null when a refresh with no such delivery recorded it,
	-- such as a sweep that found it first or the removal of its account from the allow-list.
	installer TEXT,
	-- When it was installed on GitHub, epoch ms.
	installed_at INTEGER NOT NULL,
	-- When it was last found pending, epoch ms.
	seen_at INTEGER NOT NULL
);

-- The account an installation is on, so taking an account off the allow-list finds its installations. Null on a row
-- until its installation is next refreshed.
ALTER TABLE installations ADD COLUMN account_id INTEGER;
