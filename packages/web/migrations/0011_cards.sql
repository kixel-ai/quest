-- Merge cards: what the inbox shows of a pull request ready to land, and what a person did with it. Each repository's
-- object re-reads every PR once after this migration, so no row keeps these defaults.

-- The head's risk tier as its `## Review` record names it, as { tier, reason }; null when the record names none.
ALTER TABLE pulls ADD COLUMN risk TEXT;
-- How many signals hold the head, as Quest's queue reads them: online reviewers' unanswered findings and newer
-- maintainer decisions.
ALTER TABLE pulls ADD COLUMN signals INTEGER NOT NULL DEFAULT 0;
-- The body's own summary, its text before the first section or else its `## Summary`, and its `## Review` section,
-- each cut short; null when it has none.
ALTER TABLE pulls ADD COLUMN summary TEXT;
ALTER TABLE pulls ADD COLUMN review TEXT;
-- Its body's review record can count, as Quest's merge rules count one: its author is a user who can push here, since
-- anyone who can read the repository can open a PR and write its body. 0 for a draft.
ALTER TABLE pulls ADD COLUMN vouched INTEGER NOT NULL DEFAULT 0;
-- The quests its `## Follow-ups` section links in this repository, read at its head against its merge base, as
-- { items: [{ path, title, change, decisions }], error, mergeBase }; null for a draft or a body that links none.
ALTER TABLE pulls ADD COLUMN follow_ups TEXT;

-- A card someone skipped, which stays hidden across new heads until someone lifts the skip or the PR closes.
CREATE TABLE card_skips (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	skipped_by INTEGER REFERENCES people (github_id) ON DELETE SET NULL,
	skipped_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number)
);

-- The commit a tap on Merge pushed to a PR's branch to record its follow-ups' answers, on the head the card showed.
-- The review the card stood on, of `reviewed`, carries to this commit, so its card stands, its follow-ups answered,
-- until it is picked, even when the pick after the push failed. Kept until the PR closes.
CREATE TABLE card_answers (
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	card_head TEXT NOT NULL,
	-- The head the card's review record names: the card's head, or an earlier one whose diff it kept.
	reviewed TEXT NOT NULL,
	head TEXT NOT NULL,
	-- The quests the body's `## Follow-ups` linked that the tap answered, as a JSON array of paths; a link added since
	-- leaves the card at `head` unsettled.
	links TEXT NOT NULL,
	answered_by INTEGER REFERENCES people (github_id) ON DELETE SET NULL,
	answered_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number, head)
);
