import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputError } from "@kixel-ai/quest-core/forge";
import { holdClaim } from "@kixel-ai/quest-core/hold";
import { reading } from "@kixel-ai/quest-github/client";
import { pin } from "@kixel-ai/quest-github/land";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { gateTimeout } from "../src/commands/arguments";
import { main } from "../src/main";
import { resolvePulls } from "../src/pr/claims";
import { parsePull } from "../src/pr/github";
import * as waiting from "../src/pr/wait";
import { LAND_POLL, WaitTimeout, waitForDecisions, waitForLanding } from "../src/pr/wait";
import { tempDir } from "./fixture";
import {
	A,
	B,
	base,
	C,
	checks,
	committed,
	cursor,
	graphql,
	POINT,
	pr,
	pull,
	pushed,
	reacted,
	reactions,
	replied,
	response,
	reviewed,
	setup,
	timeline,
	waitOn,
} from "./wait-fakes";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

test("default point includes reviews already submitted on the current head and uses the fork's push time", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A), reviewed()])]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(
		/^2026-10-07T12:00:00Z reviewed reviewer https:\/\/github.com\/example\/project\/pull\/1#pullrequestreview-1 q1\./,
	);
	expect(fixture.calls.map((call) => call.path)).toEqual([
		`${base}/pulls/1`,
		`${base}/pulls/1/commits?per_page=100`,
		"/repos/contributor/fork/activity?ref=feature%2Fa&per_page=100",
		timeline,
	]);
	expect(fixture.calls.every((call) => call.headers.get("authorization") === "Bearer test-token")).toBe(true);
	expect(fixture.sleeps).toEqual([]);
});

test("a plain push is detected by new SHA regardless of git dates, with conditional polling", async () => {
	const fixture = setup(
		[
			pull(),
			response([pushed()]),
			response([committed(A)], { etag: '"old"' }),
			response(null, {}, 304),
			response([committed(A), committed(B)]),
		],
		[A],
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(new RegExp(`^${B} committed A_Person `));
	expect(fixture.sleeps).toEqual([300_000, 300_000]);
	expect(fixture.calls[4].headers.get("if-none-match")).toBe('"old"');
	expect(fixture.calls[5].headers.get("if-none-match")).toBe('"old"');
});

test("force pushes, comments, inline comments, merges, closes and dequeues are printed without reviewer policy", async () => {
	const event = (event: string, id: number) => ({ event, id, created_at: POINT, actor: { login: "bot[bot]" } });
	const fixture = setup([
		pull(),
		response([pushed()]),
		response([
			event("head_ref_force_pushed", 1),
			event("commented", 2),
			{
				event: "line-commented",
				comments: [
					{
						id: 3,
						created_at: POINT,
						user: { login: "person" },
						html_url: "https://github.com/example/project/pull/1#discussion_r3",
					},
				],
			},
			{ event: "commit-commented", comments: [{ id: 4, created_at: POINT, user: null }] },
			event("merged", 5),
			event("closed", 6),
			event("removed_from_merge_queue", 7),
			event("auto_merge_disabled", 8),
			event("added_to_merge_queue", 9),
			event("auto_merge_enabled", 10),
		]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines.map((line) => line.split(" ")[1])).toEqual([
		"head_ref_force_pushed",
		"commented",
		"line-commented",
		"commit-commented",
		"merged",
		"closed",
		"removed_from_merge_queue",
		"auto_merge_disabled",
	]);
});

test("a session's claim on a hold wakes no waiter, new or edited, while a comment quoting one does", async () => {
	const comment = (id: number, body: string) => ({
		event: "commented",
		id,
		body,
		created_at: POINT,
		updated_at: LATER,
		user: { login: "person" },
		actor: { login: "person" },
		html_url: `https://github.com/example/project/pull/1#issuecomment-${id}`,
	});
	const claim = comment(1, holdClaim("LE_1.abc"));
	const fixture = setup(
		[pull(), response([pushed()]), response([claim]), response([claim, comment(2, `Why ${holdClaim("LE_1.abc")}`)])],
		[A],
		{ edits: [response([claim]), response([claim])] },
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("#issuecomment-2");
	expect(fixture.sleeps).toHaveLength(1);
});

test("label changes wake the waiter by label name, except the waiter's own", async () => {
	const label = (event: string, id: number, name: string, login: string) => ({
		event,
		id,
		created_at: POINT,
		actor: { login },
		label: { name, color: "ffffff" },
	});
	const fixture = setup([
		pull(),
		response([pushed()]),
		response([label("labeled", 1, "merge", "waiter")], { etag: '"t"' }),
		response([
			label("labeled", 1, "merge", "waiter"),
			label("unlabeled", 2, "merge", "github-actions[bot]"),
			label("labeled", 3, "needs review", "person"),
		]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines.map((line) => line.split(" ").slice(0, 4).join(" "))).toEqual([
		"2026-10-07T12:00:00Z unlabeled:merge github-actions[bot] https://github.com/example/project/pull/1",
		"2026-10-07T12:00:00Z labeled:needs_review person https://github.com/example/project/pull/1",
	]);
	expect(fixture.sleeps).toEqual([300_000]);
});

test("a resume cursor catches same-second activity without replaying events or commits", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A), reviewed(1)])]);
	const point = cursor(await waitOn(pr, {}, first.deps));
	const second = setup([response([committed(A), reviewed(1), reviewed(2), committed(B)])]);
	const lines = await waitOn(pr, { since: point }, second.deps);
	expect(lines).toHaveLength(2);
	expect(lines[0].split(" ")).toHaveLength(4);
	expect(lines[1].split(" ")).toHaveLength(5);
	expect(lines.some((line) => line.includes("review-1"))).toBe(false);
	expect(lines.some((line) => line.startsWith(B))).toBe(true);
	const third = setup([response([committed(A), reviewed(1), reviewed(2), committed(B), committed(C)])]);
	const later = await waitOn(pr, { since: cursor(lines) }, third.deps);
	expect(later).toHaveLength(1);
	expect(later[0]).toMatch(new RegExp(`^${C} committed `));
});

test("historical timestamp and SHA starts detect pushes through repository activity, not git dates", async () => {
	for (const since of [POINT, A.slice(0, 7)]) {
		const fixture = setup(
			[
				pull(undefined, B),
				response([pushed(B, "2026-10-07T12:05:00Z"), pushed(A, "2026-10-07T11:59:00Z")]),
				response([committed(A), committed(B)]),
			],
			[A, B],
		);
		const lines = await waitOn(pr, { since }, fixture.deps);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(`2026-10-07T12:05:00Z pushed author https://github.com/contributor/fork/commit/${B}`);
	}
});

test("an explicit timestamp includes a push at that instant", async () => {
	const fixture = setup([pull(undefined, B), response([pushed(B)]), response([committed(A), committed(B)])], [A, B]);
	const lines = await waitOn(pr, { since: POINT }, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain(`${POINT} pushed author https://github.com/contributor/fork/commit/${B}`);
});

function forcePushed(sha: string, time: string) {
	return { event: "head_ref_force_pushed", id: 9, commit_id: sha, created_at: time, actor: { login: "author" } };
}

test("a historical force push prints once, from the timeline", async () => {
	const fixture = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z", "force_push"), pushed(A, "2026-10-07T11:59:00Z")]),
			response([committed(B), forcePushed(B, "2026-10-07T12:05:02Z")]),
		],
		[B],
	);
	const lines = await waitOn(pr, { since: POINT }, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:05:02Z head_ref_force_pushed author /);
});

