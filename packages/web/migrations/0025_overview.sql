-- What the home page's overview reads beyond the index's counts.

-- A prompt's kind: `decision` for an item the maintainer settles by choosing, `action` for a step only they can take
-- at one of their computers, written `Maintainer (PC):`. The inbox and the home page count each apart, so a physical
-- step never sits among decisions. A row written before this migration reads as a decision until its repository's
-- object derives its prompts again, which it does once after this migration.
ALTER TABLE prompts ADD COLUMN kind TEXT NOT NULL DEFAULT 'decision';

-- When the repository's reads started failing, epoch ms: the first failure since the last read that succeeded, so an
-- error that changes wording on each retry still says how long it has failed. Null while `error` is.
ALTER TABLE repositories ADD COLUMN errored_at INTEGER;
