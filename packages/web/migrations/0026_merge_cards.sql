-- Merge cards for every reviewed, green pull request, whatever queue its base has, and their landing where no queue
-- enforces the head a tap names. Each repository's object reads everything again once after this migration, so no
-- open row keeps these defaults past its first read.

-- The size its body's `## Models` section records, as `Size: M`; null when it records none.
ALTER TABLE pulls ADD COLUMN size TEXT;
-- Each local reviewer its `## Review` record names, with what its rounds found, as
-- [{ seat, shadow, rounds?, findings, fixed, refuted }].
ALTER TABLE pulls ADD COLUMN local_reviews TEXT NOT NULL DEFAULT '[]';

-- A quest document's `## Goal` and `## Plan` sections, each cut short, for a card's context; null where it has none.
ALTER TABLE quests ADD COLUMN goal TEXT;
ALTER TABLE quests ADD COLUMN plan TEXT;

-- Whether a base uses GitHub's own merge queue, which lands its pull requests without a tap, so none gets a card; null
-- until a queue pass that knows to look reads it, as for a row written before, or by a Worker from before, this column.
ALTER TABLE queues ADD COLUMN native INTEGER;

-- Each Merge tap on a base no `quest land` gate holds, which lands only the head and base tapped, as the person who
-- tapped: `merged` at once or once GitHub allowed, `waiting` until it does, or `gone` when the head or base moved, the
-- pull request closed, the base came to require the gate, GitHub refused it for good, or someone cancelled it. A pull
-- request has at most one waiting; the rest stay as the record of who merged it and how long it waited.
CREATE TABLE merge_intents (
	-- Never reused, so a Cancel a page kept open names no later intent.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL REFERENCES repositories (id) ON DELETE CASCADE,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	base TEXT NOT NULL,
	-- What its tap consented to, as `cards.consent` writes it, so a change since stops it rather than merging past it.
	consent TEXT NOT NULL,
	github_id INTEGER NOT NULL REFERENCES people (github_id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('waiting', 'merged', 'gone')),
	-- Why it waits, or why it went.
	reason TEXT,
	-- When it last asked GitHub, so a waiting one asks again only once the index read the pull request since, or once due.
	tried_at INTEGER NOT NULL,
	-- When to ask again although nothing was read since, as while GitHub works out whether it can merge.
	due_at INTEGER,
	-- When it left waiting; null while it waits.
	ended_at INTEGER
);
CREATE INDEX merge_intents_pull ON merge_intents (repository_id, number);
-- The inbox's Merging list: those waiting, and those that stopped lately.
CREATE INDEX merge_intents_state ON merge_intents (state, ended_at);
CREATE UNIQUE INDEX merge_intents_waiting ON merge_intents (repository_id, number) WHERE state = 'waiting';
