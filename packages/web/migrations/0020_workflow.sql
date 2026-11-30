-- The workflow series: each repository's time to ship, conflicts, rework, reviews, escaped bugs, cost, and host time,
-- derived from what the index, the queue, and session records hold, and stored beside the CI metrics series of
-- 0017_metrics.sql. Like those, they keep their repository's id without a cascade and outlive an uninstall, as do the
-- facts below that GitHub cannot give back later.

-- When it was last marked ready for review, epoch ms, or its opening when it never was a draft; null until it is read
-- again, which each repository's object does once after this migration.
ALTER TABLE closed_pulls ADD COLUMN ready_at INTEGER;
-- Its first pick or queue entry, epoch ms; null when nothing picked it, as a merge by hand, or until it is read again.
ALTER TABLE closed_pulls ADD COLUMN picked_at INTEGER;

-- When the index first read the PR at this head, epoch ms; null for a head read before this column.
ALTER TABLE pull_heads ADD COLUMN seen_at INTEGER;

-- Each document of a repository's quest tree on its default branch, from when the index first saw it to when it left,
-- so a finished quest, whose file is deleted, still says when it became ready. A path that comes back is a new row.
CREATE TABLE quest_history (
	repository_id INTEGER NOT NULL,
	path TEXT NOT NULL,
	-- Epoch ms: when the index first saw it, first saw it ready, and saw it gone; null for what has not happened.
	seen_at INTEGER NOT NULL,
	ready_at INTEGER,
	gone_at INTEGER,
	-- 0 when it was already in the tree as this table began, so its times are only when the history did.
	observed INTEGER NOT NULL
);
CREATE UNIQUE INDEX quest_history_current ON quest_history (repository_id, path) WHERE gone_at IS NULL;
CREATE INDEX quest_history_path ON quest_history (repository_id, path, seen_at);
INSERT INTO quest_history (repository_id, path, seen_at, ready_at, observed)
SELECT repository_id, path, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
	CASE WHEN state = 'ready' THEN CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) END, 0
FROM quests;

-- Each time the control plane's queue dropped a PR, as Quest names the reason, since its entry keeps only the last.
-- Written by the queue's object.
CREATE TABLE queue_drops (
	repository_id INTEGER NOT NULL,
	base TEXT NOT NULL,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	reason TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX queue_drops_pull ON queue_drops (repository_id, number);

-- A series: one measure of one axis, in one unit, for one group, such as `size:M`, whose groups together make the
-- measure's whole; empty for a measure with none.
CREATE TABLE workflow_series (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL,
	axis TEXT NOT NULL,
	measure TEXT NOT NULL,
	unit TEXT NOT NULL,
	grouping TEXT NOT NULL,
	UNIQUE (repository_id, axis, measure, unit, grouping)
);

-- A point: what one subject measured, such as `#12` for a merged PR, a breakage, or a UTC day for a snapshot.
CREATE TABLE workflow_points (
	series_id INTEGER NOT NULL,
	repository_id INTEGER NOT NULL,
	subject TEXT NOT NULL,
	-- The PR it belongs to: the merged PR it measures, or an escaped bug's culprit; null for a snapshot and a bug whose
	-- culprit is not known.
	pull INTEGER,
	-- Epoch ms: the PR's merge, the bug's finding, or the snapshot's taking.
	at INTEGER NOT NULL,
	value REAL NOT NULL,
	PRIMARY KEY (series_id, subject)
);
CREATE INDEX workflow_points_at ON workflow_points (series_id, at);
CREATE INDEX workflow_points_pull ON workflow_points (repository_id, pull);

-- What changed since the series were last derived: a PR, whose points are derived again, or 0 for the repository's
-- escaped bugs alone. Written by these triggers, so no writer of a fact the series read can forget to mark it, and
-- consumed by the repository's object, which derives one repository at a time.
CREATE TABLE workflow_marks (
	id INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL
);
CREATE INDEX workflow_marks_repository ON workflow_marks (repository_id, id);

CREATE TRIGGER workflow_closed_insert AFTER INSERT ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number), (NEW.repository_id, 0);
END;
-- A revert that changes or goes, as when it reopens, also marks what it reverted, which no longer finds it.
CREATE TRIGGER workflow_closed_update AFTER UPDATE ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number), (NEW.repository_id, 0);
	INSERT INTO workflow_marks (repository_id, number) SELECT OLD.repository_id, value FROM json_each(OLD.reverts);
	INSERT INTO workflow_marks (repository_id, number) SELECT y.repository_id, y.number FROM json_each(OLD.reverted_commits) j
	JOIN closed_pulls y ON y.repository_id = OLD.repository_id AND y.merge_sha = j.value;
END;
CREATE TRIGGER workflow_closed_delete AFTER DELETE ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number), (OLD.repository_id, 0);
	INSERT INTO workflow_marks (repository_id, number) SELECT OLD.repository_id, value FROM json_each(OLD.reverts);
	INSERT INTO workflow_marks (repository_id, number) SELECT y.repository_id, y.number FROM json_each(OLD.reverted_commits) j
	JOIN closed_pulls y ON y.repository_id = OLD.repository_id AND y.merge_sha = j.value;
END;
CREATE TRIGGER workflow_session_insert AFTER INSERT ON session_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER workflow_session_delete AFTER DELETE ON session_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER workflow_breakage_insert AFTER INSERT ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT NEW.repository_id, value FROM json_each(json_array(0, NEW.culprit, NEW.fix)) WHERE value IS NOT NULL;
END;
CREATE TRIGGER workflow_breakage_update AFTER UPDATE ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT NEW.repository_id, value FROM json_each(json_array(0, NEW.culprit, NEW.fix, OLD.culprit, OLD.fix))
	WHERE value IS NOT NULL;
END;
CREATE TRIGGER workflow_breakage_delete AFTER DELETE ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT OLD.repository_id, value FROM json_each(json_array(0, OLD.culprit, OLD.fix)) WHERE value IS NOT NULL;
END;
CREATE TRIGGER workflow_drop AFTER INSERT ON queue_drops BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
-- A default branch's red run is an escaped bug.
CREATE TRIGGER workflow_run_insert AFTER INSERT ON runs WHEN NEW.event = 'push' AND NEW.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, 0);
END;
CREATE TRIGGER workflow_run_update AFTER UPDATE ON runs WHEN NEW.event = 'push' AND NEW.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, 0);
END;
CREATE TRIGGER workflow_run_delete AFTER DELETE ON runs WHEN OLD.event = 'push' AND OLD.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, 0);
END;

-- Everything already stored is derived once.
INSERT INTO workflow_marks (repository_id, number)
SELECT repository_id, number FROM closed_pulls WHERE merged_at IS NOT NULL
UNION SELECT id, 0 FROM repositories;
