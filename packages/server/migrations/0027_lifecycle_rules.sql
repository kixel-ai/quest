-- Three factory metrics over data already ingested: each PR's wall-clock lifecycle, PR escapes after a tiebreaker
-- dismissed a finding on them, and a comparison across Quest builds (`rules_version`). Plain views, as 0023 explains,
-- each naming v_breakages at most once, as 0024 explains.

-- Each PR's lifecycle from its claim to its merge. The sequential stages run between observed instants: the earliest
-- implementing session's start (claim), the PR's opening, its reviewer seats' first start and last end (else, for the
-- start alone, its first GitHub review), its first merge queue entry, and its merge (else its queue landing). Each stage
-- is null when either instant is unobserved and zero when they arrive out of order. Overlapping measured waits sit
-- beside them: iterating sessions' time, decision answer waits, and agents' person and merge-queue waits.
-- review_runs.ingested_at is no review time: the R2 backfill shifts it back a century and a resend overwrites it.
CREATE OR REPLACE VIEW ui_pr_lifecycle AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(a, b) -> toUInt64(if(dateDiff('millisecond', a, b) < 0, 0, dateDiff('millisecond', a, b))) AS span,
worked AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number,
		minOrNullIf(start, role = 'implementing') AS claimed_at,
		sumOrNullIf(duration_ms, role = 'iterating') AS iterate_ms,
		toNullable(sum(person_wait_ms)) AS person_wait_ms, toNullable(sum(merge_queue_wait_ms)) AS queue_wait_ms
	FROM v_priced_sessions ARRAY JOIN pulls AS number
	GROUP BY id, unresolved, number
), reviewed AS (
	SELECT r.id AS id, r.unresolved AS unresolved, r.number AS number,
		toNullable(min(s.start)) AS started_at, toNullable(max(s.end)) AS ended_at
	FROM (SELECT DISTINCT id, unresolved, number, harness, session FROM v_review_rounds) AS r
	INNER JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
	GROUP BY id, unresolved, number
), events AS (
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, number, toNullable(min(at)) AS reviewed_at
	FROM pull_events FINAL WHERE event = 'pull_request_review'
	GROUP BY id, unresolved, number
), decided AS (
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, assumeNotNull(number) AS number, sumOrNull(answer_ms) AS decision_wait_ms
	FROM decisions FINAL WHERE number IS NOT NULL AND answer_ms IS NOT NULL
	GROUP BY id, unresolved, number
), queued AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number,
		minOrNullIf(at, state IN ('queued', 'testing')) AS queued_at, minOrNullIf(at, state = 'landed') AS landed_at
	FROM queue_events FINAL
	GROUP BY id, unresolved, number
)
SELECT repository, repository_id, number, title, state, claimed_at, opened_at, review_started_at, review_ended_at, queued_at,
	merged_at,
	span(claimed_at, opened_at) AS claim_ms,
	span(opened_at, review_started_at) AS implement_ms,
	span(review_started_at, review_ended_at) AS review_ms,
	span(coalesce(review_ended_at, review_started_at), coalesce(queued_at, merged_at)) AS post_review_ms,
	span(queued_at, merged_at) AS queue_ms,
	span(least(coalesce(claimed_at, opened_at), opened_at), merged_at) AS total_ms,
	iterate_ms, decision_wait_ms, person_wait_ms, queue_wait_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
		p.state AS state, w.claimed_at AS claimed_at, toNullable(p.opened_at) AS opened_at,
		coalesce(r.started_at, e.reviewed_at) AS review_started_at, r.ended_at AS review_ended_at,
		q.queued_at AS queued_at, coalesce(p.merged_at, q.landed_at) AS merged_at,
		w.iterate_ms AS iterate_ms, d.decision_wait_ms AS decision_wait_ms, w.person_wait_ms AS person_wait_ms,
		w.queue_wait_ms AS queue_wait_ms
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN worked AS w ON w.id = p.repository_id AND w.unresolved = p.unresolved AND w.number = p.number
	LEFT JOIN reviewed AS r ON r.id = p.repository_id AND r.unresolved = p.unresolved AND r.number = p.number
	LEFT JOIN events AS e ON e.id = p.repository_id AND e.unresolved = p.unresolved AND e.number = p.number
	LEFT JOIN decided AS d ON d.id = p.repository_id AND d.unresolved = p.unresolved AND d.number = p.number
	LEFT JOIN queued AS q ON q.id = p.repository_id AND q.unresolved = p.unresolved AND q.number = p.number
)
COMMENT 'Dashboard: each PR''s lifecycle instants, sequential stage durations (null when unobserved), and overlapping waits';

