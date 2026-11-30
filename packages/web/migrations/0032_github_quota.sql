-- GitHub's GraphQL limit beside REST's, which `github_windows` keeps: each installation's windows of it, named by their own
-- `x-ratelimit-reset`, as the Worker's responses reported them. Beside rather than in it, so the previous Worker still
-- writes `github_windows` while this deploys, and a rollback loses nothing.
CREATE TABLE github_graphql_windows (
	installation_id INTEGER NOT NULL,
	reset INTEGER NOT NULL,
	quota INTEGER NOT NULL,
	used INTEGER NOT NULL,
	PRIMARY KEY (installation_id, reset)
);

-- What each person's own GitHub token reported of a limit, as `quest` on a host sampled it from `GET /rate_limit`, which
-- costs no quota: one row a person, host, resource, and clock hour, so a host's rows grow with time and never with what
-- it sends. `reset` is the latest window it saw; `used` and `quota` are those of the sample that came nearest its limit that hour.
CREATE TABLE github_samples (
	github_id INTEGER NOT NULL,
	host TEXT NOT NULL,
	resource TEXT NOT NULL,
	-- Epoch hours of the sample's own time, not of its arrival, so a sender that queued it still files it right.
	hour INTEGER NOT NULL,
	reset INTEGER NOT NULL,
	quota INTEGER NOT NULL,
	used INTEGER NOT NULL,
	PRIMARY KEY (github_id, host, resource, hour)
);

-- When the Worker last took each host of a person's samples, epoch ms: a person's hosts taken in the last day are capped,
-- counted by the Worker's clock, since a sample's own time is the sender's to choose.
CREATE TABLE github_hosts (
	github_id INTEGER NOT NULL,
	host TEXT NOT NULL,
	seen INTEGER NOT NULL,
	PRIMARY KEY (github_id, host)
);
