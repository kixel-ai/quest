-- No reliable clock on review posts. Fold each round and its run outcome into its seat's session.
-- Roundless runs and rounds without session telemetry have no timeline instant.
CREATE OR REPLACE VIEW ui_pr_timeline AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(name, instant) -> tupleElement(arrayLast(x -> tupleElement(x, 1) <= instant, aliases[name]), 2) AS resolve,
rounds AS (
	-- A round names the ID its session had then, which a resume may since have replaced.
	SELECT r.harness AS harness, s.last AS session, r.id AS id, r.unresolved AS unresolved, r.number AS number,
		arrayStringConcat(arraySort(groupArray(concat(r.seat, ' round ', toString(r.round), ' ', u.outcome,
			', score ', ifNull(toString(r.score), '—'), ', ', toString(r.findings), ' findings'))), '; ') AS summary
	FROM v_review_rounds AS r
	INNER JOIN (SELECT harness, session AS last, arrayJoin(snapshots) AS was FROM v_sessions) AS s
		ON s.harness = r.harness AND s.was = r.session
	LEFT JOIN v_review_runs AS u ON (r.id, r.unresolved, r.number, r.head, r.run) = (u.id, u.unresolved, u.number, u.head, u.run)
	GROUP BY r.harness, s.last, r.id, r.unresolved, r.number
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
		FROM v_sessions AS s LEFT JOIN reviewed AS r ON s.harness = r.harness AND s.session = r.session
	) ARRAY JOIN keys AS k
	UNION ALL
	SELECT if(s.repository_id != 0, s.repository_id, resolve(s.repository, s.named_at)), s.repository, n,
		'gate', g.start, g.end, toUInt64(greatest(0, dateDiff('millisecond', g.start, g.end))), g.host,
		if(g.cancelled, 'cancelled', concat('exit ', toString(g.exit))),
		concat(g.command, ' · admission ', toString(greatest(0, dateDiff('millisecond', g.start, ifNull(g.admitted, g.end)))), ' ms')
	FROM host_gate_runs AS g FINAL
	-- A gate names the ID its session had then, which a resume may since have replaced.
	INNER JOIN (SELECT harness, arrayJoin(snapshots) AS session, repository_id, repository, named_at, arrayJoin(arrayDistinct(pulls)) AS n FROM v_sessions) AS s
		ON g.harness = s.harness AND g.session = s.session
	-- One a rename has since given another name still ran in the same repository.
	WHERE g.repository IS NULL OR g.repository = s.repository
		OR (s.repository_id != 0 AND resolve(assumeNotNull(g.repository), g.start) = s.repository_id)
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

CREATE OR REPLACE VIEW v_pulls AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT p.repository_id AS repository_id,
	multiIf(p.repository_id = 0, p.repository, mapContains(names, p.repository_id), names[p.repository_id],
			holders[p.repository] IN (0, p.repository_id), p.repository, concat(p.repository, ' (id ', toString(p.repository_id), ')')) AS repository,
	p.number AS number, p.title AS title, p.state AS state, p.draft AS draft, p.auto_merge AS auto_merge, p.merge_queue AS merge_queue,
	p.head_repository AS head_repository, p.head_repository_id AS head_repository_id, p.head_ref AS head_ref,
	p.head_sha AS head_sha, p.base AS base, p.author AS author, p.quest AS quest, p.size AS size,
	p.afk_unsure AS afk_unsure, p.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', p.wait_items) AS maintainer_waiting,
	if(empty(p.wait_items), p.waits, arrayMap(w -> tupleElement(w, 'text'), p.wait_items)) AS waits,
	length(waits) AS waiting,
	p.body AS body, p.opened_at AS opened_at, p.merged_at AS merged_at, p.closed_at AS closed_at, p.updated_at AS updated_at
FROM pulls AS p FINAL
COMMENT 'Each PR once per repository ID, under its repository''s current name';

