-- The dashboard's aggregates. Each is a refreshable materialized view that recomputes from the curated views every
-- minute and swaps its table whole, so a dashboard read only filters small prepared rows, and its observation time is
-- system.view_refreshes' last_success_time (a failed refresh keeps the previous rows and time). Windowed aggregates
-- hold one copy per reporting window (`days` 1, 7, or 30), each ending at the refresh. Raw tables are read with FINAL,
-- since the refresh runs as the migrating user, not the read-only one whose profile applies it.

-- PRs that landed: merged on GitHub, or closed by the merge queue after it pushed the tested commit to the base itself
-- (as for a fork branch it cannot push), which GitHub reports as closed rather than merged.
CREATE OR REPLACE VIEW v_landed AS
SELECT repository, number, title, quest, head_sha, body,
	assumeNotNull(if(state = 'merged', merged_at, closed_at)) AS landed_at
FROM pulls FINAL
WHERE (state = 'merged' AND merged_at IS NOT NULL)
	OR (state = 'closed' AND closed_at IS NOT NULL
		AND (repository, base, number, head_sha) IN (SELECT repository, base, number, candidate FROM queue_landings FINAL))
COMMENT 'Landed PRs, merged or closed by the merge queue after landing, with when they landed';

-- Session spend per window, day, and every spend dimension. A session's model and effort spend come from its recorded
-- per-model costs, and any cost they leave unexplained counts under an unknown model. Each part keeps whether its cost
-- is a lower bound. The unknown part carries any incompleteness that no recorded model explains. Scale costs that
-- exceed the session total proportionally, as in the spend trends.
-- Sessions are counted as states, so a dimension's bucket counts each session in it once.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_spend
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, day)
AS SELECT days, toDate(start) AS day, repository, role, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count, countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start, repository, role, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		complete AND priced_models AS exact,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM v_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, harness, model, effort, host
COMMENT 'Dashboard: session spend per window, day, repository, role, harness, model, effort, and host';

-- Landed PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_merges
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, day)
AS SELECT days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository, number) IN (SELECT fix_repository, fix FROM breakages FINAL WHERE fix != 0) AS fixes,
		match(body, '(?m)^Reverts [^[:space:]]+#[0-9]+[[:blank:]]*$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at >= now64(3) - toIntervalDay(days)
GROUP BY days, day, repository
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';

-- Escaped bugs found in each window, by culprit repository, with their culprit and fix links. A bug found before its
-- culprit merged did not escape, as in v_model_cells; one whose culprit's merge time is unknown still counts.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_bugs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, found_at)
AS SELECT days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)) AS culprit_url,
	concat('https://github.com/', fix_repository, '/pull/', toString(fix)) AS fix_url
FROM v_escaped_bugs ARRAY JOIN [1, 7, 30] AS days
WHERE found_at >= now64(3) - toIntervalDay(days) AND (culprit_merged IS NULL OR found_at >= culprit_merged)
COMMENT 'Dashboard: escaped bugs per window and culprit repository';

-- PRs landed in each window by writer model and review tier, and how many a breakage names as its culprit. Writers are
-- the implementing and iterating sessions. Only a review naming the landed head can establish its tier.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_culprits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository)
AS WITH writers AS (
	SELECT DISTINCT repository, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
), heads AS (
	SELECT repository, number, head, argMax(tier, ingested_at) AS tier FROM review_runs FINAL GROUP BY repository, number, head
)
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT l.repository AS repository, l.landed_at AS at, nullIf(w.model, '') AS model,
		nullIf(h.tier, '') AS risk_tier,
		(l.repository, l.number) IN (SELECT repository, culprit FROM breakages FINAL) AS culprit
	FROM v_landed AS l
	LEFT JOIN writers AS w ON w.repository = l.repository AND w.number = l.number
	LEFT JOIN heads AS h ON h.repository = l.repository AND h.number = l.number AND h.head = l.head_sha
) ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now64(3) - toIntervalDay(days)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and risk tier';

-- Merge queue transitions per window and day, with the recorded durations' sum and count.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_queue
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, day)
AS SELECT days, toDate(at) AS day, repository, base, state, reason, count() AS events,
	sum(duration_ms) AS duration_sum, count(duration_ms) AS durations
FROM queue_events FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now64(3) - toIntervalDay(days)
GROUP BY days, day, repository, base, state, reason
COMMENT 'Dashboard: queue transitions per window, day, repository, base, state, and drop reason';

-- Benchmark samples in each window, with their change from the series' previous sample, which may precede it.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_benchmarks
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, at)
AS SELECT days, repository, branch, benchmark, measure, unit, at, run_id, attempt, value,
	100 * (value - previous) / nullIf(abs(previous), 0) AS change_pct
FROM (
	SELECT *, lagInFrame(toNullable(value)) OVER (PARTITION BY repository, branch, benchmark, measure, unit
		ORDER BY at, run_id, attempt ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous
	FROM benchmarks FINAL
) ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now64(3) - toIntervalDay(days)
COMMENT 'Dashboard: benchmark samples per window with their change from the previous sample';

-- JUnit executions and flakes per window and test.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_flakes
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository)
AS SELECT days, repository, task, crate, suite, test, countIf(status != 'skipped') AS executions,
	countIf(status = 'flaky') AS flaky
FROM junit_results FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE started_at >= now64(3) - toIntervalDay(days)
GROUP BY days, repository, task, crate, suite, test
COMMENT 'Dashboard: non-skipped and flaky executions per window and test';

