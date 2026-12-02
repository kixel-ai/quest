-- Curated read-only views. Each reads its tables with FINAL, so it returns one row per entity whoever reads it, and
-- joins on the keys a standalone query would otherwise have to know.
-- Sessions with their wait totals by kind.
CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, branch, quest, pulls, role, size, model, effort, arm, cohort,
	input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost, complete,
	start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

-- Each session's share of cost on each PR it worked on: its cost split equally over its PRs.
CREATE OR REPLACE VIEW v_session_pulls AS
SELECT
	harness, session, repository, arrayJoin(pulls) AS number, cost / length(pulls) AS cost,
	role, size, model, effort, arm, cohort, start, end, host
FROM v_sessions
WHERE notEmpty(pulls)
COMMENT 'One row per (session, PR), cost = the session''s share on that PR';

-- The earliest open claim wins over an upstream branch still holding work.
CREATE OR REPLACE VIEW v_claims AS
SELECT repository, quest, argMin(url, (priority, opened_at, number)) AS claim_url
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, concat('https://github.com/', repository, '/pull/', toString(number)) AS url,
		0 AS priority, opened_at, number FROM pulls FINAL WHERE state = 'open' AND quest IS NOT NULL
	UNION ALL
	SELECT repository, concat(head_ref, '.md') AS quest, head_ref AS url, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository, head_ref, head_sha) NOT IN (
		SELECT p.head_repository, p.head_ref, p.head_sha FROM pulls AS p FINAL
		WHERE p.state = 'merged' OR (p.state = 'closed' AND (p.repository, p.base, p.number, p.head_sha) IN (
			SELECT repository, base, number, candidate FROM queue_landings FINAL
		))
	)
)
GROUP BY repository, quest
COMMENT 'Live open PR and branch-only quest claims';

