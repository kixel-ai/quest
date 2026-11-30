-- Flakes: the test results a later attempt on the same commit is compared with, read from the `junit.xml` in the
-- `kixel-metrics` artifacts of the repository's own runs, never a fork's, and kept as long as the factory page's window.
-- Like `runs`, kept by repository id without a cascade.

-- Each test an attempt failed, by name, which a finding names.
CREATE TABLE test_results (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	-- The artifact it was read from, which tells one job's results from another's.
	artifact TEXT NOT NULL,
	-- Its class and name, as `class::name`.
	test TEXT NOT NULL,
	-- Whether it also passed in its attempt, as a retry that passed does.
	passed INTEGER NOT NULL,
	-- When its attempt started, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, run_id, attempt, artifact, test)
);
CREATE INDEX test_results_at ON test_results (repository_id, at);

-- The tests each artifact of an attempt passed, as the first 64 bits of each name's SHA-256 in hex, concatenated: a
-- later failure on the same commit, read in any order, finds its pass without every passing name being kept.
CREATE TABLE test_passes (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	hashes TEXT NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, run_id, attempt, artifact)
);
CREATE INDEX test_passes_at ON test_passes (repository_id, at);

-- Each run's workflow by ID, which tells apart two workflows of one display name, so flakes compares runs of one
-- workflow only; null on runs read before it was kept, which are compared with no other run.
ALTER TABLE runs ADD COLUMN workflow_id INTEGER;

-- When a default branch series was last filed as noisy, so it files once while it stays so; null once it is quiet again.
ALTER TABLE metric_series ADD COLUMN noisy_at INTEGER;
