-- The questions a session batched into one prompt (`DecisionRecord.dialogId`), null where its sender sent none, as
-- every sender before it did.
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS dialog_id Nullable(String) COMMENT 'The prompt that batched this question with others; null where the sender sent none.' AFTER answer_ms;

-- 0028's ui_pr_lifecycle, counting each dialog's answer wait once rather than once per question it batched.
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
		minOrNullIf(start, reviewing) AS review_started_at, maxOrNullIf(end, reviewing) AS review_ended_at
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
