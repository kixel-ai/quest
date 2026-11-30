-- The first entry of the posts log naming each repository, which a repository's object rebuilding its views of the log
-- reads from rather than reading every post ever sent. Its own views of the posts log, with their own cursor
-- (`named/posts`), which the sweep replays; until it first does, nothing reads from it.
CREATE TABLE posts_named (
	repository_id INTEGER PRIMARY KEY,
	key TEXT NOT NULL
);
