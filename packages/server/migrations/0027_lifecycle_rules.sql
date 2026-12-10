-- Three factory metrics over data already ingested: each PR's wall-clock lifecycle, PR escapes after a tiebreaker
-- dismissed a finding on them, and a comparison across Quest builds (`rules_version`). Plain views, as 0023 explains,
-- each naming v_landed, v_breakages, and v_priced_sessions (or sessions) at most once, as 0024 explains: where two
-- parts need one source, it is read once and its rows gathered into arrays the parts unpack.

-- Each PR's lifecycle from its claim to its merge. The sequential stages run between observed instants: the earliest
-- implementing session's start (claim), the PR's opening, its reviewer seats' first start and last end (else, for the
-- start alone, its first GitHub review), the start of the merge queue attempt that landed it (its first entry after
-- its last drop), and its landing as v_landed trusts it. Each stage is null when either instant is unobserved and zero
-- when they arrive out of order. Overlapping measured waits sit beside them: iterating sessions' time, answer waits of
-- decisions answered by the landing, and agents' person and merge-queue waits from sessions that measured their waits
-- (a sender that could not read them sends none, and a row stored before timing existed has none).
-- review_runs.ingested_at is no review time: the R2 backfill shifts it back a century and a resend overwrites it.
CREATE OR REPLACE VIEW ui_pr_lifecycle AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(a, b) -> toUInt64(if(dateDiff('millisecond', a, b) < 0, 0, dateDiff('millisecond', a, b))) AS span,
reviewed AS (
	SELECT harness, session, groupUniqArray((id, unresolved, number)) AS keys
	FROM v_review_rounds GROUP BY harness, session
),
-- Each session once, under each PR it worked on and each PR its rounds reviewed, `reviewing` marking the latter.
worked AS (
	SELECT id, unresolved, number,
		minOrNullIf(start, NOT reviewing AND role = 'implementing') AS claimed_at,
		sumOrNullIf(duration_ms, NOT reviewing AND role = 'iterating') AS iterate_ms,
		sumOrNullIf(person, NOT reviewing AND measured) AS person_wait_ms,
		sumOrNullIf(queue, NOT reviewing AND measured) AS queue_wait_ms,
		minOrNullIf(start, reviewing) AS review_started_at, maxOrNullIf(end, reviewing) AS review_ended_at
	FROM (
		SELECT tupleElement(key, 1) AS reviewing, tupleElement(key, 2) AS id, tupleElement(key, 3) AS unresolved,
			tupleElement(key, 4) AS number, start, end, duration_ms, role,
			tupleElement(timing, 'wait_ms') IS NOT NULL AS measured,
			tupleElement(timing, 'waits_by_kind_ms')['person'] AS person,
			tupleElement(timing, 'waits_by_kind_ms')['merge-queue'] AS queue
		FROM (
			SELECT s.start AS start, s.end AS end, s.duration_ms AS duration_ms, s.role AS role, s.timing AS timing,
				if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS own,
				arrayConcat(arrayMap(n -> (false, own, if(own = 0, s.repository, ''), n), s.pulls),
					arrayMap(k -> (true, tupleElement(k, 1), tupleElement(k, 2), tupleElement(k, 3)), r.keys)) AS keys
			FROM sessions AS s FINAL
			LEFT JOIN reviewed AS r ON r.harness = s.harness AND r.session = s.session
		) ARRAY JOIN keys AS key
	)
	GROUP BY id, unresolved, number
), events AS (
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, number, toNullable(min(at)) AS reviewed_at
	FROM pull_events FINAL WHERE event = 'pull_request_review'
	GROUP BY id, unresolved, number
), decided AS (
	-- `at` is when the person answered, `answer_ms` how long they took.
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, assumeNotNull(number) AS number,
		groupArray((at, assumeNotNull(answer_ms))) AS answers
	FROM decisions FINAL WHERE number IS NOT NULL AND answer_ms IS NOT NULL
	GROUP BY id, unresolved, number
), queued AS (
	SELECT id, unresolved, number,
		minOrNullIf(at, state IN ('queued', 'testing') AND ifNull(at > dropped_at, true)) AS queued_at
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, state, at,
			maxOrNullIf(at, state = 'dropped') OVER (PARTITION BY id, unresolved, number) AS dropped_at
		FROM queue_events FINAL
	)
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
)
SELECT repository, repository_id, number, title, state, claimed_at, opened_at, review_started_at, review_ended_at, queued_at,
	merged_at,
	span(claimed_at, opened_at) AS claim_ms,
	span(opened_at, review_started_at) AS implement_ms,
	span(review_started_at, review_ended_at) AS review_ms,
	span(coalesce(review_ended_at, review_started_at), coalesce(queued_at, merged_at)) AS post_review_ms,
	span(queued_at, merged_at) AS queue_ms,
	span(least(coalesce(claimed_at, opened_at), opened_at), merged_at) AS total_ms,
	iterate_ms,
	if(empty(answered), NULL, arraySum(a -> tupleElement(a, 2), answered)) AS decision_wait_ms,
	person_wait_ms, queue_wait_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
		p.state AS state, w.claimed_at AS claimed_at, toNullable(p.opened_at) AS opened_at,
		coalesce(w.review_started_at, e.reviewed_at) AS review_started_at, w.review_ended_at AS review_ended_at,
		q.queued_at AS queued_at, l.landed_at AS merged_at,
		w.iterate_ms AS iterate_ms, w.person_wait_ms AS person_wait_ms, w.queue_wait_ms AS queue_wait_ms,
		arrayFilter(a -> l.landed_at IS NULL OR tupleElement(a, 1) <= assumeNotNull(l.landed_at), d.answers) AS answered
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN worked AS w ON w.id = p.repository_id AND w.unresolved = p.unresolved AND w.number = p.number
	LEFT JOIN events AS e ON e.id = p.repository_id AND e.unresolved = p.unresolved AND e.number = p.number
	LEFT JOIN decided AS d ON d.id = p.repository_id AND d.unresolved = p.unresolved AND d.number = p.number
	LEFT JOIN queued AS q ON q.id = p.repository_id AND q.unresolved = p.unresolved AND q.number = p.number
	LEFT JOIN landed AS l ON l.id = p.repository_id AND l.unresolved = p.unresolved AND l.number = p.number
)
COMMENT 'Dashboard: each PR''s lifecycle instants, sequential stage durations (null when unobserved), and overlapping waits';

