// Editing part of a PR's body while other sessions edit the rest of it.
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { type GitHub, object, string, updatePull } from "@kixel-ai/quest-github/client";

/**
 * Apply `edit` to the PR's live body and return the result. GitHub has no conditional update, so a write also replaces
 * an edit made since the body was read, but its answer names what it replaced: `edit` is then applied to that instead,
 * which keeps both. Fails rather than lose an edit silently when more than two overlap, since `edit` cannot remake
 * another session's.
 */
export async function patchBody(github: GitHub, pull: PullRequest, edit: (body: string) => string): Promise<string> {
	const data = await github.graphql(
		`query BodyTarget($owner: String!, $repo: String!, $number: Int!) {
			repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id body } }
		}`,
		{ owner: pull.owner, repo: pull.repo, number: pull.number },
	);
	const { id: node, body } = object(object(data.repository, "repository").pullRequest, "pullRequest");
	// An empty body is a string too, which `string` refuses.
	if (typeof body !== "string") throw new Error("GitHub returned a pull request without a body");
	const id = string(node, "pullRequest.id");
	const edited = edit(body);
	if (edited === body) return body;
	const written = await updatePull(github, id, { title: null, body: edited });
	if (written === null || written.replaced === body) return edited;
	const overlapped = new Error(
		`several sessions edited the body of ${pull.owner}/${pull.repo}#${pull.number} at once, so one of their edits may be missing; compare it with the PR's edit history and add back what is gone`,
	);
	if (written.live !== edited) throw overlapped;
	let both: string;
	try {
		both = edit(written.replaced);
	} catch (error) {
		// It no longer applies, as when the other session settled the same decision, so put that body back.
		await updatePull(github, id, { title: null, body: written.replaced });
		throw error;
	}
	if (both === edited) return both;
	const rewritten = await updatePull(github, id, { title: null, body: both });
	if (rewritten !== null && rewritten.replaced !== edited) throw overlapped;
	return both;
}
