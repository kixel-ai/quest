-- Filing: each detector run's findings, and the pull request the control plane opens to file them as at most one
-- investigation quest, plus evidence in those already open. A repository files one run at a time, oldest first, so
-- each is written on the quests the last one left. Each such pull request is also in `own_pulls`, kind `investigation`.
CREATE TABLE filings (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	-- The detector's id for the run, so a run reported twice files once.
	run TEXT NOT NULL,
	-- Its findings as reported, as JSON.
	findings TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	-- Its commit once written, with the branch, title, and body its pull request opens with, the investigation it adds
	-- and the findings that quest holds, as JSON, both null when open ones held every finding; all null again when a
	-- conflict sends it back to be written anew.
	commit_sha TEXT,
	branch TEXT,
	title TEXT,
	body TEXT,
	quest TEXT,
	fresh TEXT,
	pull INTEGER,
	-- When it landed and every culprit was told.
	filed_at INTEGER,
	-- Why it will never file, which the inbox shows admins.
	error TEXT,
	PRIMARY KEY (repository_id, run)
);
CREATE INDEX filings_pending ON filings (repository_id, filed_at, error, received_at);

-- Why a base's rules keep the queue from serving it although they require the gate, and when a pass last read them;
-- null while none has. A failed pass sets neither, so `gated` and `refusal` never look newer than they are, and a
-- filing waits out a transient failure but not a refusal no retry clears.
ALTER TABLE queues ADD COLUMN refusal TEXT;
ALTER TABLE queues ADD COLUMN read_at INTEGER;
