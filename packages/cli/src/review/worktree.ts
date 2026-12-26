// The private checkouts a review reads a commit from, and what an interrupted review leaves behind.

import { rmSync } from "node:fs";
import { git } from "../sys/git";
import { alive as running } from "../sys/program";
import { alive, currentOwner, type Owner } from "../sys/supervise";
import { worktreeEnvironment } from "./base";
import { emptyTree } from "./history";
import { workspace } from "./process";

/** Marks a review's checkout in `git worktree list`, before the {@link Owner} that removes it. */
const OWNED = "quest review ";

/** Unregister and delete the checkout at `dir`, which its lock keeps from `git worktree prune`. */
function remove(root: string, dir: string, env?: NodeJS.ProcessEnv): void {
	const local = (...args: string[]) =>
		git(root, args, { hooks: false, allowFailure: true, ...(env && { base: env }) }).status === 0;
	// Forced twice, since it is locked.
	if (local("worktree", "remove", "--force", "--force", dir)) return;
	rmSync(dir, { recursive: true, force: true });
	local("worktree", "unlock", dir);
	local("worktree", "prune");
}

/** Populate only a detached, private checkout, without applying attributes from the reviewed tree. */
export async function detachedReview<T>(
	root: string,
	head: string,
	env: NodeJS.ProcessEnv,
	run: (dir: string, env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
	const isolated = worktreeEnvironment(root, env);
	const local = (cwd: string, ...args: string[]) => git(cwd, args, { base: isolated });
	const dir = workspace({}, env);
	const reason = `${OWNED}${JSON.stringify(currentOwner())}`;
	try {
		local(root, "worktree", "add", "--detach", "--no-checkout", "--lock", "--reason", reason, dir, head);
		local(dir, `--attr-source=${emptyTree(root)}`, "reset", "--hard", head);
		return await run(dir, isolated);
	} finally {
		remove(root, dir, isolated);
	}
}

/** Remove the checkouts and private refs that reviews killed before their own cleanup left in this clone. */
export function reapAbandoned(root: string): void {
	// NUL-separated, since Git quotes a reason holding quotes otherwise.
	for (const entry of git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0")) {
		const fields = entry.split("\0");
		const dir = fields.find((each) => each.startsWith("worktree "))?.slice("worktree ".length);
		const reason = fields.find((each) => each.startsWith("locked "))?.slice("locked ".length);
		if (dir === undefined || !reason?.startsWith(OWNED)) continue;
		let owner: Owner;
		try {
			owner = JSON.parse(reason.slice(OWNED.length)) as Owner;
		} catch {
			continue; // Not one this quest wrote.
		}
		if (!alive(owner)) remove(root, dir);
	}
	const refs = git(root, ["for-each-ref", "--format=%(refname)", "refs/quest/base", "refs/quest/fetch"]);
	for (const ref of refs.split("\n")) {
		const pid = Number(/^refs\/quest\/(?:base|fetch)\/(\d+)(?:-|$)/.exec(ref)?.[1]);
		if (pid && !running(pid)) git(root, ["update-ref", "-d", ref], { hooks: false });
	}
}
