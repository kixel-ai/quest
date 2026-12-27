// Read GitHub issues for confined triage. The whole issue batch is fetched before a reviewer starts so the reviewer
// never receives a forge client, credentials, or a network-capable tool.

import type { Repository } from "@kixel-ai/quest-core/forge";
import { CHUNK } from "./batch";
import { array, type GitHubReader, type ObjectValue, object, string } from "./client";
import { isBot, login } from "./online-review";

/** The largest issue body a triage prompt accepts. A larger body is refused before any model call. */
export const TRIAGE_BODY_LIMIT = 100_000;
/** The total comment text retained for one issue's triage prompt. */
export const TRIAGE_COMMENT_BUDGET = 60_000;

export interface IssueComment {
	url: string;
	body: string;
	createdAt: string;
	author: string | null;
	authorAccess?: IssueAuthorAccess;
}

export interface IssueSnapshot {
	repository: Repository;
	number: number;
	url: string;
	title: string;
	body: string;
	state: string;
	author: string | null;
	authorType: string | null;
	authorAssociation: string | null;
	comments: IssueComment[];
	commentsTruncated: boolean;
	authorAccess?: "write" | "read" | "unknown";
}

export type IssueAuthorAccess = "write" | "read" | "unknown";

export class IssueBodyTooLarge extends Error {
	constructor(
		readonly url: string,
		readonly length: number,
	) {
		super(`${url}'s issue body is ${length} characters, over the triage limit of ${TRIAGE_BODY_LIMIT}`);
	}
}

/** Bound one untrusted comment body while retaining its marker that the prompt was cut. */
export function boundIssueComments(
	comments: IssueComment[],
	budget = TRIAGE_COMMENT_BUDGET,
): {
	comments: IssueComment[];
	truncated: boolean;
} {
	let left = budget;
	let truncated = false;
	const bounded: IssueComment[] = [];
	for (const comment of comments) {
		if (left <= 0) {
			truncated = true;
			break;
		}
		if (comment.body.length <= left) {
			bounded.push(comment);
			left -= comment.body.length;
			continue;
		}
		const keep = Math.max(0, left - 1);
		bounded.push({ ...comment, body: `${comment.body.slice(0, keep)}…` });
		truncated = true;
		break;
	}
	if (bounded.length < comments.length) truncated = true;
	return { comments: bounded, truncated };
}

const COMMENT_FIELDS = "url body createdAt author { __typename login } authorAssociation";
const ISSUE_FIELDS = `__typename number url title body state author { __typename login } authorAssociation comments(first: 100) { pageInfo { hasNextPage } nodes { ${COMMENT_FIELDS} } }`;

function accessFromPermission(value: unknown): IssueAuthorAccess {
	const permission = String(value).toLowerCase();
	return ["admin", "maintain", "write"].includes(permission) ? "write" : "read";
}

const COLLABORATORS =
	"collaborators(first: 100, after: $after) { pageInfo { hasNextPage endCursor } edges { permission node { __typename login } } }";

/** Only the first page travels with issue bodies. A permission fallback has no collaborator query or cursor. */
async function collaboratorAccess(github: GitHubReader, repository: Repository, value: unknown) {
	const found = new Map<string, IssueAuthorAccess>();
	const seen = new Set<string>();
	if (value == null) return found;
	let page = object(value);
	for (;;) {
		for (const edge of array(page.edges)) {
			const row = object(edge);
			const actor = row.node == null ? null : object(row.node);
			const name = login(actor);
			if (name === null || isBot(actor)) continue;
			found.set(name.toLowerCase(), accessFromPermission(row.permission));
		}
		const info = object(page.pageInfo);
		if (info.hasNextPage !== true) return found;
		const after = string(info.endCursor);
		if (!after || seen.has(after)) throw new Error("GitHub collaborators pagination did not advance");
		seen.add(after);
		const data = await github.graphql(
			`query TriageCollaborators($owner: String!, $repo: String!, $after: String!) { repository(owner: $owner, name: $repo) { ${COLLABORATORS} } }`,
			{ ...repository, after },
		);
		page = object(object(data.repository).collaborators);
	}
}

