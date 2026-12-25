ALTER TABLE pull_events
	ADD COLUMN IF NOT EXISTS closed_body Nullable(String) CODEC(ZSTD(3))
		COMMENT 'The PR''s body as its `closed` delivery carried it, which later edits never change. NULL on other events, or from before it was recorded.';
