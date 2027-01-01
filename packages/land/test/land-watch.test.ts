// `quest land watch` against a fake of the GitHub records it reads: merge queue removals, comments, and enqueues.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRemote, tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { decisions } from "@kixel-ai/quest-core/pr-body";
import { GitHub, type GitHubDependencies } from "@kixel-ai/quest-github/client";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { pickBlockers } from "../src/land";
import { IDLE_DELAY } from "../src/land-daemon";
import { queueReporter } from "../src/land-events";
import { type Recovery, readRemoval } from "../src/land-recovery";
import { failingJobs, observeQueue, SETTLE, watchPass, watchPermissions } from "../src/land-watch";
import { clip, runnerShutdown } from "../src/land-watch-flaky";
import {
	APP,
	at,
	BASE,
	BUILT,
	deps,
	dropped,
	failedRun,
	GROUP,
	HEAD,
	type Pull,
	REPOSITORY,
	type World,
	world,
} from "./land-watch-shared";

test.each(["Queue build / Select", "Queue build / Linux", "Queue build / Windows / windows"])(
	"a failed aggregate does not mask the runner shutting down in %s",
	async (name) => {
		const run = failedRun(5, at(3));
		run.name = "Queue";
		const failed = { status: "completed", conclusion: "failure", log: "incomplete" };
		run.jobs = [
			{
				...failed,
				id: 71,
				name,
				log: "gate log",
				steps: [{ name: "Check and test", conclusion: "cancelled" }],
			},
			{
				...failed,
				id: 72,
				name: "Queue build / Build",
				steps: [{ name: "Require every selected gate", conclusion: "failure" }],
			},
		];
		const read = () => failingJobs(new GitHub(deps(world([], [run]))), "upstream/project", [{ ...run }], false);
		const shutdown = await read();
		expect(runnerShutdown(shutdown)).toContain("shut down during Check and test");
		expect(shutdown).toEqual([expect.objectContaining({ name, cutOff: true })]);
		run.jobs[0]!.conclusion = "cancelled";
		expect(await read()).toEqual([expect.objectContaining({ name, conclusion: "cancelled", log: "gate log" })]);
		expect(runnerShutdown(await read())).toBeUndefined();
		run.jobs.shift();
		expect((await read()).map((job) => job.name)).toEqual(["Queue build / Build"]);
	},
);

const PUSHED = "d".repeat(40);

