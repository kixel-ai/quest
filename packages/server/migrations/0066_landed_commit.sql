-- `quest land` settles a squashed PR by pushing the landed commit onto the PR branch before closing it when GitHub does
-- not mark it merged, leaving `pulls.head_sha` at that landed commit rather than the tested `candidate`. Accept `commit`
-- on `queue_landings` so `v_landed` matches either SHA, and match older rows (before senders post `commit`) when the
-- closed PR was closed within two minutes of the trusted landing event.
ALTER TABLE queue_landings
	ADD COLUMN IF NOT EXISTS commit Nullable(FixedString(40))
	COMMENT 'The commit of every landing, including when equal to the candidate. NULL for older senders.'
	AFTER candidate;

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

-- Expand `v_claims` (from 0052) so trusted queue landings free surviving claim branches whether the PR head stayed at
-- `candidate` or moved to the recorded landed `commit`. Keep exact SHA matching here (never the telemetry time window).
CREATE OR REPLACE VIEW v_claims AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
landed AS (
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate AS sha
	FROM queue_landings FINAL
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, assumeNotNull(commit) AS sha
	FROM queue_landings FINAL
	WHERE commit IS NOT NULL
),
trunks AS (
	SELECT repository_id, unresolved, argMax(default_branch, observed) AS trunk
	FROM (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, default_branch, updated_at AS observed
		FROM pulls FINAL WHERE default_branch IS NOT NULL
		UNION ALL
		SELECT repository_id, '' AS unresolved, default_branch, at AS observed
		FROM repository_names FINAL WHERE default_branch IS NOT NULL
	)
	GROUP BY repository_id, unresolved
)
-- The claim's open PR, linked unless its repository's name is marked, else its claim branch.
SELECT repository, repository_id, unresolved, quest,
	if(tupleElement(claim, 1) = 1, tupleElement(claim, 3), if(position(repository, ' ') = 0,
		concat('https://github.com/', repository, '/pull/', toString(tupleElement(claim, 2))), NULL)) AS claim_url
FROM (
SELECT multiIf(repository_id = 0, any(seen), mapContains(names, repository_id), names[repository_id],
		holders[any(seen)] IN (0, repository_id), any(seen), concat(any(seen), ' (id ', toString(repository_id), ')')) AS repository,
	repository_id, unresolved, quest, argMin((priority, number, head_ref), (priority, opened_at, number)) AS claim
FROM (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		assumeNotNull(quest) AS quest, head_ref, 0 AS priority, opened_at, number
	FROM pulls FINAL
	WHERE state = 'open' AND quest IS NOT NULL
		AND (repository_id, if(repository_id = 0, repository, ''), base, number, head_sha) NOT IN landed
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		concat(head_ref, '.md') AS quest, head_ref, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository_id, if(repository_id = 0, repository, ''), head_ref, head_sha) NOT IN (
		SELECT p.repository_id, p.unresolved, p.head_ref, p.head_sha
		FROM (
			SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, head_ref, head_sha, base, number,
				state, default_branch
			FROM pulls FINAL
			WHERE if(head_repository_id != 0, head_repository_id = repository_id, head_repository = repository)
		) AS p
		LEFT JOIN trunks AS t ON t.repository_id = p.repository_id AND t.unresolved = p.unresolved
		WHERE p.base = coalesce(p.default_branch, t.trunk)
			AND (p.state = 'merged' OR (p.repository_id, p.unresolved, p.base, p.number, p.head_sha) IN landed)
	)
)
GROUP BY repository_id, unresolved, quest
)
COMMENT 'Live open PR and branch-only quest claims by repository ID, under the repository''s current name; unresolved holds the name of a row without an ID';