-- Each finding a tiebreaker dismissed, once per escaped bug later found in its PR, or once with no bug. A match is an
-- inspection candidate, not a proven false dismissal: a breakage names its culprit PR, not the finding or path. Each
-- run's latest post counts, as in ui_pr_disputes. A bug counts once found after the PR landed, or when its landing is
-- not on record; it escaped within 7 days when found within 7 days of a landing at least 7 days old.
CREATE OR REPLACE VIEW ui_tiebreaker_escapes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
runs AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
), dismissed AS (
	SELECT id, unresolved, repository AS posted, number, toString(head) AS head, run,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		JSONExtractString(d, 'path') AS path, JSONExtractString(d, 'title') AS title,
		JSONExtractString(d, 'peer', 'model') AS peer_model, JSONExtractString(d, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(d, 'ruling', 'reason') AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') = 'dismiss'
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), escapes AS (
	SELECT b.repository_id AS id, if(b.repository_id = 0, b.repository, '') AS unresolved, b.culprit AS number,
		b.at AS found_at, b.found AS found, b.reviewer AS finder_reviewer, b.fix_repository AS fix_repository,
		nullIf(b.fix, 0) AS fix,
		toBool(l.landed_at IS NOT NULL AND b.at <= l.landed_at + INTERVAL 7 DAY) AS within_7d
	FROM v_breakages AS b
	LEFT JOIN (SELECT id, unresolved, number, toNullable(landed_at) AS landed_at FROM landed) AS l
		ON l.id = b.repository_id AND l.unresolved = if(b.repository_id = 0, b.repository, '') AND l.number = b.culprit
	WHERE b.culprit != 0 AND b.at <= now64(3) AND (l.landed_at IS NULL OR b.at >= l.landed_at)
)
SELECT multiIf(x.id = 0, x.posted, mapContains(names, x.id), names[x.id],
		holders[x.posted] IN (0, x.id), x.posted, concat(x.posted, ' (id ', toString(x.id), ')')) AS repository,
	x.number AS number, x.head AS head, x.run AS run, x.round_id AS round_id, x.finding AS finding,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, x.peer_model AS peer_model,
	x.tiebreaker_model AS tiebreaker_model, x.path AS path, x.title AS title, x.reason AS reason,
	l.landed_at AS landed_at, toBool(ifNull(l.landed_at <= now64(3) - INTERVAL 7 DAY, false)) AS mature,
	e.found_at AS found_at, toBool(mature AND ifNull(e.within_7d, false)) AS escaped_7d,
	e.found AS found, e.finder_reviewer AS finder_reviewer,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(x.number)), NULL) AS pr_url,
	if(e.fix IS NULL OR position(e.fix_repository, ' ') != 0, NULL,
		concat('https://github.com/', e.fix_repository, '/pull/', toString(e.fix))) AS fix_url
FROM dismissed AS x
LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
	AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
LEFT JOIN (SELECT id, unresolved, number, toNullable(landed_at) AS landed_at FROM landed) AS l
	ON l.id = x.id AND l.unresolved = x.unresolved AND l.number = x.number
LEFT JOIN (SELECT *, toNullable(found_at) AS found_at FROM escapes) AS e
	ON e.id = x.id AND e.unresolved = x.unresolved AND e.number = x.number
COMMENT 'Dashboard: tiebreaker-dismissed findings, each joined to the escaped bugs later found in its PR as inspection candidates';

