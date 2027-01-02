import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { type GitHubReader, repositoryPath } from "@kixel-ai/quest-github/client";
import { REVIEW_CONTEXT, reviewStatuses, writerComments } from "@kixel-ai/quest-github/review-trust";

/** Count failed statuses after the last answer. With no answer, count the entire recorded streak. */
export async function stallSince(reader: GitHubReader, pr: PullRequest): Promise<number | undefined> {
	const [comments, reviews] = await Promise.all([writerComments(reader, pr), reviewStatuses(reader, pr)]);
	const last = comments.at(-1);
	const told = last === undefined ? -Infinity : Date.parse(last.at);
	// GraphQL names only each commit's newest status, so a commit reviewed since then lists every one it was given.
	const lists = await Promise.all(
		reviews
			.filter(({ status }) => Date.parse(String(status.createdAt)) > told)
			.map(({ oid }) => reader.all(`${repositoryPath(pr)}/commits/${oid}/statuses?per_page=100`)),
	);
	const set = lists
		.flat()
		.filter(({ context }) => context === REVIEW_CONTEXT)
		.map(({ state, created_at }) => ({ state, at: Date.parse(String(created_at)) }));
	const answered = Math.max(told, ...set.filter(({ state }) => state === "success").map(({ at }) => at));
	return answered === -Infinity
		? undefined
		: set.filter(({ state, at }) => state === "failure" && at > answered).length;
}
