-- The dashboard reads its ui_* aggregates on demand through plain views, which the server caches briefly per query,
-- instead of refreshable materialized views that rebuilt every minute whether or not anyone looked. ui_hosts, which
-- ui_host_overview superseded, and ui_caches, which no page shows, go.
DROP VIEW IF EXISTS ui_hosts;
DROP VIEW IF EXISTS ui_caches;

-- Nothing reads refresh status any more.
REVOKE SELECT(database, view, exception) ON system.view_refreshes FROM quest_reader;

-- The dashboard now reads the views' joins as quest_ro, under its memory bound. A parallel hash join allocates per
-- thread, which runs these past the bound even on an empty store, and a read-only user cannot change it per query or
-- view; one hash table per join stays well within. Altered in place, as the user names this profile; otherwise as
-- 0007_readonly.sql.
ALTER SETTINGS PROFILE IF EXISTS quest_reader SETTINGS
	readonly = 1 CONST,
	max_execution_time = 10 CONST,
	max_memory_usage = 1000000000 CONST,
	max_result_rows = 100000 CONST,
	max_result_bytes = 67108864 CONST,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST,
	join_algorithm = 'hash' CONST;

-- Session spend per window, day, and every spend dimension. A session's model and effort spend come from its recorded
-- per-model costs, and any cost they leave unexplained counts under an unknown model. Each part keeps whether its cost
-- is a lower bound. The unknown part carries any incompleteness that no recorded model explains. Scale costs that
-- exceed the session total proportionally, as in the spend trends.
-- Sessions are counted as states, so a dimension's bucket counts each session in it once.
DROP VIEW IF EXISTS ui_spend;
CREATE OR REPLACE VIEW ui_spend AS
SELECT days, toDate(start) AS day, repository, role, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count, countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start, repository, role, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM v_priced_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, harness, model, effort, host
COMMENT 'Dashboard: session spend per window, day, repository, role, harness, model, effort, and host';