test("a failed merge_group build is commented with its failing job's log and recorded for recovery", async () => {
	const state = tempDir();
	// The watcher put HEAD back in the queue in an earlier round of the maintainer's pick.
	writeFileSync(
		join(state, "retry-5.json"),
		JSON.stringify({
			pick: at(1),
			heads: [HEAD],
			retried: true,
		}),
	);
	const github = world(
		[
			{
				number: 5,
				head: HEAD,
				enqueues: [
					{ createdAt: at(1), actor: "maintainer" },
					// The App re-enqueuing that head continues the maintainer's pick.
					{ createdAt: at(2), actor: APP },
				],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[failedRun(5, at(3)), { ...failedRun(5, at(6)), id: 8, conclusion: "success", jobs: [] }],
	);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 5 failed_checks fix"]);

	const [comment] = github.comments[5];
	expect(github.comments[5]).toHaveLength(1);
	expect(comment.body).toContain(`removed this pull request at ${HEAD} because its \`merge_group\` build failed`);
	expect(comment.body).toContain("`Check / test`");
	expect(comment.body).toContain("at step `just test`");
	expect(comment.body).toContain("<pre>running tests\nFAIL queue.test.ts</pre>");
	expect(comment.body).not.toContain("lint");
	expect(comment.body).toContain(`<!-- quest-land: ${at(1)} removed R1 -->`);

	const removal = readRemoval(state, 5)!;
	expect(removal).toMatchObject({
		event: "R1",
		reason: "failed_checks",
		verdict: "fix",
		head: HEAD,
		pick: { by: "maintainer", at: at(1) },
		jobs: [{ workflow: "Check", name: "test", conclusion: "failure", step: "just test" }],
	});
	expect(removal.failure).toMatchObject({
		plan: { repository: "upstream/project", base: { ref: "main", sha: BUILT } },
		reason: "failed_checks",
	});
	expect(removal.failure!.plan.queue[0]).toMatchObject({ number: 5, head: HEAD, enabledAt: at(1) });
	expect(readFileSync(removal.log, "utf8")).toContain("== Check / test: failure at step just test");
	expect(readFileSync(removal.log, "utf8")).toContain("FAIL queue.test.ts");
});

test("aborting a drop comment leaves the event unhandled and spends no recovery attempt", async () => {
	const state = tempDir();
	const github = world([
		{
			number: 3,
			head: HEAD,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
		},
	]);
	github.now = Date.parse(at(3));
	const api = deps(github);
	const stop = new AbortController();
	const pass = watchPass(
		REPOSITORY,
		{ state },
		{
			...api,
			signal: stop.signal,
			fetch: (async (input, init) => {
				if (String(input).endsWith("/issues/3/comments") && init?.method === "POST") {
					stop.abort();
					throw stop.signal.reason;
				}
				return api.fetch(input, init);
			}) as typeof fetch,
		},
	);
	await expect(pass).rejects.toMatchObject({ name: "AbortError" });
	expect(readRemoval(state, 3)!.failed).toBeUndefined();
	github.now += SETTLE * 2;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 3 merge_conflict fix"]);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[3]).toHaveLength(1);
});

test("a restart neither repeats nor misses a removal", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 3,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
	};
	const github = world([pull]);
	github.now = Date.parse(at(3));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 3 merge_conflict fix"]);
	expect(readRemoval(state, 3)!.failure).toMatchObject({
		reason: "merge_conflict",
		plan: { base: { sha: BASE } },
	});

	// A second daemon, as after a restart, finds nothing new.
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);

	// Removals while the daemon was down, more than a page of them, are each handled once.
	pull.enqueues.push({ createdAt: at(30), actor: "maintainer" });
	pull.removals.push(
		{ id: "R2", createdAt: at(40), reason: "manual", actor: "maintainer" },
		{ id: "R3", createdAt: at(40), reason: "merged", actor: "github-merge-queue" },
		{ id: "R4", createdAt: at(50), reason: "merge_conflict", actor: "github-merge-queue", before: null },
	);
	github.now = Date.parse(at(55));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		"removed 3 manual removed",
		"removed 3 merge_conflict fix",
	]);
	expect(github.comments[3]).toHaveLength(3);
	expect(github.comments[3][1].body).toContain("`maintainer` removed it");
	expect(github.comments[3][1].body).toContain("A person's removal ends the pick");
	expect(readRemoval(state, 3)).toMatchObject({ event: "R4", pick: { at: at(30) } });
	expect(github.requests.some((request) => request.endsWith("/actions/runs"))).toBe(false);

	github.now = Date.parse(at(56));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[3]).toHaveLength(3);
});

test("a removal GitHub shows late, after a newer one, is still handled once", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 11,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: "R2", createdAt: at(5), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
	};
	const github = world([pull]);
	github.now = Date.parse(at(6));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 11 merge_conflict fix"]);
	pull.removals.unshift({ id: "R1", createdAt: at(3), reason: "manual", actor: "maintainer" });
	github.now = Date.parse(at(7));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 11 manual removed"]);
	// The record keeps the newer removal.
	expect(readRemoval(state, 11)).toMatchObject({ event: "R2" });
	github.now = Date.parse(at(8));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[11]).toHaveLength(2);
	// Once a removal is out of every later pass's window, it is forgotten.
	github.now = Date.parse(at(5)) + SETTLE + 2 * 60_000;
	await watchPass(REPOSITORY, { state }, deps(github));
	github.now += 60_000;
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toEqual({});
});

test("a comment already posted before a crash is not posted again", async () => {
	const state = tempDir();
	const github = world([
		{
			number: 4,
			head: HEAD,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: "R1", createdAt: at(2), reason: "merge_conflict", actor: "github-merge-queue", before: null }],
		},
	]);
	await watchPass(REPOSITORY, { state }, deps(github));
	// The daemon died after commenting, before it recorded the removal as handled.
	writeFileSync(join(state, "watch.json"), JSON.stringify({ since: at(0), handled: {} }));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 4 merge_conflict fix"]);
	expect(github.comments[4]).toHaveLength(1);
});