test("the force push that created the starting head is not activity, even after resuming", async () => {
	const later = reviewed(2, "2026-10-07T12:06:00Z");
	const first = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z", "force_push")]),
			response([committed(B), reviewed(1, "2026-10-07T12:05:01Z"), forcePushed(B, "2026-10-07T12:05:02Z")]),
		],
		[B],
	);
	const lines = await waitOn(pr, {}, first.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("review-1");
	const second = setup([
		response([committed(B), reviewed(1, "2026-10-07T12:05:01Z"), forcePushed(B, "2026-10-07T12:05:02Z"), later]),
	]);
	const resumed = await waitOn(pr, { since: cursor(lines) }, second.deps);
	expect(resumed).toHaveLength(1);
	expect(resumed[0]).toContain("review-2");
});

test("a timed-out wait prints a cursor that still reports a push landing before the retry", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A)])]);
	const timeout = await waitOn(pr, { timeout: 10_000 }, first.deps).catch((error: unknown) => error);
	expect(timeout).toBeInstanceOf(WaitTimeout);
	const point = (timeout as WaitTimeout).cursor!;
	expect(point).toMatch(/^q1\./);
	// Rerunning without the cursor would take B as its starting head and stay silent.
	const second = setup([response([committed(A), committed(B)])]);
	const lines = await waitOn(pr, { since: point }, second.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(new RegExp(`^${B} committed `));
	expect(second.calls.map((call) => call.path)).toEqual([timeline]);
});

test("a wait timed out during setup resumes from the head it read, so a later push is reported", async () => {
	const first = setup([pull(), response({ message: "rate limit" }, { "retry-after": "120" }, 429)]);
	const timeout = await waitOn(pr, { timeout: 10_000 }, first.deps).catch((error: unknown) => error);
	expect(timeout).toMatchObject({ cursor: A });
	const second = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z"), pushed()]),
			response([committed(A), committed(B)]),
		],
		[A, B],
	);
	const lines = await waitOn(pr, { since: (timeout as WaitTimeout).cursor }, second.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:05:00Z pushed author /);
});

test("a later force push back to a SHA pushed before the starting point is activity", async () => {
	const fixture = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z", "force_push"), pushed(A, "2026-10-07T11:00:00Z", "force_push")]),
			response([
				committed(B),
				forcePushed(A, "2026-10-07T11:00:01Z"),
				forcePushed(B, "2026-10-07T12:05:02Z"),
				{ ...forcePushed(A, "2026-10-07T12:30:00Z"), id: 10 },
			]),
		],
		[B],
	);
	const lines = await waitOn(pr, { since: "2026-10-07T11:30:00Z" }, fixture.deps);
	expect(lines.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([
		"2026-10-07T12:05:02Z head_ref_force_pushed",
		"2026-10-07T12:30:00Z head_ref_force_pushed",
	]);
});

