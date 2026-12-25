import type { LandingReceipt, Method, Repository } from "@kixel-ai/quest-core/forge";
import { array, type GitHub, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { pin } from "@kixel-ai/quest-github/land";
import { git } from "../sys/git";

/** The repository setting that allows each merge method. */
export const ALLOWS: Record<Method, string> = {
	merge: "allow_merge_commit",
	squash: "allow_squash_merge",
	rebase: "allow_rebase_merge",
};

/** Each merge method as GitHub's settings name it. */
export const METHOD_NAMES: Record<Method, string> = {
	merge: "merge commits",
	squash: "squash merges",
	rebase: "rebase merges",
};

/**
 * Queue `head` for the gate: auto-merge with `method`, a method the base allows, whose commit body
 * pins it. The request only signals the queue, so its method never decides how the gate lands.
 */
export function enqueue(github: GitHub, id: string, head: string, method: Method): Promise<LandingReceipt> {
	return github.land({ action: "arm", id, head, method, body: pin(head) });
}

export const CONTEXTS = `pageInfo { hasNextPage endCursor }
	nodes {
		__typename
		... on CheckRun { databaseId name status conclusion completedAt detailsUrl checkSuite { databaseId status app { databaseId } workflowRun { file { path repositoryName } } } }
		... on StatusContext { context state description createdAt targetUrl }
	}`;

const MORE_CONTEXTS = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
	repository(owner: $owner, name: $name) {
		object(oid: $oid) { ... on Commit { statusCheckRollup { contexts(first: 100, after: $after) { ${CONTEXTS} } } } }
	}
}`;

/**
 * Every check run and commit status on `head`: from `rollup`, the first page already read with it,
 * when there is one, then the rest by the SHA.
 */
export async function contexts(
	github: GitHub,
	repository: Repository,
	head: string,
	rollup?: unknown,
): Promise<ObjectValue[]> {
	const found: ObjectValue[] = [];
	let after: string | null = null;
	for (;;) {
		if (rollup === undefined) {
			const data = await github.graphql(MORE_CONTEXTS, {
				owner: repository.owner,
				name: repository.repo,
				oid: head,
				after,
			});
			const target = object(data.repository).object;
			if (target === null) throw new Error(`commit ${head} is missing`);
			rollup = object(target).statusCheckRollup;
		}
		if (rollup === null) return found;
		const page = object(object(rollup).contexts);
		found.push(...array(page.nodes));
		const info = object(page.pageInfo);
		if (info.hasNextPage !== true) return found;
		after = string(info.endCursor);
		rollup = undefined;
	}
}

/** Whether head descends from ancestor. */
export function contains(root: string, ancestor: string, head: string): boolean {
	return git(root, ["merge-base", "--is-ancestor", ancestor, head], { trusted: true, allowFailure: true }).status === 0;
}

/**
 * Settings the merge's conflicted result depends on, pinned so it never depends on the repository's own config.
 * Attributes would pick merge drivers and conversions, so they come from the empty tree.
 */
function pinnedMerge(root: string): string[] {
	const empty = git(root, ["mktree"], { trusted: true, input: "" });
	return [
		`--attr-source=${empty}`,
		"-c",
		"merge.default=text",
		"-c",
		"merge.conflictStyle=merge",
		"-c",
		"merge.renames=true",
		"-c",
		"merge.directoryRenames=conflict",
		"-c",
		"merge.renormalize=false",
	];
}

/** The tree `git merge-tree` writes for merging `base` into `head`, conflict markers included. */
export function conflicted(root: string, head: string, base: string): string {
	const merged = git(
		root,
		[...pinnedMerge(root), "merge-tree", "--write-tree", "--name-only", "--no-messages", head, base],
		{ trusted: true, allowFailure: true },
	);
	const tree = merged.stdout.split("\n")[0];
	if ((merged.status !== 0 && merged.status !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree))
		throw new Error(`cannot merge ${base} into ${head}: ${merged.stderr.trim()}`);
	return tree;
}

/** A remote read is injected separately from local Git work, so credentials cannot reach child clones. */
export type RemoteRead = (root: string, args: string[]) => Promise<string>;

/** GraphQL error types that fault the token or the request, not the PR GitHub would enqueue. */
export const UNREFUSED = ["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES", "INTERNAL"];