CREATE OR REPLACE VIEW v_landed AS
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
	p.quest AS quest, p.head_sha AS head_sha, q.candidate AS tested_head, p.body AS body,
	assumeNotNull(p.merged_at) AS landed_at
FROM v_pulls AS p LEFT JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number,
		toNullable(argMax(candidate, at)) AS candidate
	FROM queue_landings FINAL
	GROUP BY repository_id, unresolved, base, number
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number)
	= (q.repository_id, q.unresolved, q.base, q.number)
WHERE p.state = 'merged' AND p.merged_at IS NOT NULL
UNION ALL
-- A push during settlement can leave the PR open to land again. Prefer exact evidence over a nearby observation.
WITH (p.head_sha = q.candidate OR ifNull(p.head_sha = q.commit, 0)) AS exact_match
SELECT p.repository, p.repository_id, p.number, p.title, p.quest, p.head_sha, toNullable(q.candidate), p.body,
	q.at AS landed_at
FROM v_pulls AS p INNER JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number, candidate, commit, at
	FROM queue_landings FINAL
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number)
	= (q.repository_id, q.unresolved, q.base, q.number)
WHERE p.state = 'closed' AND (
	exact_match
	-- Retire this window once landings from older senders age out.
	OR (q.commit IS NULL AND p.closed_at IS NOT NULL AND abs(dateDiff('second', assumeNotNull(p.closed_at), q.at)) <= 120)
)
ORDER BY exact_match DESC, q.at DESC, q.candidate DESC
LIMIT 1 BY p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number
COMMENT 'Landed PRs, their GitHub merge or trusted queue landing time, and the head the queue tested (`tested_head`, NULL when no queue landing is recorded)';

CREATE OR REPLACE VIEW v_open_prs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.auto_merge AS auto_merge,
	if(q.head_sha = p.head_sha AND q.base = p.base, q.merge_queue, if(isNull(q.merge_queue), NULL, false)) AS merge_queue,
	p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.wait_items AS wait_items, p.maintainer_waiting AS maintainer_waiting, p.afk_unsure AS afk_unsure,
	p.waits AS waits, p.waiting AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	if(position(p.repository, ' ') = 0, concat('https://github.com/', p.repository, '/pull/', toString(p.number)), NULL) AS url
FROM v_pulls AS p
LEFT JOIN pull_merge_queue AS q FINAL ON q.repository_id = p.repository_id AND q.number = p.number
LEFT JOIN (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax(outcome, ingested_at) AS outcome, argMax(tier, ingested_at) AS tier, argMax(level, ingested_at) AS level
	FROM review_runs FINAL
	GROUP BY id, unresolved, number, head
) AS r ON r.id = p.repository_id AND r.unresolved = if(p.repository_id = 0, p.repository, '')
	AND r.number = p.number AND r.head = p.head_sha
WHERE p.state = 'open'
	AND p.repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	AND (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number, p.head_sha) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate FROM queue_landings FINAL
	)
COMMENT 'Open PRs of unarchived repositories: age, quest, waits, and review status at the current head';

