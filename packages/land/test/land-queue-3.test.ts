import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// The own queue's batch-and-bisect landing, against the shared fake GitHub and local git repositories standing in for
// github.com (test/land-shared.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { GitHub } from "../../core/src/github/client";
import { ownQueue, watchPermissions } from "../src/land-watch";
import { readRemoval } from "../src/land-recovery";
import { CACHED_FLAKE, readRemote, run, tempDir } from "../../../test/fixture";
import { ACTIONS_APP, type Pull } from "../../../test/github";
import { parseCandidateCheck } from "../src/land";
import { candidateBranch } from "../src/land-queue";
import { REPOSITORY, git, Forge, members, queued, report, shown, queueSetup, questOnPath } from "./land-shared";

questOnPath();

type Context = ReturnType<typeof queueSetup>;

/** A runner's log for a job that failed before any of its steps ran, as a full disk fails it. */
const BROKEN_RUNNER = "Runner name: 'ci-2'\nwrite /home/runner/_diag: No space left on device";

/**
 * Run passes until the queue is idle, reporting each candidate's build as CI would: failing when its tree holds a
 * `culprit` file, or as `outcome` says for the build's index. Returns each build's picks and how it ended.
 */
async function drain(
	{ forge, pass }: Context,
	culprits: string[],
	outcome: (build: number) => "SUCCESS" | "FAILURE" | undefined = () => undefined,
) {
	const builds: { picks: number[]; result: string }[] = [];
	const lines: string[] = [];
	let reported: string | null = null;
	for (let round = 0; round < 100; round++) {
		const passed = await pass();
		lines.push(...passed);
		const tip = queued(forge);
		if (tip === null && passed.length === 0) return { builds, lines };
		if (tip === null || tip === reported) continue;
		const files = git(forge.origin, "ls-tree", "-r", "--name-only", tip).split("\n");
		const result =
			outcome(builds.length) ?? (culprits.some((culprit) => files.includes(culprit)) ? "FAILURE" : "SUCCESS");
		builds.push({ picks: members(forge), result });
		report(forge, result as "SUCCESS" | "FAILURE", result === "FAILURE" ? "FAIL gate check\n" : "");
		reported = tip;
	}
	throw new Error("the queue never settled");
}

/** `count` PRs, each adding its own file, the even ones from a fork that refuses maintainer pushes. */
function picks(forge: Forge, count: number): Pull[] {
	return Array.from({ length: count }, (_, index) =>
		forge.pull(
			`Pick ${index + 1}`,
			{ [`pick-${index + 1}.txt`]: `${index + 1}\n` },
			index % 2 === 1 ? { contributor: "friend", edits: false } : {},
		),
	);
}

