// One GraphQL fragment read across many PRs, a query per repository and chunk instead of a query per PR.
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { GitHubGraphQLError, type GitHubReader, type ObjectValue, object } from "./client";

/**
 * PRs per query: each PR's connections ask for at most a few hundred nodes, so a chunk this size stays far below
 * GitHub's 500,000-node limit and its 10-second query timeout.
 */
export const CHUNK = 20;

/** How {@link eachPull} reads: the query's name, each PR's selection, the fragments they use, and PRs per query. */
interface Batch {
	operation: string;
	/** The selection on a `PullRequest`, given its number and how many PRs share the query. */
	select: (number: number, count: number) => string;
	fragments?: string;
	chunk?: number;
	/** Stand-in for an explicit null repository or pullRequest. An omitted field still fails the batch. */
	missing?: ObjectValue;
}

/**
 * Each of `pulls`, in order, as `batch` selects it. PRs of one repository (GitHub's names are case-insensitive) share a
 * query of up to `chunk` ({@link CHUNK} by default) `pullRequest` fields aliased `p<number>`, as `readActivity` aliases
 * them. A repository or PR GitHub cannot show fails the whole read unless the caller supplies a missing value.
 */
export async function eachPull(github: GitHubReader, pulls: PullRequest[], batch: Batch): Promise<ObjectValue[]> {
	const size = batch.chunk ?? CHUNK;
	const groups = new Map<string, { repository: PullRequest; numbers: Set<number> }>();
	for (const pull of pulls) {
		if (!Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error(`invalid PR number ${pull.number}`);
		const key = `${pull.owner}/${pull.repo}`.toLowerCase();
		const group = groups.get(key) ?? { repository: pull, numbers: new Set<number>() };
		group.numbers.add(pull.number);
		groups.set(key, group);
	}
	const read = new Map<string, ObjectValue>();
	for (const [key, { repository, numbers }] of groups) {
		const { owner, repo } = repository;
		const all = [...numbers];
		for (let start = 0; start < all.length; start += size) {
			const chunk = all.slice(start, start + size);
			const fields = chunk.map(
				(number) => `p${number}: pullRequest(number: ${number}) ${batch.select(number, chunk.length)}`,
			);
			const data = await github
				.graphql(
					`query ${batch.operation}($owner: String!, $repo: String!) {
	repository(owner: $owner, name: $repo) { ${fields.join("\n")} }
}
${batch.fragments ?? ""}`,
					{ owner, repo },
				)
				.catch((error: unknown) => {
					if (!batch.missing || !(error instanceof GitHubGraphQLError) || !error.notFound || error.outage) throw error;
					const { data, paths } = error.notFound;
					const result = object(data);
					// GraphQL can report a null field together with a NOT_FOUND error naming it.
					for (const path of paths) {
						if (!Array.isArray(path) || path[0] !== "repository") throw error;
						if (path.length === 1 && result.repository === null) continue;
						if (
							path.length === 2 &&
							chunk.some((n) => path[1] === `p${n}`) &&
							object(result.repository)[path[1]] === null
						)
							continue;
						throw error;
					}
					return result;
				});
			if (data.repository === null && !batch.missing)
				throw new Error(`cannot read ${owner}/${repo}; check the repository and token`);
			const found = data.repository === null ? null : object(data.repository);
			for (const number of chunk) {
				const pull = found === null ? null : found[`p${number}`];
				if (pull == null && !(pull === null && batch.missing))
					throw new Error(`${owner}/${repo}#${number} is not a pull request`);
				read.set(`${key}#${number}`, pull === null ? batch.missing! : object(pull));
			}
		}
	}
	return pulls.map((pull) => read.get(`${`${pull.owner}/${pull.repo}`.toLowerCase()}#${pull.number}`)!);
}
