-- Each PR's lifecycle from its claim to its merge. The sequential stages run between observed instants: the earliest
-- implementing session's start (claim), the PR's opening, its reviewer seats' first start and last end (else, for the
-- start alone, its first GitHub review), the start of the merge queue attempt that landed it (its first entry at or
-- after its last drop, which a requeue can share), and its landing as v_landed trusts it. Each stage is null when
-- either instant is unobserved and zero when they arrive out of order. Overlapping measured waits sit beside them:
-- iterating sessions' time (less sub-agents', which run within their iterating parent's), answer waits of decisions
-- answered by the landing, and agents' person and merge-queue waits from sessions that measured their waits (a sender
-- that could not read them sends none, and a row stored before timing existed has none).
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
		sumOrNullIf(duration_ms, NOT reviewing AND role = 'iterating' AND NOT nested) AS iterate_ms,
		sumOrNullIf(person, NOT reviewing AND measured) AS person_wait_ms,
		sumOrNullIf(queue, NOT reviewing AND measured) AS queue_wait_ms,
		minOrNullIf(start, reviewing) AS review_started_at, maxOrNullIf(greatest(start, end), reviewing) AS review_ended_at,
		-- Union wall time across parallel seats, but count both seats in the compute total.
		toUInt64(intervalLengthSumOrNullIf(toUnixTimestamp64Milli(start), toUnixTimestamp64Milli(greatest(start, end)), reviewing)) AS review_active_ms,
		sumOrNullIf(duration_ms, reviewing) AS review_session_ms
	FROM (
		SELECT tupleElement(key, 1) AS reviewing, tupleElement(key, 2) AS id, tupleElement(key, 3) AS unresolved,
			tupleElement(key, 4) AS number, start, end, duration_ms, role,
			tupleElement(timing, 'wait_ms') IS NOT NULL AS measured,
			tupleElement(timing, 'waits_by_kind_ms')['person'] AS person,
			tupleElement(timing, 'waits_by_kind_ms')['merge-queue'] AS queue,
			-- A sub-agent with no skill of its own inherits its parent's role and PRs, and runs within the parent's time.
			has(groupArrayIf((harness, session), NOT reviewing AND role = 'iterating')
				OVER (PARTITION BY id, unresolved, number), (harness, ifNull(parent, ''))) AS nested
		FROM (
			SELECT s.harness AS harness, s.session AS session, s.parent AS parent, s.start AS start, s.end AS end,
				s.duration_ms AS duration_ms, s.role AS role, s.timing AS timing,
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
	-- `at` is when the person answered, `answer_ms` how long they took. Questions batched into one dialog share its
	-- wall-clock wait, so each dialog counts once at its latest answer and longest wait; a question with no dialog
	-- counts alone. An answer implies a surfaced decision, so the ordinal alone tells a session's dialogless ones apart.
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= answered_at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, number, groupArray((answered_at, wait_ms)) AS answers
	FROM (
		SELECT repository, assumeNotNull(number) AS number, max(at) AS answered_at,
			max(assumeNotNull(answer_ms)) AS wait_ms
		FROM decisions FINAL WHERE number IS NOT NULL AND answer_ms IS NOT NULL
		GROUP BY repository, number, harness, session, dialog_id, if(dialog_id IS NULL, ordinal, 0)
	)
	GROUP BY id, unresolved, number
), queued AS (
	SELECT id, unresolved, number,
		minOrNullIf(at, state IN ('queued', 'testing') AND ifNull(at >= dropped_at, true)) AS queued_at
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
	review_active_ms, review_session_ms, if(review_ms IS NULL, NULL, toUInt64(greatest(0, review_ms - review_active_ms))) AS review_gap_ms,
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
		w.review_active_ms AS review_active_ms, w.review_session_ms AS review_session_ms,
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

-- No reliable clock on review posts. Fold each round and its run outcome into its seat's session.
-- Roundless runs and rounds without session telemetry have no timeline instant.
CREATE OR REPLACE VIEW ui_pr_timeline AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(name, instant) -> tupleElement(arrayLast(x -> tupleElement(x, 1) <= instant, aliases[name]), 2) AS resolve,
rounds AS (
	SELECT r.harness AS harness, r.session AS session, r.id AS id, r.unresolved AS unresolved, r.number AS number,
		arrayStringConcat(arraySort(groupArray(concat(r.seat, ' round ', toString(r.round), ' ', u.outcome,
			', score ', ifNull(toString(r.score), '—'), ', ', toString(r.findings), ' findings'))), '; ') AS summary
	FROM v_review_rounds AS r
	LEFT JOIN v_review_runs AS u ON (r.id, r.unresolved, r.number, r.head, r.run) = (u.id, u.unresolved, u.number, u.head, u.run)
	GROUP BY r.harness, r.session, r.id, r.unresolved, r.number
), reviewed AS (
	SELECT harness, session, groupArray((id, unresolved, number)) AS reviewed_keys, groupArray(summary) AS summaries
	FROM rounds GROUP BY harness, session
), events AS (
	SELECT tupleElement(k, 1) AS id, if(id = 0, tupleElement(k, 2), posted) AS seen,
		tupleElement(k, 3) AS number, 'session' AS kind, start AS at, greatest(start, end) AS end_at, duration_ms,
		concat(harness, ' ', ifNull(model, ''), ' ', ifNull(effort, '')) AS actor, role AS status,
		concat(session, ' · ', if(complete, '', '≥'), '$', toString(round(cost, 4)),
			' · waits ', if(tupleElement(timing, 'wait_ms') IS NULL, 'unknown',
				concat(toString(assumeNotNull(tupleElement(timing, 'wait_ms'))), ' ms ',
					arrayStringConcat(arrayMap(kind -> concat(kind, ' ', toString(by_kind[kind]), ' ms'),
						arraySort(mapKeys(by_kind))), ', '))),
			' ', summaries[indexOf(reviewed_keys, k)]) AS detail
	FROM (
		SELECT s.harness AS harness, s.session AS session, s.start AS start, s.end AS end, s.duration_ms AS duration_ms,
			s.model AS model, s.effort AS effort, s.role AS role, s.complete AS complete, s.cost AS cost, s.timing AS timing,
			tupleElement(s.timing, 'waits_by_kind_ms') AS by_kind, s.repository AS posted,
			r.reviewed_keys AS reviewed_keys, r.summaries AS summaries,
			if(s.repository_id != 0, s.repository_id, resolve(s.repository, s.named_at)) AS own,
			arrayDistinct(arrayConcat(arrayMap(n -> (own, if(own = 0, s.repository, ''), n), s.pulls), r.reviewed_keys)) AS keys
		FROM sessions AS s FINAL LEFT JOIN reviewed AS r ON s.harness = r.harness AND s.session = r.session
	) ARRAY JOIN keys AS k
	UNION ALL
	SELECT if(s.repository_id != 0, s.repository_id, resolve(s.repository, s.named_at)), s.repository, n,
		'gate', g.start, g.end, toUInt64(greatest(0, dateDiff('millisecond', g.start, g.end))), g.host,
		if(g.cancelled, 'cancelled', concat('exit ', toString(g.exit))),
		concat(g.command, ' · admission ', toString(greatest(0, dateDiff('millisecond', g.start, ifNull(g.admitted, g.end)))), ' ms')
	FROM host_gate_runs AS g FINAL
	INNER JOIN (SELECT harness, session, repository_id, repository, named_at, arrayJoin(arrayDistinct(pulls)) AS n FROM sessions FINAL) AS s
		ON g.harness = s.harness AND g.session = s.session
	WHERE g.repository IS NULL OR g.repository = s.repository
	UNION ALL
	-- One row per question, its `duration_ms` the answer wait, which questions batched into one dialog share. The recorded
	-- instant is the answer.
	SELECT resolve(repository, at), repository, assumeNotNull(number), 'decision', at, NULL, answer_ms, model,
		if(surfaced, ifNull(answer, 'asked'), 'unasked'), title
	FROM decisions FINAL WHERE number IS NOT NULL
	UNION ALL
	SELECT if(repository_id != 0, repository_id, resolve(repository, at)), repository, number, 'queue', at, NULL,
		duration_ms, host, state, ifNull(reason, '')
	FROM queue_events FINAL
	UNION ALL
	-- Branches can be reused. Squashed queue candidates without a PR number remain unattributed.
	SELECT resolve(repository, started_at), repository, assumeNotNull(number), 'ci', started_at, ended_at,
		duration_ms, host, status, concat(workflow, ' ', job)
	FROM ci_runs FINAL WHERE number IS NOT NULL
	UNION ALL
	SELECT resolve(repository, at), repository, number, 'pull', at, NULL, NULL, actor, action, concat(event, ' ', review_state)
	FROM pull_events FINAL
)
SELECT multiIf(id = 0, seen, mapContains(names, id), names[id], holders[seen] IN (0, id), seen,
		concat(seen, ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, number, kind, at, end_at, duration_ms, actor, status, detail
FROM events
ORDER BY at, kind, end_at, actor, status, detail, duration_ms
COMMENT 'Dashboard: PR events by observed time, including each session once per PR';