test("a push since the removal ends the pick, and merges and the App's own removals say nothing", async () => {
	const state = tempDir();
	const github = world(
		[
			{
				number: 6,
				head: PUSHED,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
			{
				number: 7,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: APP }],
				removals: [
					{ id: "R2", createdAt: at(2), reason: "manual", actor: APP },
					{ id: "R3", createdAt: at(3), reason: "merged", actor: "github-merge-queue" },
				],
			},
			{
				number: 8,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R4", createdAt: at(2), reason: "queue_cleared", actor: "github-merge-queue" }],
			},
		],
		[failedRun(6, at(3))],
	);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		"removed 6 failed_checks pushed",
		"removed 8 queue_cleared unrecognized",
	]);
	expect(github.comments[6][0].body).toContain(`Its head has moved to ${PUSHED} since`);
	expect(github.comments[6][0].body).toContain("FAIL queue.test.ts");
	expect(readRemoval(state, 6)!.failure).toBeUndefined();
	expect(github.comments[7]).toBeUndefined();
	expect(readRemoval(state, 7)).toBeUndefined();
	expect(github.comments[8][0].body).toContain("because of `queue_cleared`");
	expect(github.comments[8][0].body).toContain("does not recognize this reason");
});

describe.each([-15, 15, 120])("on a host whose clock is %i minutes off", (minutes) => {
	/** `github` as that host reaches it: GitHub's own time is only in its answers. */
	const skewed = (github: World): GitHubDependencies => {
		const inner = deps(github);
		return {
			...inner,
			now: () => github.now + minutes * 60_000,
			fetch: (async (input, init) => {
				const response = await inner.fetch(input, init);
				const headers = new Headers(response.headers);
				headers.set("date", new Date(github.now).toUTCString());
				return new Response(response.body, { status: response.status, headers });
			}) as typeof fetch,
		};
	};
	const dropped = (number: number, minute: number): Pull => ({
		number,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [{ id: `R${number}`, createdAt: at(minute), reason: "merge_conflict", actor: "github-merge-queue" }],
	});

	test("each pass reads the removals since the last by GitHub's clock", async () => {
		const state = tempDir();
		const github = world([]);
		github.now = Date.parse(at(20));
		// A daemon that served the own queue before may already know its login.
		await watchPass(REPOSITORY, { state }, skewed(github), undefined, undefined, { app: APP });
		expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).since).toBe(new Date(github.now).toISOString());
		github.pulls.push(dropped(3, 21));
		github.now = Date.parse(at(22));
		expect(await watchPass(REPOSITORY, { state }, skewed(github))).toEqual(["removed 3 merge_conflict fix"]);
	});

	test("an unlisted push gets its whole grace, and no more", async () => {
		const state = tempDir();
		const github = world([dropped(6, 5)]);
		github.unlisted = [6];
		github.now = Date.parse(at(12));
		expect(await watchPass(REPOSITORY, { state }, skewed(github))).toEqual([]);
		github.now = Date.parse(at(14));
		expect(await watchPass(REPOSITORY, { state }, skewed(github))).toEqual(["removed 6 merge_conflict unknown"]);
	});
});

test("a removal whose enqueued head GitHub has not listed waits, then ends the pick unfixed", async () => {
	const state = tempDir();
	const run = failedRun(6, at(3));
	const github = world(
		[
			{
				number: 6,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[run],
	);
	github.unlisted = [6];
	github.now = Date.parse(at(6));
	// Not handled yet: no comment, no record, and the next pass reads it again.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[6]).toBeUndefined();
	expect(readRemoval(state, 6)).toBeUndefined();
	github.now = Date.parse(at(14));
	const context: Recovery = { root: state, read: readRemote, token: async () => "token" };
	// The context's repository-less root fails the later quest scans alone.
	expect((await watchPass(REPOSITORY, { state }, deps(github), context))[0]).toBe("removed 6 failed_checks unknown");
	expect(github.comments[6][0].body).toContain("cannot tell which head entered the queue");
	expect(readRemoval(state, 6)!.failure).toBeUndefined();
});

test("a GitHub queue drop posts again with its failing jobs once a later pass reads them", async () => {
	const state = tempDir();
	const run = failedRun(6, at(3));
	const job = run.jobs.find(({ name }) => name === "test")!;
	job.name = "t".repeat(300);
	job.log = "quest: test:packages/land failed\nquest: tsc failed\n";
	const github = world(
		[
			{
				number: 6,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
		],
		[run],
	);
	const events: QueueEvent[] = [];
	let settleFirst!: (response: Response) => void;
	const first = new Promise<Response>((resolve) => {
		settleFirst = resolve;
	});
	const report = queueReporter(
		"upstream/project",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => github.now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const [event] = parseQueue(JSON.parse(String(init?.body))).events;
				if (event?.state !== "dropped") return Response.json({});
				events.push(event);
				return events.length === 1 ? first : Response.json({});
			}) as typeof fetch,
		},
	)!;
	const settled = () => new Promise((resolve) => setImmediate(resolve));
	const observe = observeQueue(report, () => {});
	const entry = { state: "AWAITING_CHECKS", enqueuedAt: at(1) };
	observe([{ id: "PR_6", number: 6, headRefOid: HEAD, mergeQueueEntry: entry }], new GitHub(deps(github)));
	// The first pass reports the drop, but cannot tell its head, so only a later one reads its jobs.
	github.unlisted = [6];
	github.now = Date.parse(at(6));
	expect(await watchPass(REPOSITORY, { state }, deps(github), undefined, observe)).toEqual([]);
	github.unlisted = [];
	github.now = Date.parse(at(7));
	expect(await watchPass(REPOSITORY, { state }, deps(github), undefined, observe)).toEqual([
		"removed 6 failed_checks fix",
	]);
	await settled();
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({ number: 6, candidate: HEAD, reason: "failed_checks" });
	expect(events[0]).not.toHaveProperty("failures");
	// The store keeps the newest row for a key, so the second post waits for the first and repeats its key.
	settleFirst(Response.json({}));
	await settled();
	expect(events.slice(1)).toEqual([
		{
			...events[0]!,
			failures: [{ workflow: "Check", job: "t".repeat(200), step: "just test", units: ["test:packages/land", "tsc"] }],
		},
	]);
});

