import { type Api, api, git, sha, summary } from "./github";
import { backSync, botBranch, changes, pushSync, remote, syncGit } from "./sync";

/** Reconcile one stable push, never a stale run's opt-in or an old checkout. */
export async function reconcileBackSync(request: Api, repo: string, stable: string, enabled: boolean) {
	if (stable !== remote("stable")) return "superseded";
	let bot = await botBranch(request, repo, backSync);
	async function live(name: string) {
		const ref = (await request(`git/ref/heads/${name}`)) as { object: { sha: string } };
		return sha(ref.object.sha);
	}
	let needed = false;
	if (enabled) {
		let main = remote("main");
		if (!main) throw new Error("Missing main");
		for (;;) {
			needed = changes(main, stable);
			// Validate even a no-op. A landing can either absorb the release or undo a cherry-pick.
			const next = await live("main");
			if ((await live("stable")) !== stable) return "superseded";
			if (main === next) break;
			// Main may have just absorbed the previous PR. Refresh its lease too, including branch deletion.
			syncGit(
				"fetch",
				"--quiet",
				"--no-tags",
				"--prune",
				"origin",
				next,
				"+refs/heads/quest-sync/*:refs/remotes/origin/quest-sync/*",
			);
			bot = await botBranch(request, repo, backSync);
			main = next;
		}
	} else if ((await live("stable")) !== stable) return "superseded";
	const { pull, tip } = bot;
	if (!needed) {
		if (!pull) return "nothing";
		await request(`pulls/${pull.number}`, { state: "closed" }, "PATCH");
		return "closed";
	}
	// A resolution belongs to the branch even if its PR closed. Only a missing stable tip needs a push.
	const pinned = tip && git("merge-base", stable, tip) === stable;
	if (!pinned) pushSync(backSync, stable, tip);
	if (pull) return pinned ? "nothing" : "updated";
	await request("pulls", {
		head: backSync,
		base: "main",
		title: "Sync stable to main",
		body: "Merge stable into main to carry back released changes. Keep both parents. Resolve conflicts with `/quest-iterate` on this branch. A new stable push can replace that resolution.",
	});
	return "opened";
}

if (import.meta.main) {
	const { ENABLED, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_EVENT_NAME, GH_TOKEN, GITHUB_SHA } = process.env;
	if (GITHUB_EVENT_NAME !== "push" || GITHUB_REF !== "refs/heads/stable") throw new Error("Expected a stable push");
	if (!GH_TOKEN || !GITHUB_REPOSITORY || (ENABLED !== "true" && ENABLED !== "false"))
		throw new Error("Missing back-sync inputs");
	process.chdir("../repo");
	summary(`Back-sync · ${await reconcileBackSync(api, GITHUB_REPOSITORY, sha(GITHUB_SHA), ENABLED === "true")}`);
}
