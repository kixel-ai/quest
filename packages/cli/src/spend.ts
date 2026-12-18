// A PR's lifetime non-coordinator API spend as Kixel Quest records it through `/api/query`, used by `quest status`
// and `quest review` to enforce per-size spend circuit breakers.
import { type QueryDependencies, QueryUnavailableError, query, queryConfigured } from "./query";

/** A PR whose non-coordinator lifetime spend should be read from Kixel Quest. */
export interface PullSpendTarget {
	repository: string;
	repositoryId?: number | null;
	number: number;
}

const REPO_PATTERN = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;

/** Normalized lookup key for a PR in the spend map. */
export function spendKey(repository: string, number: number): string {
	return `${repository.toLowerCase()}#${number}`;
}

/**
 * Batched SQL reading each target PR's total non-coordinator API spend (USD) from `v_session_pulls`, matching by
 * repository ID (with current-name fallback for unresolved IDs) when known, else by resolved current repository name.
 */
export function pullSpendSql(targets: readonly PullSpendTarget[]): string {
	if (targets.length === 0) throw new Error("pullSpendSql requires at least one PR");
	const predicates: string[] = [];
	for (const { repository, repositoryId, number } of targets) {
		const normalized = repository.toLowerCase();
		if (!REPO_PATTERN.test(normalized)) throw new Error(`${normalized} is not a repository name`);
		if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${number} is not a PR number`);
		if (repositoryId != null) {
			if (!Number.isSafeInteger(repositoryId) || repositoryId < 1)
				throw new Error(`${repositoryId} is not a repository ID`);
			predicates.push(
				`((s.repository_id = ${repositoryId} OR (s.repository_id = 0 AND lower(s.repository) = '${normalized}')) AND s.number = ${number})`,
			);
		} else {
			predicates.push(`(resolved_repo = '${normalized}' AND s.number = ${number})`);
		}
	}
	return `WITH (SELECT names FROM v_repository_lookup) AS names
SELECT
	s.repository_id AS repository_id,
	lower(if(s.repository_id != 0 AND mapContains(names, s.repository_id), names[s.repository_id], s.repository)) AS resolved_repo,
	s.number AS number,
	sum(s.cost) AS spend
FROM v_session_pulls AS s
WHERE s.role != 'coordinating' AND (${predicates.join(" OR ")})
GROUP BY repository_id, resolved_repo, number`;
}

interface SpendRow {
	repositoryId: number;
	repo: string;
	number: number;
	spend: number;
}

/** Parse JSONEachRow output from {@link pullSpendSql}. */
export function parsePullSpends(text: string): SpendRow[] {
	const rows: SpendRow[] = [];
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		const row = JSON.parse(line) as Record<string, unknown>;
		const repositoryId = typeof row.repository_id === "number" ? row.repository_id : Number(row.repository_id ?? 0);
		const repo = typeof row.resolved_repo === "string" ? row.resolved_repo.toLowerCase() : null;
		const number = typeof row.number === "number" ? row.number : Number(row.number);
		const spend = typeof row.spend === "number" ? row.spend : Number(row.spend);
		if (!repo || !Number.isSafeInteger(repositoryId) || !Number.isSafeInteger(number) || !Number.isFinite(spend))
			throw new Error("a spend row has malformed repository_id, resolved_repo, number, or spend");
		rows.push({ repositoryId, repo, number, spend: Math.max(0, spend) });
	}
	return rows;
}

/** Dependencies for reading PR spend from Kixel Quest; fails open with a warning when `/api/query` is unavailable. */
export interface SpendDependencies extends QueryDependencies {
	warn(message: string): void;
}

/**
 * Read lifetime non-coordinator spend (USD) for `targets` in one `/api/query` call. Returns an empty map when query
 * access is not configured or unavailable (failing open with a warning); when reachable, every target PR is present
 * (defaulting to `0` when no session has been recorded yet). Authentication, SQL, and malformed-response errors
 * propagate per the query contract.
 */
export async function readPullSpends(
	targets: readonly PullSpendTarget[],
	deps: SpendDependencies,
): Promise<Map<string, number>> {
	if (targets.length === 0 || !queryConfigured(deps.env)) return new Map();
	const unique = new Map<string, PullSpendTarget>();
	for (const target of targets) unique.set(spendKey(target.repository, target.number), target);
	try {
		const rows = parsePullSpends(await query(pullSpendSql([...unique.values()]), "json", deps));
		const out = new Map<string, number>();
		for (const [key, target] of unique) {
			const normalized = target.repository.toLowerCase();
			let total = 0;
			for (const row of rows) {
				if (row.number !== target.number) continue;
				const matches =
					target.repositoryId != null
						? row.repositoryId === target.repositoryId ||
							(row.repositoryId === 0 && row.repo === normalized)
						: row.repo === normalized;
				if (matches) total += row.spend;
			}
			out.set(key, total);
		}
		return out;
	} catch (error) {
		if (error instanceof QueryUnavailableError) {
			deps.warn(`cannot read PR spend from Kixel Quest (${error.message}); skipping spend cap check`);
			return new Map();
		}
		throw error;
	}
}
