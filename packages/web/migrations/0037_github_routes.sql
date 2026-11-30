-- What the Worker's REST requests asked of GitHub, by the caller that made them and the route they took: `github_spend`
-- says who spent a window's limit, and this says on what, so a read that a 304 answers for free can be told from one
-- that cost a request. A route is GitHub's path template with the method and the query's parameter names, as `route`
-- in src/spend.ts writes it.
CREATE TABLE github_routes (
	installation_id INTEGER NOT NULL,
	-- `x-ratelimit-reset`, epoch seconds: the window, as in `github_spend`.
	reset INTEGER NOT NULL,
	caller TEXT NOT NULL,
	route TEXT NOT NULL,
	-- Requests that cost a unit of the limit, which sum to `github_spend`'s for the same caller and window.
	requests INTEGER NOT NULL,
	-- Responses that cost nothing: a 304, or a refusal for the limit.
	free INTEGER NOT NULL,
	PRIMARY KEY (installation_id, reset, caller, route)
);
