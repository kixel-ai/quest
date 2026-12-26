// Reading a PR's timeline further back than the page a query already holds.
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { array, type GitHubReader, type ObjectValue, object, string } from "./client";

/**
 * Put earlier events before those of `row[key]`, a page of a PR's newest timeline events, until its events satisfy
 * `enough` or none are left. `select` names the page as `key` and takes the arguments that place it; the page selects
 * `pageInfo { hasPreviousPage startCursor }`.
 */
export async function readBack(
	github: GitHubReader,
	{ owner, repo, number }: PullRequest,
	row: ObjectValue,
	key: string,
	select: (before: string) => string,
	enough: (events: ObjectValue[]) => boolean | Promise<boolean>,
): Promise<void> {
	let page = object(row[key], key);
	let events = array(page.nodes);
	while (!(await enough(events)) && object(page.pageInfo, `${key}.pageInfo`).hasPreviousPage === true) {
		const data = await github.graphql(
			`query EarlierTimeline($owner: String!, $repo: String!, $number: Int!, $before: String!) {
	repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${select(", before: $before")} } }
}`,
			{ owner, repo, number, before: string(object(page.pageInfo).startCursor, `${key}.pageInfo.startCursor`) },
		);
		page = object(object(object(data.repository, "repository").pullRequest, "pullRequest")[key], key);
		events = [...array(page.nodes), ...events];
	}
	row[key] = { ...page, nodes: events };
}