-- Each finding a tiebreaker dismissed, once per escaped bug later found in its PR, or once with no bug. A match is an
-- inspection candidate, not a proven false dismissal: a breakage names its culprit PR, not the finding or path. Each
-- run's latest post counts, as in ui_pr_disputes. A dismissal of a finding the tiebreaker judged irreversible never
-- closed it, since only the maintainer may, so it is left out. A bug counts once found after the PR landed, or when its
-- landing is not on record; it escaped within 7 days when found within 7 days of a landing at least 7 days old.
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
		AND NOT JSONExtractBool(d, 'ruling', 'irreversible')
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	-- Nullable fields, so a dismissal whose PR has no escape keeps one row of nulls.
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, culprit AS number,
		groupArray((toNullable(at), toNullable(found), toNullable(reviewer), toNullable(fix_repository), nullIf(fix, 0))) AS bugs
	FROM v_breakages WHERE culprit != 0 AND at <= now64(3)
	GROUP BY id, unresolved, number
)
SELECT multiIf(id = 0, posted, mapContains(names, id), names[id],
		holders[posted] IN (0, id), posted, concat(posted, ' (id ', toString(id), ')')) AS repository,
	number, head, run, round_id, finding, seat, raising_model, peer_model, tiebreaker_model, path, title, reason, landed_at,
	toBool(ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)) AS mature,
	tupleElement(bug, 1) AS found_at,
	toBool(mature AND ifNull(found_at <= landed_at + INTERVAL 7 DAY, false)) AS escaped_7d,
	tupleElement(bug, 2) AS found, tupleElement(bug, 3) AS finder_reviewer,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url,
	if(tupleElement(bug, 5) IS NULL OR position(assumeNotNull(tupleElement(bug, 4)), ' ') != 0, NULL,
		concat('https://github.com/', assumeNotNull(tupleElement(bug, 4)), '/pull/', toString(tupleElement(bug, 5)))) AS fix_url
