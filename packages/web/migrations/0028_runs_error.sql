-- Why the repository's `Runs` object last failed to read an Actions run, from when its failures began, apart from the
-- index's own reads' `error`, so each clears only its own once it reads again.
ALTER TABLE repositories ADD COLUMN runs_error TEXT;
ALTER TABLE repositories ADD COLUMN runs_errored_at INTEGER;