describe("the watcher's own batch-and-bisect queue", () => {
	test.each([4, 8])("a clean batch of %i lands in one build and one fast-forward, as the tested tree", async (n) => {
		const context = queueSetup({ batch: n });
		const { forge, pass } = context;
		const pulls = picks(forge, n);
		const pins = pulls.map((pull) => pull.head!);
		const base = forge.main();
		expect(await pass()).toEqual([`building ${pulls.map((pull) => pull.number).join(",")}`]);
		const tested = queued(forge)!;
		expect(shown(forge)[1]).toBe(`in_progress Building batch of ${n} on main`);
		// One single-parent squash commit per pick, in pick order on the base, as queue-build.yml requires.
		const chain = git(forge.origin, "rev-list", "--reverse", "--parents", `${base}..${tested}`).split("\n");
		expect(chain.map((line) => line.split(" ").length)).toEqual(pulls.map(() => 2));
		expect(chain[0].split(" ")[1]).toBe(base);
		expect(git(forge.origin, "log", "--reverse", "--format=%s", `${base}..${tested}`).split("\n")).toEqual(
			pulls.map((pull) => `${pull.title} (#${pull.number})`),
		);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(pulls.map((pull) => `landed ${pull.number}`));
		expect(forge.main()).toBe(tested);
		expect(forge.merges).toEqual([]);
		expect(queued(forge)).toBeNull();
		for (const [index, pull] of pulls.entries()) {
			expect(forge.comment(pull.number)).toContain(" -->");
			expect(forge.comment(pull.number)).toContain(`${pins[index]} -->`);
			if (pull.contributor) expect([pull.closed, pull.merged, pull.head]).toEqual([true, undefined, pins[index]]);
			else
				expect([pull.merged, git(forge.origin, "merge-base", "--is-ancestor", pull.head!, "main")]).toEqual([
					true,
					"",
				]);
			expect(shown(forge)[pull.number]).toBe("success Landed");
		}
		expect(await pass()).toEqual([]);
	});

	test.each([
		[4, 3, [[1, 2, 3, 4], [1, 2], [3], [4]]],
		[8, 6, [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4], [5, 6], [5], [6], [7, 8]]],
		[8, 1, [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4], [1, 2], [1], [2], [3, 4, 5, 6, 7, 8]]],
	])(
		"a batch of %i bisects to its one culprit, #%i, which alone is dropped after failing alone",
		async (n, culprit, sequence) => {
			const context = queueSetup({ batch: n });
			const pulls = picks(context.forge, n);
			const { builds, lines } = await drain(context, [`pick-${culprit}.txt`]);
			expect(builds.map(({ picks }) => picks)).toEqual(sequence);
			// The culprit is dropped only by a build of it alone, and no implied-failing remainder is rebuilt whole.
			expect(builds.filter(({ result }) => result === "FAILURE").at(-1)!.picks).toEqual([culprit]);
			expect(lines.filter((line) => line.startsWith("removed "))).toEqual([`removed ${culprit}`]);
			for (const pull of pulls) {
				const removal = readRemoval(context.queue.state, pull.number);
				if (pull.number === culprit) {
					expect(removal!.reason).toBe("failed_checks");
					expect(pull.landing).toBe(false);
				} else {
					expect(removal).toBeUndefined();
					expect(pull.closed).toBe(true);
				}
			}
			expect(git(context.forge.origin, "log", "--format=%s", "main")).not.toContain(`(#${culprit})`);
		},
	);

	// The queue's CI cost on an 8-PR backlog: every build is serial, so builds also count its wall-clock drain.
	test.each([
		[1, null, 8],
		[4, null, 2],
		[8, null, 1],
		[1, 6, 8],
		[4, 6, 6],
		[8, 6, 6],
	])("an 8-PR backlog at --batch-size %i with culprit %p drains in %i builds", async (batch, culprit, count) => {
		const context = queueSetup({ batch });
		const pulls = picks(context.forge, 8);
		const { builds } = await drain(context, culprit === null ? [] : [`pick-${culprit}.txt`]);
		expect(builds.length).toBe(count);
		expect(pulls.filter((pull) => pull.closed).length).toBe(culprit === null ? 8 : 7);
	});

	test("a flaky failure bisects, and every suspect lands with none dropped", async () => {
		const context = queueSetup({ batch: 4 });
		const pulls = picks(context.forge, 4);
		const { builds, lines } = await drain(context, [], (build) => (build === 0 ? "FAILURE" : undefined));
		expect(builds.map(({ picks }) => picks)).toEqual([[1, 2, 3, 4], [1, 2], [3], [4]]);
		expect(lines.some((line) => line.startsWith("removed "))).toBe(false);
		expect(pulls.every((pull) => pull.closed)).toBe(true);
	});

	test("suspects build before later picks, which land in pick order once the bisection ends", async () => {
		const context = queueSetup({ batch: 2 });
		const { forge, pass } = context;
		picks(forge, 2);
		await pass();
		report(forge, "FAILURE", "FAIL\n");
		// A third pick arrives while the first two are bisected.
		forge.pull("Later", { "later.txt": "l\n" });
		expect(await pass()).toEqual(["bisecting 1,2", "building 1"]);
		expect(shown(forge)).toMatchObject({
			1: "in_progress Bisecting: 1 suspect on main",
			2: "queued Bisecting",
			3: "queued Position 2 of 2",
		});
		const { builds } = await drain(context, []);
		expect(builds.map(({ picks }) => picks)).toEqual([[1], [2], [3]]);
	});

	test("a runner that fails before the candidate's code runs gets one intact retry with new commits, then a bisection", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		picks(forge, 2);
		await pass();
		const first = queued(forge)!;
		report(forge, "FAILURE", BROKEN_RUNNER);
		expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
		const second = queued(forge)!;
		expect(second).not.toBe(first);
		expect(git(forge.origin, "rev-parse", `${second}^{tree}`)).toBe(
			git(forge.origin, "rev-parse", `${first}^{tree}`),
		);
		report(forge, "FAILURE", BROKEN_RUNNER);
		expect(await pass(2)).toEqual(["bisecting 1,2", "building 1"]);
	});

	test("a timed-out batch is bisected, and a timed-out pick alone is dropped", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 2, timeout: 30 });
		picks(forge, 2);
		await pass();
		report(forge, null);
		expect(await pass(30)).toEqual(["bisecting 1,2", "building 1"]);
		report(forge, null);
		expect(await pass(60)).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
		expect(readRemoval(queue.state, 2)).toBeUndefined();
	});

	for (const last of ["conflict", "orphan", "unrelated"])
		test(`each epic pick passes the workflow before a later ${last} pick`, async () => {
			const { forge, pass } = queueSetup({ batch: 3 });
			forge.advance({
				"flake.nix": CACHED_FLAKE,
				"quest.toml": "[land]\nprune_empty_epics = true\n",
				"quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n",
				"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
				"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
			});
			forge.pull("Finish X", { "quest/m0/group/x.md": null, "code.txt": "ours\n" });
			forge.pull("Finish Y", { "quest/m0/group/y.md": null });
			forge.pull(
				"Later",
				last === "conflict"
					? { "code.txt": "theirs\n" }
					: last === "orphan"
						? { "quest/m0/group/z.md": "# [S] Z\n\n## Goal\n\nZ.\n" }
						: { other: "ok" },
			);

			expect(await pass()).toEqual([last === "unrelated" ? "building 1,2,3" : "building 1,2"]);
			const checkout = forge.clone();
			const commits = git(checkout, "rev-list", "--reverse", `${forge.main()}..${queued(forge)!}`).split("\n");
			for (const [index, commit] of commits.entries()) {
				git(checkout, "checkout", "--quiet", "--detach", commit);
				const result = run(
					"--root",
					checkout,
					"check",
					"--no-stubs",
					"--base",
					commit + "^",
					"--branch",
					`topic-${index + 1}`,
				);
				expect(result.stderr).toBe("");
				expect(result.code).toBe(0);
			}
			const tip = commits[1]!;
			expect(git(forge.origin, "ls-tree", "-r", "--name-only", tip, "--", "quest/m0/group")).toBe("");
			expect(git(forge.origin, "show", "-s", "--format=%B", tip)).toContain("Removed the emptied epics");
		});

	test("a pick conflicting with the base is dropped, and one conflicting only with an earlier pick waits", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 4 });
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		forge.pull("Ours", { "code.txt": "one\n2\n3\n" });
		forge.pull("Theirs", { "code.txt": "one\n2\nthird\n" });
		forge.pull("After", { "after.txt": "a\n" });
		expect(await pass()).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		// #3 conflicts with #2 only, so the candidate ends before it with no blame.
		expect(members(forge)).toEqual([2]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect(readRemoval(queue.state, 3)).toBeUndefined();
		// On the base #2 landed on, #3 conflicts with the base itself.
		expect(await pass()).toEqual(["removed 3", "building 4", "handback 3"]);
		expect(readRemoval(queue.state, 3)!.reason).toBe("merge_conflict");
	});

	test("a member leaving mid-build rebuilds the rest, and a check newly required mid-build must pass on the tip", async () => {
		const { forge, pass } = queueSetup({ batch: 3 });
		const [, two] = picks(forge, 3);
		await pass();
		report(forge, null);
		two.landing = false;
		delete two.autoMerge;
		expect(await pass()).toEqual(["left 2", "building 1,3"]);
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		// Each pick's own head passes `lint` already, so only the candidate waits for it.
		for (const pull of forge.repo.pulls) pull.runs!.push({ name: "lint", conclusion: "SUCCESS", url: "u" });
		forge.repo.required!.push("lint");
		report(forge, "SUCCESS");
		// `test` passed, but `lint` is now required too.
		expect(await pass()).toEqual([]);
		const tip = queued(forge)!;
		forge.repo.commitRuns![tip]!.push({
			name: "lint",
			conclusion: "SUCCESS",
			url: "https://ci.test/lint",
		});
		expect(await pass()).toEqual(["landed 1", "landed 3"]);
		expect(two.closed).toBeFalsy();
	});

	for (const conclusion of ["SKIPPED", "NEUTRAL"] as const)
		test(`a required check that concluded ${conclusion.toLowerCase()} on the candidate drops the pick, leaving the base`, async () => {
			const { forge, queue, pass } = queueSetup();
			const pull = forge.pull("Skip it", { "skip.txt": "s\n" });
			// A skipped required check passes on the pick's own head, where PR-only placeholders skip.
			pull.runs = [{ name: "test", conclusion, url: "https://ci.test/pr" }];
			const base = forge.main();
			expect(await pass()).toEqual(["building 1"]);
			report(forge, conclusion);
			expect(await pass()).toEqual(["removed 1", "handback 1"]);
			const removal = readRemoval(queue.state, 1)!;
			expect(removal.reason).toBe("failed_checks");
			// The author learns which check failed, though no job did.
			const named = `test (${conclusion.toLowerCase()}, not success)`;
			expect(readFileSync(removal.log!, "utf8")).toContain(named);
			expect(pull.comments?.[0]?.body).toContain(named);
			expect(forge.comment(1)).toContain("handed back to the author");
			expect(forge.main()).toBe(base);
			expect(pull.closed).toBeFalsy();
		});

	test("a skipped rerun of a required check fails the candidate though an earlier run succeeded", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("Rerun", { "rerun.txt": "r\n" });
		const base = forge.main();
		await pass();
		report(forge, "SUCCESS");
		// The rerun is the check's latest run, so it alone counts.
		forge.repo.commitRuns![queued(forge)!]!.push({
			name: "test",
			conclusion: "SKIPPED",
			url: "https://ci.test/rerun",
		});
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(forge.main()).toBe(base);
	});

	describe("candidate-only required checks", () => {
		/** Configure `main` to require `quest land` plus `Queue` pinned to GitHub Actions (and any extra checks). */
		function requireQueue(
			forge: Forge,
			extra: { context: string; integration_id?: number }[] = [],
			extraRules: Record<string, unknown>[] = [],
		) {
			forge.repo.required = ["quest land"];
			forge.repo.rules = [
				{
					type: "required_status_checks",
					ruleset_id: 2,
					parameters: {
						required_status_checks: [{ context: "Queue", integration_id: ACTIONS_APP }, ...extra],
					},
				},
				...extraRules,
			];
		}

		/** Report a check run or commit status on a specific commit SHA (default: the active candidate tip). */
		function reportContext(forge: Forge, check: NonNullable<Pull["runs"]>[number], sha = queued(forge)!, log = "") {
			forge.repo.commitRuns = {
				...forge.repo.commitRuns,
				[sha]: [...(forge.repo.commitRuns?.[sha] ?? []), check],
			};
			if (!check.context) {
				const id = (forge.repo.actionRuns ?? []).length + 1;
				(forge.repo.actionRuns ??= []).push({
					id,
					workflow_id: 1,
					name: "Queue",
					head_branch: candidateBranch("main"),
					head_sha: sha,
					status: "completed",
					conclusion: check.conclusion.toLowerCase(),
					html_url: `https://github.com/upstream/project/actions/runs/${id}`,
					jobs: [
						{
							id: id * 10,
							name: "Build",
							status: "completed",
							conclusion: check.conclusion.toLowerCase(),
							html_url: `https://github.com/upstream/project/actions/runs/${id}/job/${id * 10}`,
							steps: [{ name: "Test", conclusion: check.conclusion.toLowerCase() }],
							log,
						},
					],
				});
			}
		}

		test("a missing candidate-only context lets a clean build start but refuses advance until the pinned App reports SUCCESS on that exact tip", async () => {
			const { forge, pass } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
			requireQueue(forge);
			const pull = forge.pull("Clean", { "one.txt": "1\n" }, { pull: { runs: [] } });
			const base = forge.main();
			expect(await pass()).toEqual(["building 1"]);
			const tip = queued(forge)!;
			expect(forge.main()).toBe(base);

			// Absent report on the candidate tip must never advance the base.
			expect(await pass()).toEqual([]);
			expect(forge.main()).toBe(base);

			// Wrong-App check run and commit status SUCCESS must never satisfy the pinned App requirement.
			reportContext(forge, { name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/other", app: 99 }, tip);
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/status", context: true },
				tip,
			);
			expect(await pass()).toEqual([]);
			expect(forge.main()).toBe(base);
			expect(pull.merged).toBeFalsy();

			// Only SUCCESS from the pinned App on the exact tip advances the base.
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/ok", app: ACTIONS_APP },
				tip,
			);
			expect(await pass()).toEqual(["landed 1"]);
			expect(forge.main()).toBe(tip);
			expect(pull.merged).toBe(true);
		});

		test("reconciles a terminal candidate CheckRun despite its contradictory status", async () => {
			const { forge, pass } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
			requireQueue(forge);
			const pull = forge.pull("Reconcile", { "reconcile.txt": "r\n" }, { pull: { runs: [] } });
			const base = forge.main();
			expect(await pass()).toEqual(["building 1"]);
			const tip = queued(forge)!;
			forge.repo.commitRuns = {
				...forge.repo.commitRuns,
				[tip]: [
					{
						name: "Queue",
						conclusion: "SUCCESS",
						url: "https://ci.test/q",
						app: ACTIONS_APP,
						status: "IN_PROGRESS",
						completedAt: "2026-12-19T20:00:00Z",
						suiteStatus: "COMPLETED",
					},
				],
			};
			expect(await pass()).toEqual(["landed 1"]);
			expect(forge.main()).toBe(tip);
			expect(pull.merged).toBe(true);
			expect(forge.main()).not.toBe(base);
		});

		for (const conclusion of ["SKIPPED", "NEUTRAL", "FAILURE"] as const)
			test(`a candidate-only check concluding ${conclusion.toLowerCase()} on the candidate tip drops the pick and never advances the base`, async () => {
				const { forge, queue, pass } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
				requireQueue(forge);
				const pull = forge.pull("Strict", { "strict.txt": "s\n" }, { pull: { runs: [] } });
				const base = forge.main();
				expect(await pass()).toEqual(["building 1"]);
				const tip = queued(forge)!;
				reportContext(
					forge,
					{
						name: "Queue",
						conclusion,
						url: "https://ci.test/q",
						app: ACTIONS_APP,
						status: "IN_PROGRESS",
						completedAt: "2026-12-19T20:00:00Z",
						suiteStatus: "COMPLETED",
					},
					tip,
					conclusion === "FAILURE" ? "FAIL queue\n" : "",
				);
				expect(await pass()).toEqual(["removed 1", "handback 1"]);
				expect(forge.main()).toBe(base);
				expect(pull.closed).toBeFalsy();
				const removal = readRemoval(queue.state, 1)!;
				expect(removal.reason).toBe("failed_checks");
				if (conclusion !== "FAILURE") {
					const named = `Queue (from app ${ACTIONS_APP}) (${conclusion.toLowerCase()}, not success)`;
					expect(readFileSync(removal.log!, "utf8")).toContain(named);
					expect(pull.comments?.[0]?.body).toContain(named);
				}
			});

		test("mixed requirements enforce PR-head checks, workflows, and approvals before building, and require both-stage checks on the candidate tip", async () => {
			const { forge, pass } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
			const CI = ".github/workflows/pr.yml";
			requireQueue(
				forge,
				[{ context: "lint", integration_id: 99 }],
				[{ type: "workflows", ruleset_id: 2, parameters: { workflows: [{ path: CI, repository_id: 10 }] } }],
			);
			const pull = forge.pull("Mixed", { "mixed.txt": "m\n" }, { pull: { runs: [], review: "REVIEW_REQUIRED" } });
			const base = forge.main();
			// Missing lint, workflow, and approval -> waits without starting a build.
			expect(await pass()).toEqual(["waiting 1"]);
			expect(queued(forge)).toBeNull();

			// Satisfy PR-head lint (from pinned app 99) and workflow, still awaiting approval.
			pull.runs = [
				{ name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint", app: 99 },
				{ name: "pr", conclusion: "SUCCESS", url: "https://ci.test/pr", workflow: CI },
			];
			expect(await pass()).toEqual([]);
			expect(queued(forge)).toBeNull();
			expect(shown(forge)[1]).toBe("queued Waiting");

			// Once approved (still with NO Queue check on the PR head), the candidate builds.
			pull.review = "APPROVED";
			expect(await pass()).toEqual(["building 1"]);
			const tip = queued(forge)!;

			// Candidate-only Queue passes, but lint (required at both stages) has not passed on the candidate tip yet.
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/q", app: ACTIONS_APP },
				tip,
			);
			expect(await pass()).toEqual([]);
			expect(forge.main()).toBe(base);

			// Wrong-App lint on the candidate tip still cannot advance the base.
			reportContext(
				forge,
				{ name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint-wrong", app: ACTIONS_APP },
				tip,
			);
			expect(await pass()).toEqual([]);
			expect(forge.main()).toBe(base);

			// Pinned-App lint passes on the exact candidate tip -> now both stages passed -> lands.
			reportContext(forge, { name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint-ok", app: 99 }, tip);
			expect(await pass()).toEqual(["landed 1"]);
			expect(forge.main()).toBe(tip);
			expect(pull.merged).toBe(true);
		});

		test("stale success on an earlier candidate never lands a retry or rebatch with a new tip", async () => {
			const { forge, pass } = queueSetup({ batch: 2, candidateChecks: [parseCandidateCheck("Queue")] });
			requireQueue(forge);
			const one = forge.pull("One", { "one.txt": "1\n" }, { pull: { runs: [] } });
			const two = forge.pull("Two", { "two.txt": "2\n" }, { pull: { runs: [] } });
			const base = forge.main();
			expect(await pass()).toEqual(["building 1,2"]);
			const firstTip = queued(forge)!;

			// Runner setup failure triggers an intact retry with a brand-new tip commit.
			reportContext(
				forge,
				{ name: "Queue", conclusion: "FAILURE", url: "https://ci.test/f", app: ACTIONS_APP },
				firstTip,
				BROKEN_RUNNER,
			);
			expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
			const retryTip = queued(forge)!;
			expect(retryTip).not.toBe(firstTip);

			// A stale SUCCESS arriving on the earlier candidate tip must never land the retry tip.
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/stale", app: ACTIONS_APP },
				firstTip,
			);
			expect(await pass(2)).toEqual([]);
			expect(forge.main()).toBe(base);

			// Member #2 leaves mid-build -> rebatch [1] onto a fresh tip; stale SUCCESS on retryTip must not land it.
			two.landing = false;
			delete two.autoMerge;
			expect(await pass(3)).toEqual(["left 2", "building 1"]);
			const rebatchTip = queued(forge)!;
			expect(rebatchTip).not.toBe(retryTip);
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/stale-retry", app: ACTIONS_APP },
				retryTip,
			);
			expect(await pass(4)).toEqual([]);
			expect(forge.main()).toBe(base);

			// Only SUCCESS from the pinned App on the exact rebatch tip advances the base.
			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/ok", app: ACTIONS_APP },
				rebatchTip,
			);
			expect(await pass(5)).toEqual(["landed 1"]);
			expect(forge.main()).toBe(rebatchTip);
			expect(one.merged).toBe(true);
			expect(two.closed).toBeFalsy();
		});

		test("unknown or ambiguous candidate-only declarations keep clean picks waiting without starting a build", async () => {
			const { forge, pass, warnings } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
			requireQueue(forge, [{ context: "Queue", integration_id: 99 }]);
			forge.pull("Ambiguous", { "a.txt": "a\n" }, { pull: { runs: [] } });
			expect(await pass()).toEqual(["waiting 1"]);
			expect(queued(forge)).toBeNull();
			expect(shown(forge)[1]).toBe("queued Waiting");
			expect(warnings.filter((line) => line.includes("is ambiguous"))).toHaveLength(1);
			// Unchanged misconfigurations do not repeat the same warning every pass.
			expect(await pass()).toEqual([]);
			expect(warnings.filter((line) => line.includes("is ambiguous"))).toHaveLength(1);
		});

		test("admission and candidate verification share one requirements snapshot per pass", async () => {
			const { forge, pass, intercept } = queueSetup({ candidateChecks: [parseCandidateCheck("Queue")] });
			forge.repo.required = ["quest land"];
			forge.repo.rules = [
				{
					type: "required_status_checks",
					ruleset_id: 2,
					parameters: { required_status_checks: [{ context: "lint", integration_id: 99 }] },
				},
			];
			const pull = forge.pull(
				"Race",
				{ "race.txt": "r\n" },
				{ pull: { runs: [{ name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint", app: 99 }] } },
			);
			const base = forge.main();
			let ruleReads = 0;
			intercept.push((url, real) => {
				if (url.includes("/rules/branches/main")) ruleReads++;
				return real();
			});
			expect(await pass()).toEqual(["building 1"]);
			expect(ruleReads).toBe(1);
			const tip = queued(forge)!;

			// Active candidate passes lint; maintainer then adds candidate-only Queue to the ruleset before the next pass.
			reportContext(forge, { name: "lint", conclusion: "SUCCESS", url: "https://ci.test/lint-ok", app: 99 }, tip);
			requireQueue(forge, [{ context: "lint", integration_id: 99 }]);
			ruleReads = 0;
			expect(await pass()).toEqual([]);
			// One ruleset snapshot fed both admission (which waived Queue on the PR head) and candidate verification (which refused advance).
			expect(ruleReads).toBe(1);
			expect(queued(forge)).toBe(tip);
			expect(forge.main()).toBe(base);

			reportContext(
				forge,
				{ name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/q-ok", app: ACTIONS_APP },
				tip,
			);
			expect(await pass()).toEqual(["landed 1"]);
			expect(forge.main()).toBe(tip);
			expect(pull.merged).toBe(true);
		});
	});

	test("a title's CI-skip marker is unbracketed, so the queue workflow still builds the candidate", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("Docs [skip ci]", { "docs.txt": "d\n" });
		await pass();
		expect(git(forge.origin, "show", "-s", "--format=%s", queued(forge)!)).toBe("Docs (skip ci) (#1)");
	});

	test("asks for a workflows token for a candidate, the fast-forward, and a branch move only when they change one", async () => {
		const { forge, pass, hooks } = queueSetup({}, true);
		const grants: boolean[] = [];
		hooks.token = (workflows) => void grants.push(workflows);
		forge.pull("Code", { "code.txt": "two" });
		forge.pull("Workflow", { ".github/workflows/one.yml": "one" });
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(grants.includes(true)).toBe(false);
		expect(await pass()).toEqual(["building 2"]);
		expect(grants).toContain(true);
		report(forge, "SUCCESS");
		grants.length = 0;
		expect(await pass()).toEqual(["landed 2"]);
		// The fast-forward and the PR branch's move both carry the workflow change.
		expect(grants.filter(Boolean).length).toBeGreaterThanOrEqual(2);
	});

	describe("replacing a candidate branch another checkout pushed", () => {
		/** A commit only the forge holds, on main's tree plus `files`, pushed to the candidate branch as another checkout would. */
		const foreign = (forge: Forge, files: Record<string, string> = {}) => {
			const index = join(forge.dir, `index-${Math.random()}`);
			const env = { ...process.env, GIT_INDEX_FILE: index };
			const sh = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: forge.origin,
					encoding: "utf8",
					env,
				}).trim();
			sh("read-tree", forge.main());
			for (const [path, text] of Object.entries(files)) {
				const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
					cwd: forge.origin,
					encoding: "utf8",
					input: text,
				}).trim();
				sh("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
			}
			const commit = sh("commit-tree", sh("write-tree"), "-p", forge.main(), "-m", `foreign ${Math.random()}`);
			git(forge.origin, "update-ref", `refs/heads/${candidateBranch("main")}`, commit);
			return commit;
		};

		test.each([
			["without", {}, false],
			["with", { ".github/workflows/foreign.yml": "foreign" }, true],
		])("fetches it to diff workflows %s a change against it", async (_, files, workflows) => {
			const { forge, queue, pass, hooks } = queueSetup({}, true);
			// The first pass clears queue branches, so the other checkout pushes after it.
			await pass();
			const lease = foreign(forge, files);
			expect(() => git(queue.root, "cat-file", "-e", lease)).toThrow();
			const grants: boolean[] = [];
			hooks.token = (workflows) => void grants.push(workflows);
			forge.pull("Code", { "code.txt": "one" });
			expect(await pass()).toEqual(["building 1"]);
			expect(queued(forge)).not.toBe(lease);
			expect(grants.includes(true)).toBe(workflows);
		});

		test("fails the pass when the candidate moves before it can be fetched, and the next pass replaces it", async () => {
			let first = "";
			let second = "";
			const forged: { forge?: Forge } = {};
			const { forge, pass } = queueSetup({
				read: async (root, args) => {
					if (args[0] === "fetch" && args.includes(first)) {
						second = foreign(forged.forge!);
						throw new Error("not our ref");
					}
					return readRemote(root, args);
				},
			});
			forged.forge = forge;
			await pass();
			first = foreign(forge);
			forge.pull("Code", { "code.txt": "one" });
			await expect(pass()).rejects.toThrow("not our ref");
			expect(second).not.toBe("");
			// Nothing was pushed over the concurrent writer's head.
			expect(queued(forge)).toBe(second);
			// The next pass looks the moved head up and replaces it.
			expect(await pass()).toEqual(["building 1"]);
			expect(queued(forge)).not.toBe(second);
		});
	});
});

