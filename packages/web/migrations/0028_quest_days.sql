-- Each repository's open quests as each UTC day began, counted by milestone, state, and size: a view of the `quests`
-- entries its log holds, one a day, which the factory page charts. Derived from the log alone, so a rebuild gives it.
CREATE TABLE quest_days (
	repository_id INTEGER NOT NULL,
	-- The UTC day, as `2030-03-04`.
	day TEXT NOT NULL,
	-- The directory under `quest/`, such as `m0`; empty for a quest directly in `quest/`.
	milestone TEXT NOT NULL,
	-- As the home page counts quests: claimed, waiting, ready, or blocked. Empty, with an empty size and no quests, on
	-- the row each milestone the tree held that day has, so one with nothing open counts zero rather than nothing.
	state TEXT NOT NULL,
	-- Its title's size; empty for none.
	size TEXT NOT NULL,
	quests INTEGER NOT NULL,
	UNIQUE (repository_id, day, milestone, state, size)
);
