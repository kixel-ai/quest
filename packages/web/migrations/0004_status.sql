-- What the index adds from Quest's GitHub readers. Each repository's object re-reads everything once after this
-- migration, so no row keeps these defaults.

-- The operating systems a quest must run on, as a JSON array; empty runs anywhere.
ALTER TABLE quests ADD COLUMN hosts TEXT NOT NULL DEFAULT '[]';
-- Someone holds the quest: its branch `quest/<path without .md>` is pushed upstream, unless it is a merged PR's
-- head, or an open PR comes from a branch of that name.
ALTER TABLE quests ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0;
-- The earliest open PR holding the claim; null for a claim by branch alone.
ALTER TABLE quests ADD COLUMN claim_url TEXT;

-- A pull request's `quest status` facts, each JSON as Quest's `Status` names it. A PR is starter-held when it is a
-- draft not handed back, session-held when `held`, ready for review when not a draft, reviewed when its review
-- record's state is `current` or `diff-identical`, picked when auto-merge is enabled, queued when it has a merge
-- queue entry, and dropped when landing stopped, for that reason.
-- Each reviewer's latest submitted review, oldest first, as [{ reviewer, state, current, commit, submittedAt, url }].
ALTER TABLE pulls ADD COLUMN reviews TEXT NOT NULL DEFAULT '[]';
-- The head `## Review` names last and whether its review carries to the head, as { state, head }; null when none.
ALTER TABLE pulls ADD COLUMN review_record TEXT;
-- The head's checks, as { state, passed, failing, pending }.
ALTER TABLE pulls ADD COLUMN checks TEXT NOT NULL DEFAULT '{"state":null,"passed":0,"failing":[],"pending":[]}';
-- The pick, as { method, enabledBy, enabledAt, head }, `head` null when the head it was enabled on is unknown.
ALTER TABLE pulls ADD COLUMN auto_merge TEXT;
-- Its merge queue entry, as { state, position, enqueuedAt }.
ALTER TABLE pulls ADD COLUMN merge_queue TEXT;
-- The latest exit from the merge queue, auto-merge, or `quest land`'s queue, as { reason, actor, at }, until queued again.
ALTER TABLE pulls ADD COLUMN landing_stopped TEXT;