test("a failed build with no failing job found, or a job with no log, still comments", async () => {
	const state = tempDir();
	const run = failedRun(9, at(3));
	delete run.jobs.find((job) => job.name === "test")!.log;
	const github = world(
		[
			{
				number: 9,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R1", createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
			},
			{
				number: 10,
				head: HEAD,
				enqueues: [{ createdAt: at(1), actor: "maintainer" }],
				removals: [{ id: "R2", createdAt: at(5), reason: "checks_timed_out", actor: "github-merge-queue" }],
			},
		],
		[
			run,
			{
				...failedRun(10, at(2)),
				id: 9,
				conclusion: null,
				jobs: [{ id: 90, name: "build", status: "in_progress", conclusion: null }],
			},
		],
	);
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(github.comments[9][0].body).toContain("GitHub has no log for this job: HTTP 404");
	expect(github.comments[10][0].body).toContain("checks timed out");
	expect(github.comments[10][0].body).toContain("`Check / build` ([job]");
	expect(github.comments[10][0].body).toContain("in_progress.");
	expect(readRemoval(state, 10)).toMatchObject({ verdict: "fix", jobs: [{ conclusion: "in_progress" }] });
	expect(github.requests.filter((request) => request.includes("/actions/jobs/90/logs"))).toEqual([]);
});

test("a build GitHub cancelled past its time limit is its failing job, unless another job failed", async () => {
	const state = tempDir();
	// As on kixel-ai/rind#967: the only job ran into the hour limit, so GitHub reported it cancelled, not failed.
	const timedOut = failedRun(11, at(3));
	timedOut.jobs = [
		{
			id: 80,
			name: "Build",
			status: "completed",
			conclusion: "cancelled",
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "Check and test", conclusion: "cancelled" },
			],
			log: "2026-11-01T12:03:00.1234567Z cargo test\n2026-11-01T13:03:00.1234567Z Terminate orphan process: pid (1) (cargo)\n",
		},
	];
	// A failing job's fail-fast sibling is cancelled in its wake, and is no cause of its own.
	const sibling = failedRun(12, at(3));
	sibling.jobs.push({ id: 81, name: "slow", status: "completed", conclusion: "cancelled", log: "canceled" });
	const github = world(
		[11, 12].map((number) => ({
			number,
			head: HEAD,
			enqueues: [{ createdAt: at(1), actor: "maintainer" }],
			removals: [{ id: `R${number}`, createdAt: at(5), reason: "failed_checks", actor: "github-merge-queue" }],
		})),
		[timedOut, { ...sibling, id: 8 }],
	);
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(readRemoval(state, 11)).toMatchObject({
		verdict: "fix",
		jobs: [{ name: "Build", conclusion: "cancelled", step: "Check and test" }],
	});
	expect(github.comments[11][0].body).not.toContain("found no failing");
	expect(github.comments[11][0].body).toContain("Terminate orphan process");
	expect(readRemoval(state, 12)!.jobs).toMatchObject([{ name: "test", conclusion: "failure" }]);
	expect(github.requests.filter((request) => request.includes("/actions/jobs/81/logs"))).toEqual([]);
});

