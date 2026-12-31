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
async function alone(
	pages: Push[][] | number,
	head = A,
	base = NONE,
	isAncestor?: (commit: string, judgedBase: string) => boolean,
	compare = "behind",
): Promise<string> {
	const github = new GitHubReader({
		readToken: "test",
		quota: "wait",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: (async (input) => {
			const url = new URL(String(input));
			if (url.pathname.includes("/compare/")) return Response.json({ status: compare });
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
	return pushedOnlyBy(github, repository, "topic", head, BOT, base, isAncestor);
}

const created: Push = ["branch_creation", NONE, C];

test("a branch its bot created and alone pushed is the bot's, across pages", async () => {
	const pushes: Push[] = [["force_push", B, A], ["push", C, B], created];
	expect(await alone([pushes])).toBe("bot");
	expect(await alone(pushes.map((push) => [push]))).toBe("bot");
	expect(await alone([[["branch_creation", NONE, A]]])).toBe("bot");
	// What came after the head asked about is not its history.
	expect(await alone([pushes], B)).toBe("bot");
});

test("anyone else's push on the way to the head makes it someone else's", async () => {
	expect(await alone([[["push", B, A], ["push", C, B, "octocat", "User"], created]])).toBe("not_bot");
	expect(await alone([[["push", C, A, "other[bot]"], created]])).toBe("not_bot");
	// A person's account may hold the bot's name.
	expect(await alone([[["push", C, A, BOT, "User"], created]])).toBe("not_bot");
	expect(
		await alone([
			[
				["push", C, A],
				["branch_creation", NONE, C, "octocat", "User"],
			],
		]),
	).toBe("not_bot");
});

test("a listing that does not reach the head's push or the branch's creation proves nothing", async () => {
	expect(await alone([[created]])).toBe("unlisted");
	expect(await alone([[["push", B, A], created]])).toBe("unlisted");
	expect(await alone([[["push", B, A]]])).toBe("unlisted");
	expect(await alone([[]])).toBe("unlisted");
	for (const status of [403, 404]) expect(await alone(status)).toBe("not_bot");
});

test("a restore force-push above the bot push keeps the bot proof", async () => {
	expect(
		await alone([
			[
				["force_push", C, A, "octocat", "User"],
				["push", B, A],
				["branch_creation", NONE, B],
			],
		]),
	).toBe("bot");
});

test("a human force-push of an unmerged commit fails closed", async () => {
	expect(
		await alone([
			[
				["force_push", C, A],
				["push", B, C, "octocat", "User"],
			],
		]),
	).toBe("not_bot");
});

test("a rolling branch can stop at a base ancestor locally", async () => {
	let compared = false;
	const result = await alone([[["push", B, A]]], A, C, (commit, base) => {
		compared = true;
		return commit === B && base === C;
	});
	expect(result).toBe("bot");
	expect(compared).toBe(true);
});

test("a rolling branch survives a non-bot move of a base ancestor", async () => {
	const result = await alone(
		[
			[
				["push", C, A],
				["force_push", B, C, "quest-land[bot]", "Bot"],
			],
		],
		A,
		C,
		(commit, base) => commit === C && base === C,
	);
	expect(result).toBe("bot");
});

test("a rolling branch uses the bounded REST compare fallback and stops cycles", async () => {
	expect(await alone([[["push", B, A]]], A, C, undefined, "ahead")).toBe("bot");
	expect(await alone([[["push", A, A]]])).toBe("unlisted");
});
