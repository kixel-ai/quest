-- A claim built on another base, such as a release, stays held after its PR merges there: only a landing on the
-- repository's default branch frees its branch, as `held()` decides, and an open deletion-only PR from
-- `retire/<quest branch>` keeps holding the quest once GitHub deletes that branch.
-- Rows written before this migration have no default branch recorded (NULL); their landings free a branch on any base,
-- as before, since terminal rows are never rewritten to learn it.
ALTER TABLE pulls ADD COLUMN IF NOT EXISTS default_branch LowCardinality(Nullable(String)) DEFAULT NULL
	COMMENT 'The repository''s default branch when the row was written, NULL before 0051; a merge into another base frees no claim.' AFTER base;

-- 0017's claims, with a branch freed only by a landing on the default branch. A PR's quest names the claim its head
-- branch holds, a retirement branch's included.
CREATE OR REPLACE VIEW v_claims AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
landed AS (SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate FROM queue_landings FINAL)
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
		SELECT repository_id, if(repository_id = 0, repository, ''), head_ref, head_sha FROM pulls FINAL
		WHERE if(head_repository_id != 0, head_repository_id = repository_id, head_repository = repository)
			AND (default_branch IS NULL OR base = default_branch)
			AND (state = 'merged' OR (repository_id, if(repository_id = 0, repository, ''), base, number, head_sha) IN landed)
	)
)
GROUP BY repository_id, unresolved, quest
)
COMMENT 'Live open PR and branch-only quest claims by repository ID, under the repository''s current name; unresolved holds the name of a row without an ID';
