-- How far each repository's object last derived the posts log: the derivation it rebuilt its views under, and how many
-- review runs those views still hold in part, which the deploy's check requires be none.
CREATE TABLE posts_derived (
	repository_id INTEGER PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
	derivation TEXT NOT NULL,
	unkept INTEGER NOT NULL,
	-- When it finished, epoch ms.
	at INTEGER NOT NULL
);
