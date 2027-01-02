import { spawnSync } from "node:child_process";
import { type Api, git, pages, sha } from "./github";

export const promotion = "quest-sync/main-to-stable";
export const backSync = "quest-sync/stable-to-main";
type Branch = typeof promotion | typeof backSync;

export type Pull = {
	number: number;
	draft: boolean;
	body: string | null;
	head: { sha: string; repo: { full_name: string } };
	auto_merge: unknown;
};

export function remote(name: string) {
	return (
		git("for-each-ref", "--format=%(refname) %(objectname)", `refs/remotes/origin/${name}`)
			.split("\n")
			.find((line) => line.startsWith(`refs/remotes/origin/${name} `))
			?.split(" ")[1] ?? null
	);
}

/** Require the open same-repository PR and its fetched branch to agree before either write. */
export async function botBranch(request: Api, repo: string, branch: Branch, { refetch = false } = {}) {
	const read = async () => {
		const base = branch === promotion ? "stable" : "main";
		const tip = remote(branch);
		const head = encodeURIComponent(`${repo.split("/")[0]}:${branch}`);
		const pulls: Pull[] = [];
		for await (const pr of pages<Pull>(request, `pulls?state=open&base=${base}&head=${head}`))
			if (pr.head.repo.full_name === repo) pulls.push(pr);
		const item = pulls[0];
		const pull = item
			? {
					number: item.number,
					draft: item.draft,
					body: item.body,
					head: { sha: item.head.sha, repo: { full_name: repo } },
					auto_merge: !!item.auto_merge,
				}
			: null;
		if (pulls.length > 1 || (pull && (!Number.isSafeInteger(pull.number) || typeof pull.draft !== "boolean")))
			throw new Error("Sync PR and branch disagree");
		return { tip, pull };
	};
	let found = await read();
	if (found.pull && found.pull.head.sha !== found.tip) {
		if (!refetch) throw new Error("Sync PR and branch disagree");
		fetchSync();
		found = await read();
		if (found.pull && found.pull.head.sha !== found.tip) throw new Error("Sync PR and branch disagree");
	}
	return found;
}

/** Compare tree ids directly: even a gitlink hidden by the caller's diff settings counts. */
export function changes(base: string, source: string) {
	const tree = git("rev-parse", `${base}^{tree}`);
	if (tree === git("rev-parse", `${source}^{tree}`)) return false;
	const merge = spawnSync("git", ["merge-tree", "--write-tree", base, source], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (merge.status === 1) return true;
	if (merge.status !== 0) throw merge.error ?? new Error(merge.stderr);
	return sha(merge.stdout.trim()) !== tree;
}

/** The workflow checks out without persisting credentials. */
export function syncGit(...args: string[]) {
	return git("-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", ...args);
}

/** Refresh quest-sync/* tracking refs (and any extra commits/refs) from origin with pruning. */
export function fetchSync(...refs: string[]) {
	syncGit(
		"fetch",
		"--quiet",
		"--no-tags",
		"--prune",
		"origin",
		...refs,
		"+refs/heads/quest-sync/*:refs/remotes/origin/quest-sync/*",
	);
}

export function pushSync(branch: Branch, id: string, previous: string | null) {
	const ref = `refs/heads/${branch}`;
	syncGit("push", `--force-with-lease=${ref}:${previous ?? ""}`, "origin", `${id}:${ref}`);
}