CREATE OR REPLACE VIEW v_pr_benchmark AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
session_shares AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository, arrayJoin(pulls) AS number, length(pulls) AS share,
		input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, timing, idle_ms
	FROM v_sessions WHERE notEmpty(pulls)
), measured AS (
	SELECT id, unresolved, number, count() AS sessions, any(repository) AS seen,
		sum(input_tokens / share) AS input_tokens, sum(cache_read_tokens / share) AS cache_read_tokens,
		sum(cache_write_tokens / share) AS cache_write_tokens, sum(output_tokens / share) AS output_tokens,
		sumOrNull(timing.active_ms / share) AS active_ms, sumOrNull(timing.wait_ms / share) AS wait_ms,
		sumOrNull(idle_ms / share) AS idle_ms, sum(timing.unknown_ms / share) AS unknown_ms, sumOrNull(timing.cpu_ms / share) AS observed_cpu_ms,
		countIf(isNull(timing.active_ms)) AS sessions_without_turns, countIf(isNull(timing.wait_ms)) AS sessions_without_waits,
		sumMap(mapApply((kind, ms) -> (kind, ms / share), timing.waits_by_kind_ms)) AS waits_by_kind_ms
	FROM session_shares GROUP BY id, unresolved, number
), risk AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax((tier, risk_reason, outcome), (ingested_at, run)) AS review
	FROM review_runs FINAL GROUP BY id, unresolved, number, head
), prs AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, repository, number, title, state,
		head_sha
	FROM v_pulls
), keys AS (
	SELECT DISTINCT id, unresolved, number FROM (
		SELECT id, unresolved, number FROM measured UNION ALL SELECT id, unresolved, number FROM prs
	)
)
-- An ID no evidence names, as a session's sender may carry, shows under the name its PR row or sessions gave, marked
-- with its ID while another holds that name.
SELECT multiIf(k.id = 0, k.unresolved, mapContains(names, k.id), names[k.id], p.repository != '', p.repository,
		holders[m.seen] IN (0, k.id), m.seen, concat(m.seen, ' (id ', toString(k.id), ')')) AS repository,
	k.number AS number, nullIf(p.title, '') AS title,
	nullIf(p.state, '') AS state,
	nullIf(r.review.1, '') AS risk_tier, nullIf(r.review.2, '') AS risk_reason, nullIf(r.review.3, '') AS review_outcome,
	m.sessions AS sessions, m.input_tokens AS input_tokens, m.cache_read_tokens AS cache_read_tokens,
	m.cache_write_tokens AS cache_write_tokens, m.output_tokens AS output_tokens, m.active_ms AS active_ms,
	m.wait_ms AS wait_ms, m.idle_ms AS idle_ms, if(m.sessions > 0, m.unknown_ms, NULL) AS unknown_ms, m.observed_cpu_ms AS observed_cpu_ms,
	m.sessions_without_turns AS sessions_without_turns, m.sessions_without_waits AS sessions_without_waits,
	m.waits_by_kind_ms AS waits_by_kind_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(k.number)), NULL) AS pr_url
FROM keys AS k
LEFT JOIN prs AS p ON (k.id, k.unresolved, k.number) = (p.id, p.unresolved, p.number)
LEFT JOIN measured AS m ON (k.id, k.unresolved, k.number) = (m.id, m.unresolved, m.number)
LEFT JOIN risk AS r ON (k.id, k.unresolved, k.number, p.head_sha) = (r.id, r.unresolved, r.number, r.head)
COMMENT 'Lifetime per-PR tokens, observed CPU, measured, idle, and unknown time, and current-head review risk, once per repository ID';

CREATE OR REPLACE VIEW ui_open_prs AS
SELECT repository, number, title, quest, opened_at, updated_at, waiting, review_outcome, url AS pr_url
FROM v_open_prs
COMMENT 'Dashboard: current open PRs';

CREATE OR REPLACE VIEW ui_pr_benchmark AS
SELECT * FROM v_pr_benchmark
COMMENT 'Dashboard: lifetime per-PR tokens, timing, CPU, and risk';

-- Each landed PR once per host that uploaded a session on it, `(no sessions)` for one no session names, so a host's
-- share of measured landed PRs and the PRs with no spend on record read apart. `complete` is false where any of the
-- host's sessions on it priced only a lower bound.
CREATE OR REPLACE VIEW ui_pr_coverage AS
WITH sessions AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number,
		if(host = 'r2-backfill', '(unknown)', host) AS host, count() AS sessions, min(cost_complete) AS complete
	FROM v_session_pulls GROUP BY repository_id, unresolved, number, host
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.number AS number, l.landed_at AS landed_at,
	if(s.host = '', '(no sessions)', s.host) AS host, s.sessions AS sessions, if(s.host = '', false, s.complete)::Bool AS complete
