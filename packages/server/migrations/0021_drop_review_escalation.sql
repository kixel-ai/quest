-- The level-escalation experiment ended unrun, and no sender ever posted a run's `escalation`, so its columns go.
ALTER TABLE review_runs
	DROP COLUMN IF EXISTS escalation_cohort,
	DROP COLUMN IF EXISTS escalation_arm,
	DROP COLUMN IF EXISTS escalation_start,
	DROP COLUMN IF EXISTS escalation_level;

ALTER TABLE review_runs
	MODIFY COLUMN disputes String DEFAULT '[]' COMMENT 'The run''s disputes as sent, as JSON: each finding the writer or a peer seat''s cross-check refuted, and any tiebreaker ruling.';