test("the first pass reads removals from SETTLE before it, and forgets closed PRs", async () => {
	const state = tempDir();
	const pull: Pull = {
		number: 2,
		head: HEAD,
		enqueues: [{ createdAt: at(1), actor: "maintainer" }],
		removals: [
			{ id: "OLD", createdAt: at(1), reason: "manual", actor: "maintainer" },
			{ id: "R1", createdAt: at(20), reason: "manual", actor: "maintainer" },
		],
	};
	const github = world([pull]);
	// The first pass reads back to SETTLE before it: R1, but not OLD.
	github.now = Date.parse(at(20)) + SETTLE - 60_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual(["removed 2 manual removed"]);
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toHaveProperty("2");
	github.pulls = [];
	await watchPass(REPOSITORY, { state }, deps(github));
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).handled).toEqual({});
});

test("an armed pick GitHub never queued is enqueued once ready, only at the head it was armed on", async () => {
	const state = tempDir();
	const armed = (number: number, extra: Partial<Pull> = {}): Pull => ({
		number,
		head: HEAD,
		enqueues: [],
		removals: [],
		armed: at(2),
		...extra,
	});
	const github = world([
		// Its required checks still run: auto-merge waits for them.
		armed(20, { mergeState: "BLOCKED" }),
		// A writer pushed since auto-merge was armed, which ends the pick.
		armed(21, {
			head: PUSHED,
			pushes: [
				{ sha: HEAD, at: at(1) },
				{ sha: PUSHED, at: at(3) },
			],
		}),
		// GitHub queued it once armed; the queue's removal of it is the removal handler's.
		armed(22, { mergeState: "UNSTABLE", enqueues: [{ createdAt: at(2), actor: "maintainer" }] }),
		// Its required checks failed, or it conflicts: it needs /quest-iterate and a new pick.
		armed(23, { mergeState: "BLOCKED" }),
		armed(24, { mergeState: "DIRTY" }),
		// GitHub has not listed the push of its head yet.
		armed(25),
		// In the queue already, or never armed.
		armed(26, { queued: at(3) }),
		// It lacks an approval its base requires, which auto-merge waits for; an admin's enqueue would bypass it.
		armed(28, { reviewDecision: "REVIEW_REQUIRED" }),
		{ number: 27, head: HEAD, enqueues: [], removals: [] },
	]);
	github.unlisted = [25];
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([]);

	github.pulls[0].mergeState = "HAS_HOOKS";
	github.unlisted = [];
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([`enqueued 20 ${HEAD}`, `enqueued 25 ${HEAD}`]);
	expect(github.mutations).toEqual([`enqueuePullRequest 20 ${HEAD}`, `enqueuePullRequest 25 ${HEAD}`]);
	// Queued now: nothing more to do.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
});

test("a queued or armed pick whose description holds an unsettled AFK (unsure) decision leaves the queue, once", async () => {
	const state = tempDir();
	const body = "Fix.\n\n## Decisions\n\n- AFK (unsure): kept the old flag - the new one breaks callers\n";
	const github = world([
		{
			number: 40,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			body,
		},
		{ number: 41, head: HEAD, enqueues: [], removals: [], armed: at(2), mergeState: "BLOCKED", body },
		// Settled: /quest-back rewrote the line.
		{
			number: 42,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			body: body.replace("AFK (unsure):", "Maintainer:"),
		},
	]);
	github.now = Date.parse(at(4));
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`dequeued 40 ${HEAD} afk-unsure`,
		`disarmed 41 ${HEAD} afk-unsure`,
	]);
	expect(github.mutations).toEqual(["dequeuePullRequest 40", "disablePullRequestAutoMerge 41"]);
	expect(github.comments[40]).toHaveLength(1);
	expect(github.comments[40][0].body).toContain(
		"since its `## Decisions` holds an unsettled `AFK (unsure)` decision. Settle it with /quest-back, then land it again.",
	);
	expect(github.comments[40][0].body).toContain("<!-- quest land: afk_unsure -->");
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
	expect(github.comments[41]).toHaveLength(1);
	expect(github.comments[42]).toBeUndefined();
});

