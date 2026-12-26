-- Every review post is now refused unless its sender can push, so each new row is a verified writer's.
ALTER TABLE review_findings
	ADD COLUMN IF NOT EXISTS push_verified Bool DEFAULT false
		COMMENT 'Posted by a sender who could push. false for a row from before every post was checked and not proven so.';

ALTER TABLE finding_outcomes
	ADD COLUMN IF NOT EXISTS push_verified Bool DEFAULT false COMMENT 'As review_findings.push_verified.';

ALTER TABLE finding_supersessions
	ADD COLUMN IF NOT EXISTS push_verified Bool DEFAULT false COMMENT 'As review_findings.push_verified.';