function associationAccess(
	author: ObjectValue | null,
	association: unknown,
	collaborators: Map<string, IssueAuthorAccess>,
): IssueAuthorAccess {
	const name = login(author);
	if (name === null) return "unknown";
	if (isBot(author)) return "read";
	if (association === "OWNER") return "write";
	return collaborators.get(name.toLowerCase()) ?? "unknown";
}

/** Read issue metadata, bodies, comments, and author identities in one GraphQL batch per repository. */
export async function readIssueSnapshots(
	github: GitHubReader,
	repository: Repository,
	numbers: readonly number[],
): Promise<IssueSnapshot[]> {
	const found = new Map<number, IssueSnapshot>();
	let collaborators: Map<string, IssueAuthorAccess> | undefined;
	for (let start = 0; start < numbers.length; start += CHUNK) {
		const batch = numbers.slice(start, start + CHUNK);
		const fields = batch.map((number) => `i${number}: issue(number: ${number}) { ${ISSUE_FIELDS} }`).join(" ");
		const read = (withCollaborators: boolean) =>
			github.graphql(
				`query TriageIssues($owner: String!, $repo: String!${withCollaborators ? ", $after: String" : ""}) { repository(owner: $owner, name: $repo) { ${withCollaborators ? COLLABORATORS : ""} ${fields} } }`,
				{ owner: repository.owner, repo: repository.repo },
			);
		let data: ObjectValue;
		try {
			data = await read(!collaborators);
		} catch (error) {
			if (collaborators) throw error;
			// A read token may read issues without permission to list collaborators.
			try {
				data = await read(false);
			} catch {
				throw error;
			}
		}
		const repo = object(data.repository, `${repository.owner}/${repository.repo}`);
		if (collaborators === undefined) collaborators = await collaboratorAccess(github, repository, repo.collaborators);
		const access = collaborators;
		for (const number of batch) {
			const value = repo[`i${number}`];
			if (value == null) throw new Error(`GitHub has no issue #${number} in ${repository.owner}/${repository.repo}`);
			const issue = object(value, `issue #${number}`);
			if (issue.__typename !== "Issue")
				throw new Error(`${repository.owner}/${repository.repo}#${number} is a pull request, not an issue`);
			const body = issue.body == null ? "" : String(issue.body);
			const url = string(issue.url, `issue #${number} url`);
			if (body.length > TRIAGE_BODY_LIMIT) throw new IssueBodyTooLarge(url, body.length);
			const comments = array(object(issue.comments, `issue #${number} comments`).nodes).map((value) => {
				const comment = object(value, `issue #${number} comment`);
				const author = comment.author == null ? null : object(comment.author);
				return {
					url: string(comment.url),
					body: comment.body == null ? "" : String(comment.body),
					createdAt: string(comment.createdAt),
					author: login(author),
					authorAccess: associationAccess(author, comment.authorAssociation, access),
				};
			});
			const bounded = boundIssueComments(comments);
			const author = issue.author == null ? null : object(issue.author);
			const authorAssociation = issue.authorAssociation == null ? null : String(issue.authorAssociation);
			const authorAccess = associationAccess(author, authorAssociation, access);
			found.set(number, {
				repository,
				number,
				url,
				title: string(issue.title),
				body,
				state: string(issue.state),
				author: login(author),
				authorType: author?.__typename == null ? null : String(author.__typename),
				authorAssociation,
				comments: bounded.comments,
				commentsTruncated: bounded.truncated || object(object(issue.comments).pageInfo).hasNextPage === true,
				authorAccess,
			});
		}
	}
	return numbers.map((number) => found.get(number)!);
}
