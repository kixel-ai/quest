// Editing part of a PR's body while other sessions edit the rest of it.
import { type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { type EditableSection, validatePrBodyWrite } from "@kixel-ai/quest-core/pr-body";
import { type GitHub, GitHubReader, object } from "@kixel-ai/quest-github/client";

import { envSessions } from "../sys/session";

/** Validate a caller-supplied PR description before creating or editing a PR. */
export function checkBodyWrite(
	after: string,
	before?: string,
	allowGovernanceBypass?: boolean,
	section?: EditableSection,
): void {
	const allow =
		allowGovernanceBypass ?? (envSessions(process.env).length === 0 || process.env.QUEST_USER_ASKED === "1");
	const reasons = validatePrBodyWrite(after, { before, section, allowGovernanceBypass: allow });
	if (reasons.length) throw new Refusal(reasons.join("\n"));
}

const BODY_EDITS = `query BodyEdits($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { userContentEdits(first: 20) { pageInfo { hasNextPage } nodes { diff deletedAt } } }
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
function revisions(edits: unknown): Revision[] {
	if (edits === null || edits === undefined) return [];
	const { nodes, pageInfo } = object(edits, "userContentEdits");
	if (!Array.isArray(nodes)) return [];
	const whole = object(pageInfo, "userContentEdits.pageInfo").hasNextPage === false;
	return nodes.map((value, index): Revision => {
		const { diff, deletedAt } = object(value, "userContentEdits.nodes");
		if (deletedAt !== null) return UNREADABLE;
		if (typeof diff === "string") return diff;
		return whole && index === nodes.length - 1 ? "" : UNREADABLE;
	});
}

/**
 * Write `body` over the PR's, last read as `before`, and return the body it replaced and the one live now. A replaced
 * revision that has since been deleted counts as `before`, since its text can neither be kept nor told apart.
 */
async function restBodyUpdate(
	github: GitHub,
	reader: GitHubReader,
	pull: PullRequest,
	before: string,
	body: string,
): Promise<{ replaced: string; live: Revision }> {
	const path = `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}/pulls/${pull.number}`;
	await github.request(path, {
		method: "PATCH",
		body: { body },
		repeat: async () => {
			const row = object(await (await reader.request(path)).json());
			return (row.body === null ? "" : row.body) === body ? Response.json(row) : undefined;
		},
	});
	const readEdits = async (): Promise<Revision[]> => {
		const data = await reader.graphql(BODY_EDITS, { owner: pull.owner, repo: pull.repo, number: pull.number });
		const row = object(object(data.repository, "repository").pullRequest, "pullRequest");
		return revisions(row.userContentEdits);
	};
	let values = await readEdits();
	// GitHub can publish the REST body before its edit history. Reread once to distinguish that short window from a
	// permission or retention gap, then fail loudly instead of treating an unverifiable write as safe.
	if (!values.includes(body)) values = await readEdits();
	const ours = values.indexOf(body);
	const live = values[0];
	const replaced = values[ours + 1];
	if (ours < 0 || live === undefined || replaced === undefined)
		throw new Error(`GitHub did not publish the submitted body edit for ${pull.owner}/${pull.repo}#${pull.number}`);
	return { replaced: replaced === UNREADABLE ? before : replaced, live };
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
): Promise<string> {
	const read = reader === github ? new GitHubReader(github.deps) : reader;
	const path = `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}/pulls/${pull.number}`;
	const target = object(await (await read.request(path)).json());
	const value = target.body;
	const meta: PatchMeta = {
		state: typeof target.state === "string" ? target.state : undefined,
		base:
			target.base === undefined
				? undefined
				: { ref: typeof object(target.base).ref === "string" ? String(object(target.base).ref) : undefined },
		head:
			target.head === undefined
				? undefined
				: {
						ref: typeof object(target.head).ref === "string" ? String(object(target.head).ref) : undefined,
						sha: typeof object(target.head).sha === "string" ? String(object(target.head).sha) : undefined,
					},
	};
	const body = value === null ? "" : value;
	if (typeof body !== "string") throw new Error("GitHub returned a pull request without a body");
	const edited = edit(body, body);
	if (edited === body) return body;
	await beforeWrite?.(edited, body, meta);
	const write = (before: string, next: string) => restBodyUpdate(github, read, pull, before, next);
	const written = await write(body, edited);
	if (written.replaced === body) return edited;
	const overlapped = new Error(
		`several sessions edited the body of ${pull.owner}/${pull.repo}#${pull.number} at once, so one of their edits may be missing; compare it with the PR's edit history and add back what is gone`,
	);
	if (written.live !== edited) throw overlapped;
	let both: string;
	try {
		both = edit(written.replaced, body);
	} catch (error) {
		// It no longer applies, as when the other session settled the same decision, so put that body back.
		const restored = await write(edited, written.replaced);
		if (restored.replaced !== edited) throw overlapped;
		throw error;
	}
	if (both === edited) return both;
	const rewritten = await write(edited, both);
	if (rewritten.replaced !== edited) throw overlapped;
	return both;
}
