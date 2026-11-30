-- The factory page: what each closed PR's body and diff say, the classes each repository lists, and each tap on a
-- merge card. A repository's object reads every closed PR missing its paths once after this migration.

-- Its body's own summary, as one line; the paths it changed, as a JSON array naming a rename at both its paths, or
-- null when GitHub lists too many to read whole; and the local reviewers its `## Review` record names, as JSON
-- [{ seat, shadow, findings, fixed }], empty when it names none.
ALTER TABLE closed_pulls ADD COLUMN summary TEXT;
ALTER TABLE closed_pulls ADD COLUMN paths TEXT;
ALTER TABLE closed_pulls ADD COLUMN reviewers TEXT;
-- Who tapped Merge on its card to make the pick the queue landed, as their GitHub user id; null when no tap's pick
-- landed it, as when a push after the tap needed another pick, or the tap's pick was dropped and picked again.
ALTER TABLE closed_pulls ADD COLUMN tapped_by INTEGER;

-- The classes of change its default branch's risk file lists, as { sha, classes, problems }, sha null without the
-- file; null until the branch is next read.
ALTER TABLE repositories ADD COLUMN classes TEXT;

-- Each merge card tap that acted: a Merge that picked its PR at head, with when GitHub says the pick was made, or a
-- Delete that closed it at head. Like the closed PRs it counts toward, it outlives its repository's removal.
CREATE TABLE taps (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('merge', 'delete')),
	head TEXT NOT NULL,
	picked_at TEXT,
	github_id INTEGER NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX taps_pull ON taps (repository_id, number);