test("GitHub's queue keeps a pick whose AFK (unsure) decision was settled, unless its author cannot push", async () => {
	const unsure = "Fix.\n\n## Decisions\n\n- AFK (unsure): kept the old flag\n";
	const body = `${unsure}- Maintainer: [settles ${decisions(unsure)[0]!.id}] confirmed\n`;
	const queued = { enqueues: [{ createdAt: at(2), actor: "maintainer" }], removals: [], armed: at(2), queued: at(2) };
	const contributor = { login: "outsider", association: "CONTRIBUTOR" };
	const github = world([
		{ number: 40, head: HEAD, ...queued, body },
		{ number: 41, head: HEAD, ...queued, body, author: contributor },
		// GitHub dropped this one, so the watcher repairs it rather than reading it as held.
		{ ...dropped(42, HEAD, "merge_conflict"), body },
	]);
	github.now = Date.parse(at(6));
	expect(await watchPass(REPOSITORY, { state: tempDir() }, deps(github))).toEqual([
		"removed 42 merge_conflict fix",
		`dequeued 41 ${HEAD} afk-unsure`,
	]);
	expect(() => pickBlockers({ body, title: "fix: x", labels: { nodes: [] } })).toThrow("without judging its author");
});

test("a queued or armed pick that draws a required reviewer's finding leaves the queue, once, and is not enqueued again, unless retargeted", async () => {
	const state = tempDir();
	const page = (nodes: object[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
	const finding = {
		reviews: page([
			{
				id: "r1",
				url: "https://github.com/upstream/project/pull/30#pullrequestreview-1",
				author: { __typename: "Bot", login: "rabbit" },
				body: "[P1] Drops the last frame",
				submittedAt: at(3),
				commit: { oid: HEAD },
			},
		]),
	};
	const github = world([
		{
			number: 30,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		{
			number: 31,
			head: HEAD,
			enqueues: [],
			removals: [],
			armed: at(2),
			mergeState: "BLOCKED",
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		// Retargeted after the list read: another base's watcher owns it now.
		{
			number: 33,
			head: HEAD,
			enqueues: [],
			removals: [],
			armed: at(2),
			base: "release",
			activity: finding,
			requiredBy: { [HEAD]: ["rabbit[bot]"] },
		},
		// The base requires only another account's check, so the reviewer is optional and its finding a suggestion.
		{
			number: 34,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
			activity: finding,
			requiredBy: { [HEAD]: ["ci[bot]"] },
		},
		// Nothing holds it.
		{
			number: 32,
			head: HEAD,
			enqueues: [{ createdAt: at(2), actor: "maintainer" }],
			removals: [],
			armed: at(2),
			queued: at(2),
		},
	]);
	github.now = Date.parse(at(4));
	const context: Recovery = { root: state, read: readRemote, token: async () => "token" };
	// The context's repository-less root fails the later quest scans alone.
	expect((await watchPass(REPOSITORY, { state }, deps(github), context)).slice(0, 2)).toEqual([
		`dequeued 30 ${HEAD} 1 signals`,
		`disarmed 31 ${HEAD} 1 signals`,
	]);
	// The dequeue disarmed #30 already, which still gets its comment.
	expect(github.mutations).toEqual(["dequeuePullRequest 30", "disablePullRequestAutoMerge 31"]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.comments[30][0].body).toContain(
		`taking it out of the queue and disarming its auto-merge, since its head ${HEAD} is held by finding by rabbit[bot]: drops the last frame`,
	);
	expect(github.comments[30][0].body).toContain("<!-- quest land: unanswered_signal -->");
	// Out of the queue and disarmed: the next pass leaves both alone.
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toHaveLength(2);
	expect(github.comments[31]).toHaveLength(1);
	expect(github.comments[33]).toBeUndefined();
	expect(github.comments[34]).toBeUndefined();
});

test("a signaled pick leaves the queue even when GitHub refuses its comment, which a later pass posts", async () => {
	const signaled = () =>
		world([
			{
				number: 30,
				head: HEAD,
				enqueues: [{ createdAt: at(2), actor: "maintainer" }],
				removals: [],
				armed: at(2),
				queued: at(2),
				requiredBy: { [HEAD]: ["rabbit[bot]"] },
				activity: {
					reviews: {
						pageInfo: { hasNextPage: false, endCursor: null },
						nodes: [
							{
								id: "r1",
								url: "https://github.com/upstream/project/pull/30#pullrequestreview-1",
								author: { __typename: "Bot", login: "rabbit" },
								body: "[P1] Drops the last frame",
								submittedAt: at(3),
								commit: { oid: HEAD },
							},
						],
					},
				},
			},
		]);
	let state = tempDir();
	let github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = ["#30 quest land watch: ended"];
	const first = await watchPass(REPOSITORY, { state }, deps(github));
	expect(first[0]).toBe(`dequeued 30 ${HEAD} 1 signals`);
	expect(first[1]).toMatch(new RegExp(`^unsaid 30 ${HEAD}: `));
	expect(first).toHaveLength(2);
	expect(github.mutations).toEqual(["dequeuePullRequest 30"]);
	expect(github.comments[30] ?? []).toHaveLength(0);
	// A fast active pass 5s later waits out the 60s retry cooldown before retrying the refused comment.
	github.now += 5_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);
	// Out of the queue now; once 60s elapse, the kept comment still goes, once.
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.comments[30][0].body).toContain("<!-- quest land: unanswered_signal -->");
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30]).toHaveLength(1);
	expect(github.mutations).toEqual(["dequeuePullRequest 30"]);

	// A comment GitHub keeps refusing is set aside after three passes spaced at least 60s apart.
	state = tempDir();
	github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = Array(4).fill("#30 quest land watch: ended");
	expect((await watchPass(REPOSITORY, { state }, deps(github)))[1]).toMatch(/^unsaid 30 /);
	github.now += 5_000;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([expect.stringMatching(/^unsaid 30 /)]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		expect.stringMatching(/^set aside the signal comment on 30 after 3 refusals: /),
	]);
	github.now += IDLE_DELAY;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);

	// A kept comment whose PR closed is dropped unsaid.
	state = tempDir();
	github = signaled();
	github.now = Date.parse(at(4));
	github.refuse = ["#30 quest land watch: ended"];
	await watchPass(REPOSITORY, { state }, deps(github));
	github.pulls[0].state = "CLOSED";
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	github.pulls[0].state = undefined;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.comments[30] ?? []).toHaveLength(0);
});

