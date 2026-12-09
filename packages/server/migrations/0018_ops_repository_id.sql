-- The /ops session rollups key repositories by ID, as ui_queue does, so the panels group and filter by it and show the
-- name only as text. A session without an ID resolves its name as of `named_at`; one that stays unresolved keys by ID 0
-- and its name. An ID's label is its shown name, else the latest name its sessions gave, marked with its ID.
DROP VIEW IF EXISTS ui_shell_exits;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_shell_exits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names
SELECT 0::Int64 AS observed_ms, days, host, id AS repository_id,
	multiIf(id = 0, unresolved, mapContains(names, id), names[id], concat(argMax(posted, call.start), ' (id ', toString(id), ')'))
		AS repository,
	call.command AS command, count() AS calls, count(call.exit) AS measured_exits, countIf(call.exit != 0) AS nonzero_exits
FROM (
	SELECT s.host AS host, s.repository AS posted,
		if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS id,
		if(id = 0, posted, '') AS unresolved, g.calls AS group_calls
	FROM sessions AS s FINAL ARRAY JOIN shell_groups AS g
)
ARRAY JOIN group_calls AS call
ARRAY JOIN [1, 7, 30] AS days
WHERE call.start >= now64(3) - toIntervalDay(days) AND call.start <= now64(3)
GROUP BY days, host, id, unresolved, command
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: shell calls and exits per window, host, repository ID and command';

-- Standard API list-price deltas as 0015's ui_prompt_cache.
DROP VIEW IF EXISTS ui_prompt_cache;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_prompt_cache
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
		'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5, 'claude-opus-4-6', 4.5,
		'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9) AS claude
SELECT 0::Int64 AS observed_ms, days, host, id AS repository_id,
	multiIf(id = 0, unresolved, mapContains(names, id), names[id], concat(argMax(posted, end), ' (id ', toString(id), ')'))
		AS repository,
	harness, model, sum(read_tokens) AS cache_read_tokens,
	sumIf(read_tokens, rate = 0) AS unpriced_cache_read_tokens,
	sumOrNullIf(read_tokens * rate / 1000000, rate > 0) AS estimated_savings_usd,
	sumIf(read_tokens, rate = 0) = 0 AS estimated_savings_usd_complete
FROM (
	SELECT end, host, repository AS posted,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, posted, '') AS unresolved, harness, m.model AS model, m.cache_read AS read_tokens,
		multiIf(harness = 'codex', codex[ifNull(m.model, '')], harness = 'claude', claude[ifNull(m.model, '')], 0) AS rate
	FROM sessions FINAL ARRAY JOIN models AS m WHERE m.cache_read > 0 AND end >= now64(3) - INTERVAL 30 DAY AND end <= now64(3)
) ARRAY JOIN [1, 7, 30] AS days
WHERE end >= now64(3) - toIntervalDay(days)
GROUP BY days, host, id, unresolved, harness, model
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: cached input tokens and estimated savings per window, host, repository ID, harness and model';
