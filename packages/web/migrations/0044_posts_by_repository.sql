-- Both tables advance with the indexed/posts cursor. session_owners serves readers at a different cursor.
CREATE TABLE posts_by_repository (
	repository_id INTEGER NOT NULL,
	key TEXT NOT NULL,
	size INTEGER NOT NULL,
	PRIMARY KEY (repository_id, key)
) WITHOUT ROWID;

-- Every repository a post or seed ever placed each session in, so a later post moving it reaches each one that may
-- still hold it, whichever moves a repository refused.
CREATE TABLE posts_index_holders (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	PRIMARY KEY (harness, session, repository_id)
) WITHOUT ROWID;
