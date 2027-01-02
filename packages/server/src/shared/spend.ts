// Only checked-in SQL expressions, never request values. The names and holders maps come from v_repository_lookup.
/** Prefer the ID's current name. Disambiguate its last posted name only when another ID holds it. */
export function repositoryName(id: string, unresolved: string, seen = unresolved) {
	return `multiIf(${id} = 0, ${unresolved}, mapContains(names, ${id}), names[${id}],
		holders[${seen}] IN (0, ${id}), ${seen}, concat(${seen}, ' (id ', toString(${id}), ')'))`;
}

/** Session labels also disambiguate an unresolved ID when the name has since been taken. */
export const sessionName = `multiIf(mapContains(names, id), names[id], holders[repository] = 0, repository,
	concat(repository, ' (id ', toString(id), ')'))`;

/** Cap the sum of model charges at the session's recorded total. */
export const spendScale = "if(recorded > cost, cost / recorded, 1) AS scale";

/** Each cost part bills one pool. Unattributed agy dollars bill neither, but invalidate both pools' hourly fits. */
export function subscriptionPools(period: "daily" | "hourly") {
	const unnamed = period === "hourly" ? "['gemini', 'antigravity_claude_gpt']" : "[]";
	return `multiIf(harness IN ('codex', 'claude', 'grok'), [harness],
		harness = 'agy', multiIf(tupleElement(part, 1) IS NULL, ${unnamed},
			startsWith(tupleElement(part, 1), 'gemini'), ['gemini'], ['antigravity_claude_gpt']),
		[])`;
}

/** Both consumers choose their own activity window, ranking and limit. */
export const openPullSpend = `WITH (SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders,
	spend AS (
		SELECT lower(${repositoryName("repository_id", "repository")}) AS repo, number,
			sum(cost) AS spend_usd, max(end) AS latest_end
		FROM v_session_pulls
		WHERE role != 'coordinating'
		GROUP BY repo, number
	)`;
