ALTER TABLE sessions ADD COLUMN IF NOT EXISTS accounting Nullable(String)
	COMMENT 'incremental when token-max exports only requests new to this session.';
