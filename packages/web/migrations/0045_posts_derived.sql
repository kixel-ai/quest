-- How each repository's object last derived the posts log: the derivation it rebuilt its views under, how many review
-- runs those views still hold in part, and why the rebuild failed, if it did, which the deploy's check requires be none.
CREATE TABLE posts_derived (
	repository_id INTEGER PRIMARY KEY REFERENCES repositories (id) ON DELETE CASCADE,
	derivation TEXT NOT NULL,
	unkept INTEGER NOT NULL,
	error TEXT,
	-- When it finished, epoch ms.
	at INTEGER NOT NULL
);
