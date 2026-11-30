-- A run attempt's `kixel-metrics` archives are appended to its repository's log in the raw store as GitHub served
-- them, and `metric_series`, `metric_points`, `metric_runs`, `test_results`, and `test_passes` become views of that
-- log, which a rebuild replaces. What judging decides of them moves to tables of its own, so a rebuild decides nothing
-- again. A series a view writes from now on takes an id hashed from its key (src/metrics.ts), so a replay names it as
-- the first write did.

-- Where judging left each default branch series, as `metric_series` kept it until now (0019, 0021): when flakes last
-- filed it as noisy, and where regressions restarted its level, and the level before.
CREATE TABLE metric_marks (
	series_id INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	noisy_at INTEGER,
	level_at INTEGER,
	level_sha TEXT,
	prior_at INTEGER,
	prior_sha TEXT
);
INSERT INTO metric_marks (series_id, repository_id, noisy_at, level_at, level_sha, prior_at, prior_sha)
SELECT id, repository_id, noisy_at, level_at, level_sha, prior_at, prior_sha FROM metric_series
WHERE noisy_at IS NOT NULL OR level_at IS NOT NULL OR level_sha IS NOT NULL OR prior_at IS NOT NULL
	OR prior_sha IS NOT NULL;

-- The Worker a deploy back still marks `metric_series`, which this copies until a later migration drops those columns.
CREATE TRIGGER metric_marks_copied AFTER UPDATE OF noisy_at, level_at, level_sha, prior_at, prior_sha ON metric_series
BEGIN
	INSERT INTO metric_marks (series_id, repository_id, noisy_at, level_at, level_sha, prior_at, prior_sha)
	VALUES (NEW.id, NEW.repository_id, NEW.noisy_at, NEW.level_at, NEW.level_sha, NEW.prior_at, NEW.prior_sha)
	ON CONFLICT (series_id) DO UPDATE SET noisy_at = excluded.noisy_at, level_at = excluded.level_at,
		level_sha = excluded.level_sha, prior_at = excluded.prior_at, prior_sha = excluded.prior_sha;
END;

-- Each test whose flake an attempt showed that its filing had no room for, which flakes counts as never run in that
-- attempt, so a later one that shows it again files it. Until now its rows were deleted from the test results.
CREATE TABLE test_unfiled (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	-- The test's name as `test_passes` keeps it.
	hash TEXT NOT NULL,
	-- When its attempt started, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, run_id, attempt, artifact, hash)
);
CREATE INDEX test_unfiled_at ON test_unfiled (repository_id, at);
-- Judging looks a test up by its artifact and hash beside its results (0028_test_hash.sql).
CREATE INDEX test_unfiled_hash ON test_unfiled (repository_id, artifact, hash);

-- An attempt's `metric_runs` row now derives before it is queued to be judged, and again in a rebuild, so only the
-- batch that queues it notes it judged. The Worker a deploy back notes it in that batch too.
DROP TRIGGER judged_by_metrics;
