-- Break the existing webhook totals down by repository and by the events behind an index pass.
CREATE TABLE github_webhook_routes (
	installation_id INTEGER NOT NULL,
	reset INTEGER NOT NULL,
	repository_id INTEGER NOT NULL,
	trigger TEXT NOT NULL,
	route TEXT NOT NULL,
	requests INTEGER NOT NULL,
	free INTEGER NOT NULL,
	PRIMARY KEY (reset, installation_id, repository_id, trigger, route)
);
