import { env, SELF } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { reviewRun } from "./review-run";

/**
 * Posts the run a writer's `quest review` would, as a head's review is its posted runs alone: for pull request `number`
 * in repository `repoId`, with the token of `githubId`, who must have signed in. See {@link reviewRun}.
 */
export async function attest(
	github: FakeGitHub,
	repoId: number,
	number: number,
	{ outcome = "passed", githubId = 1 }: { outcome?: string; githubId?: number } = {},
): Promise<void> {
	const run = reviewRun(github, repoId, number, outcome);
	// A millisecond after the last, so a later post outranks an earlier one.
	if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1);
	const token = await issue(githubId, `host-${Math.random()}`, Date.now());
	// A post reads its sender's access again once it is stale, which a test of access staleness would not have had from signing in.
	const access = await env.DB.prepare("SELECT members_at FROM people WHERE github_id = ?")
		.bind(githubId)
		.first<number | null>("members_at");
	const res = await SELF.fetch("https://kixel.quest/reviews", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify({ runs: [run], outcomes: [] }),
	});
	expect(res.status).toBe(200);
	await env.DB.prepare("UPDATE people SET members_at = ? WHERE github_id = ?").bind(access, githubId).run();
}