test("a push racing setup prints once, as a push", async () => {
	const fixture = setup([
		pull(),
		response([pushed(B, "2026-10-07T12:05:00Z"), pushed()]),
		response([committed(A), committed(B)]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:05:00Z pushed author /);
});

test("all initial timeline pages are read, and the last known page is polled before following rollover", async () => {
	const page2 = `https://api.github.com${timeline}&page=2`;
	const page3 = `https://api.github.com${timeline}&page=3`;
	const fixture = setup([
		pull(),
		response([pushed()]),
		response([committed(A)], { link: `<${page2}>; rel="next", <${page2}>; rel="last"` }),
		response([{ event: "subscribed", id: 1 }], { etag: '"tail"' }),
		response([{ event: "subscribed", id: 1 }], { link: `<${page3}>; rel="next"` }),
		response([reviewed()]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(fixture.calls.slice(3).map((call) => call.path)).toEqual([
		timeline,
		`${timeline}&page=2`,
		`${timeline}&page=2`,
		`${timeline}&page=3`,
	]);
	expect(fixture.calls.at(-1)!.headers.has("if-none-match")).toBe(false);
});

test("a full last page is reread whole, since a 304 cannot show that a next page appeared", async () => {
	const subscribed = Array.from({ length: 99 }, (_, id) => ({ event: "subscribed", id, created_at: POINT }));
	const full = [committed(A), ...subscribed];
	const page2 = `https://api.github.com${timeline}&page=2`;
	const fixture = setup([
		pull(),
		response([pushed()]),
		response(full, { etag: '"full"' }),
		response(full, { etag: '"full"', link: `<${page2}>; rel="next"` }),
		response([reviewed(1, "2026-10-07T12:12:00Z")]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:12:00Z reviewed /);
	expect(fixture.calls[4].headers.has("if-none-match")).toBe(false);
});

/** `rows` as GitHub pages them, a page's ETag and `next` link covering what it lists. */
function paged(path: string, rows: unknown[]) {
	const pages = Math.max(1, Math.ceil(rows.length / 100));
	return (page: number) => {
		const listed = rows.slice((page - 1) * 100, page * 100);
		const next = `<https://api.github.com${path}&page=${page + 1}>; rel="next"`;
		return response(listed, page < pages ? { link: next } : {});
	};
}

const noise = (count: number) => Array.from({ length: count }, (_, id) => ({ event: "subscribed", id: id + 100 }));
const notes = (count: number) => Array.from({ length: count }, (_, id) => replied(id + 100, POINT, "reviewer", null));

// Each poll lists `kept` of the rows the wait began with, then the new one.
test.each([
	{ shrink: "empties the last page", before: 105, kept: 90, pages: [1, 2, 2, 1] },
	{ shrink: "empties the last two pages", before: 205, kept: 90, pages: [1, 2, 3, 3, 2, 1] },
	{
		shrink: "shifts the new row off a last page that later rows refill",
		before: 105,
		kept: 99,
		pages: [1, 2, 2, 1, 2],
	},
	{ shrink: "deletes nothing", before: 105, kept: 105, pages: [1, 2, 2] },
])("a deletion that $shrink hides no later activity", async ({ before, kept, pages }) => {
	const late = "2026-10-07T12:12:00Z";
	const numbers = (paths: string[]) => paths.map((path) => Number(/&page=(\d+)/.exec(path)?.[1] ?? 1));
	const replies = `${base}/pulls/1/comments?per_page=100&since=2026-10-07T11:59:59.000Z`;
	const split = Math.ceil(before / 100);

	const refill = kept === 99 ? noise(5) : [];
	const first = paged(timeline, [committed(A), ...noise(before - 1)]);
	const second = paged(timeline, [committed(A), ...noise(kept - 1), reviewed(1, late), ...refill]);
	const events = setup([
		pull(),
		response([pushed()]),
		...pages.map((page, index) => (index < split ? first : second)(page)),
	]);
	expect((await waitOn(pr, {}, events.deps))[0]).toMatch(/^2026-10-07T12:12:00Z reviewed /);
	expect(numbers(events.calls.slice(3).map((call) => call.path))).toEqual(pages);

	const was = paged(replies, notes(before));
	const now = paged(replies, [...notes(kept), replied(1, late), ...(kept === 99 ? notes(5) : [])]);
	const threads = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		comments: pages.map((page, index) => (index < split ? was : now)(page)),
	});
	expect((await waitOn(pr, {}, threads.deps))[0]).toMatch(/^2026-10-07T12:12:00Z replied /);
	const read = threads.sideCalls.filter((call) => call.path.includes("/comments"));
	expect(numbers(read.map((call) => call.path))).toEqual(pages);
});

test("a last page emptied before any new activity is not polled again", async () => {
	const full = [committed(A), ...noise(99)];
	const was = paged(timeline, [...full, ...noise(5)]);
	const now = paged(timeline, full);
	const later = paged(timeline, [...full.slice(0, 99), reviewed(1, "2026-10-07T12:12:00Z")]);
	const fixture = setup([pull(), response([pushed()]), was(1), was(2), now(2), now(1), later(1)]);
	expect((await waitOn(pr, {}, fixture.deps))[0]).toMatch(/^2026-10-07T12:12:00Z reviewed /);
	expect(fixture.responses).toEqual([]);
});

test("a review landing after the last scheduled poll is reported by a final poll before the timeout", async () => {
	// 540 s polls at 0 and 300 s; the final poll at 510 s reads a review from 480 s.
	const fixture = setup([
		pull(),
		response([pushed()]),
		response([committed(A)], { etag: '"e"' }),
		response(null, {}, 304),
		response([committed(A), reviewed(1, "2026-10-07T12:18:00Z")]),
	]);
	const lines = await waitOn(pr, { timeout: 540_000 }, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:18:00Z reviewed /);
	expect(fixture.sleeps).toEqual([300_000, 210_000]);
});

test("a review landing after the final poll is left for the timeout's cursor, never dropped", async () => {
	const first = setup([
		pull(),
		response([pushed()]),
		response([committed(A)], { etag: '"e"' }),
		response(null, {}, 304),
		response(null, {}, 304),
	]);
	const timeout = await waitOn(pr, { timeout: 540_000 }, first.deps).catch((error: unknown) => error);
	expect(timeout).toBeInstanceOf(WaitTimeout);
	expect(first.sleeps).toEqual([300_000, 210_000, 30_000]);
	const second = setup([response([committed(A), reviewed(1, "2026-10-07T12:18:50Z")])]);
	const lines = await waitOn(pr, { since: (timeout as WaitTimeout).cursor }, second.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:18:50Z reviewed /);
});

test("older initial pages are not skipped even when the last page has no recent activity", async () => {
	const page2 = `https://api.github.com${timeline}&page=2`;
	const fixture = setup(
		[
			pull(),
			response([pushed()]),
			response([reviewed(), committed(A)], { link: `<${page2}>; rel="next"` }),
			response([committed(B)]),
		],
		[B, A],
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(fixture.calls).toHaveLength(5);
});

test("GitHub errors and malformed successful bodies never become activity", async () => {
	for (const bad of [
		response({ message: "bad credentials" }, {}, 401),
		response({ message: "not an array" }),
		response([{ event: "reviewed", id: 1, submitted_at: "yesterday" }]),
	]) {
		const fixture = setup([pull(), response([pushed()]), bad]);
		await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow();
		expect(fixture.sleeps).toEqual([]);
	}
});

test("rate limits honor Retry-After and then exponentially back off", async () => {
	const fixture = setup([
		response({ message: "rate limit exceeded" }, { "retry-after": "120" }, 429),
		response({ message: "secondary rate limit" }, {}, 403),
		pull(),
		response([pushed()]),
		response([reviewed()]),
	]);
	await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([120_000, 120_000]);
	expect(fixture.warnings).toHaveLength(2);
});

test("primary rate limit reset and server poll intervals are honored", async () => {
	const reset = Date.parse("2026-10-07T12:11:00Z") / 1000;
	const fixture = setup([
		response(
			{ message: "API rate limit exceeded" },
			{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${reset}` },
			403,
		),
		pull(),
		response([pushed()]),
		response([], { "x-poll-interval": "600" }),
		response([reviewed()]),
	]);
	await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([60_000, 600_000]);
});

test("a server poll interval past the final poll skips it rather than polling early", async () => {
	// A 600 s X-Poll-Interval outlasts a 540 s timeout, so no final poll runs at 510 s.
	const fixture = setup([pull(), response([pushed()]), response([], { "x-poll-interval": "600" })]);
	await expect(waitOn(pr, { timeout: 540_000 }, fixture.deps)).rejects.toBeInstanceOf(WaitTimeout);
	expect(fixture.sleeps).toEqual([540_000]);
});

test("persistent rate limiting eventually fails loudly instead of masking an error", async () => {
	const fixture = setup(Array.from({ length: 7 }, () => response({ message: "secondary rate limit" }, {}, 403)));
	await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow("rate limit persisted");
	expect(fixture.sleeps).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000]);
});

test("a permission-denied 403 fails without rate-limit retries", async () => {
	const fixture = setup([response({ message: "Resource not accessible by integration" }, {}, 403)]);
	await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow("HTTP 403");
	expect(fixture.sleeps).toEqual([]);
});

test("timeout is distinct and limits both poll sleeps and rate-limit waits", async () => {
	for (const responses of [
		[pull(), response([pushed()]), response([])],
		[response({ message: "rate limit" }, { "retry-after": "120" }, 429)],
	]) {
		const fixture = setup(responses);
		await expect(waitOn(pr, { timeout: 10_000 }, fixture.deps)).rejects.toBeInstanceOf(WaitTimeout);
		expect(fixture.sleeps).toEqual([10_000]);
	}
	// A deadline before the PR is read can only hand back the starting point it was given.
	const setupLimited = setup([response({ message: "rate limit" }, { "retry-after": "120" }, 429)]);
	await expect(waitOn(pr, { since: POINT, timeout: 10_000 }, setupLimited.deps)).rejects.toMatchObject({
		cursor: POINT,
	});
});

test("a head GitHub has yet to list is waited for, then starts at its listed push time", async () => {
	const fixture = setup([
		pull(),
		response([pushed(B, "2026-10-07T11:50:00Z")]),
		response([pushed(B, "2026-10-07T11:50:00Z")]),
		response([pushed(), pushed(B, "2026-10-07T11:50:00Z")]),
		response([committed(A), reviewed(1, "2026-10-07T11:55:00Z"), reviewed(2)]),
	]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("pullrequestreview-2 q1.");
	expect(fixture.sleeps).toEqual([15_000, 15_000]);
	expect(fixture.warnings).toEqual([`GitHub has not listed the push of ${A} yet; waiting for it`]);
});

test("a timeout while GitHub has yet to list the head resumes from that head", async () => {
	const fixture = setup([pull(), response([]), response([])]);
	const timeout = await waitOn(pr, { timeout: 20_000 }, fixture.deps).catch((error: unknown) => error);
	expect(timeout).toBeInstanceOf(WaitTimeout);
	expect(timeout).toMatchObject({ cursor: A });
});

test("unresolvable pushed SHA fails with a timestamp recommendation", async () => {
	const fixture = setup([pull(), response([pushed()])]);
	await expect(waitOn(pr, { since: B }, fixture.deps)).rejects.toThrow("pass a timestamp with --since");
});

test("a SHA a merge into the branch made resolves to the merge's time, and the merge never prints as a push", async () => {
	for (const type of ["pr_merge", "merge_queue_merge"]) {
		const fixture = setup(
			[
				pull(),
				response([pushed(A, POINT, type), pushed(B, "2026-10-07T11:00:00Z")]),
				response([
					committed(B),
					committed(A),
					reviewed(1, "2026-10-07T11:30:00Z"),
					reviewed(2, "2026-10-07T12:05:00Z"),
				]),
			],
			[B, A],
		);
		const lines = await waitOn(pr, { since: A }, fixture.deps);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("pullrequestreview-2 q1.");
	}
});

test("the current head a merge into the branch made is the default point", async () => {
	const fixture = setup([pull(), response([pushed(A, POINT, "pr_merge")]), response([committed(A), reviewed()])]);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("pullrequestreview-1 q1.");
});

test("a merge into the branch after the point is reported as its new commit, not as a push", async () => {
	const fixture = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z", "pr_merge"), pushed()]),
			response([committed(A), committed(B)]),
		],
		[A, B],
	);
	const lines = await waitOn(pr, { since: A }, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(new RegExp(`^${B} committed `));
});

test("a branch update that is not a move never resolves the point", async () => {
	const fixture = setup([pull(), response([pushed(), pushed(B, POINT, "branch_deletion")])]);
	await expect(waitOn(pr, { since: B }, fixture.deps)).rejects.toThrow(
		new InputError(`cannot resolve push time for ${B}; pass a timestamp with --since`),
	);
});

test("SHA lookup paginates repository activity", async () => {
	const fixture = setup(
		[
			pull(undefined, B),
			response([pushed(B, "2026-10-07T12:05:00Z")], {
				link: '<https://api.github.com/repos/contributor/fork/activity?page=2>; rel="next"',
			}),
			response([pushed()]),
			response([committed(A), committed(B)]),
		],
		[A, B],
	);
	const lines = await waitOn(pr, { since: A }, fixture.deps);
	expect(lines[0]).toContain("pushed author");
	expect(fixture.calls[3].path).toBe("/repos/contributor/fork/activity?page=2");
});

test("deleted forks accept timestamps but cannot guess SHA push times", async () => {
	const missing = setup([pull(null)]);
	await expect(waitOn(pr, {}, missing.deps)).rejects.toThrow("pass a timestamp");
	const timestamp = setup([pull(null), response([reviewed()])]);
	expect(await waitOn(pr, { since: POINT }, timestamp.deps)).toHaveLength(1);
});

test("untrusted pagination cannot leak an authorization token", async () => {
	const fixture = setup([
		pull(),
		response([pushed()]),
		response([], { link: '<https://evil.example/timeline>; rel="next"' }),
	]);
	await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow("pagination URL");
	expect(fixture.calls).toHaveLength(4);
});

test("malformed and wrong-PR cursors fail without requests", async () => {
	const first = setup([pull(), response([pushed()]), response([reviewed()])]);
	const other = cursor(await waitOn(pr, {}, first.deps));
	for (const point of ["q1.garbage", other]) {
		const fixture = setup([]);
		await expect(waitOn({ ...pr, number: 2 }, { since: point }, fixture.deps)).rejects.toThrow(
			"invalid --since cursor",
		);
		expect(fixture.calls).toEqual([]);
	}
	const recased = setup([]);
	await expect(waitOn(pr, { since: `Q1.${other.slice(3)}` }, recased.deps)).rejects.toThrow(
		"cursors start with lower-case q1.",
	);
	expect(recased.calls).toEqual([]);
});

test("PR URL parsing and timeout usage fail before authentication", async () => {
	expect(parsePull("https://github.com/example/project/pull/123")).toEqual({
		owner: "example",
		repo: "project",
		number: 123,
	});
	expect(parsePull("https://evil.example/example/project/pull/1")).toBeNull();
	const output = { stdout: () => {}, stderr: () => {} };
	for (const args of [["pr", "1"], ["land", "1"], ["decisions"]])
		for (const timeout of ["0", "-1", "NaN", "Infinity", "2147484", "10x", "0.1ms"])
			expect(await main(["wait", ...args, "--timeout", timeout], output)).toBe(2);
});

test("a bare PR number outside a checkout says to pass the URL instead", async () => {
	const outside = mkdtempSync(join(tmpdir(), "quest-wait-"));
	try {
		const asked = async () => {
			throw new Error("asked GitHub");
		};
		await expect(resolvePulls(outside, ["1"], asked)).rejects.toThrow(InputError);
		await expect(resolvePulls(outside, ["1"], asked)).rejects.toThrow(
			"pass the full GitHub PR URL, or run inside a checkout",
		);
	} finally {
		rmSync(outside, { recursive: true });
	}
});

test("auto-merge left on a moved head wakes the wait once per head, naming the head it was enabled on", async () => {
	const pinned = (head: string) =>
		checks([], head, undefined, head, {
			headRefName: "feature/a",
			headRepository: { nameWithOwner: "contributor/fork" },
			autoMergeRequest: {
				enabledAt: POINT,
				commitBody: `Quest-Land-Head: ${A}`,
				enabledBy: { login: "kixelated" },
			},
		});
	const first = setup([pull(undefined, B), response([pushed(B)]), response([committed(A), committed(B)])], [A, B], {
		checks: [pinned(B)],
	});
	const moved = await waitOn(pr, {}, first.deps);
	expect(moved).toHaveLength(1);
	expect(moved[0]).toMatch(
		new RegExp(
			`^2026-10-07T12:10:00.000Z auto-merge:moved kixelated https://github.com/example/project/pull/1/commits/${A} q1\\.`,
		),
	);
	// Resuming reports other activity, not the same moved head again.
	const next = setup([response([committed(A), committed(B), reviewed(2, LATEST)])], [A, B], { checks: [pinned(B)] });
	const lines = await waitOn(pr, { since: cursor(moved) }, next.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/ reviewed reviewer /);
});

test("auto-merge on the current head is not activity", async () => {
	const current = () =>
		checks([], A, undefined, A, {
			autoMergeRequest: {
				enabledAt: POINT,
				commitBody: `Quest-Land-Head: ${A}`,
				enabledBy: { login: "kixelated" },
			},
		});
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [current(), current()],
	});
	await expect(waitOn(pr, { timeout: 60_000 }, fixture.deps)).rejects.toBeInstanceOf(WaitTimeout);
});

test("a changed head during the commit listing fails rather than swallowing a push", async () => {
	const fixture = setup([pull()], [A, B]);
	await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow("head changed during setup");
	expect(fixture.calls).toHaveLength(2);
});

test("malformed timestamps and unexpected 304 responses fail without phantom activity", async () => {
	const invalid = setup([]);
	await expect(waitOn(pr, { since: "yesterday" }, invalid.deps)).rejects.toThrow("invalid timestamp");
	expect(invalid.calls).toHaveLength(0);
	const cached = setup([pull(), response([pushed()]), response(null, {}, 304)]);
	await expect(waitOn(pr, {}, cached.deps)).rejects.toThrow("without a cached response");
});

test("a clean review's reaction on the PR body ends the wait", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		graphql: [reactions([reacted("r1", "2026-10-07T12:05:00Z")])],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(
		/^2026-10-07T12:05:00Z reacted:thumbs_up codex\[bot\] https:\/\/github.com\/example\/project\/pull\/1 q1\./,
	);
	expect(graphql(fixture)[0]).toMatchObject({ variables: { owner: "example", repo: "project", number: 1 } });
});

test("reactions on reviews are read from every page of reviews", async () => {
	const review = (id: number, nodes: unknown[]) => ({
		url: `https://github.com/example/project/pull/1#pullrequestreview-${id}`,
		reactions: { nodes },
	});
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		graphql: [
			reactions([], [review(1, [])], { hasNextPage: true, endCursor: "next" }),
			reactions([], [review(2, [reacted("r2", POINT, "author", "EYES")])]),
		],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("reacted:eyes author https://github.com/example/project/pull/1#pullrequestreview-2");
	expect(graphql(fixture).map((body) => body.variables.after)).toEqual([null, "next"]);
});

test("a review-thread reply wakes the waiter, but its own activity and a thread's first comment do not", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		comments: [
			response([replied(1, POINT, "reviewer", null), replied(2, POINT, "waiter")], { etag: '"c"' }),
			response([replied(1, POINT, "reviewer", null), replied(2, POINT, "waiter"), replied(3)]),
		],
		graphql: [reactions([reacted("r1", POINT, "waiter")]), reactions([reacted("r1", POINT, "waiter")])],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(
		/^2026-10-07T12:00:00Z replied reviewer https:\/\/github.com\/example\/project\/pull\/1#discussion_r3 q1\./,
	);
	expect(fixture.sleeps).toEqual([300_000]);
	const comments = fixture.sideCalls.filter((call) => call.path.includes("/comments"));
	expect(comments.map((call) => call.path)).toEqual([
		`${base}/pulls/1/comments?per_page=100&since=2026-10-07T11:59:59.000Z`,
		`${base}/pulls/1/comments?per_page=100&since=2026-10-07T11:59:59.000Z`,
	]);
	expect(comments[1].headers.get("if-none-match")).toBe('"c"');
});

test("resuming tracks replies and reactions separately, so neither replays nor hides the other", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		graphql: [reactions([reacted("r1", "2026-10-07T12:05:00Z")])],
	});
	const point = cursor(await waitOn(pr, {}, first.deps));
	// A reply older than the reaction, first visible after the waiter returned.
	const second = setup([response([committed(A)])], [A], {
		comments: [response([replied(2, "2026-10-07T12:03:00Z")])],
		graphql: [reactions([reacted("r1", "2026-10-07T12:05:00Z")])],
	});
	const lines = await waitOn(pr, { since: point }, second.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:03:00Z replied reviewer /);
	expect(second.sideCalls[0].path).toContain("since=2026-10-07T11:59:59.000Z");
	const third = setup([response([committed(A)]), response([committed(A)])], [A], {
		comments: [response([replied(2, "2026-10-07T12:03:00Z")]), response([replied(2, "2026-10-07T12:03:00Z")])],
		graphql: [
			reactions([reacted("r1", "2026-10-07T12:05:00Z")]),
			reactions([reacted("r1", "2026-10-07T12:05:00Z"), reacted("r2", "2026-10-07T12:05:00Z")]),
		],
	});
	const later = await waitOn(pr, { since: cursor(lines) }, third.deps);
	expect(later).toHaveLength(1);
	expect(later[0]).toContain("reacted:thumbs_up");
	expect(third.sleeps).toEqual([300_000]);
	expect(third.sideCalls[0].path).toContain("since=2026-10-07T12:02:59.000Z");
});

test("GraphQL errors fail loudly instead of hiding reactions", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		graphql: [response({ errors: [{ message: "Could not resolve to a PullRequest" }] })],
	});
	await expect(waitOn(pr, {}, fixture.deps)).rejects.toThrow("GitHub GraphQL error");
});

