// The state of the GitHub PRs and issues `## Waiting` items reference, as `quest waiting --check` reads it: one
// GraphQL query per repository, each number an alias, and REST for each number of a repository GraphQL refused.

import type { Repository } from "@kixel-ai/quest-core/forge";
import { type GitHubFact, type GitHubRef, refLabel } from "@kixel-ai/quest-core/liveness";
import { type GitHubReader, type ObjectValue, object, repositoryPath } from "./client";

// GraphQL's node limit allows far more, but a short query keeps one bad number from costing many.
const BATCH = 50;

const FIELDS =
	"__typename ... on PullRequest { state merged mergedAt closedAt } ... on Issue { state stateReason closedAt }";

/**
 * What GitHub says of each of `refs`, by `refLabel`: a PR's state, an issue's state and close reason, or why it could
 * not be read. A repository whose query GraphQL refuses, as for a number it does not hold, a repository the token
 * cannot see, or a spent GraphQL quota, is read over REST one number at a time; a 403, 404, 410, or 451 there leaves
 * that number unreadable. Any other failure fails the lookup.
 */
export async function lookupReferences(
	github: GitHubReader,
	refs: readonly GitHubRef[],
): Promise<Map<string, GitHubFact>> {
	const byRepository = new Map<string, { repository: Repository; numbers: Set<number> }>();
	for (const ref of refs) {
		const key = `${ref.repository.owner}/${ref.repository.repo}`.toLowerCase();
		const group = byRepository.get(key) ?? { repository: ref.repository, numbers: new Set() };
		group.numbers.add(ref.number);
		byRepository.set(key, group);
	}
	const facts = new Map<string, GitHubFact>();
	for (const { repository, numbers } of byRepository.values()) {
		const sorted = [...numbers].sort((a, b) => a - b);
		for (let at = 0; at < sorted.length; at += BATCH) {
			const batch = sorted.slice(at, at + BATCH);
			let found: Map<number, GitHubFact>;
			try {
				found = await queried(github, repository, batch);
			} catch {
				// GraphQL fails a whole query for one missing number or an unseen repository, and spends its own quota,
				// so REST tells each number apart.
				found = new Map();
				for (const number of batch) found.set(number, await rest(github, repository, number));
			}
			for (const [number, fact] of found) facts.set(refLabel({ kind: "github", repository, number }), fact);
		}
	}
	return facts;
}

async function queried(
	github: GitHubReader,
	repository: Repository,
	numbers: number[],
): Promise<Map<number, GitHubFact>> {
	const aliases = numbers.map((number) => `n${number}: issueOrPullRequest(number: ${number}) { ${FIELDS} }`);
	const data = await github.graphql(
		`query WaitReferences($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${aliases.join(" ")} } }`,
		{ owner: repository.owner, repo: repository.repo },
	);
	const found = object(data.repository);
	const facts = new Map<number, GitHubFact>();
	for (const number of numbers) {
		const node = found[`n${number}`];
		if (node === null || node === undefined) throw new Error(`GitHub returned no ${repository.repo}#${number}`);
		facts.set(number, graphFact(object(node)));
	}
	return facts;
}

function graphFact(node: ObjectValue): GitHubFact {
	const at = (value: unknown) => (typeof value === "string" ? value : null);
	if (node.__typename === "PullRequest")
		return {
			type: "pull",
			state: node.merged === true ? "merged" : node.state === "OPEN" ? "open" : "closed",
			at: at(node.merged === true ? node.mergedAt : node.closedAt),
		};
	if (node.__typename === "Issue")
		return {
			type: "issue",
			state: node.state === "OPEN" ? "open" : "closed",
			reason: node.state === "OPEN" ? null : at(node.stateReason),
			at: at(node.closedAt),
		};
	throw new Error(`GitHub returned an unknown ${String(node.__typename)}`);
}

async function rest(github: GitHubReader, repository: Repository, number: number): Promise<GitHubFact> {
	const response = await github.request(`${repositoryPath(repository)}/issues/${number}`, {
		allow: [403, 404, 410, 451],
	});
	if (!response.ok) return { type: "unreadable", reason: `GitHub HTTP ${response.status}` };
	const body = object(await response.json());
	const at = (value: unknown) => (typeof value === "string" ? value : null);
	const open = body.state === "open";
	if (body.pull_request !== undefined && body.pull_request !== null) {
		const merged = at(object(body.pull_request).merged_at);
		return {
			type: "pull",
			state: merged !== null ? "merged" : open ? "open" : "closed",
			at: merged ?? at(body.closed_at),
		};
	}
	return {
		type: "issue",
		state: open ? "open" : "closed",
		reason: open ? null : (at(body.state_reason)?.toUpperCase() ?? null),
		at: at(body.closed_at),
	};
}
