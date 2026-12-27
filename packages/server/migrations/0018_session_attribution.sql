-- The default reads a row from a sender without the field as having spent its whole time on the branch it named, in its
-- base repository.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reached_branches Array(Tuple(name String, first DateTime64(3, 'UTC'),
	last DateTime64(3, 'UTC'), head_repository LowCardinality(String), pull Nullable(UInt32)))
	DEFAULT if(isNull(branch), [], [(assumeNotNull(branch), start, end, repository, NULL)])
	COMMENT 'Each branch it reached: when it first and last saw it, the repository its checkout pushed to, and the PR it recorded taking on it.';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS role_explicit Bool DEFAULT true
	COMMENT 'Whether `role` was set for it, by a review or `quest records route --role`, rather than guessed by its host.';

CREATE TABLE IF NOT EXISTS session_attribution (
	harness LowCardinality(String),
	session String,
	pulls Array(UInt32) COMMENT 'The PRs its branches or lineage resolve to, for a session sent without any.',
	role LowCardinality(String) COMMENT 'The role those PRs imply, for a session whose own was guessed.',
	refreshed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree ORDER BY (harness, session)
COMMENT 'Each session''s PRs and role as v_session_attribution last resolved them; read v_sessions';

-- A placeholder, so the refresh below can name the view that views/sessions.sql defines on every start.
CREATE VIEW IF NOT EXISTS v_session_attribution AS
SELECT harness, session, pulls, role FROM session_attribution WHERE false;

CREATE MATERIALIZED VIEW IF NOT EXISTS session_attribution_refresh REFRESH EVERY 1 MINUTE TO session_attribution AS
SELECT harness, session, pulls, role FROM v_session_attribution;
