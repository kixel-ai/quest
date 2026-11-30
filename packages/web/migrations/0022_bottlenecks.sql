-- Bottlenecks: each repository's workflow series ranked on every axis, and the series a ranking run filed as an
-- investigation, carried forward until a run judges whether the investigation moved them. A ranking run files through
-- `filings`, under a run id that starts `bottlenecks:`.

-- Each repository's latest ranking, as the factory page shows it, replaced whenever a sweep ranks it again.
CREATE TABLE bottleneck_reports (
	repository_id INTEGER PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
	-- When it was ranked, epoch ms, and the UTC day its windows end on.
	at INTEGER NOT NULL,
	day TEXT NOT NULL,
	-- Each axis's ranked series, as JSON.
	report TEXT NOT NULL
);

-- Each series a ranking run filed, by its finding's series name, and what became of it: `filed` while its
-- investigation is being filed or is open, `pending` once that landed until a run judges it, then `moved` or
-- `settled`; a series judged and filed again is `filed` once more, and `refused` once its filing was refused, until it
-- no longer worsens.
CREATE TABLE bottleneck_targets (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	series TEXT NOT NULL,
	-- The workflow series it names.
	axis TEXT NOT NULL,
	measure TEXT NOT NULL,
	unit TEXT NOT NULL,
	grouping TEXT NOT NULL,
	-- The filing run that last filed it, and when, epoch ms: its baseline is the history before then.
	run TEXT NOT NULL,
	filed_at INTEGER NOT NULL,
	state TEXT NOT NULL,
	-- When its investigation left the quest tree, epoch ms; null until then.
	landed_at INTEGER,
	-- How many runs in a row judged it unmoved.
	misses INTEGER NOT NULL DEFAULT 0,
	-- The last judgment, as JSON, for the factory page; null before one.
	verdict TEXT,
	-- Why the run that last filed it did: `top`, `worse`, `unmoved`, or `partial`.
	why TEXT NOT NULL,
	PRIMARY KEY (repository_id, series)
);
CREATE INDEX bottleneck_targets_run ON bottleneck_targets (repository_id, run);

-- Friction reads a session's children, the sessions it spawned, for whether they pushed.
CREATE INDEX session_records_parent ON session_records (harness, parent);

-- A child's record that changes, which can change whether its parent pushed, marks its parent's PRs.
CREATE TRIGGER workflow_child_insert AFTER INSERT ON session_records WHEN NEW.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = NEW.harness AND session = NEW.parent;
END;
CREATE TRIGGER workflow_child_update AFTER UPDATE ON session_records WHEN NEW.parent IS NOT NULL OR OLD.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = NEW.harness AND session IN (NEW.parent, OLD.parent);
END;
CREATE TRIGGER workflow_child_delete AFTER DELETE ON session_records WHEN OLD.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = OLD.harness AND session = OLD.parent;
END;

-- The version of the derivation each repository's series were last derived whole by, so a Worker that derives more,
-- as friction, derives everything stored again once it runs. Marks inserted here instead would be consumed by the
-- Worker one deploy back, which derives no friction.
CREATE TABLE workflow_versions (
	repository_id INTEGER PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
	version INTEGER NOT NULL
);
