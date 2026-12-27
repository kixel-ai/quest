import { execFileSync } from "node:child_process";

export interface Directions {
	newSender: boolean;
	newServer: boolean;
}

interface Baseline extends Directions {
	name: string;
	sha: string;
}

/** The server that must accept new posts and the senders the new server must still accept. */
export function baselines(root: string, supplied?: string): Baseline[] {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	const mergeBase = git("rev-parse", "HEAD");
	const isAncestor = (ancestor: string, descendant: string) => {
		try {
			git("merge-base", "--is-ancestor", ancestor, descendant);
			return true;
		} catch {
			return false;
		}
	};
	const refs = git(
		"for-each-ref",
		"--sort=-v:refname",
		"--format=%(refname)",
		"refs/tags",
		"refs/remotes/origin/main",
	).split("\n");
	const release = refs.find((ref) => /^refs\/tags\/v\d+\.\d+\.\d+$/.test(ref));
	const deployed = "refs/tags/server-deployed";
	const main = "refs/remotes/origin/main";
	const result = new Map<string, Baseline>();
	function add(ref: string, newSender: boolean, newServer: boolean, exact = false) {
		const resolved = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
		// The deployed tag names the server actually serving production. Every other floor is
		// reduced to this checkout's fork point so a branch behind main or a release is not
		// judged against wire changes it never included.
		const sha = exact ? resolved : git("merge-base", mergeBase, resolved);
		const existing = result.get(sha);
		if (existing) {
			existing.newSender ||= newSender;
			existing.newServer ||= newServer;
			return;
		}
		result.set(sha, { name: ref.replace(/^refs\/(tags|remotes)\//, ""), sha, newSender, newServer });
	}
	if (refs.includes(deployed)) add(deployed, true, false, true);
	if (release) {
		const resolved = git("rev-parse", "--verify", "--end-of-options", `${release}^{commit}`);
		if (!refs.includes(deployed)) {
			add(release, false, true, true);
			if (isAncestor(resolved, mergeBase)) add(release, true, false, true);
			else add(release, true, true);
		} else {
			// Always retain the exact latest release as the old-sender floor. A stale branch
			// also gets a fork-point floor for its own moving comparisons.
			add(release, false, true, true);
			if (!isAncestor(resolved, mergeBase)) add(release, true, true);
		}
	}
	if (supplied !== undefined) add(supplied, true, true);
	if (refs.includes(main)) add(main, true, true);
	if (!release) throw new Error("server-skew needs the latest release tag. Fetch tags before running the check.");
	return [...result.values()];
}
