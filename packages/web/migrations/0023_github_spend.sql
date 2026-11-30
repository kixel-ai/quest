-- What spends each installation's hourly GitHub REST limit. GitHub's window starts with the first request after the
-- last one reset and is named by its `x-ratelimit-reset`, so spend is kept by that window, not by clock hour.

-- The most of a window's limit any of the Worker's own responses reported used. Tokens minted for `quest` spend the
-- same limit without passing through the Worker, so this less the Worker's counted requests is spend outside it.
CREATE TABLE github_windows (
	installation_id INTEGER NOT NULL,
	-- `x-ratelimit-reset`, epoch seconds.
	reset INTEGER NOT NULL,
	quota INTEGER NOT NULL,
	used INTEGER NOT NULL,
	PRIMARY KEY (installation_id, reset)
);

-- The requests the Worker made in a window that cost a unit of its limit, by the caller that made them.
CREATE TABLE github_spend (
	installation_id INTEGER NOT NULL,
	reset INTEGER NOT NULL,
	caller TEXT NOT NULL,
	requests INTEGER NOT NULL,
	PRIMARY KEY (installation_id, reset, caller)
);