-- The quests in each repository's latest quest-tree snapshot.
CREATE OR REPLACE VIEW v_quests AS
WITH latest AS (
	SELECT repository, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository
)
SELECT
	q.repository AS repository, q.path AS path, q.milestone AS milestone, q.title AS title, q.size AS size,
	q.kind AS kind, multiIf(q.state_after_schedule = 'parked', 'parked', q.scheduled_until > today(), 'scheduled',
		q.state_after_schedule = 'blocked', 'blocked', c.claim_url != '', 'claimed', q.state_after_schedule) AS state,
	q.requires AS requires, q.waits AS waits, state = 'claimed' AS claimed,
	if(claimed, nullIf(c.claim_url, ''), NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	concat('https://github.com/', q.repository, '/blob/', q.commit, '/', q.path) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository = l.repository AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository = q.repository AND c.quest = q.path
COMMENT 'Current quests per repository (latest main snapshot)';

-- Each milestone's open quests per day, from the day's last snapshot, and the change since the previous such day.
CREATE OR REPLACE VIEW v_burndown AS
WITH daily AS (
	SELECT repository, toDate(pushed_at) AS day, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository, day
),
counts AS (
	SELECT d.repository AS repository, q.milestone AS milestone, d.day AS day, count() AS quests,
		countIf(q.state = 'ready') AS ready, countIf(q.state = 'claimed') AS claimed
	FROM daily AS d
	INNER JOIN quest_snapshots AS q FINAL
		ON q.repository = d.repository AND q.commit = d.commit AND q.pushed_at = d.at
	WHERE q.kind = 'quest'
	GROUP BY repository, milestone, day
),
-- Every day with a push from each milestone's first, so a day it has no quests reads as 0 rather than missing.
grid AS (
	SELECT d.repository AS repository, f.milestone AS milestone, d.day AS day
	FROM daily AS d
	INNER JOIN (SELECT repository, milestone, min(day) AS since FROM counts GROUP BY repository, milestone) AS f
		ON f.repository = d.repository
	WHERE d.day >= f.since
),
filled AS (
	SELECT g.repository AS repository, g.milestone AS milestone, g.day AS day, c.quests AS quests, c.ready AS ready,
		c.claimed AS claimed
	FROM grid AS g
	LEFT JOIN counts AS c ON c.repository = g.repository AND c.milestone = g.milestone AND c.day = g.day
)
SELECT repository, milestone, day, quests, ready, claimed,
	toInt64(quests) - lagInFrame(toInt64(quests), 1, toInt64(quests)) OVER (PARTITION BY repository, milestone ORDER BY day ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS delta
FROM filled
COMMENT 'Daily quest counts per milestone (days with a main push since its first), delta vs the previous such day';

-- Each milestone's current quests by state and size, and its net burn over the last 7 days.
CREATE OR REPLACE VIEW v_milestones AS
WITH past AS (
	SELECT repository, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE pushed_at <= now64(3) - INTERVAL 7 DAY
	GROUP BY repository
),
before AS (
	SELECT q.repository AS repository, q.milestone AS milestone, count() AS quests
	FROM quest_snapshots AS q FINAL
	INNER JOIN past AS p ON q.repository = p.repository AND q.commit = p.commit AND q.pushed_at = p.at
	WHERE q.kind = 'quest'
	GROUP BY repository, milestone
),
now AS (
	SELECT repository, milestone, count() AS quests,
		countIf(state = 'ready') AS ready, countIf(state = 'claimed') AS claimed, countIf(state = 'waiting') AS waiting,
		countIf(state = 'blocked') AS blocked, countIf(state = 'parked') AS parked, countIf(state = 'scheduled') AS scheduled,
		countIf(size = 'XS') AS xs, countIf(size = 'S') AS s, countIf(size = 'M') AS m, countIf(size = 'L') AS l,
		countIf(size = 'XL') AS xl
	FROM v_quests
	WHERE kind = 'quest'
	GROUP BY repository, milestone
),
-- Milestones then or now, so one emptied within the 7 days reads as 0 quests with its burn.
keys AS (
	SELECT DISTINCT repository, milestone
	FROM (SELECT repository, milestone FROM now UNION ALL SELECT repository, milestone FROM before)
)
SELECT k.repository AS repository, k.milestone AS milestone, n.quests AS quests, n.ready AS ready,
	n.claimed AS claimed, n.waiting AS waiting, n.blocked AS blocked, n.parked AS parked, n.scheduled AS scheduled,
	n.xs AS xs, n.s AS s, n.m AS m, n.l AS l, n.xl AS xl,
	if(b.milestone = '', NULL, b.quests) AS quests_7d_ago,
	if(b.milestone = '', NULL, toInt64(b.quests) - toInt64(n.quests)) AS burned_7d
FROM keys AS k
LEFT JOIN now AS n ON n.repository = k.repository AND n.milestone = k.milestone
LEFT JOIN before AS b ON b.repository = k.repository AND b.milestone = k.milestone
COMMENT 'Current quest counts per milestone by state and size, with net 7-day burn';

-- Open PRs with their age, quest, waits, and the latest review run on their current head.
CREATE OR REPLACE VIEW v_open_prs AS
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.waits AS waits, length(p.waits) AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	concat('https://github.com/', p.repository, '/pull/', toString(p.number)) AS url
FROM pulls AS p FINAL
LEFT JOIN (
	SELECT repository, number, head, argMax(outcome, ingested_at) AS outcome, argMax(tier, ingested_at) AS tier,
		argMax(level, ingested_at) AS level
	FROM review_runs FINAL
	GROUP BY repository, number, head
) AS r ON r.repository = p.repository AND r.number = p.number AND r.head = p.head_sha
WHERE p.state = 'open'
COMMENT 'Open PRs: age, quest, waits, and review status at the current head';

-- Each PR's agent spend by role, and the spend of the later fixes naming it as their culprit, a fix's spend split
-- equally over the culprits it names (in any repository).
CREATE OR REPLACE VIEW v_pr_cost AS
WITH spend AS (
	SELECT repository, number, count() AS sessions, sum(cost) AS spent,
		sumIf(cost, role IN ('planning', 'implementing')) AS writing_cost,
		sumIf(cost, role IN ('reviewing', 'classifying')) AS review_cost,
		sumIf(cost, role = 'iterating') AS iterate_cost,
		sumIf(cost, role NOT IN ('planning', 'implementing', 'reviewing', 'classifying', 'iterating')) AS other_cost
	FROM v_session_pulls
	GROUP BY repository, number
),
-- Distinct culprit-fix pairs: one fix closing several incidents of a culprit counts once.
named AS (
	SELECT repository, culprit, fix_repository, fix, count() OVER (PARTITION BY fix_repository, fix) AS culprits
	FROM (SELECT DISTINCT repository, culprit, fix_repository, fix FROM breakages FINAL WHERE fix != 0 AND culprit != 0)
),
fixes AS (
	SELECT n.repository AS repository, n.culprit AS number, count() AS fixes, sum(s.spent / n.culprits) AS fix_cost
	FROM named AS n
	LEFT JOIN spend AS s ON s.repository = n.fix_repository AND s.number = n.fix
	GROUP BY repository, number
),
keys AS (
	SELECT DISTINCT repository, number FROM (SELECT repository, number FROM spend UNION ALL SELECT repository, number FROM fixes)
)
SELECT
	k.repository AS repository, k.number AS number, nullIf(p.title, '') AS title, nullIf(p.state, '') AS state,
	p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	s.sessions AS sessions, s.spent AS cost, s.writing_cost AS writing_cost, s.review_cost AS review_cost,
	s.iterate_cost AS iterate_cost, s.other_cost AS other_cost,
	f.fixes AS fixes, f.fix_cost AS fix_cost, s.spent + f.fix_cost AS total_cost
FROM keys AS k
LEFT JOIN spend AS s ON s.repository = k.repository AND s.number = k.number
LEFT JOIN fixes AS f ON f.repository = k.repository AND f.number = k.number
LEFT JOIN pulls AS p FINAL ON p.repository = k.repository AND p.number = k.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost';

-- Cost and quality by (size, role, model, effort): the cell's sessions and spend, and over the PRs they worked on,
-- gating review rounds and first-round findings per PR, and the share of PRs merged over 7 days ago that a breakage
-- found within 7 days of merge names as its culprit.
CREATE OR REPLACE VIEW v_model_cells AS
WITH
	rounds AS (
		SELECT repository, number,
			uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
			sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
		FROM review_rounds FINAL
		GROUP BY repository, number
	),
	mature AS (
		SELECT repository, number FROM pulls FINAL
		WHERE state = 'merged' AND merged_at <= now64(3) - INTERVAL 7 DAY
	),
	escaped AS (
		SELECT DISTINCT repository, culprit AS number FROM breakages FINAL
		WHERE culprit != 0 AND culprit_merged IS NOT NULL AND at <= culprit_merged + INTERVAL 7 DAY
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost
		FROM v_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			avg(r.rounds) AS rounds_per_pull, avg(r.first_round_findings) AS first_round_findings_per_pull,
			countIf((w.repository, w.number) IN mature) AS merged_7d,
			countIf((w.repository, w.number) IN mature AND (w.repository, w.number) IN escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN rounds AS r ON r.repository = w.repository AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost / c.sessions AS cost_per_session, p.pulls AS pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds, first-round findings, and 7-day escaped-bug rate by (size, role, model, effort)';

-- Escaped bugs with their culprit's writers and reviewers (as its PR body recorded them and as sessions and review
-- rounds observed them), their finder, and their fix, which may be in another repository.
CREATE OR REPLACE VIEW v_escaped_bugs AS
WITH
	writers AS (
		SELECT repository, number, groupUniqArray(CAST((harness, assumeNotNull(model), assumeNotNull(effort)), 'Tuple(harness String, model String, effort String)')) AS writers
		FROM v_session_pulls
		WHERE role = 'implementing' AND model IS NOT NULL
		GROUP BY repository, number
	),
	reviewers AS (
		SELECT repository, number, groupUniqArrayIf(CAST((harness, model, effort), 'Tuple(harness String, model String, effort String)'), seat != 'shadow') AS reviewers
		FROM review_rounds FINAL
		GROUP BY repository, number
	),
	fix_spend AS (
		SELECT repository, number, sum(cost) AS cost FROM v_session_pulls GROUP BY repository, number
	)
SELECT
	b.repository AS culprit_repository, nullIf(b.culprit, 0) AS culprit, nullIf(c.title, '') AS culprit_title,
	nullIf(c.author, '') AS culprit_author, b.culprit_merged AS culprit_merged, b.culprit_tier AS culprit_tier,
	b.culprit_size AS culprit_size, b.culprit_writers AS recorded_writers, b.culprit_reviewers AS recorded_reviewers,
	w.writers AS session_writers, r.reviewers AS round_reviewers,
	b.fix_repository AS fix_repository, nullIf(b.fix, 0) AS fix, nullIf(b.incident, '') AS incident,
	b.found AS found, b.reviewer AS finder_reviewer, b.severity AS severity,
	b.replaces_repository AS replaces_repository, b.replaces AS replaces, b.at AS found_at,
	if(b.culprit_merged IS NULL, NULL, dateDiff('second', b.culprit_merged, b.at) / 86400) AS days_to_find,
	if(b.fix = 0, NULL, s.cost) AS fix_cost,
	toBool(b.fix != 0 AND b.fix_repository != b.repository) AS cross_repository
FROM breakages AS b FINAL
LEFT JOIN pulls AS c FINAL ON c.repository = b.repository AND c.number = b.culprit
LEFT JOIN writers AS w ON w.repository = b.repository AND w.number = b.culprit
LEFT JOIN reviewers AS r ON r.repository = b.repository AND r.number = b.culprit
LEFT JOIN fix_spend AS s ON s.repository = b.fix_repository AND s.number = b.fix
COMMENT 'Breakages joined to culprit writers/reviewers (recorded and observed), finder, and fix';

-- Each host's hourly utilization, pressure, gate and admission waits, cache savings, and GitHub quota headroom (the
-- lowest remaining share any of its samples that hour reported).
CREATE OR REPLACE VIEW v_host_health AS
WITH
	quota AS (
		SELECT host, toStartOfHour(at) AS hour,
			minIfOrNull((limit - used) / limit, resource = 'core') AS core_headroom,
			minIfOrNull((limit - used) / limit, resource = 'graphql') AS graphql_headroom
		FROM quota_samples FINAL
		GROUP BY host, hour
	),
	requests AS (
		SELECT host, hour, sum(requests) AS requests FROM quota_requests FINAL GROUP BY host, hour
	),
	caches AS (
		SELECT host, hour, sum(hits) AS cache_hits, sum(misses) AS cache_misses, sum(saved_ms) AS cache_saved_ms
		FROM cache_savings FINAL
		GROUP BY host, hour
	)
SELECT
	h.host AS host, h.hour AS hour, h.cores AS cores, h.memory_bytes AS memory_bytes,
	h.cpu_ms / nullIf(h.cores * 3600000, 0) AS cpu_utilization,
	h.memory_avg_bytes / nullIf(h.memory_bytes, 0) AS memory_utilization,
	h.memory_peak_bytes / nullIf(h.memory_bytes, 0) AS memory_peak_utilization,
	h.psi_cpu_ms / 3600000 AS psi_cpu, h.psi_memory_ms / 3600000 AS psi_memory, h.psi_io_ms / 3600000 AS psi_io,
	h.gate_runs AS gate_runs, h.gate_queue_ms AS gate_queue_ms, h.gate_run_ms AS gate_run_ms,
	h.gate_queue_ms / nullIf(h.gate_runs, 0) AS gate_queue_ms_per_run,
	h.admit_waits AS admit_waits, h.admit_wait_ms AS admit_wait_ms,
	c.cache_hits AS cache_hits, c.cache_misses AS cache_misses, c.cache_saved_ms AS cache_saved_ms,
	q.core_headroom AS core_headroom, q.graphql_headroom AS graphql_headroom, r.requests AS github_requests
FROM host_metrics AS h FINAL
LEFT JOIN quota AS q ON q.host = h.host AND q.hour = h.hour
LEFT JOIN requests AS r ON r.host = h.host AND r.hour = h.hour
LEFT JOIN caches AS c ON c.host = h.host AND c.hour = h.hour
COMMENT 'Hourly per-host utilization, gate wait, cache savings, and GitHub quota headroom';