const LATER = "2026-10-07T12:05:00Z";
const LATEST = "2026-10-07T12:08:00Z";

test("a required failure wakes the wait, naming the check and linking its details", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [
			checks([
				{ name: "lint", result: "FAILURE", time: LATER },
				{ name: "build and test", required: true, result: "TIMED_OUT", time: LATEST },
				{ name: "check", required: true },
			]),
		],
		protected: ["build and test", "check"],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(2);
	expect(lines[0]).toContain("check:failed lint");
	expect(lines[1]).toMatch(
		/^2026-10-07T12:08:00Z checks:failed build_and_test https:\/\/github.com\/example\/project\/actions\/runs\/1\/job\/14 q1\./,
	);
	expect(fixture.checkCalls[0].body).toMatchObject({ variables: { owner: "example", repo: "project", number: 1 } });
});

test("an optional failure wakes separately, and resuming still waits for all checks before reporting a required pass", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [
			checks([
				{ name: "lint", result: "FAILURE", time: LATER },
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "test", required: true },
			]),
		],
		ruled: ["check", "test"],
	});
	const failed = await waitOn(pr, {}, first.deps);
	expect(failed).toHaveLength(1);
	expect(failed[0]).toMatch(/^2026-10-07T12:05:00Z check:failed lint /);
	const next = setup([response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([
				{ name: "lint", result: "FAILURE", time: LATER },
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "test", required: true, result: "SKIPPED", time: LATEST },
				{ name: "slow" },
			]),
			checks([
				{ name: "lint", result: "FAILURE", time: LATER },
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "test", required: true, result: "SKIPPED", time: LATEST },
				{ name: "slow", result: "SUCCESS", time: LATER },
			]),
		],
		ruled: ["check", "test"],
	});
	const lines = await waitOn(pr, { since: cursor(failed) }, next.deps);
	expect(next.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed test /);
	// Every wait reads the base's requirements just once.
	expect(next.ruleCalls.map((call) => call.path)).toEqual([
		`${base}/branches/main`,
		`${base}/rules/branches/main?per_page=100`,
	]);
});

