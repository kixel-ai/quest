-- A decision waiting on a person, as the inbox shows it: a message, the options with the recommendation marked, and
-- a box for an answer of their own. Today each comes from a repository's index, written by its Durable Object: a
-- quest's own `Maintainer:` item, or a `## Waiting` item of a draft handed back. Until teammates settle who gets
-- which, they belong to the deployment's admins.
CREATE TABLE prompts (
	-- Never reused, so a page left open cannot answer a later prompt that took a deleted one's id.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	-- The quest whose item it is, or the draft whose item it is; exactly one.
	quest TEXT,
	pull INTEGER,
	-- The item as written, which is also its identity: a reworded item is a new prompt.
	message TEXT NOT NULL,
	-- The choices offered, as [{ label, recommended }].
	options TEXT NOT NULL,
	-- Its place in `quest waiting`'s order: the milestone (null after every milestone), downstream dependents, whether
	-- clearing it lets the work start, then its place in the repository's own list.
	priority INTEGER,
	dependents INTEGER NOT NULL,
	ready INTEGER NOT NULL,
	position INTEGER NOT NULL,
	-- The quest or draft still holds the item. One that no longer does is deleted unless it is a quest's answered item,
	-- so a stored answer outlives the edit that removed its item for the decisions log. An item that comes back is
	-- deleted and asked anew.
	present INTEGER NOT NULL,
	-- The answer, as { choice, text }: the option taken, the person's own words, or both.
	answer TEXT,
	answered_by INTEGER REFERENCES people (github_id) ON DELETE SET NULL,
	answered_at INTEGER,
	-- A draft's answer whose comment was sent but not yet recorded, as { answer, person, send }: the comment carries a
	-- hidden marker naming `send`, and a retry first looks on the draft for it, so an answer GitHub took is recorded
	-- rather than posted twice.
	sending TEXT,
	CHECK ((quest IS NULL) <> (pull IS NULL))
);
CREATE UNIQUE INDEX prompts_item ON prompts (repository_id, ifnull(quest, ''), ifnull(pull, 0), message);

-- What `quest check` finds wrong with the indexed tree, such as a link to a quest another PR just finished; null when
-- it passes. Quest ranks only a tree its check accepts, so until then the repository's prompts are out of order.
ALTER TABLE repositories ADD COLUMN findings TEXT;

-- The pull request's head branch is in another repository, as a fork's is, so its author may lack write access here
-- and its `## Waiting` items are anyone's words. A row read before this migration counts as a fork until its
-- repository's object re-reads every PR, which it does once after this migration.
ALTER TABLE pulls ADD COLUMN fork INTEGER NOT NULL DEFAULT 1;