describe("quest-land --batch-size", () => {
	const land = (...args: string[]) => {
		const { status, stdout, stderr } = spawnSync(
			process.execPath,
			[fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...args],
			{ encoding: "utf8" },
		);
		return { code: status, stdout, stderr };
	};
	test("the public CLI no longer has a land command", () => {
		expect(run("land", "watch").stderr).toContain("unknown command");
	});
	test("takes a positive integer, and above 1 only with --method squash", () => {
		const merge = land("--app-id", "1", "--batch-size", "2", "--method", "merge");
		expect([merge.code, merge.stderr]).toEqual([2, "error: --batch-size above 1 needs --method squash\n"]);
		const zero = land("--app-id", "1", "--batch-size", "0");
		expect(zero.code).toBe(2);
		expect(zero.stderr).toContain("batch-size must be a positive safe integer");
		// --method merge defaults to 1, and --method squash to 8.
		expect(land("--help").stdout.replace(/\s+/g, " ")).toContain(
			"(default: 8 with --method squash, 1 with --method merge)",
		);
	});
	test("--candidate-check validates context syntax and documents itself in --help", () => {
		expect(land("--help").stdout.replace(/\s+/g, " ")).toContain("--candidate-check <context>");
		for (const bad of ["", "quest land", "Queue (from app 0)", "Queue (from app nope)"]) {
			const result = land("--app-id", "1", "--candidate-check", bad);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("candidate-check");
		}
		// Repeatable valid values pass CLI parsing and only fail later on the missing origin remote (exit 1, not 2).
		const valid = land(
			"--root",
			tempDir(),
			"--app-id",
			"1",
			"--candidate-check",
			"Queue",
			"--candidate-check",
			"Main queue (from app 15368)",
			"--candidate-check",
			"Release queue (from app any)",
		);
		expect(valid.code).toBe(1);
	});
});

test("the watcher picks its queue from the base's rules each pass", async () => {
	const forge = new Forge();
	const deps = await forge.deps();
	expect(await ownQueue(new GitHub(deps), REPOSITORY, "main")).toBe(true);
	forge.repo.rules = [{ type: "merge_queue", parameters: {} }];
	expect(await ownQueue(new GitHub(deps), REPOSITORY, "main")).toBe(false);
	expect(watchPermissions(true).api).toMatchObject({
		checks: "write",
		actions: "write",
	});
	expect(watchPermissions(true).api).not.toHaveProperty("administration");
	expect(watchPermissions().api).not.toHaveProperty("checks", "write");
});
