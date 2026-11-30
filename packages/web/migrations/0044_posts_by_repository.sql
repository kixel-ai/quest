-- Both tables advance with the indexed/posts cursor. session_owners serves readers at a different cursor.
CREATE TABLE posts_by_repository (
	repository_id INTEGER NOT NULL,
	key TEXT NOT NULL,
	size INTEGER NOT NULL,
	PRIMARY KEY (repository_id, key)
) WITHOUT ROWID;

CREATE TABLE posts_index_owners (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	sender INTEGER NOT NULL,
	repository_id INTEGER NOT NULL,
	PRIMARY KEY (harness, session)
) WITHOUT ROWID;
