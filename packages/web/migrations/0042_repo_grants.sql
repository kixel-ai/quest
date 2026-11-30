-- A repository's outside collaborators use `quest` on it alone: what GitHub lists to a person's own token, through the
-- App's installations on an allowed account they are not a member of, by repository id. `level` is 1 to read (GitHub's
-- read and triage roles) or 2 to write (write, maintain, and admin); no grant maintains. Kept as GitHub said it whether or
-- not the repository is indexed, and joined to `repositories` where it is read, so the index changing never makes it
-- wrong. Written only by the person's Tokens object, with their memberships, and read only where a call site asks for
-- grants by name (`granted` in src/access.ts).
CREATE TABLE repo_grants (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	repository_id INTEGER NOT NULL,
	-- The allowed account GitHub listed it under, by id.
	account_id INTEGER NOT NULL,
	level INTEGER NOT NULL CHECK (level IN (1, 2)),
	-- When GitHub last confirmed it, epoch ms.
	checked_at INTEGER NOT NULL,
	PRIMARY KEY (github_id, repository_id)
);
CREATE INDEX repo_grants_repository ON repo_grants (repository_id);

-- When GitHub last listed in full a person's grants under one allowed account they are not a member of, an empty listing
-- included, epoch ms. An account is settled for them while they hold a membership row in it or this is recent, so a
-- listing of what they may use is whole only once every installed account is.
CREATE TABLE account_reads (
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	account_id INTEGER NOT NULL,
	grants_at INTEGER NOT NULL,
	PRIMARY KEY (github_id, account_id)
);

-- When a person's grants were last read in full under every account (epoch ms), apart from `members_at`, which a Worker
-- or Tokens object from before this still advances without reading grants. Only when to read them again: whether a
-- listing is whole stands on `account_reads`.
ALTER TABLE people ADD COLUMN grants_at INTEGER;

-- When a grant listing that failed is next tried, epoch ms; apart from `members_retry_at`, so a person's own token
-- failing to list grants never holds back the App's read of their memberships.
ALTER TABLE people ADD COLUMN grants_retry_at INTEGER;