-- Benchmark samples in each window, with their change from the series' previous sample, which may precede it. Each
-- job is its own series, since jobs of one run, such as one per platform, measure different machines.
DROP VIEW IF EXISTS ui_benchmarks;
CREATE OR REPLACE VIEW ui_benchmarks AS
SELECT days, repository, branch, job, benchmark, measure, unit, at, run_id, attempt, value, minimum, maximum, change_pct
FROM (
	SELECT days, repository, branch, job, benchmark, measure, unit, at, run_id, attempt, value,
		value AS minimum, value AS maximum, 100 * (value - previous) / nullIf(abs(previous), 0) AS change_pct
	FROM (
		SELECT *, lagInFrame(toNullable(value)) OVER (PARTITION BY repository, branch, job, benchmark, measure, unit
			ORDER BY at, run_id, attempt ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous
		FROM benchmarks FINAL
	) ARRAY JOIN [1, 7] AS days
	WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	UNION ALL
	SELECT 30, repository, branch, job, benchmark, measure, unit, toStartOfDay(b.at, 'UTC'), 0, 0,
		quantileExactInclusive(0.5)(b.value), min(b.value), max(b.value), NULL
	FROM benchmarks AS b FINAL WHERE b.at BETWEEN now64(3) - INTERVAL 30 DAY AND now64(3)
	GROUP BY repository, branch, job, benchmark, measure, unit, toStartOfDay(b.at, 'UTC')
)
COMMENT 'Dashboard: per-run benchmark changes or daily medians and ranges over 30 days';

-- JUnit executions and flakes per window and test.
DROP VIEW IF EXISTS ui_flakes;
CREATE OR REPLACE VIEW ui_flakes AS
SELECT days, repository, task, crate, suite, test, countIf(status != 'skipped') AS executions,
	countIf(status = 'flaky') AS flaky
FROM junit_results FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE started_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, task, crate, suite, test
COMMENT 'Dashboard: non-skipped and flaky executions per window and test';

DROP VIEW IF EXISTS ui_quota;
CREATE OR REPLACE VIEW ui_quota AS
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, host, person, resource,
	min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, time bucket, host, person, and resource';

-- Each milestone's open quests per day in each window.
DROP VIEW IF EXISTS ui_burndown;
CREATE OR REPLACE VIEW ui_burndown AS
SELECT days, day, repository, milestone, quests AS open_quests
FROM v_burndown ARRAY JOIN [1, 7, 30] AS days
WHERE day BETWEEN toDate(now64(3) - toIntervalDay(days), 'UTC') AND toDate(now64(3), 'UTC')
COMMENT 'Dashboard: open quests per window, milestone, and day';

-- Current milestone progress.
DROP VIEW IF EXISTS ui_milestones;
CREATE OR REPLACE VIEW ui_milestones AS
SELECT repository, milestone, quests AS open_quests, ready, claimed, blocked, waiting, quests_7d_ago, burned_7d,
	100 * burned_7d / nullIf(quests_7d_ago, 0) AS progress_pct
FROM v_milestones
COMMENT 'Dashboard: current quests per milestone by state, with 7-day net progress';

-- Lifetime cost and quality by (size, role, model, effort).
DROP VIEW IF EXISTS ui_models;
CREATE OR REPLACE VIEW ui_models AS
SELECT size, role, model, effort, sessions, cost AS spend_usd, cost_complete AS spend_usd_complete, reviewed_pulls, rounds_per_pull,
	first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
FROM v_model_cells
COMMENT 'Dashboard: lifetime cost and quality by size, role, model, and effort';

-- Preserve UTC days inside the dashboard's hour-aligned reporting windows.
DROP VIEW IF EXISTS ui_task_cache;
CREATE OR REPLACE VIEW ui_task_cache AS
SELECT days, toDate(hour, 'UTC') AS day, repository, task, authenticated,
	sum(requests) AS requests, sum(lookups) AS lookups, sum(hits) AS hits, sum(saved_seconds) AS saved_seconds
FROM task_cache_events ARRAY JOIN [1, 7, 30] AS days
WHERE hour BETWEEN toStartOfHour(now('UTC') - toIntervalDay(days)) AND now('UTC')
GROUP BY days, day, repository, task, authenticated
COMMENT 'Remote task cache lookup units, hits, and producer wall seconds per window, UTC day, repository, task, and authentication flag';

DROP VIEW IF EXISTS ui_host_saturation;
CREATE OR REPLACE VIEW ui_host_saturation AS
SELECT days, h.hour AS hour, host, person, os, arch, cpu_model, cores,
	round(100 * cpu_utilization, 2) AS cpu_pct, round(load_per_core, 2) AS peak_load_per_core,
	round(100 * memory_peak_utilization, 2) AS peak_ram_pct, memory_available_bytes, swap_peak_bytes, oom_kills,
	100 * psi_cpu AS cpu_stall_pct, 100 * psi_memory AS memory_stall_pct, 100 * psi_io AS io_stall_pct,
	100 * psi_cpu_full AS cpu_full_stall_pct, 100 * psi_memory_full AS memory_full_stall_pct, 100 * psi_io_full AS io_full_stall_pct,
	disk_free_bytes, 100 * disk_free_share AS disk_free_pct, quest_tasks_bytes, nix_store_bytes,
	overlay_rx_bytes, overlay_tx_bytes, physical_rx_bytes, physical_tx_bytes, active_agents, active_gates, queued_gates
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.cores IS NOT NULL AND h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3);

DROP VIEW IF EXISTS ui_host_overview;
CREATE OR REPLACE VIEW ui_host_overview AS
SELECT days, if(days = 30, toStartOfDay(h.hour), h.hour) AS hour, host,
	100 * sumOrNull(cpu_ms) / nullIf(sumOrNull(cpu_capacity_ms), 0) AS cpu_pct,
	100 * sumOrNull(memory_avg_bytes) / nullIf(sumOrNull(memory_bytes), 0) AS memory_pct,
	sum(gate_queue_ms) / nullIf(sum(gate_runs), 0) AS gate_queue_ms_per_run,
	sum(admit_wait_ms) / nullIf(sum(admit_waits), 0) AS admit_ms_per_wait
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3)
GROUP BY days, if(days = 30, toStartOfDay(h.hour), h.hour), host;

DROP VIEW IF EXISTS ui_host_workloads;
CREATE OR REPLACE VIEW ui_host_workloads AS
SELECT days, hour, host, g.name AS workload,
	100 * g.cpu_ms / nullIf(h.cpu_ms, 0) AS host_cpu_share_pct,
	g.cpu_ms / 3600000 AS cpu_hours,
	g.memory_peak_bytes AS peak_ram_bytes, g.io_read_bytes AS io_read_bytes, g.io_write_bytes AS io_write_bytes,
	g.psi_cpu_ms AS cpu_stall_ms, g.psi_memory_ms AS memory_stall_ms, g.psi_io_ms AS io_stall_ms