test("classic protection that lists only contexts still names required checks", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "check", required: true, result: "SUCCESS", time: LATER }]),
			checks([
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "gate", required: true, result: "SUCCESS", time: LATEST },
			]),
		],
		protected: ["check", "gate"],
		contextsOnly: true,
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed gate /);
});

test("a gated base's quest land check, which no head carries, never holds back checks:passed", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [checks([{ name: "check", required: true, result: "SUCCESS", time: LATER }])],
		ruled: ["check", "quest land"],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:05:00Z checks:passed check /);
});

test("optional checks never stand in for required checks that have not started", async () => {
	const fixture = setup(
		[pull(), response([pushed()]), response([committed(A)]), response([committed(A)]), response([committed(A)])],
		[A],
		{
			checks: [
				checks([{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" }]),
				checks([
					{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" },
					{ name: "check", required: true, result: "SUCCESS", time: LATER },
				]),
				checks([
					{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" },
					{ name: "check", required: true, result: "SUCCESS", time: LATER },
					{ name: "gate", required: true, result: "SUCCESS", time: LATEST },
				]),
			],
			protected: ["check"],
			ruled: ["gate"],
		},
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000, 300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed gate /);
});

test("a required check named on a later page of rules holds back checks:passed", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "check", required: true, result: "SUCCESS", time: LATER }]),
			checks([
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "deploy", required: true, result: "SUCCESS", time: LATEST, app: 42 },
			]),
		],
		ruled: ["check"],
		rules: [
			{
				type: "required_status_checks",
				parameters: { required_status_checks: [{ context: "deploy", integration_id: 42 }] },
			},
		],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed deploy /);
	expect(fixture.ruleCalls.map((call) => call.path)).toEqual([
		`${base}/branches/main`,
		`${base}/rules/branches/main?per_page=100`,
		`${base}/rules/branches/main?per_page=100&page=2`,
	]);
});

