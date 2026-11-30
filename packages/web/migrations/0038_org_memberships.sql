-- Kixel Quest is internal: signing in and every read is for members of the allowed accounts (`accounts`), as GitHub's
-- organization memberships say, never per repository.

-- What role a person holds in an allowed account, by the account's GitHub id: 'member', or 'admin' for an organization's
-- owner, and for the person whose own user account it is. A person with no row here is no one this site serves. Written
-- only by the person's Tokens object, which reads it from GitHub with the account's installation.
CREATE TABLE org_memberships (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	account_id INTEGER NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
	-- When GitHub last confirmed it, epoch ms.
	checked_at INTEGER NOT NULL,
	PRIMARY KEY (github_id, account_id)
);
CREATE INDEX org_memberships_account ON org_memberships (account_id);

-- The personal account `kixelated` is one of ours, and owns its repositories alone.
INSERT INTO accounts (github_id, login, added_at) VALUES (432854, 'kixelated', CAST(strftime('%s', 'now') AS INTEGER) * 1000)
	ON CONFLICT DO NOTHING;

-- When a person's `org_memberships` were last read from every allowed account (`members_at`, epoch ms), and not before
-- when the next attempt after a failed read may be (`members_retry_at`). Separate from `access_at`, which a Worker from
-- before this still writes while it drains, so nothing it records can pass for a read of memberships. Both are null
-- until a read succeeds: no session or token from before this holds anything until GitHub says it should.
ALTER TABLE people ADD COLUMN members_at INTEGER;
ALTER TABLE people ADD COLUMN members_retry_at INTEGER;
