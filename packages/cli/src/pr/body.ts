// Editing part of a PR's body while other sessions edit the rest of it.
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { type GitHub, GitHubReader, object } from "@kixel-ai/quest-github/client";

const BODY_EDITS = `query BodyEdits($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { body userContentEdits(first: 20) { nodes { diff } } }
	}
}`;

async function restBodyUpdate(
	github: GitHub,
	reader: GitHubReader,
	pull: PullRequest,
	body: string,
): Promise<{ replaced: string; live: string } | null> {
	const path = `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}/pulls/${pull.number}`;
	await github.request(path, {
		method: "PATCH",
		body: { body },
		repeat: async () => {
			const row = object(await (await reader.request(path)).json());
			return (row.body === null ? "" : row.body) === body ? Response.json(row) : undefined;
		},
	});
	const readEdits = async (): Promise<string[]> => {
		const data = await reader.graphql(BODY_EDITS, { owner: pull.owner, repo: pull.repo, number: pull.number });
		const row = object(object(data.repository, "repository").pullRequest, "pullRequest");
		const edits = row.userContentEdits;
		if (edits === null || edits === undefined) return [];
		const nodes = object(edits, "userContentEdits").nodes;
		if (!Array.isArray(nodes)) return [];
		return nodes.flatMap((value) => {
			const diff = object(value, "userContentEdits.nodes").diff;
			return typeof diff === "string" ? [diff] : [];
		});
	};
	let values = await readEdits();
	// GitHub can publish the REST body before its edit history. Reread once to distinguish that short window from a
	// permission or retention gap, then fail loudly instead of treating an unverifiable write as safe.
	if (!values.includes(body)) values = await readEdits();
	const ours = values[0] === body ? 0 : values.indexOf(body);
	const [live, replaced] = [values[0], values[ours + 1]];
	if (ours < 0 || typeof live !== "string" || typeof replaced !== "string")
		throw new Error(`GitHub did not publish the submitted body edit for ${pull.owner}/${pull.repo}#${pull.number}`);
	return { replaced, live };
}

/**
 * Apply `edit` to the PR's live body and return the result. GitHub has no conditional update, so a write also replaces
 * an edit made since the body was read, but its answer names what it replaced: `edit` is then applied to that instead,
 * which keeps both. Fails rather than lose an edit silently when more than two overlap, since `edit` cannot remake
 * another session's.
 */
export async function patchBody(
	github: GitHub,
	pull: PullRequest,
	edit: (body: string) => string,
	reader: GitHubReader = github,
): Promise<string> {
	const read = reader === github ? new GitHubReader(github.deps) : reader;
	const path = `/repos/${encodeURIComponent(pull.owner)}/${encodeURIComponent(pull.repo)}/pulls/${pull.number}`;
	const value = object(await (await read.request(path)).json()).body;
	const body = value === null ? "" : value;
	if (typeof body !== "string") throw new Error("GitHub returned a pull request without a body");
	const edited = edit(body);
	if (edited === body) return body;
	const write = (next: string) => restBodyUpdate(github, read, pull, next);
	const written = await write(edited);
	if (written === null)
		throw new Error(`GitHub did not confirm the body update for ${pull.owner}/${pull.repo}#${pull.number}`);
	if (written.replaced === body) return edited;
	const overlapped = new Error(
		`several sessions edited the body of ${pull.owner}/${pull.repo}#${pull.number} at once, so one of their edits may be missing; compare it with the PR's edit history and add back what is gone`,
	);
	if (written.live !== edited) throw overlapped;
	let both: string;
	try {
		both = edit(written.replaced);
	} catch (error) {
		// It no longer applies, as when the other session settled the same decision, so put that body back.
		await write(written.replaced);
		throw error;
	}
	if (both === edited) return both;
	const rewritten = await write(both);
	if (rewritten !== null && rewritten.replaced !== edited) throw overlapped;
	return both;
}
