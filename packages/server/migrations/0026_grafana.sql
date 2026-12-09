-- The read-only user Grafana's ClickHouse data source connects as, beside `quest_ro`, which `quest query` keeps.
-- `readonly = 2` lets the data source send its own settings, such as its 10 s query timeout, within these bounds: each
-- bound has a floor too, since 0 lifts it. `final` and `join_algorithm` match what the `ui_*` views were written for.
-- ClickHouse's query cache serves a repeated panel query for a minute, so a burst of page loads reads each view once;
-- the views call now64(), which the cache would otherwise refuse, and Grafana's editor reads the system tables, which
-- it would otherwise refuse to cache. The server sets the user's password after migrating; until then the hash matches
-- no password. Each is replaced whole, so a rerun leaves exactly this.
CREATE SETTINGS PROFILE OR REPLACE quest_grafana SETTINGS
	readonly = 2 CONST,
	max_execution_time = 10 MIN 1 MAX 10,
	max_memory_usage = 1000000000 MIN 1 MAX 1000000000,
	join_algorithm = 'hash' CONST,
	max_result_rows = 100000 MIN 1 MAX 100000,
	max_result_bytes = 67108864 MIN 1 MAX 67108864,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST,
	use_query_cache = 1,
	query_cache_ttl = 60,
	query_cache_nondeterministic_function_handling = 'save',
	query_cache_system_table_handling = 'ignore';
CREATE USER OR REPLACE quest_grafana
	IDENTIFIED WITH sha256_hash BY '0000000000000000000000000000000000000000000000000000000000000000'
	DEFAULT DATABASE quest
	SETTINGS PROFILE quest_grafana;
GRANT quest_reader TO quest_grafana;
ALTER USER quest_grafana DEFAULT ROLE quest_reader;

-- Each review run's disputes under its repository's current name, resolved by ID as v_pr_review_rounds resolves rounds,
-- so PR Detail finds a renamed repository's runs.
CREATE OR REPLACE VIEW ui_pr_disputes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT multiIf(r.id = 0, r.repository, mapContains(names, r.id), names[r.id],
		holders[r.repository] IN (0, r.id), r.repository, concat(r.repository, ' (id ', toString(r.id), ')')) AS repository,
	r.number AS number, toString(r.head) AS head, r.run AS run, r.tier AS tier, r.outcome AS outcome,
	r.disputes AS disputes, r.ingested_at AS ingested_at
FROM (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_runs FINAL
	-- A run reposted under a renamed repository's new name resolves to the same ID; keep its latest post, then drop it
	-- if that post has no disputes, so an older post's disputes never outlive it.
	ORDER BY ingested_at DESC LIMIT 1 BY id, if(id = 0, repository, ''), number, head, run
) AS r
WHERE r.disputes != '[]'
COMMENT 'Dashboard: each review run''s disputes, under its repository''s current name';
