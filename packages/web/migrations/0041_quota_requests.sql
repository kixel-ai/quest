-- Quest's direct GitHub requests on a host, bucketed by the UTC hour they occurred.
CREATE TABLE github_request_counts (
	github_id INTEGER NOT NULL,
	host TEXT NOT NULL,
	hour INTEGER NOT NULL,
	requests INTEGER NOT NULL,
	partial INTEGER NOT NULL,
	PRIMARY KEY (github_id, host, hour)
);
