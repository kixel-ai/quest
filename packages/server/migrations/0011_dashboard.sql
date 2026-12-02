-- The dashboard's aggregates. Each is a refreshable materialized view that recomputes from the curated views every
-- minute and swaps its table whole, so a dashboard read only filters small prepared rows, and its observation time is
-- system.view_refreshes' last_success_time (a failed refresh keeps the previous rows and time). Windowed aggregates
-- hold one copy per reporting window (`days` 1, 7, or 30), each ending at the refresh. Raw tables are read with FINAL,
-- since the refresh runs as the migrating user, not the read-only one whose profile applies it.

-- Session spend per window, day, and every spend dimension.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_spend
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, day)
AS SELECT days, toDate(start) AS day, repository, role, harness, model, effort, host, count() AS session_count,
	sum(cost) AS spend, sumIf(cost, notEmpty(pulls) OR notEmpty(ifNull(quest, ''))) AS attributed
FROM v_sessions ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days)
GROUP BY days, day, repository, role, harness, model, effort, host
COMMENT 'Dashboard: session spend per window, day, repository, role, harness, model, effort, and host';

-- Merged PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_merges
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, day)
AS SELECT days, day, repository, count() AS merged, countIf(fixes) AS fix_count, countIf(reverts) AS revert_count
FROM (
	SELECT toDate(assumeNotNull(merged_at)) AS day, assumeNotNull(merged_at) AS at, repository,
		(repository, number) IN (SELECT fix_repository, fix FROM breakages FINAL WHERE fix != 0) AS fixes,
		match(body, '(?m)^Reverts [^[:space:]]+#[0-9]+[[:blank:]]*$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM pulls FINAL
	WHERE state = 'merged' AND merged_at IS NOT NULL
) ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now64(3) - toIntervalDay(days)
GROUP BY days, day, repository
COMMENT 'Dashboard: merged, fix, and revert PRs per window, day, and repository';

-- Escaped bugs found in each window, by culprit repository, with their culprit and fix links.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_bugs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository, found_at)
AS SELECT days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)) AS culprit_url,
	concat('https://github.com/', fix_repository, '/pull/', toString(fix)) AS fix_url
FROM v_escaped_bugs ARRAY JOIN [1, 7, 30] AS days
WHERE found_at >= now64(3) - toIntervalDay(days)
COMMENT 'Dashboard: escaped bugs per window and culprit repository';

-- PRs merged in each window by writer model and reviewed head tier, and how many a breakage names as its culprit.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_culprits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, repository)
AS WITH writers AS (
	SELECT DISTINCT repository, number, model FROM v_session_pulls WHERE role = 'implementing' AND notEmpty(model)
), tiers AS (
	SELECT repository, number, head, argMax(tier, ingested_at) AS tier FROM review_runs FINAL GROUP BY repository, number, head
)
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT p.repository AS repository, assumeNotNull(p.merged_at) AS at, nullIf(w.model, '') AS model,
		nullIf(t.tier, '') AS risk_tier,
		(p.repository, p.number) IN (SELECT repository, culprit FROM breakages FINAL) AS culprit
	FROM pulls AS p FINAL
	LEFT JOIN writers AS w ON w.repository = p.repository AND w.number = p.number
	LEFT JOIN tiers AS t ON t.repository = p.repository AND t.number = p.number AND t.head = p.head_sha
	WHERE p.state = 'merged' AND p.merged_at IS NOT NULL
) ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now64(3) - toIntervalDay(days)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: merged and culprit PRs per window, repository, writer model, and risk tier';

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

-- Hourly host utilization and waits in each window.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_hosts
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, hour, host, 100 * cpu_utilization AS cpu_pct, 100 * memory_utilization AS memory_pct,
	gate_queue_ms_per_run, admit_wait_ms / nullIf(admit_waits, 0) AS admit_ms_per_wait
FROM v_host_health ARRAY JOIN [1, 7, 30] AS days
WHERE hour >= now() - toIntervalDay(days)
COMMENT 'Dashboard: hourly host utilization and waits per window';

-- Hourly cache savings in each window.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_caches
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, hour, host, cache, hits, misses, saved_ms / 1000 AS saved_seconds
FROM cache_savings FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE hour >= now() - toIntervalDay(days)
COMMENT 'Dashboard: hourly cache savings per window';

-- The lowest GitHub quota share remaining per hour in each window.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quota
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (days, hour)
AS SELECT days, toStartOfHour(at) AS hour, host, person, resource, min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at >= now() - toIntervalDay(days)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, hour, host, person, and resource';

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
AS SELECT repository, milestone, path, kind, title, state, size, length(waits) AS waits, url AS quest_url, claim_url
FROM v_quests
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