test("a required check from another app than its requirement names holds back checks:passed", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "check", required: true, result: "SUCCESS", time: LATER, app: 99 }]),
			checks([
				{ name: "check", required: true, result: "SUCCESS", time: LATER, app: 99 },
				{ name: "check", required: true, result: "SUCCESS", time: LATEST, id: 5 },
			]),
		],
		ruled: ["check"],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toEqual([expect.stringMatching(/^2026-10-07T12:08:00Z checks:passed check /)]);
});

const CI = ".github/workflows/ci.yml";
const workflowRule = { type: "workflows", parameters: { workflows: [{ path: CI, repository_id: 1 }] } };

test("a required workflow requires its jobs, keeps optional checks optional, and holds back checks:passed until its run finishes", async () => {
	const fixture = setup(
		[pull(), response([pushed()]), response([committed(A)]), response([committed(A)]), response([committed(A)])],
		[A],
		{
			checks: [
				checks([{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" }]),
				// The run's next job has not been created yet.
				checks([
					{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" },
					{ name: "build", result: "SUCCESS", time: LATER, workflow: CI, running: true },
				]),
				checks([
					{ name: "lint", result: "FAILURE", time: "2026-10-07T11:59:00Z" },
					{ name: "build", result: "SUCCESS", time: LATER, workflow: CI },
					{ name: "gate", result: "SUCCESS", time: LATEST, workflow: CI },
				]),
			],
			rules: [workflowRule],
		},
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000, 300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed gate /);
});

test("a failing job in a required workflow wakes the wait", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [
			checks([
				{ name: "lint", result: "SUCCESS", time: LATER },
				{ name: "build", result: "FAILURE", time: LATEST, workflow: CI, running: true },
			]),
		],
		rules: [workflowRule],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:failed build /);
});

test("checks:passed is dated when the head goes idle, after required checks finished before the start", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "check", required: true, result: "SUCCESS", time: POINT }, { name: "slow" }]),
			checks([
				{ name: "check", required: true, result: "SUCCESS", time: POINT },
				{ name: "slow", result: "SUCCESS", time: LATEST },
			]),
		],
		protected: ["check"],
	});
	const lines = await waitOn(pr, { since: LATER }, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed check /);
	const query = (fixture.checkCalls[0].body as { query: string }).query.replace(/\s+/g, " ");
	expect(query).toContain("... on CheckRun { databaseId name");
	expect(query).toContain("checkSuite { databaseId status app { databaseId }");
});

test("with no required checks, an unfinished workflow run holds back checks:passed", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "build", result: "SUCCESS", time: LATER, running: true }]),
			checks([
				{ name: "build", result: "SUCCESS", time: LATER },
				{ name: "gate", result: "SUCCESS", time: LATEST },
			]),
		],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:passed gate /);
});

test("a repository with no required checks requires every check, commit statuses included", async () => {
	const fixture = setup(
		[pull(), response([pushed()]), response([committed(A)]), response([committed(A)]), response([committed(A)])],
		[A],
		{
			checks: [
				checks([]),
				checks([
					{ name: "check", result: "NEUTRAL", time: LATER },
					{ name: "ci/legacy", status: true },
				]),
				checks([
					{ name: "check", result: "NEUTRAL", time: LATER },
					{ name: "ci/legacy", status: true, result: "ERROR", time: LATEST },
				]),
			],
		},
	);
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000, 300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(
		/^2026-10-07T12:08:00Z checks:failed ci\/legacy https:\/\/github.com\/example\/project\/pull\/1\/checks q1\./,
	);
});

test("results reached before an explicit starting point are not reported", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [checks([{ name: "check", required: true, result: "FAILURE", time: LATER }])],
		protected: ["check"],
	});
	const timeout = await waitOn(pr, { since: LATEST, timeout: 10_000 }, fixture.deps).catch((error: unknown) => error);
	expect(timeout).toBeInstanceOf(WaitTimeout);
});

test("a resumed wait never replays a reported result, but a push starts over for the new head", async () => {
	const failing = (head: string, time = LATER) =>
		checks([{ name: "check", required: true, result: "FAILURE", time }], head);
	const protect = { protected: ["check"] };
	const first = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [failing(A)],
		...protect,
	});
	const reported = await waitOn(pr, {}, first.deps);
	expect(reported[0]).toContain("checks:failed check");
	// The same failure is not reported again; the push is.
	const second = setup([response([committed(A)]), response([committed(A), committed(B)])], [A], {
		checks: [failing(A), failing(A)],
		...protect,
	});
	const pushedLines = await waitOn(pr, { since: cursor(reported) }, second.deps);
	expect(second.sleeps).toEqual([300_000]);
	expect(pushedLines).toHaveLength(1);
	expect(pushedLines[0]).toMatch(new RegExp(`^${B} committed `));
	// The new head's failure is reported even though the old head's was.
	const third = setup([response([committed(A), committed(B)])], [A], { checks: [failing(B, LATEST)], ...protect });
	const again = await waitOn(pr, { since: cursor(pushedLines) }, third.deps);
	expect(again).toHaveLength(1);
	expect(again[0]).toMatch(/^2026-10-07T12:08:00Z checks:failed check /);
	// A later pass on that head is still reported once.
	const fourth = setup([response([committed(A), committed(B)])], [A], {
		checks: [checks([{ name: "check", required: true, result: "SUCCESS", time: "2026-10-07T12:09:00Z" }], B)],
		...protect,
	});
	const passed = await waitOn(pr, { since: cursor(again) }, fourth.deps);
	expect(passed).toHaveLength(1);
	expect(passed[0]).toContain("checks:passed check");
});

test("a timed-out wait's cursor still reports a result reached during the first wait", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		checks: [checks([{ name: "check", required: true }])],
		protected: ["check"],
	});
	const timeout = await waitOn(pr, { timeout: 10_000 }, first.deps).catch((error: unknown) => error);
	const second = setup([response([committed(A)])], [A], {
		checks: [checks([{ name: "check", required: true, result: "SUCCESS", time: LATER }])],
		protected: ["check"],
	});
	const lines = await waitOn(pr, { since: (timeout as WaitTimeout).cursor }, second.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("checks:passed check");
});

test("checks are read from every page, and a head racing the read waits for the next poll", async () => {
	const page = { hasNextPage: true, endCursor: "next" };
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		checks: [
			checks([{ name: "check", required: true, result: "FAILURE", time: LATER }], A, undefined, B),
			checks([{ name: "check", required: true, result: "SUCCESS", time: LATER }], A, page),
			checks([{ name: "test", required: true, result: "FAILURE", time: LATEST }]),
		],
		protected: ["check", "test"],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(fixture.sleeps).toEqual([300_000]);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z checks:failed test /);
	expect(fixture.checkCalls.map((call) => (call.body as { variables: { after: unknown } }).variables.after)).toEqual([
		null,
		null,
		"next",
	]);
});

function edited(id: number, updated = LATER, body = "Review completed", login = "codex[bot]") {
	return {
		id,
		body,
		created_at: "2026-10-06T12:00:00Z",
		updated_at: updated,
		user: { login },
		html_url: `https://github.com/example/project/pull/1#issuecomment-${id}`,
	};
}