-- Lifetime counts per repository and Quest build (`rules_version`), each attributed to the build its own rows recorded:
-- a landed PR to its latest writing (implementing or iterating) session's, review rounds and settled finding outcomes to
-- their run's, and spend to each session's. A blank or missing build, as older posts carry, reads as `unknown`. Counts
-- add across repositories, so a reader derives rates from their sums. As in v_model_cells, a PR escaped within 7 days
-- when a breakage was found within 7 days of a landing at least 7 days old.
CREATE OR REPLACE VIEW ui_rules_deltas AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	v -> coalesce(nullIf(v, ''), 'unknown') AS build,
shares AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository AS posted, number, build(rules_version) AS version, role, start,
		cost / length(pulls) AS cost, cost_complete
	FROM v_priced_sessions ARRAY JOIN pulls AS number
), spend AS (
	SELECT id, unresolved, any(posted) AS seen, version, uniqExact(number) AS spent_prs, sum(cost) AS spend,
		countIf(NOT cost_complete) AS incomplete_sessions, min(start) AS first_seen
	FROM shares GROUP BY id, unresolved, version
), writers AS (
	SELECT id, unresolved, number, argMax(version, start) AS version
	FROM shares WHERE role IN ('implementing', 'iterating')
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, number,
		min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), escaped AS (
	SELECT DISTINCT l.id AS id, l.unresolved AS unresolved, l.number AS number FROM v_breakages AS b
	INNER JOIN landed AS l ON l.id = b.repository_id AND l.unresolved = if(b.repository_id = 0, b.repository, '')
		AND l.number = b.culprit
	WHERE b.culprit != 0 AND b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY
), merges AS (
	SELECT l.id AS id, l.unresolved AS unresolved, any(l.shown) AS seen, build(w.version) AS version, count() AS merged,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY AND (l.id, l.unresolved, l.number) IN escaped) AS escapes
	FROM landed AS l
	LEFT JOIN writers AS w ON w.id = l.id AND w.unresolved = l.unresolved AND w.number = l.number
	WHERE l.landed_at <= now64(3)
	GROUP BY id, unresolved, version
), runs AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository AS posted, number, head, run, build(rules_version) AS version
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
), outcomes AS (
	SELECT repository, number, harness, session, round, countIf(outcome NOT IN ('', 'superseded')) AS settled,
		countIf(outcome = 'refuted') AS refuted
	FROM v_finding_outcomes GROUP BY repository, number, harness, session, round
), reviews AS (
	SELECT r.id AS id, r.unresolved AS unresolved, any(r.posted) AS seen, r.version AS version,
		uniqExact(r.number) AS reviewed_prs, countIf(rr.seat NOT IN ('', 'shadow')) AS rounds, sum(o.settled) AS settled,
		sum(o.refuted) AS refuted
	FROM runs AS r
	LEFT JOIN v_review_rounds AS rr ON rr.id = r.id AND rr.unresolved = r.unresolved AND rr.number = r.number
		AND rr.head = r.head AND rr.run = r.run
	LEFT JOIN outcomes AS o ON o.repository = rr.repository AND o.number = rr.number AND o.harness = rr.harness
		AND o.session = rr.session AND o.round = rr.round
	GROUP BY id, unresolved, version
)
SELECT multiIf(id = 0, unresolved, mapContains(names, id), names[id],
		holders[any(seen)] IN (0, id), any(seen), concat(any(seen), ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, version AS rules_version, minOrNull(first) AS first_seen, sum(merged) AS merged_prs,
	sum(mature) AS mature_prs, sum(escapes) AS escaped_prs, sum(reviewed) AS reviewed_prs, sum(review_rounds) AS rounds,
	sum(settled_findings) AS settled, sum(refuted_findings) AS refuted, sum(prs) AS spent_prs, sum(cost) AS spend_usd,
	sum(incomplete) AS incomplete_sessions
FROM (
	SELECT id, unresolved, seen, version, toNullable(first_seen) AS first, 0 AS merged, 0 AS mature, 0 AS escapes,
		0 AS reviewed, 0 AS review_rounds, 0 AS settled_findings, 0 AS refuted_findings, spent_prs AS prs, spend AS cost,
		incomplete_sessions AS incomplete
	FROM spend
	UNION ALL SELECT id, unresolved, seen, version, NULL, merged, mature, escapes, 0, 0, 0, 0, 0, 0, 0 FROM merges
	UNION ALL SELECT id, unresolved, seen, version, NULL, 0, 0, 0, reviewed_prs, rounds, settled, refuted, 0, 0, 0 FROM reviews
)
GROUP BY id, unresolved, version
COMMENT 'Dashboard: lifetime landed, 7-day mature and escaped, reviewed, review round, settled and refuted finding, and spent PR counts and spend per repository and Quest build (rules_version)';
