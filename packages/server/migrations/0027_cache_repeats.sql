-- A task unit's input digest, whether it passed, and when it was looked up and finished, so cross-host repeats of a
-- passed digest can be counted. Additive: a server without them keeps inserting, and older rows read NULL.
ALTER TABLE cache_savings
	ADD COLUMN IF NOT EXISTS digest Nullable(String) COMMENT 'The task cache key a hit was read by or a run''s pass is or would be cached under; null for none.',
	ADD COLUMN IF NOT EXISTS passed Nullable(Bool) COMMENT 'Whether a unit that ran passed; null for a hit, a skip, or a row from before senders posted it.',
	ADD COLUMN IF NOT EXISTS looked_up_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When quest test looked the unit''s digest up, hit or miss; null when it looked nothing up.',
	ADD COLUMN IF NOT EXISTS finished_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When the batch of a unit that ran ended, the earliest its pass could serve another host.';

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