test("edited bot comments wake once, including different edits in the same second", async () => {
	const first = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		edits: [response([edited(1)])],
	});
	const lines = await waitOn(pr, {}, first.deps);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toMatch(/^2026-10-07T12:05:00Z edited codex\[bot\] /);
	expect(Buffer.from(cursor(lines).slice(3), "base64url").toString()).not.toContain("Review completed");
	const resumed = setup([response([committed(A)]), response([committed(A)])], [A], {
		edits: [response([edited(1)]), response([edited(1, LATER, "Security review completed")])],
	});
	const changed = await waitOn(pr, { since: cursor(lines) }, resumed.deps);
	expect(resumed.sleeps).toEqual([300_000]);
	expect(changed[0]).toContain(" edited codex[bot] ");
});

test("edits reread every creation-ordered page, so an old first-page comment can change", async () => {
	const page2 = `${base}/issues/1/comments?per_page=100&page=2`;
	const untouched = { ...edited(1, POINT), created_at: POINT };
	const fixture = setup([pull(), response([pushed()]), response([committed(A)]), response([committed(A)])], [A], {
		edits: [
			response([untouched], { link: `<https://api.github.com${page2}>; rel="next"` }),
			response([]),
			response([edited(1)]),
		],
	});
	expect((await waitOn(pr, {}, fixture.deps))[0]).toContain(" edited codex[bot] ");
	expect(fixture.editCalls.map((call) => call.path)).toEqual([
		`${base}/issues/1/comments?per_page=100&since=2026-10-07T11:59:59.000Z`,
		page2,
		`${base}/issues/1/comments?per_page=100&since=2026-10-07T11:59:59.000Z`,
	]);
});

test("a later failing optional check cannot name the aggregate required pass", async () => {
	const fixture = setup([pull(), response([pushed()]), response([committed(A)])], [A], {
		protected: ["check"],
		checks: [
			checks([
				{ name: "check", required: true, result: "SUCCESS", time: LATER },
				{ name: "optional", result: "FAILURE", time: LATEST },
			]),
		],
	});
	const lines = await waitOn(pr, {}, fixture.deps);
	expect(lines).toHaveLength(2);
	expect(lines[0]).toMatch(/^2026-10-07T12:08:00Z check:failed optional /);
	expect(lines[1]).toMatch(/^2026-10-07T12:08:00Z checks:passed check /);
});

function landingFixture(
	polls: Record<string, Record<string, unknown>>[],
	options: {
		activity?: unknown[];
		protected?: string[];
		ruled?: string[];
	} = {},
) {
	const sleeps: number[] = [];
	const queries: string[] = [];
	const restCalls: string[] = [];
	let clock = Date.parse(POINT);
	let index = 0;
	const deps = reading({
		token: "test-token",
		quota: "wait",
		now: () => clock,
		warn: () => {},
		sleep: async (ms: number) => {
			sleeps.push(ms);
			clock += ms;
		},
		fetch: async (url: string | URL | Request, init?: RequestInit) => {
			const parsed = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
			if (parsed.pathname === "/graphql") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
				queries.push(body.query ?? "");
				const data = polls[Math.min(index++, polls.length - 1)]!;
				return response({ data: { repository: data } });
			}
			const path = `${parsed.pathname}${parsed.search}`;
			restCalls.push(path);
			if (parsed.pathname.endsWith("/activity")) {
				return response(options.activity ?? []);
			}
			if (parsed.pathname.includes("/rules/branches/")) {
				const rules = options.ruled?.length
					? [
							{
								type: "required_status_checks",
								parameters: {
									required_status_checks: options.ruled.map((context) => ({
										context,
										integration_id: null,
									})),
								},
							},
						]
					: [];
				return response(rules);
			}
			if (parsed.pathname.includes("/branches/")) {
				const checks = options.protected?.map((context) => ({ context, app_id: null })) ?? [];
				return response({
					protected: checks.length > 0,
					protection: { required_status_checks: { checks } },
				});
			}
			throw new Error(`unexpected landing fixture request: ${path}`);
		},
	});
	return { deps, sleeps, queries, restCalls };
}

function landingPull(number: number, overrides: Record<string, unknown> = {}) {
	const head = typeof overrides.headRefOid === "string" ? overrides.headRefOid : A;
	return {
		url: `https://github.com/example/project/pull/${number}`,
		state: "OPEN",
		baseRefName: "main",
		headRefOid: head,
		headRefName: `feature/p${number}`,
		headRepository: { nameWithOwner: "contributor/fork" },
		mergeable: "MERGEABLE",
		mergedAt: null,
		closedAt: null,
		mergedBy: null,
		autoMergeRequest: { enabledAt: POINT, commitBody: pin(head), enabledBy: { login: "maintainer" } },
		mergeQueueEntry: null,
		commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
		...overrides,
	};
}

function landingCheck(
	name: string,
	conclusion: string,
	{ required = false, url = `https://github.com/example/project/actions/runs/1/job/${name}` } = {},
) {
	return {
		__typename: "CheckRun",
		databaseId: 1,
		name,
		status: "COMPLETED",
		conclusion,
		detailsUrl: url,
		isRequired: required,
		checkSuite: { databaseId: 10, app: { databaseId: 15368 }, workflowRun: null },
	};
}

test("wait land batches multiple PRs and wakes on merge and unqueued with no cursor", async () => {
	const pr2 = { owner: "example", repo: "project", number: 2 };
	const pr3 = { owner: "example", repo: "project", number: 3 };
	const fixture = landingFixture([
		{
			p1: landingPull(1),
			p2: landingPull(2, {
				autoMergeRequest: null,
				mergeQueueEntry: { state: "QUEUED" },
			}),
			p3: landingPull(3),
		},
		{
			p1: landingPull(1, { state: "MERGED", mergedAt: LATER, mergedBy: { login: "moq-bot" } }),
			p2: landingPull(2, {
				autoMergeRequest: null,
				mergeQueueEntry: { state: "QUEUED" },
			}),
			p3: landingPull(3, { autoMergeRequest: null }),
		},
	]);
	const lines = await waitForLanding(async () => ({ pulls: [pr, pr2, pr3, pr], deps: fixture.deps }), {}, fixture.deps);
	expect(fixture.queries).toHaveLength(2);
	expect(fixture.queries[0]).toContain("p1: pullRequest(number: 1)");
	expect(fixture.queries[0]).toContain("p2: pullRequest(number: 2)");
	expect(fixture.queries[0]).toContain("p3: pullRequest(number: 3)");
	expect(fixture.sleeps).toEqual([LAND_POLL]);
	expect(fixture.restCalls).toEqual([]);
	expect(lines).toEqual([
		`${LATER} merged moq-bot https://github.com/example/project/pull/1`,
		`${new Date(Date.parse(POINT) + LAND_POLL).toISOString()} unqueued - https://github.com/example/project/pull/3`,
	]);
});

