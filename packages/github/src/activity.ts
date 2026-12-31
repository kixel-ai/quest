import type { Repository } from "@kixel-ai/quest-core/forge";
import {
	array,
	GitHubDeadline,
	type GitHubReader,
	link,
	type ObjectValue,
	object,
	repositoryPath,
	string,
	unanswered,
} from "./client";
import { pinned } from "./land";

/** Repository activity types that move a branch to a new head, including merges into it. */
export const BRANCH_UPDATES = ["push", "force_push", "branch_creation", "pr_merge", "merge_queue_merge"];

/** Whether the bot can be proved to have pushed a branch head. */
export type PushedBy = "bot" | "unlisted" | "not_bot";

/**
 * The head a PR node's auto-merge request was enabled on, or null when that cannot be told. GitHub
 * keeps auto-merge across a writer's push but does not say which head it was enabled on. A
 * `quest land` pin names it; otherwise it is the last push or merge to the head branch before auto-merge
 * was enabled, read from the head repository's activity once that lists the current head's push.
 * A push in the same second as enabling is ambiguous. An activity listing the token cannot read
 * leaves it unknown, with a warning, rather than failing the caller. The node needs `headRefOid`,
 * `headRefName`, `headRepository { nameWithOwner }`, and `autoMergeRequest { enabledAt commitBody }`.
 */
export async function enabledHead(
	github: GitHubReader,
	pull: ObjectValue,
	warn: (message: string) => void,
): Promise<string | null> {
	if (pull.autoMergeRequest == null) return null;
	const request = object(pull.autoMergeRequest);
	const pin = pinned(typeof request.commitBody === "string" ? request.commitBody : "");
	if (pin !== null || pull.headRepository == null) return pin;
	return headBefore(github, pull, Date.parse(string(request.enabledAt)), ENABLED, warn);
}

const ENABLED = "the head auto-merge was enabled on";

/**
 * {@link enabledHead} for a caller that only reports it, so an outage leaves it unknown, with a warning. One that acts
 * on it must not take an outage for an ambiguous head.
 */
export async function reportedHead(...[github, pull, warn]: Parameters<typeof enabledHead>): Promise<string | null> {
	try {
		return await enabledHead(github, pull, warn);
	} catch (error) {
		if (!unanswered(error)) throw error;
		warn(`cannot read the push activity, so ${ENABLED} is unknown: ${(error as Error).message}`);
		return null;
	}
}

/**
 * The PR's head just before `time`: the last push or merge to its head branch before then, read from
 * the head repository's activity once that lists the current head's push. A push in the same second
 * is ambiguous. An activity listing the token cannot read leaves it unknown (null), with a warning
 * naming `what`, rather than failing the caller. The node needs `headRefOid`, `headRefName`, and
 * `headRepository { nameWithOwner }`.
 */
export async function headBefore(
	github: GitHubReader,
	pull: ObjectValue,
	time: number,
	what: string,
	warn: (message: string) => void,
): Promise<string | null> {
	if (pull.headRepository == null) return null;
	const head = string(pull.headRefOid);
	const pushes: { sha: string; time: number }[] = [];
	const repository = string(object(pull.headRepository).nameWithOwner);
	let path: string | undefined =
		`/repos/${repository}/activity?ref=${encodeURIComponent(string(pull.headRefName))}&per_page=100`;
	// Newest first: read until a push before `time`, which is the head then.
	while (path && !pushes.some((push) => push.time < time)) {
		let response: Response;
		try {
			response = await github.request(path, { allow: [404] });
		} catch (error) {
			// A deadline or an outage is the caller's to handle; a forbidden listing, as for a token without contents
			// access, is not.
			if (error instanceof GitHubDeadline || unanswered(error) || !(error instanceof Error)) throw error;
			warn(`cannot read ${repository}'s push activity, so ${what} is unknown: ${error.message}`);
			return null;
		}
		if (response.status === 404) return null;
		for (const row of array(await response.json()))
			if (BRANCH_UPDATES.includes(string(row.activity_type)))
				pushes.push({ sha: string(row.after), time: Date.parse(string(row.timestamp)) });
		path = link(response, "next");
	}
	// GitHub lists a push seconds to minutes late; until the current head's is listed, an earlier one may be missing.
	if (!pushes.some((push) => push.sha === head) || pushes.some((push) => push.time === time)) return null;
	return pushes.find((push) => push.time < time)?.sha ?? null;
}

/**
 * Whether bot `login` made every push that led `branch` of `repository` to `head`, back to the one that created it. A
 * commit names whatever author its pusher wrote, so only GitHub's own push activity tells a bot's branch from one a
 * person pushed to. A listing the token cannot read, or that does not show `head`'s push yet, proves nothing.
 */
export async function pushedOnlyBy(
	github: GitHubReader,
	repository: Repository,
	branch: string,
	head: string,
	login: string,
	base?: string,
	isAncestor?: (commit: string, base: string) => boolean | Promise<boolean>,
): Promise<PushedBy> {
	let path: string | undefined =
		`${repositoryPath(repository)}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`;
	let cursor = head.toLowerCase();
	const visited = new Set<string>();
	const befores: string[] = [];
	const locallyChecked = new Set<string>();
	let sawNonBotForCursor = false;
	while (path) {
		let response: Response;
		try {
			response = await github.request(path, { allow: [403, 404] });
		} catch (error) {
			if (error instanceof GitHubDeadline || unanswered(error) || !(error instanceof Error)) throw error;
			return "not_bot";
		}
		if (!response.ok) return "not_bot";
		// Newest first, so each push that `cursor` names is followed to the one before it.
		const pageBefores: string[] = [];
		for (const row of array(await response.json())) {
			if (!BRANCH_UPDATES.includes(string(row.activity_type)) || string(row.after).toLowerCase() !== cursor) continue;
			const actor = row.actor == null ? {} : object(row.actor);
			if (actor.type !== "Bot" || actor.login !== login) {
				sawNonBotForCursor = true;
				continue;
			}
			if (row.activity_type === "branch_creation") return "bot";
			const before = string(row.before).toLowerCase();
			if (before !== "0".repeat(40)) {
				befores.push(before);
				pageBefores.push(before);
			}
			visited.add(cursor);
			cursor = before;
			sawNonBotForCursor = false;
			if (visited.has(cursor)) {
				path = undefined;
				break;
			}
		}
		// A local clone can stop the activity walk at the first proven base ancestor without spending another page read.
		// REST compare checks stay deferred until the walk finishes so a later branch_creation row needs no comparison.
		if (base !== undefined && isAncestor !== undefined) {
			for (const before of pageBefores) {
				locallyChecked.add(before);
				if (await isAncestor(before, base)) return "bot";
			}
		}
		if (path === undefined) break;
		path = link(response, "next");
	}
	if (base === undefined) return sawNonBotForCursor ? "not_bot" : "unlisted";
	for (const before of befores.slice(0, 8)) {
		let ancestor: boolean;
		if (isAncestor !== undefined) {
			if (locallyChecked.has(before)) continue;
			ancestor = await isAncestor(before, base);
		} else {
			const response = await github.request(
				`${repositoryPath(repository)}/compare/${encodeURIComponent(`${before}...${base}`)}?per_page=1`,
				{ allow: [404, 422] },
			);
			if (!response.ok) ancestor = false;
			else {
				const comparison = object(await response.json());
				ancestor = comparison.status === "ahead" || comparison.status === "identical";
			}
		}
		if (ancestor) return "bot";
	}
	if (sawNonBotForCursor) return "not_bot";
	return "unlisted";
}