FROM (SELECT host, hour, cpu_ms, g FROM host_metrics FINAL ARRAY JOIN groups AS g) AS h
ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3);

DROP VIEW IF EXISTS ui_host_commands;
CREATE OR REPLACE VIEW ui_host_commands AS
SELECT days, host, context, repository, pulls, command, recipe, task, crate, count() AS runs,
	sumOrNull(cpu_ms) / 3600000 AS cpu_hours,
	max(peak_memory_bytes) AS peak_ram_bytes, sumOrNull(io_read_bytes) AS io_read_bytes, sumOrNull(io_write_bytes) AS io_write_bytes,
	sumOrNull(psi_cpu_ms) / 1000 AS cpu_stall_seconds, sumOrNull(psi_memory_ms) / 1000 AS memory_stall_seconds,
	sumOrNull(psi_io_ms) / 1000 AS io_stall_seconds,
	countIf(exit != 0 AND NOT cancelled) AS failures, countIf(cancelled) AS cancellations,
	sumOrNullIf(cpu_ms, exit != 0 AND NOT cancelled) / 3600000 AS failed_cpu_hours
FROM v_host_gate_runs ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, command, recipe, task, crate;

DROP VIEW IF EXISTS ui_host_waits;
CREATE OR REPLACE VIEW ui_host_waits AS
SELECT days, host, context, repository, pulls, kind, command, recipe, task, crate,
	ifNull(wait_reason, 'unknown') AS reason, count() AS waits, sum(wait_ms) / 1000 AS wait_seconds
FROM v_host_waits ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, kind, command, recipe, task, crate, reason;

DROP VIEW IF EXISTS ui_shell_cpu;
CREATE OR REPLACE VIEW ui_shell_cpu AS
SELECT days, host, attribution, count() AS groups, sum(copies) AS recorded_copies,
	sum(cpu_ms) / 3600000 AS cpu_hours
FROM v_shell_cpu ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, attribution;

DROP VIEW IF EXISTS ui_host_cache_estimates;
CREATE OR REPLACE VIEW ui_host_cache_estimates AS
SELECT days, host, repository, os, arch, task, crate, tier, outcome, provenance,
	count() AS hits_or_skips, count(e.estimated_cpu_ms) AS cpu_estimates, count(e.estimated_wall_seconds) AS wall_estimates,
	sumOrNull(e.estimated_cpu_ms) / 3600000 AS estimated_cpu_hours, sumOrNull(e.estimated_wall_seconds) AS estimated_wall_seconds
FROM v_host_cache_estimates AS e ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, repository, os, arch, task, crate, tier, outcome, provenance;

DROP VIEW IF EXISTS ui_host_cache_counts;
CREATE OR REPLACE VIEW ui_host_cache_counts AS
SELECT days, host, cache, detail, counter,
	sumOrNull(counter_value) AS count, sumOrNullIf(bytes, cache = 'nix-substitute') AS downloaded_bytes
FROM cache_savings FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE counter != '' AND hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, cache, detail, counter;

DROP VIEW IF EXISTS ui_queue;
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

DROP VIEW IF EXISTS ui_reviewers;
CREATE OR REPLACE VIEW ui_reviewers AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
-- An outcome takes the ID of the round it settles, posted under the name it gives, before its post's: a later post may
-- carry an outcome for a round posted before a rename, or under another repository's name that its own now holds.
-- An outcome whose round no post holds takes its post's ID, else the name's holder when it was read.
posted AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_rounds FINAL
), outcomes AS (
	SELECT multiIf(p.id != 0, p.id, o.repository_id != 0, o.repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= o.named_at, aliases[o.repository]), 2)) AS id,
		if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
		o.round AS round, o.finding AS finding, argMax(o.outcome, o.ingested_at) AS outcome
	FROM finding_outcomes AS o FINAL
	LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
		= (o.repository, o.number, o.harness, o.session, o.round)
	GROUP BY id, unresolved, number, harness, session, round, finding
), by_round AS (
	SELECT id, unresolved, number, harness, session, round, count() AS settled,
		countIf(outcome = 'fixed') AS fixed, countIf(outcome = 'refuted') AS refuted
	FROM outcomes GROUP BY id, unresolved, number, harness, session, round
), rounds AS (
	SELECT *, multiIf(id = 0, repository, mapContains(names, id), names[id],
			holders[repository] IN (0, id), repository, concat(repository, ' (id ', toString(id), ')')) AS shown,
		count() OVER (PARTITION BY harness, session) AS session_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds
),
-- A reviewer's cost includes its reviewing sub-agents' shares on the reviewed PR, as quest usage counts them; each
-- is recorded as its own session naming the reviewer as parent. A child naming PRs splits over the rounds on those
-- PRs, and one naming none over all of the reviewer's rounds in its repository, so each is charged once when one
-- reviewer session holds rounds on several PRs.
reviewing AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions WHERE notEmpty(parent) AND role = 'reviewing'
), children AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost,
		min(cost_complete) AS cost_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
), unscoped AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
)
SELECT r.shown AS repository, s.size AS size, r.harness AS harness, r.model AS model, r.effort AS effort,
	r.seat AS seat, uniqExact((r.id, r.unresolved, r.number)) AS pr_count, sum(r.findings) AS finding_count, sum(o.fixed) AS fixed,
	sum(o.refuted) AS refuted, sum(o.settled) AS settled,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost
FROM rounds AS r LEFT JOIN by_round AS o USING (id, unresolved, number, harness, session, round)
LEFT JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.session AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.session AND u.id = r.id
	AND u.unresolved = r.unresolved
GROUP BY repository, size, harness, model, effort, seat
COMMENT 'Dashboard: lifetime reviewer rounds, findings, outcomes, and cost per repository and seat';

-- Landed PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
DROP VIEW IF EXISTS ui_merges;
CREATE OR REPLACE VIEW ui_merges AS
SELECT days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository_id, number) IN (SELECT fix_repository_id, fix FROM v_breakages WHERE fix != 0 AND at <= now64(3)) AS fixes,
		match(body, '(?m)^(?i:Reverts) [^[:space:]]+#[0-9]+[[:blank:]]*\\r?$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, repository
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';

-- PRs landed in each window by writer model and review tier, and how many a breakage names as its culprit. Writers are
-- the implementing and iterating sessions. Only a review naming the landed head can establish its tier.
DROP VIEW IF EXISTS ui_culprits;
CREATE OR REPLACE VIEW ui_culprits AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, writers AS (
	SELECT DISTINCT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
), heads AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id, if(id = 0, repository, '') AS unresolved, number, head, argMax(tier, ingested_at) AS tier
	FROM review_runs FINAL GROUP BY id, unresolved, number, head
)
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT l.repository AS repository, l.landed_at AS at, nullIf(w.model, '') AS model,
		nullIf(h.tier, '') AS risk_tier,
		(l.repository_id, l.number) IN (SELECT repository_id, culprit FROM v_breakages WHERE at <= now64(3)) AS culprit
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_landed) AS l
	LEFT JOIN writers AS w ON w.repository_id = l.repository_id AND w.unresolved = l.unresolved AND w.number = l.number
	LEFT JOIN heads AS h ON h.id = l.repository_id AND h.unresolved = l.unresolved AND h.number = l.number
		AND h.head = l.head_sha
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and risk tier';

-- Escaped bugs per window (0 is lifetime), as 0016 defined them, with the culprit's landing matched by repository ID.
DROP VIEW IF EXISTS ui_bugs;
CREATE OR REPLACE VIEW ui_bugs AS
SELECT days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	if(position(culprit_repository, ' ') = 0, concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)), NULL)
		AS culprit_url,
	if(position(fix_repository, ' ') = 0, concat('https://github.com/', fix_repository, '/pull/', toString(fix)), NULL) AS fix_url
FROM (
	SELECT b.*, coalesce(l.landed_at, b.culprit_merged) AS culprit_landed FROM v_escaped_bugs AS b
	LEFT JOIN (SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0) AS l
		ON l.repository_id = b.culprit_repository_id AND l.number = b.culprit
) ARRAY JOIN [0, 1, 7, 30] AS days
WHERE found_at <= now64(3) AND (days = 0 OR found_at >= now64(3) - toIntervalDay(days))
	AND (culprit_landed IS NULL OR found_at >= culprit_landed)
COMMENT 'Dashboard: escaped bugs per window (0 is lifetime) and culprit repository';

