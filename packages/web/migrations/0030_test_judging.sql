-- Judging an attempt's tests continues from a saved position too, so an invocation stops within its share of D1's
-- queries however many attempts of its commit it is compared with (src/flakes.ts). The Worker a deploy back ignores
-- both, judging an attempt's tests in one invocation as before.

-- Where judging the attempt's tests stands, JSON (`flakes.Progress`), once its series are all judged.
ALTER TABLE metric_judging ADD COLUMN tests TEXT;

-- Each test flake judging an attempt kept for its filing so far, until it finishes.
CREATE TABLE test_flakes (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	-- The test's name as `test_passes` keeps it.
	hash TEXT NOT NULL,
	-- The finding, JSON.
	finding TEXT NOT NULL,
	PRIMARY KEY (repository_id, run_id, attempt, artifact, hash)
);
