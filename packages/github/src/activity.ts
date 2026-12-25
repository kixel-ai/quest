import { array, GitHubDeadline, type GitHubReader, link, type ObjectValue, object, string, unanswered } from "./client";
import { pinned } from "./land";

/** Repository activity types that move a branch to a new head, including merges into it. */
export const BRANCH_UPDATES = ["push", "force_push", "branch_creation", "pr_merge", "merge_queue_merge"];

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
