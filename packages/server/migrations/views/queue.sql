CREATE OR REPLACE VIEW ui_queue_backlog AS
SELECT repository_id, repository, base, at, entries, length(entries) AS depth,
	arrayCount(e -> isNull(e.testing_since), entries) AS queued, depth - queued AS testing,
	dateDiff('millisecond', arrayReduce('minOrNull', arrayMap(e -> if(isNull(e.testing_since), e.enqueued_at, NULL), entries)), now64(3)) AS oldest_wait_ms,
	dateDiff('millisecond', arrayReduce('minOrNull', entries.testing_since), now64(3)) AS longest_build_ms
FROM queue_snapshots FINAL
WHERE at >= now64(3) - INTERVAL 7 DAY
	AND repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
COMMENT 'Live queues of unarchived repositories including empty polls, expiring after one week without a refresh';

CREATE OR REPLACE VIEW ui_queue AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names
SELECT days, toDate(at) AS day, id AS repository_id, repository, base, state, reason,
	count() AS events, sum(duration_ms) AS duration_sum, count(duration_ms) AS durations
FROM (
	SELECT q.id AS id,
		multiIf(q.id = 0, q.posted, mapContains(names, q.id), names[q.id], concat(q.posted, ' (id ', toString(q.id), ')'))
			AS repository,
		q.base AS base, q.state AS state, q.reason AS reason, q.at AS at, q.duration_ms AS duration_ms
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
			repository AS posted, base, state, reason, at, duration_ms
		FROM queue_events FINAL
	) AS q
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, id, repository, base, state, reason
COMMENT 'Dashboard: queue transitions per window, day, repository, base, state, and drop reason';

-- Look back before filtering to the reporting window: a candidate can enter a state before the window opens.
CREATE OR REPLACE VIEW ui_queue_timings AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names,
observed AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
		repository AS posted, base, number, candidate, at, state, duration_ms, ingested_at
	FROM queue_events FINAL
), transitions AS (
	SELECT id, posted, base, at, state, duration_ms,
		lagInFrame(state) OVER (PARTITION BY id, if(id = 0, posted, ''), base, number, candidate ORDER BY at, ingested_at) AS previous
	FROM observed
), measured AS (
	SELECT id, multiIf(id = 0, posted, mapContains(names, id), names[id], concat(posted, ' (id ', toString(id), ')')) AS repository,
		base, at, state,
		if(previous = 'queued' AND state IN ('testing', 'dropped'), duration_ms, NULL) AS wait_ms,
		if(previous = 'testing' AND state IN ('landed', 'dropped'), duration_ms, NULL) AS build_ms
	FROM transitions
)
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, toDate(hour) AS day,
	id AS repository_id, repository, base, countIf(state = 'landed') AS landed, countIf(state = 'dropped') AS dropped,
	avgOrNull(wait_ms) AS mean_wait_ms, quantileExactInclusiveOrNull(0.5)(wait_ms) AS p50_wait_ms,
	quantileExactInclusiveOrNull(0.95)(wait_ms) AS p95_wait_ms, maxOrNull(wait_ms) AS max_wait_ms,
	avgOrNull(build_ms) AS mean_build_ms, quantileExactInclusiveOrNull(0.5)(build_ms) AS p50_build_ms,
	quantileExactInclusiveOrNull(0.95)(build_ms) AS p95_build_ms, maxOrNull(build_ms) AS max_build_ms
FROM measured ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, id, repository, base
COMMENT 'Queue outcomes and durations by previous state, hourly or daily over 30 days';
