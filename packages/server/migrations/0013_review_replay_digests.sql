ALTER TABLE verified_review_runs
	ADD COLUMN IF NOT EXISTS diff_digest Nullable(FixedString(64))
		COMMENT 'SHA-256 of the raw diff from base_sha to head. NULL when the sender omitted it or ask_first.',
	ADD COLUMN IF NOT EXISTS rules_digest Nullable(FixedString(64))
		COMMENT 'SHA-256 of the review instructions and rules. NULL when the sender omitted it or ask_first.',
	ADD COLUMN IF NOT EXISTS ask_first Array(LowCardinality(String)) DEFAULT []
		COMMENT 'The Ask first gates the head trips. Empty when none, or when the sender omitted them.';
