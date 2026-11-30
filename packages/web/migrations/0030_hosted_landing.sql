-- Landing hosted pull requests: what a landing records, and the leases host runners hold while they check or land one.
-- Only new columns and a new table, which the Worker one deploy back never reads.

-- The commit the base branch moved to when the pull request merged, and when.
ALTER TABLE hosted_pulls ADD COLUMN merge_sha TEXT;
ALTER TABLE hosted_pulls ADD COLUMN merged_at INTEGER;
-- Why its last pick was dropped without landing, as { reason, actor, at }; cleared by the next pick.
ALTER TABLE hosted_pulls ADD COLUMN landing_stopped TEXT;

-- The job a host runner holds on a pull request until `until`, renewing it while it works, so a stopped runner's job
-- is leased again: checking its head (`check`), or building and landing a candidate for its pick (`land`).
CREATE TABLE hosted_leases (
	repo_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('check', 'land')),
	token TEXT NOT NULL,
	-- The pull's head when leased, and its base branch's tip, which a candidate is built on.
	head TEXT NOT NULL,
	base TEXT NOT NULL,
	runner TEXT NOT NULL,
	until INTEGER NOT NULL,
	PRIMARY KEY (repo_id, number),
	FOREIGN KEY (repo_id, number) REFERENCES hosted_pulls (repo_id, number) ON DELETE CASCADE
);

-- Where a landed pull request's changes began: its head's merge base with the base branch's tip before the landing.
ALTER TABLE hosted_pulls ADD COLUMN merge_base TEXT;

-- Who reported a check, whose access decides whether a landing counts it: only a repository admin's runner lands.
ALTER TABLE hosted_checks ADD COLUMN reporter_id INTEGER;
