import type { Repository } from "@kixel-ai/quest-core/forge";
import { array, ChangedWhileReading, type GitHubReader, type ObjectValue, object, string } from "./client";

/**
 * The finding lines of a review body, `[P1] ...` or `P1 — ...` with a dash after the bare marker, in a list item or
 * bold or not, each with its title and a key of that title and how many earlier lines of the body share it.
 */
export function bodyFindings(body: string): { title: string; key: string }[] {
	const seen = new Map<string, number>();
	return [
		...body.matchAll(
			/^[ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?(?:\*\*|__)?(?:\[P\d\]|P\d[ \t]+[—–-])(?:\*\*|__)?[ \t:—–-]*(\S.*)$/gm,
		),
	].map((match) => {
		// A later round that relists a finding repeats its title, or its location when it leads; the rest may change.
		const title = match[1]!
			.split(/ [—–] | \(|: |\. /)[0]!
			.replace(/[`*]|__/g, "")
			.replace(/\s+/g, " ")
			.trim()
			.toLowerCase();
		const count = seen.get(title) ?? 0;
		seen.set(title, count + 1);
		return { title, key: count ? `${title} #${count + 1}` : title };
	});
}

const THREAD_COMMENT = "author { __typename login } authorAssociation body createdAt url pullRequestReview { id }";
const FIELDS = {
	reviews: "id url state author { __typename login } authorAssociation body submittedAt commit { oid }",
	reviewThreads:
		"id isResolved isOutdated path line originalLine resolvedBy { __typename login } " +
		`comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_COMMENT} } }`,
	comments: "author { __typename login } authorAssociation body createdAt url",
} as const;
type Connection = keyof typeof FIELDS;
const connections: Connection[] = ["reviews", "reviewThreads", "comments"];
const page = (name: Connection, after: string, threads = 100) =>
	`${name}(first: ${name === "reviewThreads" ? threads : 100}${after}) { pageInfo { hasNextPage endCursor } nodes { ${FIELDS[name]} } }`;

/** PRs read per query; multi-PR batches ask for 10 threads of 100 comments (single-PR reads and later pages ask for 100), keeping each query at 1 GraphQL point. */
const BATCH = 10;

/**
 * A PR's last head and its committer date, and its reviews, review threads, and comments as GitHub's GraphQL API gives
 * them; `moved` when a later page found a newer head, so the pages may mix two heads' activity.
 */
export type Activity = Record<Connection, ObjectValue[]> & {
	head: string;
	committed: string;
	/** The branch it merges into, while it is open; a closed PR's may be gone. */
	base?: string;
	moved?: boolean;
};

/** Each PR's reviews, review threads, and comments, and its head, read in batches and then in pages. */
export async function readActivity(
	client: GitHubReader,
	repository: Repository,
	numbers: number[],
): Promise<Map<number, Activity>> {
	const pulls = new Map<number, Activity>();
	const more: { number: number; cursors: Partial<Record<Connection, string>> }[] = [];
	for (let start = 0; start < numbers.length; start += BATCH) {
		const batch = numbers.slice(start, start + BATCH);
		const threads = batch.length > 1 ? 10 : 100;
		const fields = `state baseRefName headRefOid commits(last: 1) { nodes { commit { oid committedDate } } } ${connections.map((name) => page(name, "", threads)).join(" ")}`;
		const data = await client.graphql(
			`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${batch
				.map((number) => `p${number}: pullRequest(number: ${number}) { ${fields} }`)
				.join(" ")} } }`,
			{ owner: repository.owner, name: repository.repo },
		);
		const found = object(data.repository);
		for (const number of batch) {
			const value = found[`p${number}`];
			if (value === null || value === undefined)
				throw new Error(`GitHub has no PR #${number} in ${repository.owner}/${repository.repo} for this token`);
			const pull = object(value);
			const commit = object(object(array(object(pull.commits).nodes)[0] ?? {}).commit ?? {});
			if (commit.oid !== pull.headRefOid)
				throw new ChangedWhileReading(`the head of PR #${number} changed while it was read; retry`);
			const nodes = { head: String(pull.headRefOid), committed: String(commit.committedDate) } as Activity;
			if (pull.state === "OPEN") nodes.base = string(pull.baseRefName);
			const cursors: Partial<Record<Connection, string>> = {};
			for (const name of connections) {
				const connection = object(pull[name]);
				nodes[name] = array(connection.nodes);
				const info = object(connection.pageInfo);
				if (info.hasNextPage === true) cursors[name] = String(info.endCursor);
			}
			pulls.set(number, nodes);
			if (Object.keys(cursors).length) more.push({ number, cursors });
		}
	}
	for (const { number, cursors } of more) {
		const nodes = pulls.get(number)!;
		for (let left = cursors; Object.keys(left).length; ) {
			const names = connections.filter((name) => left[name] !== undefined);
			const data = await client.graphql(
				`query($owner: String!, $name: String!, $number: Int!, ${names.map((name) => `$${name}: String!`).join(", ")}) { ` +
					`repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid ${names
						.map((name) => page(name, `, after: $${name}`))
						.join(" ")} } } }`,
				{ owner: repository.owner, name: repository.repo, number, ...left },
			);
			const pull = object(object(data.repository).pullRequest);
			// A later page may hold a review of a head pushed since the first read, which that head would misjudge.
			if (pull.headRefOid !== nodes.head) nodes.moved = true;
			const next: Partial<Record<Connection, string>> = {};
			for (const name of names) {
				const connection = object(pull[name]);
				nodes[name].push(...array(connection.nodes));
				const info = object(connection.pageInfo);
				if (info.hasNextPage === true) next[name] = String(info.endCursor);
			}
			left = next;
		}
	}
	// A long thread's later comments matter when none of its first hundred answers it.
	for (const nodes of pulls.values())
		for (const thread of nodes.reviewThreads) {
			const comments = object(thread.comments);
			const all = array(comments.nodes);
			for (let info = object(comments.pageInfo); info.hasNextPage === true; ) {
				const data = await client.graphql(
					"query($id: ID!, $after: String!) { node(id: $id) { ... on PullRequestReviewThread { " +
						"pullRequest { headRefOid } " +
						`comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_COMMENT} } } } } }`,
					{ id: String(thread.id), after: String(info.endCursor) },
				);
				if (object(object(data.node).pullRequest ?? {}).headRefOid !== nodes.head) nodes.moved = true;
				const page = object(object(data.node).comments);
				all.push(...array(page.nodes));
				info = object(page.pageInfo);
			}
			thread.comments = { nodes: all };
		}
	return pulls;
}

/** An account's login, a bot's as `name[bot]`, which GraphQL gives a bot author without the suffix. */
export function login(actor: unknown): string | null {
	if (actor === null || actor === undefined) return null;
	const { __typename, login } = object(actor);
	if (typeof login !== "string") return null;
	return __typename === "Bot" && !login.endsWith("[bot]") ? `${login}[bot]` : login;
}

/** Whose review this is: the name its body opens with, else its bot author, else nobody's. */
export function reviewerOf(review: ObjectValue): string | null {
	const named = /^Automated review by (.+)/.exec(typeof review.body === "string" ? review.body : "");
	if (named) return named[1]!.trim();
	return object(review.author ?? {}).__typename === "Bot" ? login(review.author) : null;
}

/** Whether an author is a bot account, such as a reviewer or the land watcher, whose comments answer nothing. */
export const isBot = (actor: unknown) => actor != null && object(actor).__typename === "Bot";
