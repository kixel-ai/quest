ALTER TABLE workflow_runs
	ADD COLUMN IF NOT EXISTS conclusion Nullable(String)
		COMMENT 'GitHub''s conclusion for the whole attempt. NULL until it completes, or from before it was recorded.',
	ADD COLUMN IF NOT EXISTS name Nullable(String) COMMENT 'The workflow''s name. NULL from before it was recorded.',
	ADD COLUMN IF NOT EXISTS url Nullable(String) COMMENT 'The run''s page on GitHub. NULL from before it was recorded.';
