// The own queue's candidate builds: failed, timed out, lost, or rebuilt when the base moves.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pin } from "@kixel-ai/quest-github/land";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { parseCandidateCheck } from "../src/land";
import { save } from "../src/land-daemon";
import { queueReporter } from "../src/land-events";
import { LOST_PUSH_GRACE, LOST_PUSH_RETRIES } from "../src/land-queue";
import { readRemoval, removalPath } from "../src/land-recovery";
import { git, members, questOnPath, queued, queueSetup, report, shown } from "./land-shared";
import { EXIT, NIX_503, stepLog } from "./land-watch-shared";

questOnPath();

/** The own queue's active candidate, as `queue.json` holds it. */
const readBuild = (state: string) =>
	(JSON.parse(readFileSync(join(state, "queue.json"), "utf8")) as { active: { started: string; lost?: unknown } })
		.active;

describe("the watcher's own queue's builds", () => {
	test("a failed build is dropped as GitHub's queue removes a PR, and recorded for recovery", async () => {
		const { forge, queue, pass } = queueSetup();
		const drops: QueueEvent[] = [];
		queue.report = queueReporter(
			"upstream/project",
			async () => 7,
			"main",
			{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
			{
				now: Date.now,
				warn: () => {},
				fetch: (async (_input, init) => {
					drops.push(...parseQueue(JSON.parse(String(init?.body))).events.filter((e) => e.state === "dropped"));
					return Response.json({});
				}) as typeof fetch,
			},
		);
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		const base = forge.main();
		await pass();
		const log = [
			...stepLog("optional", "quest: hash failed", "##[error]ci: test ignored failed", "continuing"),
			...stepLog("just test", "error: one.test failed", "quest: test:packages/land failed", EXIT),
			"Post job cleanup.",
			"quest: cleanup failed",
			"##[error]ci: format cleanup failed",
		];
		report(forge, "FAILURE", log.join("\n"));
		expect(await pass()).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(drops.map((e) => [e.number, e.candidate, e.failures])).toEqual([
			[
				1,
				one.head,
				[
					{ workflow: "Queue", job: "Build", step: "Test", units: ["test:packages/land"] },
					// The separate required check "test" happens to share a name with a Quest task.
					{ workflow: "Required checks", job: "test", step: null, units: ["test"] },
				],
			],
		]);
		expect(one.landing).toBe(false);
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("the queue removed this pull request at");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("because its queue build failed (`failed_checks`)");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("error: one.test failed");
		expect(forge.comment(1)).toContain("handed back to the author");
		const removal = readRemoval(queue.state, 1)!;
		expect(removal.jobs[0]?.units).toEqual(["test:packages/land"]);
		expect(removal.verdict).toBe("fix");
		expect(removal.jobs.map((job) => [job.name, job.step])).toEqual([["Build", "Test"]]);
		expect(removal.failure!.plan.base).toEqual({ ref: "main", sha: base });
		expect(removal.failure!.plan.queue[0].head).toBe(one.head);
		expect(shown(forge)).toEqual({ 1: "failure Removed from the queue", 2: "in_progress Building on main" });
		expect(members(forge)).toEqual([2]);
	});

	const build = "Queue build / Build";
	async function parallelBuild(conclusion: string, status = "IN_PROGRESS", batch = 1) {
		const ctx = queueSetup({ candidateChecks: [parseCandidateCheck(build)], batch });
		const { forge, pass } = ctx;
		forge.repo.required = ["quest land", build];
		forge.pull("One", { "one.txt": "1\n" });
		if (batch > 1) forge.pull("Two", { "two.txt": "2\n" });
		expect(await pass()).toEqual([batch === 1 ? "building 1" : "building 1,2"]);
		report(forge, null);
		const run = forge.repo.actionRuns![0]!;
		run.path = ".github/workflows/queue.yml";
		run.check_suite_id = 42;
		run.run_started_at = "2026-11-07T12:00:00Z";
		const linux = run.jobs[0]!;
		linux.name = "Queue build / Linux";
		linux.status = "completed";
		linux.conclusion = conclusion.toLowerCase();
		linux.steps = [{ name: "Check and test", conclusion: linux.conclusion }];
		linux.log = "Linux test output";
		const windows = {
			id: 11,
			name: "Queue build / Windows / windows",
			status: status.toLowerCase(),
			conclusion: null,
			html_url: `${run.html_url}/job/11`,
		};
		run.jobs.push(windows);
		const checks = [
			{ name: linux.name, conclusion, status: "COMPLETED", suite: 42, url: linux.html_url },
			{ name: windows.name, conclusion: "PENDING", status, suite: 42, url: windows.html_url },
		];
		forge.repo.commitRuns = { [queued(forge)!]: checks };
		return { ...ctx, run, checks };
	}

	test.each(["FAILURE", "TIMED_OUT", "CANCELLED"])(
		"Linux %s cancels Windows and hands back the Linux log before Build reports",
		async (conclusion) => {
			const { queue, pass, run } = await parallelBuild(conclusion);
			expect(await pass()).toEqual(["removed 1", "handback 1"]);
			expect(run.conclusion).toBe("cancelled");
			const removal = readRemoval(queue.state, 1)!;
			expect(removal.reason).toBe("failed_checks");
			expect(removal.jobs.map((job) => job.name)).toEqual(["Queue build / Linux"]);
			expect(readFileSync(removal.log, "utf8")).toContain("Linux test output");
		},
	);

	test("Linux failure bisects a batch with Windows queued and Build pending", async () => {
		const { forge, pass, run, checks } = await parallelBuild("FAILURE", "QUEUED", 2);
		checks.push({ name: build, status: "QUEUED", conclusion: "PENDING", suite: 42, url: run.html_url });
		expect(await pass()).toEqual(["bisecting 1,2", "building 1"]);
		expect(run.conclusion).toBe("cancelled");
		expect(members(forge)).toEqual([1]);
	});

	test("separate suites and replaced failures do not cancel a passing candidate", async () => {
		const { forge, pass, run, checks } = await parallelBuild("FAILURE");
		checks[0]!.suite = 41;
		expect(await pass()).toEqual([]);
		checks[0]!.suite = 42;
		checks.push({ ...checks[0]!, conclusion: "SUCCESS" });
		expect(await pass()).toEqual([]);
		expect(run.conclusion).toBeNull();
		Object.assign(checks[1]!, { status: "COMPLETED", conclusion: "SUCCESS" });
		expect(await pass()).toEqual([]);
		checks.push({ name: build, status: "COMPLETED", conclusion: "SUCCESS", suite: 42, url: run.html_url });
		Object.assign(run, { status: "completed", conclusion: "success" });
		const tip = queued(forge);
		expect(await pass()).toEqual(["landed 1"]);
		expect(forge.main()).toBe(tip);
		expect(run.conclusion).toBe("success");
	});

	test("a one-pick transient failure keeps recovery evidence beside skipped checks", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.repo.required = ["quest land", "test", "lint"];
		const pull = forge.pull("Transient", { "transient.txt": "t\n" });
		pull.runs!.push({ name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint" });
		await pass();
		report(forge, "FAILURE", [...stepLog("just check", NIX_503, EXIT)].join("\n"));
		const run = forge.repo.actionRuns!.at(-1)!;
		run.jobs[0]!.name = "test";
		forge.repo.commitRuns![queued(forge)!]!.push({ name: "lint", conclusion: "SKIPPED", url: "https://ci.test/lint" });
		expect(await pass(1)).toEqual(["removed 1"]);
		const removal = readRemoval(queue.state, 1)!;
		expect(queued(forge)).toBeNull();
		expect(removal.transient).toContain(NIX_503);
		expect(removal.queueFailures?.map(({ job }) => job)).toEqual(["lint (skipped, not success)"]);
	});

	test("a pick withdrawn during the workflow lookup never lands", async () => {
		const { forge, pass, intercept } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const base = forge.main();
		await pass();
		report(forge, "SUCCESS");
		intercept.push((url) => {
			if (!url.includes("/actions/runs?head_sha=")) return;
			one.landing = false;
			delete one.autoMerge;
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(base);
		expect(one.merged).toBeFalsy();
	});

	test.each([true, false])("clearing a candidate spares post only when build finished (%s)", async (finished) => {
		const { forge, pass } = queueSetup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, null);
		const run = forge.repo.actionRuns![0]!;
		run.jobs.push({ ...run.jobs[0]!, id: 11, name: "post", status: "queued" });
		run.workflow_id = 42;
		if (finished) Object.assign(run.jobs[0]!, { status: "completed", conclusion: "success" });
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(run.conclusion).toBe(finished ? null : "cancelled");
	});

	test("a build past its timeout is dropped, and its runs cancelled", async () => {
		const { forge, queue, pass } = queueSetup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, null);
		expect(await pass(29)).toEqual([]);
		// A job still running at the timeout is a hang, never retried unchanged.
		expect(await pass(30)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
	});

	test("a run that comes within the grace period, or sits queued, waits out the timeout with no re-push", async () => {
		const { forge, queue, pass } = queueSetup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(LOST_PUSH_GRACE - 1)).toEqual([]);
		report(forge, null);
		const run = forge.repo.actionRuns![0];
		run.status = run.jobs[0]!.status = "queued";
		expect(await pass(29)).toEqual([]);
		expect(readBuild(queue.state).lost).toBeUndefined();
		expect(await pass(30)).toEqual(["removed 1", "requeued 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test.each([false, true])(
		"recovery preserves a manual agent-rule pick marker (interrupted %s)",
		async (interrupted) => {
			const { forge, queue, pass } = queueSetup({ timeout: 30 });
			const pull = forge.pull("Rules", { "AGENTS.md": "new rules\n" });
			pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
			await pass();
			report(forge, null);
			const run = forge.repo.actionRuns![0]!;
			run.jobs[0]!.status = "queued";
			expect(await pass(30)).toEqual(["removed 1", "requeued 1"]);
			expect(pull.autoMerge?.commitBody).toBe(pin(pull.head!, true));
			expect(pull.autoMerge?.enabledBy?.__typename).toBe("Bot");
			const removal = readRemoval(queue.state, 1)!;
			if (interrupted) delete removal.taken;
			else {
				// The host recorded the drop in the same second GitHub rearmed the pick.
				removal.at = "2026-11-07T12:30:00.500Z";
				pull.autoMerge!.enabledAt = "2026-11-07T12:30:00Z";
			}
			save(removalPath(queue.state, 1), removal);
			expect(await pass(31)).toContain("building 1");
			expect(readRemoval(queue.state, 1)?.rearmedAt).toBe(pull.autoMerge!.enabledAt);
		},
	);

	test("a push with nothing reporting outlasts a shorter timeout, and an external status is no lost push", async () => {
		const { forge, queue, pass } = queueSetup({ timeout: 3 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(4)).toEqual([]);
		// A pending external status confirms the push but gives no evidence of a job waiting for a runner.
		forge.repo.commitRuns![queued(forge)!] = [
			{ name: "test", conclusion: "PENDING", url: "https://ci.test/queue", context: true },
		];
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a status from an unrelated context does not hide a lost push", async () => {
		const { forge, pass } = queueSetup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		forge.repo.commitRuns![queued(forge)!] = [
			{ name: "preview", conclusion: "SUCCESS", url: "https://ci.test/preview", context: true },
		];
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["repushing 1", "building 1"]);
	});

	test("a failed read of the runs is no lost push", async () => {
		const { forge, queue, pass, intercept } = queueSetup();
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const first = queued(forge);
		intercept.push((url) =>
			url.includes("/actions/runs?head_sha=") ? Promise.resolve(Response.json({}, { status: 500 })) : undefined,
		);
		await expect(pass(LOST_PUSH_GRACE)).rejects.toThrow();
		expect(queued(forge)).toBe(first);
		expect(readBuild(queue.state).lost).toBeUndefined();
	});

	test("a push with no workflow run is pushed again, then reported as a stall with no drop", async () => {
		const { forge, queue, pass, warnings } = queueSetup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		let at = 0;
		for (let push = 1; push <= LOST_PUSH_RETRIES; push++) {
			at += LOST_PUSH_GRACE;
			expect(await pass(at)).toEqual(["repushing 1", "building 1"]);
			// Read back from queue.json, as a restarted watcher would.
			const build = readBuild(queue.state);
			expect(build.lost).toEqual({ pushes: push, stalled: false });
			expect(Date.parse(build.started)).toBe(Date.parse("2026-11-07T12:00:00Z") + at * 60_000);
		}
		at += LOST_PUSH_GRACE;
		expect(await pass(at)).toEqual(["stalled 1"]);
		expect(warnings.join("\n")).toContain("GitHub Actions created no workflow run");
		expect(shown(forge)[1]).toBe("in_progress Stalled: no workflow run");
		// Past the timeout, with no run to blame, the pick stays and no repair starts.
		expect(await pass(at + 120)).toEqual([]);
		expect(warnings.filter((line) => line.includes("stalled"))).toHaveLength(1);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// A run that comes late gets its full timeout from then.
		report(forge, null);
		expect(await pass(at + 121)).toEqual(["recovered 1"]);
		expect(await pass(at + 150)).toEqual([]);
		expect(await pass(at + 151)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a moved base rebuilds the pick with no drop, and a pick that ends stops its build", async () => {
		const { forge, queue, pass } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		const first = queued(forge);
		report(forge, null);
		forge.advance({ "other.txt": "admin bypass\n" });
		expect(await pass()).toEqual(["rebuilding 1", "building 1"]);
		expect(queued(forge)).not.toBe(first);
		expect(git(forge.origin, "rev-parse", `${queued(forge)}^`)).toBe(forge.main());
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// A person disarms it: the build stops, and the next pick starts.
		one.landing = false;
		delete one.autoMerge;
		expect(await pass()).toEqual(["left 1", "building 2"]);
		expect(members(forge)).toEqual([2]);
		expect(shown(forge)[1]).toBe("neutral Left the queue");
	});
});
