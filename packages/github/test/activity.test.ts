// Who pushed a branch, by GitHub's own push activity, since a commit names whatever author its pusher wrote.
import { expect, test } from "bun:test";
import { pushedOnlyBy } from "../src/activity";
import { GitHubReader } from "../src/client";

const [A, B, C] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [string, string, string];
const NONE = "0".repeat(40);
const BOT = "renovate[bot]";
const repository = { owner: "example", repo: "project" };

type Push = [type: string, before: string, after: string, by?: string, kind?: string];

/** Whether the bot alone pushed `topic` to `head`, given its activity's pages, newest first, or a refusal's status. */
async function alone(pages: Push[][] | number, head = A): Promise<boolean> {
	const github = new GitHubReader({
		readToken: "test",
		quota: "wait",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: (async (input) => {
			const url = new URL(String(input));
			expect([url.pathname, url.searchParams.get("ref")]).toEqual([
				"/repos/example/project/activity",
				"refs/heads/topic",
			]);
			if (typeof pages === "number") return Response.json({ message: "no" }, { status: pages });
			const page = Number(url.searchParams.get("after") ?? 0);
			const rows = pages[page]!.map(([activity_type, before, after, login = BOT, type = "Bot"]) => ({
				activity_type,
				before,
				after,
				timestamp: "2026-11-10T17:00:00Z",
				actor: { login, type },
			}));
			url.searchParams.set("after", String(page + 1));
			const headers = page + 1 < pages.length ? { Link: `<${url}>; rel="next"` } : undefined;
			return Response.json(rows, { headers });
		}) as typeof fetch,
	});
	return pushedOnlyBy(github, repository, "topic", head, BOT);
}

const created: Push = ["branch_creation", NONE, C];

test("a branch its bot created and alone pushed is the bot's, across pages", async () => {
	const pushes: Push[] = [["force_push", B, A], ["push", C, B], created];
	expect(await alone([pushes])).toBe(true);
	expect(await alone(pushes.map((push) => [push]))).toBe(true);
	expect(await alone([[["branch_creation", NONE, A]]])).toBe(true);
	// What came after the head asked about is not its history.
	expect(await alone([pushes], B)).toBe(true);
});

test("anyone else's push on the way to the head makes it someone else's", async () => {
	expect(await alone([[["push", B, A], ["push", C, B, "octocat", "User"], created]])).toBe(false);
	expect(await alone([[["push", C, A, "other[bot]"], created]])).toBe(false);
	// A person's account may hold the bot's name.
	expect(await alone([[["push", C, A, BOT, "User"], created]])).toBe(false);
	expect(
		await alone([
			[
				["push", C, A],
				["branch_creation", NONE, C, "octocat", "User"],
			],
		]),
	).toBe(false);
});

test("a listing that does not reach the head's push or the branch's creation proves nothing", async () => {
	expect(await alone([[created]])).toBe(false);
	expect(await alone([[["push", B, A], created]])).toBe(false);
	expect(await alone([[["push", B, A]]])).toBe(false);
	expect(await alone([[]])).toBe(false);
	for (const status of [403, 404]) expect(await alone(status)).toBe(false);
});
