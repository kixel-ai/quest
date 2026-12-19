import { spawnSync } from "node:child_process";
import type { LandingReceipt, Method, Repository } from "@kixel-ai/quest-core/core";
import { pin } from "@kixel-ai/quest-core/github/land";
import { type GitHub, type ObjectValue, array, object, string } from "@kixel-ai/quest-core/github/client";
import { programEnvironment } from "./program";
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
	return tryGit(root, ["merge-base", "--is-ancestor", ancestor, head]).status === 0;
}
/**
 * Deliberately exclude HOME, Git configuration, agents, tokens, and systemd
 * credentials. PATH keeps only its absolute directories: these commands run in
 * a PR's checkout, which could otherwise supply its own `git` or `sh`.
 */
export function commandEnvironment(): NodeJS.ProcessEnv {
	return { ...programEnvironment({ PATH: process.env.PATH }), LANG: "C.UTF-8" };
}

/** Git's environment for trusted work: no system or global configuration, and no prompts. */
export function gitEnvironment(): NodeJS.ProcessEnv {
	return {
		...commandEnvironment(),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
}

/**
 * Settings the merge's conflicted result depends on, pinned so it never depends on the repository's own config.
 * Attributes would pick merge drivers and conversions, so they come from the empty tree.
 */
function pinnedMerge(root: string): string[] {
	const empty = git(root, ["mktree"], { input: "" });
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
	const merged = tryGit(root, [
		...pinnedMerge(root),
		"merge-tree",
		"--write-tree",
		"--name-only",
		"--no-messages",
		head,
		base,
	]);
	const tree = merged.stdout.split("\n")[0];
	if ((merged.status !== 0 && merged.status !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree))
		throw new Error(`cannot merge ${base} into ${head}: ${merged.stderr.trim()}`);
	return tree;
}

/** Run git without the repository's hooks, returning its status and output. */
export function tryGit(
	cwd: string,
	args: string[],
	options: { input?: string; env?: Record<string, string> } = {},
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		input: options.input,
		env: { ...gitEnvironment(), ...options.env },
		maxBuffer: 1 << 30,
	});
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Run git, failing loudly; returns its trimmed output. */
export function git(
	cwd: string,
	args: string[],
	options: { input?: string; env?: Record<string, string> } = {},
): string {
	const result = tryGit(cwd, args, options);
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

/** A remote read is injected separately from local Git work, so credentials cannot reach child clones. */
export type RemoteRead = (root: string, args: string[]) => Promise<string>;
