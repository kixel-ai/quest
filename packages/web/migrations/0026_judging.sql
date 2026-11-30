-- Judging: each finished run attempt of the repository's own code that flakes and regressions judge waits here, in the
-- order it was read, and is judged a batch of its series at a time from a saved position, so an invocation stops
-- within its share of D1's queries however much history the series hold, and the next one continues. Kept by
-- repository id without a cascade, as `metric_runs` is.
CREATE TABLE metric_judging (
	-- The order attempts are judged in, the order they were read: one is judged by the attempts read before it.
	seq INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	-- The attempt as the detectors judge it, JSON.
	state TEXT NOT NULL,
	-- The start of the window it is compared over, epoch ms, fixed when it was read.
	since INTEGER NOT NULL,
	-- Whether its branch was the default branch when it was read, so its series are judged.
	main INTEGER NOT NULL,
	-- The last of its series judged, by id, and how many of them regressions judged.
	after INTEGER NOT NULL DEFAULT 0,
	judged INTEGER NOT NULL DEFAULT 0,
	UNIQUE (repository_id, run_id, attempt)
);
CREATE INDEX metric_judging_order ON metric_judging (repository_id, seq);

-- What judging an attempt found of each of its series so far, until it finishes: kept only for a series with something
-- to keep.
CREATE TABLE metric_verdicts (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	series_id INTEGER NOT NULL,
	-- Whether flakes judged it quiet while it was marked noisy, and the finding when it judged it newly noisy, JSON.
	quiet INTEGER NOT NULL,
	flake TEXT,
	-- A change regressions found that a false discovery rate could keep: its p-value, and, for one as significant as a
	-- filing could name, the series' key and the verdict, JSON.
	p REAL,
	regression TEXT,
	-- Where regressions moves its level past a spike, epoch ms.
	moved_at INTEGER,
	PRIMARY KEY (repository_id, run_id, attempt, series_id)
);
