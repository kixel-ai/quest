// Editing part of a PR's body while other sessions edit the rest of it.
import { type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { type EditableSection, validatePrBodyWrite } from "@kixel-ai/quest-core/pr-body";
import { type GitHub, GitHubReader, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";

import { envSessions } from "../sys/session";

/** Validate a caller-supplied PR description before creating or editing a PR. */
export function checkBodyWrite(after: string, before?: string, section?: EditableSection): void {
	const allowGovernanceBypass = envSessions(process.env).length === 0 || process.env.QUEST_USER_ASKED === "1";
	const reasons = validatePrBodyWrite(after, { before, section, allowGovernanceBypass });
	if (reasons.length) throw new Refusal(reasons.join("\n"));
}

const BODY_TARGET = `query BodyTarget($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			body state baseRefName headRefName headRefOid
			userContentEdits(first: 1) { nodes { id } }
		}
	}
}`;

const BODY_EDITS = `query BodyEdits($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { userContentEdits(first: 20) { pageInfo { hasNextPage } nodes { id diff deletedAt } } }
	}
}`;

/** What a revision says once its text is gone, as after a redaction. Never read it as an empty body. */
const UNREADABLE = Symbol("unreadable revision");
type Revision = string | typeof UNREADABLE;

export interface PatchMeta {
	state?: string;
	base?: { ref?: string };
	head?: { ref?: string; sha?: string };
}

/**
 * The body as each edit left it, newest first. GitHub lists a deleted revision with the text `deleted` and a
 * `deletedAt`, and the revision a PR opened with, when its body was empty, as null. That is only ever the oldest, so
 * any other null is a text it withholds.
 */
function revisions(edits: unknown): { id: string; text: Revision }[] {
	if (edits === null || edits === undefined) return [];
	const { nodes, pageInfo } = object(edits, "userContentEdits");
	if (!Array.isArray(nodes)) return [];
	const whole = object(pageInfo, "userContentEdits.pageInfo").hasNextPage === false;
	return nodes.map((value, index) => {
		const { id, diff, deletedAt } = object(value, "userContentEdits.nodes");
		const text: Revision =
			deletedAt !== null
				? UNREADABLE
				: typeof diff === "string"
					? diff
					: whole && index === nodes.length - 1
						? ""
						: UNREADABLE;
		return { id: string(id), text };
	});
}

function restMeta(row: ObjectValue): PatchMeta {
	const base = row.base !== null && typeof row.base === "object" ? object(row.base) : undefined;
	const head = row.head !== null && typeof row.head === "object" ? object(row.head) : undefined;
	return {
		state: typeof row.state === "string" ? row.state.toLowerCase() : undefined,
		base: { ref: typeof base?.ref === "string" ? base.ref : undefined },
		head: {
			ref: typeof head?.ref === "string" ? head.ref : undefined,
			sha: typeof head?.sha === "string" ? head.sha : undefined,
		},
	};
}

/**
 * Write `body` over the PR's, last read as `before`, and return its ID, what it replaced and whether it is still live. A replaced
 * revision that has since been deleted counts as `before`, since its text can neither be kept nor told apart.
 */
async function restBodyUpdate(
	github: GitHub,
	reader: GitHubReader,
	pull: PullRequest,
	before: string,
	body: string,
	previous: string | null,
	verifyMeta?: (meta: PatchMeta) => void | Promise<void>,
): Promise<{ replaced: string; live: boolean; id: string }> {
	const path = `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}/pulls/${pull.number}`;
	const readRow = async () => object(await (await reader.request(path)).json());
	await github.request(path, {
		method: "PATCH",
		body: { body },
		repeat: async () => {
			const row = await readRow();
			if ((row.body === null ? "" : row.body) === body) return Response.json(row);
			await verifyMeta?.(restMeta(row));
			return undefined;
		},
		...(verifyMeta && {
			resend: async () => {
				await verifyMeta(restMeta(await readRow()));
			},
		}),
	});
	// A rollback can have exactly the same text as an older edit. Only search above the revision we read.
	const published = async () => {
		const data = await reader.graphql(BODY_EDITS, { owner: pull.owner, repo: pull.repo, number: pull.number });
		const row = object(object(data.repository, "repository").pullRequest, "pullRequest");
		const edits = revisions(row.userContentEdits);
		const boundary = previous === null ? edits.length : edits.findIndex(({ id }) => id === previous);
		const ours = edits.findIndex(({ text }, index) => index < boundary && text === body);
		if (ours < 0) return null;
		const replaced = edits[ours + 1]?.text;
		if (replaced === undefined) return null;
		return { replaced: replaced === UNREADABLE ? before : replaced, live: ours === 0, id: edits[ours]!.id };
	};
	// GitHub can publish the REST body one read before its edit history.
	const written = (await published()) ?? (await published());
	if (!written)
		throw new Error(`GitHub did not publish the submitted body edit for ${pull.owner}/${pull.repo}#${pull.number}`);
	return written;
}

/**
 * Apply `edit` to the live body, passing the initial read as its second argument for conflict detection. GitHub has no conditional update, so a write also replaces
 * an edit made since the body was read, but its answer names what it replaced: `edit` is then applied to that instead,
 * which keeps both. Fails rather than lose an edit silently when more than two overlap, since `edit` cannot remake
 * another session's.
 */
export async function patchBody(
	github: GitHub,
	pull: PullRequest,
	edit: (body: string, initial: string) => string,
	reader: GitHubReader = github,
	beforeWrite?: (edited: string, before: string, meta: PatchMeta) => void | Promise<void>,
	verifyMeta?: (meta: PatchMeta) => void | Promise<void>,
): Promise<string> {
	const read = reader === github ? new GitHubReader(github.deps) : reader;
	const data = await read.graphql(BODY_TARGET, { owner: pull.owner, repo: pull.repo, number: pull.number });
	const target = object(object(data.repository, "repository").pullRequest, "pullRequest");
	const { nodes } = object(target.userContentEdits);
	if (!Array.isArray(nodes)) throw new Error("GitHub returned no PR edit history");
	const previous = nodes.length ? string(object(nodes[0]).id) : null;
	const value = target.body;
	const meta: PatchMeta = {
		state: typeof target.state === "string" ? target.state.toLowerCase() : undefined,
		base: { ref: typeof target.baseRefName === "string" ? target.baseRefName : undefined },
		head: {
			ref: typeof target.headRefName === "string" ? target.headRefName : undefined,
			sha: typeof target.headRefOid === "string" ? target.headRefOid : undefined,
		},
	};
	const body = value === null ? "" : value;
	if (typeof body !== "string") throw new Error("GitHub returned a pull request without a body");
	const edited = edit(body, body);
	if (edited === body) return body;
	await verifyMeta?.(meta);
	await beforeWrite?.(edited, body, meta);
	const written = await restBodyUpdate(github, read, pull, body, edited, previous, verifyMeta);
	if (written.replaced === body) return edited;
	const overlapped = new Error(
		`several sessions edited the body of ${pull.owner}/${pull.repo}#${pull.number} at once, so one of their edits may be missing; compare it with the PR's edit history and add back what is gone`,
	);
	if (!written.live) throw overlapped;
	let both: string;
	try {
		both = edit(written.replaced, body);
	} catch (error) {
		// It no longer applies, as when the other session settled the same decision, so put that body back.
		const restored = await restBodyUpdate(github, read, pull, edited, written.replaced, written.id);
		if (restored.replaced !== edited) throw overlapped;
		throw error;
	}
	if (both === edited) return both;
	const rewritten = await restBodyUpdate(github, read, pull, edited, both, written.id, verifyMeta);
	if (rewritten.replaced !== edited) throw overlapped;
	return both;
}