FROM (SELECT repository, repository_id, if(repository_id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY repository, repository_id, unresolved, number) AS l
LEFT JOIN sessions AS s ON (s.repository_id, s.unresolved, s.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Dashboard: each landed PR per host that uploaded a session on it, or `(no sessions)`, with whether that host''s spend on it is complete';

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
	-- A round names the ID its session had then, which a resume may since have replaced.
	SELECT r.harness AS harness, s.last AS session, groupUniqArray((r.id, r.unresolved, r.number)) AS keys
	FROM v_review_rounds AS r
	INNER JOIN (SELECT harness, session AS last, arrayJoin(snapshots) AS was FROM v_sessions) AS s
		ON s.harness = r.harness AND s.was = r.session
	GROUP BY r.harness, s.last
),
-- Each session once, under each PR it worked on and each PR its rounds reviewed, `reviewing` marking the latter.
worked AS (
	SELECT id, unresolved, number,
		minOrNullIf(start, NOT reviewing AND has(roles, 'implementing')) AS claimed_at,
		sumOrNullIf(duration_ms, NOT reviewing AND has(roles, 'iterating') AND NOT nested) AS iterate_ms,
		sumOrNullIf(person, NOT reviewing AND asked) AS person_wait_ms,
		sumOrNullIf(queue, NOT reviewing AND measured) AS queue_wait_ms,
		minOrNullIf(start, reviewing) AS review_started_at, maxOrNullIf(greatest(start, end), reviewing) AS review_ended_at,
		-- Union wall time across parallel seats, but count both seats in the compute total.
		toUInt64(intervalLengthSumOrNullIf(toUnixTimestamp64Milli(start), toUnixTimestamp64Milli(greatest(start, end)), reviewing)) AS review_active_ms,
		sumOrNullIf(duration_ms, reviewing) AS review_session_ms
	FROM (
		SELECT tupleElement(key, 1) AS reviewing, tupleElement(key, 2) AS id, tupleElement(key, 3) AS unresolved,
			tupleElement(key, 4) AS number, start, end, duration_ms, roles,
			tupleElement(timing, 'wait_ms') IS NOT NULL AS measured,
			-- Only an older `quest` sent person waits, so a session with none is unknown, not zero.
			mapContains(tupleElement(timing, 'waits_by_kind_ms'), 'person') AS asked,
			tupleElement(timing, 'waits_by_kind_ms')['person'] AS person,
			tupleElement(timing, 'waits_by_kind_ms')['merge-queue'] AS queue,
			-- A sub-agent with no skill of its own inherits its parent's role and PRs, and runs within the parent's time. It
			-- names the ID its parent had then.
			has(groupArrayArrayIf(arrayMap(x -> (harness, x), snapshots), NOT reviewing AND has(roles, 'iterating'))
				OVER (PARTITION BY id, unresolved, number), (harness, ifNull(parent, ''))) AS nested
		FROM (
			SELECT s.harness AS harness, s.session AS session, s.parent AS parent, s.start AS start, s.end AS end,
				s.duration_ms AS duration_ms, s.roles AS roles, s.snapshots AS snapshots, s.timing AS timing,
				if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS own,
				arrayConcat(arrayMap(n -> (false, own, if(own = 0, s.repository, ''), n), s.pulls),
					arrayMap(k -> (true, tupleElement(k, 1), tupleElement(k, 2), tupleElement(k, 3)), r.keys)) AS keys
			FROM v_sessions AS s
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

CREATE OR REPLACE VIEW ui_merges AS
SELECT days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository_id, number) IN (SELECT fix_repository_id, fix FROM v_breakage_links WHERE fix != 0 AND at <= now64(3)) AS fixes,
		match(body, '(?m)^(?i:Reverts) [^[:space:]]+#[0-9]+[[:blank:]]*\\r?$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, repository
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';