FROM (
	SELECT x.id AS id, x.posted AS posted, x.number AS number, x.head AS head, x.run AS run, x.round_id AS round_id,
		x.finding AS finding, nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model,
		x.peer_model AS peer_model, x.tiebreaker_model AS tiebreaker_model, x.path AS path, x.title AS title,
		x.reason AS reason, l.landed_at AS landed_at,
		arrayFilter(b -> ifNull(tupleElement(b, 1) >= l.landed_at, true), e.bugs) AS escapes
	FROM dismissed AS x
	LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
		AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
	LEFT JOIN landed AS l ON l.id = x.id AND l.unresolved = x.unresolved AND l.number = x.number
	LEFT JOIN bugs AS e ON e.id = x.id AND e.unresolved = x.unresolved AND e.number = x.number
) LEFT ARRAY JOIN escapes AS bug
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
-- Each PR's sessions: the build its landing counts under, and each session's share as (build, cost, complete, session,
-- start).
prs AS (
	SELECT id, unresolved, number, any(posted) AS seen,
		argMaxIf(version, start, role IN ('implementing', 'iterating')) AS writer,
		groupArray((version, cost, cost_complete, (harness, session), start)) AS shares
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, repository AS posted, number, build(rules_version) AS version, role,
			start, cost / length(pulls) AS cost, cost_complete, harness, session
		FROM v_priced_sessions ARRAY JOIN pulls AS number
	)
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, culprit AS number, groupArray(at) AS found
	FROM v_breakages WHERE culprit != 0
	GROUP BY id, unresolved, number
),
-- Each PR's landing, under its writer's build, and its sessions' shares, under theirs, as one item each:
-- (build, landed, mature, escaped, share, cost, complete, session, start), the last four set only for a share.
items AS (
	SELECT id, unresolved, number, seen, tupleElement(item, 1) AS version, tupleElement(item, 2) AS merged,
		tupleElement(item, 3) AS mature, tupleElement(item, 4) AS escaped, tupleElement(item, 5) AS share,
		tupleElement(item, 6) AS cost, tupleElement(item, 7) AS complete, tupleElement(item, 8) AS session,
		tupleElement(item, 9) AS start
	FROM (
		SELECT if(l.landed_at IS NULL, p.id, l.id) AS id, if(l.landed_at IS NULL, p.unresolved, l.unresolved) AS unresolved,
			if(l.landed_at IS NULL, p.number, l.number) AS number, if(l.landed_at IS NULL, p.seen, l.shown) AS seen,
			ifNull(l.landed_at <= now64(3) - INTERVAL 7 DAY, false) AS ripe,
			arrayConcat(
				if(ifNull(l.landed_at <= now64(3), false),
					[(build(p.writer), true, ripe,
						ripe AND arrayExists(t -> t BETWEEN assumeNotNull(l.landed_at) AND assumeNotNull(l.landed_at) + INTERVAL 7 DAY, b.found),
						false, 0::Float64, true, ('', ''), CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))'))],
					[]),
				arrayMap(s -> (tupleElement(s, 1), false, false, false, true, tupleElement(s, 2), tupleElement(s, 3),
					tupleElement(s, 4), toNullable(tupleElement(s, 5))), p.shares)) AS list
		FROM landed AS l
		FULL OUTER JOIN prs AS p ON p.id = l.id AND p.unresolved = l.unresolved AND p.number = l.number
		LEFT JOIN bugs AS b ON b.id = l.id AND b.unresolved = l.unresolved AND b.number = l.number
	) ARRAY JOIN list AS item
), spend AS (
	SELECT id, unresolved, any(seen) AS seen, version, minIf(start, share) AS first_seen,
		countIf(merged) AS merged, countIf(mature) AS mature, countIf(escaped) AS escapes,
		uniqExactIf(number, share) AS spent_prs, sum(cost) AS spend,
		uniqExactIf(session, share AND NOT complete) AS incomplete_sessions
	FROM items GROUP BY id, unresolved, version
), runs AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository AS posted, number, head, run, build(rules_version) AS version
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
),
-- Each settled finding's latest outcome, by the repository ID its post carried, else the one its name resolved to when
-- it was read, so an outcome posted under a name the repository has since changed still meets its round.
outcomes AS (
	SELECT id, unresolved, number, harness, session, round, countIf(outcome NOT IN ('', 'superseded')) AS settled,
		countIf(outcome = 'refuted') AS refuted
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, harness, session, round, finding,
			argMax(outcome, ingested_at) AS outcome
		FROM finding_outcomes FINAL
		GROUP BY id, unresolved, number, harness, session, round, finding
	)
	GROUP BY id, unresolved, number, harness, session, round
), reviews AS (
	SELECT r.id AS id, r.unresolved AS unresolved, any(r.posted) AS seen, r.version AS version,
		uniqExact(r.number) AS reviewed_prs, countIf(rr.seat NOT IN ('', 'shadow')) AS rounds, sum(o.settled) AS settled,
		sum(o.refuted) AS refuted
	FROM runs AS r
	LEFT JOIN v_review_rounds AS rr ON rr.id = r.id AND rr.unresolved = r.unresolved AND rr.number = r.number
		AND rr.head = r.head AND rr.run = r.run
	LEFT JOIN outcomes AS o ON o.id = rr.id AND o.unresolved = rr.unresolved AND o.number = rr.number
		AND o.harness = rr.harness AND o.session = rr.session AND o.round = rr.round
	GROUP BY id, unresolved, version
)
SELECT multiIf(id = 0, unresolved, mapContains(names, id), names[id],
		holders[any(seen)] IN (0, id), any(seen), concat(any(seen), ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, version AS rules_version, minOrNull(first) AS first_seen, sum(merged_prs) AS merged_prs,
	sum(mature_prs) AS mature_prs, sum(escaped_prs) AS escaped_prs, sum(reviewed) AS reviewed_prs, sum(review_rounds) AS rounds,
	sum(settled_findings) AS settled, sum(refuted_findings) AS refuted, sum(prs) AS spent_prs, sum(cost) AS spend_usd,
	sum(incomplete) AS incomplete_sessions
FROM (
	SELECT id, unresolved, seen, version, first_seen AS first, merged AS merged_prs, mature AS mature_prs,
		escapes AS escaped_prs, 0 AS reviewed, 0 AS review_rounds, 0 AS settled_findings, 0 AS refuted_findings,
		spent_prs AS prs, spend AS cost, incomplete_sessions AS incomplete
	FROM spend
	UNION ALL SELECT id, unresolved, seen, version, NULL, 0, 0, 0, reviewed_prs, rounds, settled, refuted, 0, 0, 0 FROM reviews
)
GROUP BY id, unresolved, version
COMMENT 'Dashboard: lifetime landed, 7-day mature and escaped, reviewed, review round, settled and refuted finding, and spent PR counts and spend per repository and Quest build (rules_version)';
