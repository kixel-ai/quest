-- No sender posts a run's `escalation`, whose level-escalation experiment never ran, so its columns go.
ALTER TABLE review_runs
	DROP COLUMN IF EXISTS escalation_cohort,
	DROP COLUMN IF EXISTS escalation_arm,
	DROP COLUMN IF EXISTS escalation_start,
	DROP COLUMN IF EXISTS escalation_level;

ALTER TABLE review_runs
	COMMENT COLUMN IF EXISTS disputes 'The run''s disputes as sent, as JSON: each finding the writer or a peer seat''s cross-check refuted, and any tiebreaker ruling.';