test("a writer's PR GitHub's queue merged closes what it supersedes, across a restart and once", async () => {
	const state = tempDir();
	const plain = { head: HEAD, enqueues: [], removals: [] };
	const github = world([
		{ ...plain, number: 40, body: "Supersedes: #41\nSupersedes: #999", queued: at(2) },
		{ ...plain, number: 41, fork: "friend/project", author: { login: "friend", association: "NONE" } },
		{
			...plain,
			number: 42,
			body: "Supersedes: #43",
			queued: at(2),
			fork: "friend/project",
			author: { login: "friend", association: "NONE" },
		},
		// A description nested too deeply to parse must not fail the pass.
		{ ...plain, number: 43, body: ">".repeat(65_000) },
		{ ...plain, number: 44, body: "Supersedes: #43" },
	]);
	const context: Recovery = { root: state, read: readRemote, token: async () => "token" };
	// The context's repository-less root fails the later quest scans alone.
	const pass = async () =>
		(await watchPass(REPOSITORY, { state }, deps(github), context)).filter((line) => /ersede/.test(line));
	expect(await pass()).toEqual([]);
	expect(github.comments).toEqual({});

	for (const pull of github.pulls) if (pull.queued) Object.assign(pull, { state: "MERGED", queued: undefined });
	expect(await pass()).toEqual([
		"superseded 41 by 40",
		"skipped superseded 999: not a pull request",
		"ignored Supersedes of 42: friend cannot push",
	]);
	expect(github.pulls.map(({ number, state }) => [number, state ?? "OPEN"])).toEqual([
		[40, "MERGED"],
		[41, "CLOSED"],
		[42, "MERGED"],
		[43, "OPEN"],
		[44, "OPEN"],
	]);
	expect(github.comments[41]).toHaveLength(1);
	expect(github.comments[41]![0]!.body).toContain(
		`Superseded by https://github.com/upstream/project/pull/40, which landed on main as [${GROUP.slice(0, 7)}](https://github.com/upstream/project/commit/${GROUP}). Thanks to @friend`,
	);

	// A crash before the pass forgot the PR repeats the cleanup without a second comment.
	const path = join(state, "watch.json");
	const progress = JSON.parse(readFileSync(path, "utf8"));
	expect(progress.superseding).toEqual([44]);
	writeFileSync(path, JSON.stringify({ ...progress, superseding: [44, 40] }));
	github.pulls.find(({ number }) => number === 41)!.state = "OPEN";
	expect(await pass()).toEqual(["superseded 41 by 40", "skipped superseded 999: not a pull request"]);
	expect(github.comments[41]).toHaveLength(1);
});

