-- Regressions: where each default branch series' current level began, its commit and when that commit was first
-- measured, epoch ms, so a regression or drift once found restarts the history later points are compared with, and is
-- never found again; null for its whole history. The commit tells it from a paired comparison's base measured with it;
-- null with a time set once the level moved past that commit, a one-off spike, to every commit measured from then.
ALTER TABLE metric_series ADD COLUMN level_at INTEGER;
ALTER TABLE metric_series ADD COLUMN level_sha TEXT;
-- The level before it, the same way, so the commits after a filed one that moved on again are judged against it.
ALTER TABLE metric_series ADD COLUMN prior_at INTEGER;
ALTER TABLE metric_series ADD COLUMN prior_sha TEXT;

-- Each detector run whose regressions are being bisected, which holds its filing back until it ends: the commits it
-- spans and each regressed series' range on them, as JSON, and the commit a step's run is measuring, null between steps.
CREATE TABLE bisects (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	-- The filing it holds back, by its run.
	run TEXT NOT NULL,
	state TEXT NOT NULL,
	measuring TEXT,
	-- When that step was dispatched, epoch ms.
	dispatched_at INTEGER,
	PRIMARY KEY (repository_id, run)
);
CREATE INDEX bisects_measuring ON bisects (repository_id, measuring);
