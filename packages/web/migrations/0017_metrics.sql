-- Each repository's measurements, read from the `kixel-metrics` artifacts its Actions runs upload. Like the records
-- in 0010_records.sql, they cannot be read again once an artifact expires, so they keep their repository's id without a
-- cascade and outlive an uninstall; a query shows only those of repositories still indexed and readable.

-- A series: one benchmark's measure on one branch, in one unit, so history never mixes values a unit change makes
-- incomparable. A fork's branch is named `owner:branch`, which no branch of the repository can be.
CREATE TABLE metric_series (
	-- Never reused, since retention deletes series and a saved link must not open another.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL,
	branch TEXT NOT NULL,
	benchmark TEXT NOT NULL,
	measure TEXT NOT NULL,
	unit TEXT NOT NULL,
	-- Whether its branch was its repository's default branch when its points were written. A branch that stops being
	-- the default starts a new series, so renaming the default branch neither lets retention purge the history it
	-- wrote nor keeps what a branch writes after it.
	main INTEGER NOT NULL DEFAULT 0,
	UNIQUE (repository_id, branch, main, benchmark, measure, unit)
);

-- A point: one observation, kept apart from every other of the same commit by the run attempt, artifact, and sample it
-- came from.
CREATE TABLE metric_points (
	series_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	-- Its sample's position in the artifact.
	sample INTEGER NOT NULL,
	commit_sha TEXT NOT NULL,
	-- When its run attempt started, epoch ms.
	at INTEGER NOT NULL,
	value REAL NOT NULL,
	lower REAL,
	upper REAL,
	PRIMARY KEY (series_id, run_id, attempt, artifact, sample)
);
CREATE INDEX metric_points_at ON metric_points (series_id, at);
CREATE INDEX metric_points_run ON metric_points (run_id, attempt);

-- Each finished run attempt that uploaded a `kixel-metrics` artifact: how many points it added, or why none were read.
CREATE TABLE metric_runs (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	branch TEXT NOT NULL,
	-- Its workflow's ID, which tells apart two workflows of one display name, and that name, as shown.
	workflow_id INTEGER NOT NULL,
	workflow TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	at INTEGER NOT NULL,
	points INTEGER NOT NULL,
	-- Whether its branch was the default branch when it was read, as a series' is.
	main INTEGER NOT NULL DEFAULT 0,
	-- Null when read; otherwise why the attempt's artifacts stored nothing.
	error TEXT,
	PRIMARY KEY (repository_id, run_id, attempt)
);
CREATE INDEX metric_runs_source ON metric_runs (repository_id, branch, workflow_id, at);
