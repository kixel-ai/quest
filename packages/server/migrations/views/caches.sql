CREATE OR REPLACE VIEW ui_host_cache_counts AS
SELECT days, host, cache, detail, counter,
	sumOrNull(counter_value) AS count, sumOrNullIf(bytes, cache = 'nix-substitute') AS downloaded_bytes
FROM cache_savings FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE counter != '' AND hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, cache, detail, counter;

CREATE OR REPLACE VIEW ui_task_cache AS
SELECT days, toDate(hour, 'UTC') AS day, repository, task, authenticated,
	sum(requests) AS requests, sum(lookups) AS lookups, sum(hits) AS hits, sum(saved_seconds) AS saved_seconds
FROM task_cache_events ARRAY JOIN [1, 7, 30] AS days
WHERE hour BETWEEN toStartOfHour(now('UTC') - toIntervalDay(days)) AND now('UTC')
GROUP BY days, day, repository, task, authenticated
COMMENT 'Remote task cache lookup units, hits, and producer wall seconds per window, UTC day, repository, task, and authentication flag';

-- A pass is available from its finish for a passing run and from its lookup for a hit, which holds the pass it read.
-- The digest is compared only within one repository, so a row with no repository matches nothing.
CREATE OR REPLACE VIEW v_cache_repeats AS
WITH passes AS (
	SELECT host, repository, task, crate, digest, if(outcome = 'ran', finished_at, looked_up_at) AS available_at
	FROM cache_savings FINAL
	WHERE cache = 'tasks' AND repository IS NOT NULL AND digest IS NOT NULL
		AND ((outcome = 'ran' AND passed) OR outcome IN ('hit-local', 'hit-remote'))
		AND available_at IS NOT NULL
)
SELECT r.host AS host, r.person AS person, r.at AS at, r.repository AS repository, r.os AS os, r.arch AS arch,
	r.task AS task, r.crate AS crate, r.tier AS tier, r.digest AS digest, r.passed AS passed,
	r.elapsed_seconds AS elapsed_seconds, r.cpu_ms AS cpu_ms,
	tupleElement(min((p.available_at, p.host)), 2) AS first_host,
	tupleElement(min((p.available_at, p.host)), 1) AS first_available_at
FROM cache_savings AS r FINAL
INNER JOIN passes AS p ON r.repository = p.repository AND r.task = p.task
	AND ifNull(r.crate, '') = ifNull(p.crate, '') AND r.digest = p.digest
WHERE r.cache = 'tasks' AND r.outcome = 'ran' AND r.looked_up_at IS NOT NULL
	AND p.host != r.host AND p.available_at <= r.looked_up_at
GROUP BY r.host, r.hour, r.cache, r.person, r.event_id, r.at, r.repository, r.os, r.arch, r.task, r.crate, r.tier,
	r.digest, r.passed, r.elapsed_seconds, r.cpu_ms
COMMENT 'Task units that ran on a digest another host had already passed in the same repository, task, and crate, one row per repeat, with the earliest such pass (first_host, first_available_at); passed false is a failed or cancelled run of inputs that passed elsewhere. A pass counts from its finished_at, or a hit from its looked_up_at, no later than the repeat''s looked_up_at. Rows with a null repository or digest match nothing.';

-- Scope a diff estimate to the matching repository, platform and unit. Use the previous 30 UTC days so a skipped
-- task cannot borrow a later run as its baseline. A whole Cargo task uses the sum of its measured crate work.
CREATE OR REPLACE VIEW v_host_cache_estimates AS
WITH
	skip_keys AS (
		SELECT DISTINCT repository, os, arch, task, crate, tier, toDate(hour) AS day
		FROM cache_savings FINAL
		WHERE outcome = 'skipped-diff' AND repository IS NOT NULL
			AND hour + INTERVAL 1 HOUR > now64(3) - INTERVAL 30 DAY AND hour <= now64(3)
	),
	baseline AS (
		SELECT k.repository AS repository, k.os AS os, k.arch AS arch, k.task AS task, k.crate AS crate,
			k.tier AS tier, k.day AS day, quantileExactInclusiveOrNull(0.5)(r.cpu_ms) AS cpu_ms,
			quantileExactInclusiveOrNull(0.5)(r.elapsed_seconds) AS wall_seconds
		FROM skip_keys AS k
		INNER JOIN (
			SELECT * FROM cache_savings FINAL WHERE outcome = 'ran' AND hour >= now64(3) - INTERVAL 61 DAY
		) AS r ON k.repository = r.repository AND k.os = r.os AND k.arch = r.arch AND k.task = r.task
			AND ifNull(k.crate, '') = ifNull(r.crate, '') AND k.tier = r.tier
			AND toDate(r.hour) < k.day AND toDate(r.hour) >= k.day - 30
		GROUP BY k.repository, k.os, k.arch, k.task, k.crate, k.tier, k.day
	)
SELECT c.host AS host, c.hour AS hour, c.repository AS repository, c.os AS os, c.arch AS arch, c.task AS task,
	c.crate AS crate, c.tier AS tier, c.outcome AS outcome,
	if(c.outcome = 'skipped-diff', if(b.cpu_ms IS NULL AND b.wall_seconds IS NULL, NULL, 'historical median'), c.provenance) AS provenance,
	if(c.outcome = 'skipped-diff', b.cpu_ms, c.estimated_cpu_ms) AS estimated_cpu_ms,
	if(c.outcome = 'skipped-diff', b.wall_seconds, c.estimated_wall_seconds) AS estimated_wall_seconds
FROM cache_savings AS c FINAL
LEFT JOIN baseline AS b ON c.repository = b.repository AND c.os = b.os AND c.arch = b.arch AND c.task = b.task
	AND ifNull(c.crate, '') = ifNull(b.crate, '') AND c.tier = b.tier AND toDate(c.hour) = b.day
WHERE c.outcome IN ('hit-local', 'hit-remote', 'skipped-diff')
	AND c.hour + INTERVAL 1 HOUR > now64(3) - INTERVAL 30 DAY AND c.hour <= now64(3);

CREATE OR REPLACE VIEW ui_host_cache_estimates AS
SELECT days, host, repository, os, arch, task, crate, tier, outcome, provenance,
	count() AS hits_or_skips, count(e.estimated_cpu_ms) AS cpu_estimates, count(e.estimated_wall_seconds) AS wall_estimates,
	sumOrNull(e.estimated_cpu_ms) / 3600000 AS estimated_cpu_hours, sumOrNull(e.estimated_wall_seconds) AS estimated_wall_seconds
FROM v_host_cache_estimates AS e ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, repository, os, arch, task, crate, tier, outcome, provenance;
