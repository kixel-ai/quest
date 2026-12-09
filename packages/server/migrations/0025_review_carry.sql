-- `quest review --carry` posts a run with no rounds whose head carries an earlier reviewed head's pass, so trivial edits
-- after a pass are told apart from reviewed heads.
ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS carried_from Nullable(FixedString(40)) COMMENT 'The reviewed head whose pass a `quest review --carry` run carries to this head; null for a reviewed run.' AFTER disputes,
	ADD COLUMN IF NOT EXISTS carry_reason Nullable(String) COMMENT 'Why the writer found the edits since carried_from too trivial to review again; null for a reviewed run.' AFTER carried_from;
