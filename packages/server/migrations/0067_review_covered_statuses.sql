ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS covered_statuses String DEFAULT '[]' COMMENT 'Review status IDs whose decision list this run explicitly carries forward.';
ALTER TABLE verified_review_runs ADD COLUMN IF NOT EXISTS covered_statuses String DEFAULT '[]' COMMENT 'Review status IDs whose decision list this run explicitly carries forward.';
