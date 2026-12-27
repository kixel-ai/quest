ALTER TABLE sessions ADD COLUMN IF NOT EXISTS resume_lineage String DEFAULT ''
	COMMENT 'Claude transcript lineage shared across resumes. Empty when unknown.';
