-- Older writers omitted the list even when the round flagged new choices.
-- Only an explicit empty list proves the status merely repeated an earlier hold.
ALTER TABLE verified_review_runs ADD COLUMN IF NOT EXISTS propagated Bool DEFAULT false;
