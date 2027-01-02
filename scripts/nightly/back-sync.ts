import { type Api, api, git, HttpError, sha, summary } from "./github";
import { backSync, botBranch, changes, fetchSync, pushSync, remote } from "./sync";

/** Maximum times the reconciliation loop chases a moving `main` before failing closed. */
export const MAX_MAIN_RETRIES = 8;

/** Reconcile one stable push, never a stale run's opt-in or an old checkout. */
export async function reconcileBackSync(
	request: Api,
	repo: string,
	stable: string,
	enabled: boolean,
	maxMainRetries = MAX_MAIN_RETRIES,
) {
	if (stable !== remote("stable")) return "superseded";
	let bot = await botBranch(request, repo, backSync, { refetch: true });
	async function live(name: string) {
		const ref = (await request(`git/ref/heads/${name}`)) as { object: { sha: string } };
		return sha(ref.object.sha);
	}
	let needed = false;
	if (enabled) {
		let main = remote("main");
		if (!main) throw new Error("Missing main");
		for (let attempt = 0; ; attempt++) {
			needed = changes(main, stable);
			// Validate even a no-op. A landing can either absorb the release or undo a cherry-pick.
			const next = await live("main");
			if ((await live("stable")) !== stable) return "superseded";
			if (main === next) break;
			if (attempt >= maxMainRetries) throw new Error("main kept advancing while reconciling back-sync");
			// Main may have just absorbed the previous PR. Refresh its lease too, including branch deletion.
			fetchSync(next);
			bot = await botBranch(request, repo, backSync, { refetch: true });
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
	try {
		await request("pulls", {
			head: backSync,
			base: "main",
			title: "Sync stable to main",
			body: "Merge stable into main to carry back released changes. Keep both parents. Resolve conflicts with `/quest-iterate` on this branch. A new stable push can replace that resolution.",
		});
	} catch (error) {
		if (!(error instanceof HttpError) || error.status !== 422) throw error;
		if ((await live("stable")) !== stable) return "superseded";
		const next = await live("main");
		fetchSync(next);
		if (!changes(next, stable)) return "nothing";
		throw error;
	}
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