-- Lifetime cost per quest, as 0011 defined it, with sessions matched to PRs and their cost by repository ID.
DROP VIEW IF EXISTS ui_quest_cost;
CREATE OR REPLACE VIEW ui_quest_cost AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders, unmatched AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, assumeNotNull(quest) AS path, any(repository) AS seen,
		sum(cost / greatest(length(pulls), 1)) AS direct, min(cost_complete) AS direct_complete,
		count() OVER (PARTITION BY id, unresolved, number) AS paths
	FROM v_priced_sessions LEFT ARRAY JOIN pulls AS number
	WHERE notEmpty(quest)
	GROUP BY id, unresolved, number, path
	HAVING (id, unresolved, number) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), number FROM v_pulls WHERE notEmpty(quest)
	)
)
SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd,
	min(direct_complete) AS spend_usd_complete, min(followup_complete) AS fix_usd_complete,
	(spend_usd_complete AND fix_usd_complete)::Bool AS total_usd_complete
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, cost AS direct, fix_cost AS followup,
		cost_complete AS direct_complete, fix_cost_complete AS followup_complete FROM v_pr_cost WHERE notEmpty(quest)
	-- Each unmatched PR's fix charge belongs to its one known quest. With conflicting paths only the PR total is
	-- attributable; each candidate quest keeps its known charges and a lower bound.
	UNION ALL SELECT multiIf(u.id = 0, u.unresolved, mapContains(names, u.id), names[u.id],
			holders[u.seen] IN (0, u.id), u.seen, concat(u.seen, ' (id ', toString(u.id), ')')), u.path, u.direct, if(u.paths = 1, p.fix_cost, 0),
		u.direct_complete, (p.fixes = 0 OR (p.fix_cost_complete AND (u.paths = 1 OR p.fix_cost = 0)))::Bool
	FROM unmatched AS u LEFT JOIN v_pr_cost AS p
		ON p.repository_id = u.id AND if(p.repository_id = 0, p.repository, '') = u.unresolved AND p.number = u.number
)
GROUP BY repository, quest
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';

DROP VIEW IF EXISTS ui_quests;
CREATE OR REPLACE VIEW ui_quests AS
WITH p -> arrayStringConcat(arrayMap(segment -> encodeURLComponent(segment), splitByChar('/', p)), '/') AS encode_path
SELECT repository, milestone, path, kind, title, state, size, length(waits) AS waits, claimed,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', commit, '/', encode_path(path)), NULL)
		AS quest_url,
	if(startsWith(q.claim_url, 'quest/'), if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/tree/',
		encode_path(assumeNotNull(q.claim_url))), NULL), q.claim_url) AS claim_url
FROM v_quests AS q
COMMENT 'Dashboard: current quests and epics';

DROP VIEW IF EXISTS ui_open_prs;
CREATE OR REPLACE VIEW ui_open_prs AS
SELECT repository, number, title, quest, opened_at, updated_at, waiting, review_outcome, url AS pr_url
FROM v_open_prs
COMMENT 'Dashboard: current open PRs';

DROP VIEW IF EXISTS ui_pr_cost;
CREATE OR REPLACE VIEW ui_pr_cost AS
SELECT repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd, total_cost AS total_usd,
	cost_complete AS spend_usd_complete, fix_cost_complete AS fix_usd_complete, total_cost_complete AS total_usd_complete,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM v_pr_cost
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per PR';

DROP VIEW IF EXISTS ui_pr_benchmark;
CREATE OR REPLACE VIEW ui_pr_benchmark AS
SELECT * FROM v_pr_benchmark
COMMENT 'Dashboard: lifetime per-PR tokens, timing, CPU, and risk';

DROP VIEW IF EXISTS ui_pr_review_rounds;
CREATE OR REPLACE VIEW ui_pr_review_rounds AS
SELECT * FROM v_pr_review_rounds
COMMENT 'Dashboard: per-PR review rounds';

DROP VIEW IF EXISTS ui_shell_exits;
CREATE OR REPLACE VIEW ui_shell_exits AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names
SELECT days, host, id AS repository_id,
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
COMMENT 'Dashboard: shell calls and exits per window, host, repository ID and command';

DROP VIEW IF EXISTS ui_prompt_cache;
CREATE OR REPLACE VIEW ui_prompt_cache AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
		'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5, 'claude-opus-4-6', 4.5,
		'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9) AS claude
SELECT days, host, id AS repository_id,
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
COMMENT 'Dashboard: cached input tokens and estimated savings per window, host, repository ID, harness and model';
