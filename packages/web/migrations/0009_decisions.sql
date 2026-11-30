-- How a quest's answered prompt travels into its quest: the pull request the control plane opened in the answerer's
-- name to record it, and when that landed. Each such pull request is also in `own_pulls`, kind `decision`.
ALTER TABLE prompts ADD COLUMN decision INTEGER;
ALTER TABLE prompts ADD COLUMN recorded_at INTEGER;
-- Why its answer was not recorded, shown in the inbox: a prompt still asked waits again with this note, and one whose
-- item changed keeps its answer beside the note until the person dismisses it.
ALTER TABLE prompts ADD COLUMN returned TEXT;