-- Operations panels keep hourly buckets for short windows and daily buckets for the 30-day window.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_hosts
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, if(days = 30, toStartOfDay(h.hour), h.hour) AS hour, host,
	100 * sum(cpu_ms) / nullIf(sum(cores) * 3600000, 0) AS cpu_pct,
	100 * sum(memory_avg_bytes) / nullIf(sum(memory_bytes), 0) AS memory_pct,
	sum(gate_queue_ms) / nullIf(sum(gate_runs), 0) AS gate_queue_ms_per_run,
	sum(admit_wait_ms) / nullIf(sum(admit_waits), 0) AS admit_ms_per_wait
FROM host_metrics AS h FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE h.hour >= now() - toIntervalDay(days)
GROUP BY days, if(days = 30, toStartOfDay(h.hour), h.hour), host
COMMENT 'Dashboard: host utilization and waits per window and time bucket';

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_caches
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, if(days = 30, toStartOfDay(c.hour), c.hour) AS hour, host, cache,
	toFloat64(sum(c.hits)) AS hits, toFloat64(sum(c.misses)) AS misses, sum(saved_ms) / 1000 AS saved_seconds
FROM cache_savings AS c FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE c.hour >= now() - toIntervalDay(days)
GROUP BY days, if(days = 30, toStartOfDay(c.hour), c.hour), host, cache
COMMENT 'Dashboard: cache savings per window and time bucket';

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quota
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, host, person, resource,
	min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now() - toIntervalDay(days)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, time bucket, host, person, and resource';

-- Each milestone's open quests per day in each window.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_burndown
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, milestone, day)
AS SELECT days, day, repository, milestone, quests AS open_quests
FROM v_burndown ARRAY JOIN [1, 7, 30] AS days
WHERE day >= toDate(now() - toIntervalDay(days))
COMMENT 'Dashboard: open quests per window, milestone, and day';

-- Current milestone progress.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_milestones
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (repository, milestone)
AS SELECT repository, milestone, quests AS open_quests, ready, claimed, blocked, waiting, quests_7d_ago, burned_7d,
	100 * burned_7d / nullIf(quests_7d_ago, 0) AS progress_pct
FROM v_milestones
COMMENT 'Dashboard: current quests per milestone by state, with 7-day net progress';

-- Current quests and epics.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quests
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (repository, milestone, path)
AS WITH p -> arrayStringConcat(arrayMap(segment -> encodeURLComponent(segment), splitByChar('/', p)), '/') AS encode_path
SELECT repository, milestone, path, kind, title, state, size, length(waits) AS waits, claimed,
	concat('https://github.com/', repository, '/blob/', commit, '/', encode_path(path)) AS quest_url,
	if(startsWith(q.claim_url, 'quest/'), concat('https://github.com/', repository, '/tree/',
		encode_path(assumeNotNull(q.claim_url))), q.claim_url) AS claim_url
FROM v_quests AS q
COMMENT 'Dashboard: current quests and epics';

-- Current open PRs.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_open_prs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (repository, number)
AS SELECT repository, number, title, quest, opened_at, updated_at, waiting, review_outcome, url AS pr_url
FROM v_open_prs
COMMENT 'Dashboard: current open PRs';

-- Lifetime cost and quality by (size, role, model, effort).
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_models
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY tuple()
AS SELECT size, role, model, effort, sessions, cost AS spend_usd, reviewed_pulls, rounds_per_pull,
	first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
FROM v_model_cells
COMMENT 'Dashboard: lifetime cost and quality by size, role, model, and effort';

-- Lifetime reviewer rounds per repository and seat, each reviewer session's cost split over its recorded rounds.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_reviewers
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY repository
AS WITH by_round AS (
	SELECT repository, number, harness, session, round, count() AS settled,
		countIf(outcome = 'fixed') AS fixed, countIf(outcome = 'refuted') AS refuted
	FROM finding_outcomes FINAL GROUP BY repository, number, harness, session, round
), rounds AS (
	SELECT *, count() OVER (PARTITION BY harness, session) AS session_rounds FROM review_rounds FINAL
)
SELECT r.repository AS repository, s.size AS size, r.harness AS harness, r.model AS model, r.effort AS effort,
	r.seat AS seat, uniqExact(r.number) AS pr_count, sum(r.findings) AS finding_count, sum(o.fixed) AS fixed,
	sum(o.refuted) AS refuted, sum(o.settled) AS settled, countIf(s.session = '') AS unknown_sessions,
	sum(s.cost / r.session_rounds) AS cost
FROM rounds AS r LEFT JOIN by_round AS o USING (repository, number, harness, session, round)
LEFT JOIN v_sessions AS s ON s.harness = r.harness AND s.session = r.session
GROUP BY repository, size, harness, model, effort, seat
COMMENT 'Dashboard: lifetime reviewer rounds, findings, outcomes, and cost per repository and seat';

-- Lifetime cost per quest, with the follow-up fixes naming its PRs.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quest_cost
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY repository
AS SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, cost AS direct, fix_cost AS followup FROM v_pr_cost WHERE notEmpty(quest)
	UNION ALL SELECT repository, assumeNotNull(quest), cost, 0 FROM v_sessions WHERE empty(pulls) AND notEmpty(quest)
)
GROUP BY repository, quest
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';

-- Lifetime cost per PR.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_cost
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (repository, number)
AS SELECT repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd, total_cost AS total_usd,
	concat('https://github.com/', repository, '/pull/', toString(number)) AS pr_url
FROM v_pr_cost
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per PR';

-- The dashboard reads each aggregate's observation time.
GRANT SELECT(database, view, last_success_time, exception) ON system.view_refreshes TO quest_reader;
