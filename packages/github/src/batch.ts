// One GraphQL fragment read across many PRs, a query per repository and chunk instead of a query per PR.
import type { PullRequest } from "@kixel-ai/quest-core";
import { type GitHubReader, type ObjectValue, object } from "./client";

/**
 * PRs per query: each PR's connections ask for at most a few hundred nodes, so a chunk this size stays far below
 * GitHub's 500,000-node limit and its 10-second query timeout.
 */
export const CHUNK = 20;

/** How {@link eachPull} reads: the query's name, each PR's selection, the fragments they use, and PRs per query. */
export interface Batch {
	operation: string;
	/** The selection on a `PullRequest`, given its number and how many PRs share the query. */
	select: (number: number, count: number) => string;
	fragments?: string;
	chunk?: number;
}

/**
 * Each of `pulls`, in order, as `batch` selects it. PRs of one repository (GitHub's names are case-insensitive) share a
 * query of up to `chunk` ({@link CHUNK} by default) `pullRequest` fields aliased `p<number>`, as `readActivity` aliases
 * them. A repository or PR GitHub cannot show fails the whole read.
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
			const data = await github.graphql(
				`query ${batch.operation}($owner: String!, $repo: String!) {
	repository(owner: $owner, name: $repo) { ${fields.join("\n")} }
}
${batch.fragments ?? ""}`,
				{ owner, repo },
			);
			if (data.repository == null) throw new Error(`cannot read ${owner}/${repo}; check the repository and token`);
			const found = object(data.repository);
			for (const number of chunk) {
				const pull = found[`p${number}`];
				if (pull == null) throw new Error(`${owner}/${repo}#${number} is not a pull request`);
				read.set(`${key}#${number}`, object(pull));
			}
		}
	}
	return pulls.map((pull) => read.get(`${`${pull.owner}/${pull.repo}`.toLowerCase()}#${pull.number}`)!);
}