test("a refused enqueue of an armed pick is reported once and retried, and says nothing when GitHub queued it first", async () => {
	const state = tempDir();
	const github = world([
		{ number: 30, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 31, head: HEAD, enqueues: [], removals: [], armed: at(2) },
	]);
	github.now = Date.parse(at(4));
	let refusing = true;
	github.refuseEnqueue = (pull) => {
		if (pull.number === 31) {
			// GitHub moved it first, between the pass's read and its enqueue.
			pull.queued = at(4);
			return "Pull request is already in the merge queue";
		}
		return refusing ? "Pull request is not mergeable" : undefined;
	};
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`refused 30 ${HEAD}: GitHub GraphQL error: Pull request is not mergeable`,
	]);
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([
		`enqueuePullRequest 30 ${HEAD}`,
		`enqueuePullRequest 31 ${HEAD}`,
		`enqueuePullRequest 30 ${HEAD}`,
	]);
	refusing = false;
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([`enqueued 30 ${HEAD}`]);
	expect(JSON.parse(readFileSync(join(state, "watch.json"), "utf8")).refused).toEqual({});
});

test("the Dependabot step runs before armed picks are enqueued, so a request it turned off never lands", async () => {
	const state = tempDir();
	const pull: Pull = { number: 5, head: HEAD, enqueues: [], removals: [], armed: at(2) };
	const github = world([pull]);
	github.now = Date.parse(at(4));
	const dependabot = {
		pass: async () => {
			pull.armed = undefined;
			return ["dependabot 5"];
		},
	};
	const context: Recovery = { root: state, read: readRemote, token: async () => "token", dependabot };
	expect((await watchPass(REPOSITORY, { state }, deps(github), context))[0]).toBe("dependabot 5");
	expect(github.mutations).toEqual([]);
});

test("an armed pick withdrawn, retargeted, or held while the pass reads it is not enqueued", async () => {
	const state = tempDir();
	const github = world([
		{ number: 32, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 33, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		{ number: 34, head: HEAD, enqueues: [], removals: [], armed: at(2) },
		// Held when the pass reads it, or once it does.
		{ number: 35, head: HEAD, enqueues: [], removals: [], armed: at(2), labels: ["quest:active"] },
		{ number: 36, head: HEAD, enqueues: [], removals: [], armed: at(2) },
	]);
	github.now = Date.parse(at(4));
	github.onActivity = (pull) => {
		if (pull.number === 32) pull.armed = undefined;
		if (pull.number === 33) pull.base = "release";
		// Disabled and armed again: a new pick, which the next pass weighs on its own.
		if (pull.number === 34) pull.armed = at(3);
		if (pull.number === 36) pull.labels = ["quest:active"];
	};
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([]);
	expect(github.mutations).toEqual([]);

	// The holds clear with the pick still armed at its head: the next pass enqueues it, with 34's new pick.
	github.onActivity = undefined;
	for (const pull of github.pulls.slice(3)) pull.labels = [];
	expect(await watchPass(REPOSITORY, { state }, deps(github))).toEqual([
		`enqueued 34 ${HEAD}`,
		`enqueued 35 ${HEAD}`,
		`enqueued 36 ${HEAD}`,
	]);
});

test("the watcher's tokens ask for writes and pushes for workflows only when they carry one", () => {
	expect(watchPermissions()).toEqual({
		api: {
			contents: "write",
			pull_requests: "write",
			actions: "write",
			merge_queues: "write",
			checks: "read",
			statuses: "read",
		},
		push: { contents: "write", pull_requests: "write" },
		pushWorkflows: { contents: "write", pull_requests: "write", workflows: "write" },
		read: { contents: "read" },
	});
});

test("a handback's summary ends at a word, never mid-sentence", () => {
	const long = "the site shell stalled at 'waiting for the big garbage collector lock...' and was interrupted";
	expect(clip(long, 50, ".")).toBe("the site shell stalled at 'waiting for the big…");
	expect(clip("short.", 50, ".")).toBe("short.");
	expect(clip("short", 50, ".")).toBe("short.");
	expect(clip("a".repeat(60), 20)).toBe(`${"a".repeat(19)}…`);
});