test("wait land reports closed, unqueued, and moved auto-merge pins", async () => {
	const prs = [1, 2, 3].map((number) => ({ owner: "example", repo: "project", number }));
	const fixture = landingFixture([
		{
			p1: landingPull(1, { state: "CLOSED", closedAt: LATER }),
			p2: landingPull(2, { autoMergeRequest: null }),
			p3: landingPull(3, {
				headRefOid: B,
				autoMergeRequest: { enabledAt: POINT, commitBody: pin(A), enabledBy: { login: "alice" } },
			}),
		},
	]);
	const lines = await waitForLanding(async () => ({ pulls: prs, deps: fixture.deps }), {}, fixture.deps);
	expect(lines).toEqual([
		`${LATER} closed - https://github.com/example/project/pull/1`,
		`${new Date(Date.parse(POINT)).toISOString()} unqueued - https://github.com/example/project/pull/2`,
		`${POINT} auto-merge:moved alice https://github.com/example/project/pull/3/commits/${A}`,
	]);
});

test("wait land detects moved heads on unpinned auto-merge using a cached activity lookup", async () => {
	const unpinned = { enabledAt: POINT, commitBody: "", enabledBy: { login: "alice" } };
	const fixture = landingFixture(
		[
			{ p1: landingPull(1, { headRefOid: A, autoMergeRequest: unpinned }) },
			{ p1: landingPull(1, { headRefOid: B, autoMergeRequest: unpinned }) },
		],
		{
			activity: [pushed(A, "2026-10-07T11:55:00Z")],
		},
	);
	const lines = await waitForLanding(async () => ({ pulls: [pr], deps: fixture.deps }), {}, fixture.deps);
	expect(fixture.sleeps).toEqual([LAND_POLL]);
	expect(fixture.restCalls).toEqual(["/repos/contributor/fork/activity?ref=feature%2Fp1&per_page=100"]);
	expect(lines).toEqual([`${POINT} auto-merge:moved alice https://github.com/example/project/pull/1/commits/${A}`]);
});

test("wait land wakes unpinned armed PRs on conflicts and required check failures, but not optional failures or pinned PRs", async () => {
	const prs = [1, 2, 3, 4].map((number) => ({ owner: "example", repo: "project", number }));
	const unpinned = { enabledAt: POINT, commitBody: "", enabledBy: { login: "alice" } };
	const rollup = (nodes: unknown[]) => ({
		nodes: [{ commit: { oid: A, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }],
	});
	const fixture = landingFixture(
		[
			{
				p1: landingPull(1, { autoMergeRequest: unpinned, mergeable: "CONFLICTING" }),
				p2: landingPull(2, {
					autoMergeRequest: unpinned,
					commits: rollup([landingCheck("lint", "FAILURE"), landingCheck("check", "SUCCESS", { required: true })]),
				}),
				p3: landingPull(3, {
					autoMergeRequest: unpinned,
					commits: rollup([landingCheck("check", "FAILURE", { required: true })]),
				}),
				p4: landingPull(4, {
					mergeable: "CONFLICTING",
					commits: rollup([landingCheck("check", "FAILURE", { required: true })]),
				}),
			},
		],
		{
			activity: [pushed(A, "2026-10-07T11:55:00Z")],
			protected: ["check"],
		},
	);
	const lines = await waitForLanding(async () => ({ pulls: prs, deps: fixture.deps }), {}, fixture.deps);
	const now = new Date(Date.parse(POINT)).toISOString();
	expect(lines).toEqual([
		`${now} merge_conflict - https://github.com/example/project/pull/1`,
		`${now} checks:failed check https://github.com/example/project/actions/runs/1/job/check`,
	]);
	// Branch protection is read once per repository/branch across all unpinned PRs.
	expect(fixture.restCalls.filter((path) => path.includes("/branches/"))).toEqual([
		`${base}/branches/main`,
		`${base}/rules/branches/main?per_page=100`,
	]);
});

test("wait land times out with no cursor", async () => {
	const fixture = landingFixture([{ p1: landingPull(1) }]);
	let caught: unknown;
	try {
		await waitForLanding(async () => ({ pulls: [pr], deps: fixture.deps }), { timeout: 60_000 }, fixture.deps);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(WaitTimeout);
	expect((caught as WaitTimeout).cursor).toBeUndefined();
});

test("each quest wait subcommand rejects the others' arguments, and so do the flags they replaced", async () => {
	const url = (number: number) => `https://github.com/example/project/pull/${number}`;
	const output = { stdout: () => {}, stderr: () => {} };
	for (const args of [
		[],
		[url(1)],
		["--land", url(1)],
		["--decisions"],
		["pr"],
		["pr", url(1), url(2)],
		["land"],
		["land", "--since", POINT, url(1)],
		["decisions", url(1)],
		["decisions", "--since", POINT],
	])
		expect([args, await main(["wait", ...args], output)]).toEqual([args, 2]);
});

test("a --timeout duration takes a unit, or seconds without one", async () => {
	expect(["250ms", "10m", "2h", "1d", "1800", "0.5", "2.01"].map(gateTimeout)).toEqual([
		250, 600_000, 7_200_000, 86_400_000, 1_800_000, 500, 2010,
	]);
	const err: string[] = [];
	const output = { stdout: () => {}, stderr: (line: string) => err.push(line) };
	expect(await main(["wait", "decisions", "--timeout", "1ms"], output)).toBe(3);
	expect(err.join("")).toContain("timed out waiting for decisions");
});

test("quest wait keeps its exit code, warning, when its log cannot be written", async () => {
	const state = join(tempDir(), "file");
	writeFileSync(state, "");
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("CLAUDE_CODE_SESSION_ID", "session");
	stubEnv("GH_TOKEN", "token");
	const run = async (watch: () => Promise<string[]>) => {
		spyOn(waiting, "waitForActivity").mockImplementation(watch);
		let [stdout, stderr] = ["", ""];
		const code = await main(["wait", "pr", "https://github.com/example/project/pull/1"], {
			stdout: (text) => (stdout += text),
			stderr: (text) => (stderr += text),
		});
		return { code, stdout, stderr };
	};
	const line = `${POINT} merged me https://github.com/example/project/pull/1 q1.x`;
	const done = await run(async () => [line]);
	expect(done).toMatchObject({ code: 0, stdout: `${line}\n` });
	expect(done.stderr).toContain("quest: cannot log the wait in");
	const timeout = await run(async () => {
		throw new WaitTimeout("q1.y");
	});
	expect(timeout).toMatchObject({ code: 3, stdout: "q1.y\n" });
	expect(timeout.stderr).toContain("quest: cannot log the wait in");
	expect(timeout.stderr).toContain("quest: timed out waiting for pull request activity\n");
});

test("waitForDecisions resolves on abort and times out cleanly with no cursor", async () => {
	const controller = new AbortController();
	let now = 0;
	let sleeps = 0;
	const aborted = waitForDecisions(
		{},
		{
			now: () => now,
			sleep: (ms) => {
				sleeps += 1;
				return new Promise((_resolve, reject) => {
					controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					if (sleeps === 1) {
						now += ms;
						controller.abort("SIGTERM");
					}
				});
			},
		},
		controller.signal,
	);
	await expect(aborted).resolves.toBeUndefined();
	expect(sleeps).toBe(1);

	let clockNow = 10_000;
	let caught: unknown;
	try {
		await waitForDecisions(
			{ timeout: 60_000 },
			{
				now: () => clockNow,
				sleep: async (ms) => {
					clockNow += ms;
				},
			},
		);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(WaitTimeout);
	expect((caught as WaitTimeout).cursor).toBeUndefined();
	expect((caught as WaitTimeout).message).toBe("timed out waiting for decisions");
});
