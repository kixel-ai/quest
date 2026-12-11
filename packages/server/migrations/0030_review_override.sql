-- A run's tier before the maintainer's `--override`, so a reviewer's raise is told from the maintainer's override.
ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS overridden LowCardinality(Nullable(String)) COMMENT 'The tier the reviews settled on before the maintainer''s override, equal to tier where none overrode it; null on a run posted before senders said.' AFTER classified;
