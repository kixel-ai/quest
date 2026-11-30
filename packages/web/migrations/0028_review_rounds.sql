-- Each review of a PR by one reviewer, one row a round: today an online reviewer's submitted review, as a closed PR's
-- read found it. Local review rounds will share these tables, posted to the `posts` stream, so `origin` names the
-- stream whose rows they are: `forge` for a repository's GitHub reads. Both are views of the raw store.
CREATE TABLE review_rounds (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	-- Unique within the PR: `github:<review id>` for an online review.
	id TEXT NOT NULL,
	origin TEXT NOT NULL,
	-- Who reviewed: an online reviewer's GitHub login without `[bot]`, such as `coderabbitai`.
	reviewer TEXT NOT NULL,
	-- The seat, when known: an online review's are on its run, in `review_runs`.
	harness TEXT,
	model TEXT,
	effort TEXT,
	-- The commit it reviewed.
	head TEXT,
	-- Its place among this reviewer's rounds on the PR, from 1.
	round INTEGER NOT NULL,
	-- When it was submitted, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number, id)
);

-- Each finding a round raised, and how it settled: `fixed` when the PR changed in response, `refuted` when it was
-- settled without a change, and `uncertain` when the thread does not say.
CREATE TABLE review_findings (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	-- Unique within the PR: `github:<comment id>` for an online reviewer's thread.
	id TEXT NOT NULL,
	origin TEXT NOT NULL,
	-- The `review_rounds` row that raised it.
	round_id TEXT NOT NULL,
	path TEXT,
	start_line INTEGER,
	end_line INTEGER,
	-- Lowercase, as the reviewer named it, such as `major`; null when it names none.
	severity TEXT,
	title TEXT,
	outcome TEXT NOT NULL,
	-- The start of the reply that settled it, when one did.
	reason TEXT,
	PRIMARY KEY (repository_id, number, id)
);

-- Each run of an online reviewer that runs in the repository's Actions, with the seat and cost its log reports. The
-- PR is the one its run names; null when it names none. `cost` is in US dollars, null when the log reports none.
CREATE TABLE review_runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	number INTEGER,
	reviewer TEXT NOT NULL,
	harness TEXT,
	model TEXT,
	effort TEXT,
	input INTEGER,
	cache_read INTEGER,
	cache_write INTEGER,
	output INTEGER,
	cost REAL,
	-- When the attempt started, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, attempt)
);
CREATE INDEX review_runs_pull ON review_runs (repository_id, number);
