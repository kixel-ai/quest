// What the watcher does with a pick whose build failed: retry it unchanged, or hand it back.

import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decisions } from "@kixel-ai/quest-core/pr-body";
import { GitHubOutage } from "@kixel-ai/quest-github/client";
import { EJECTED, pin } from "@kixel-ai/quest-github/land";
import { IDLE_DELAY } from "../src/land-daemon";
import { type Recovery, readRemoval } from "../src/land-recovery";
import { watchPass } from "../src/land-watch";
import { questOnPath } from "./land-shared";
import {
	at,
	brokenRunner,
	deps,
	dropped,
	failedRun,
	git,
	LAUNCH,
	NIX_503,
	passed,
	queueRun,
	REPOSITORY,
	type Run,
	recoverySetup,
	TELEMETRY,
	waitingRun,
	world,
} from "./land-watch-shared";

describe("the watcher's recovery of a failed build", () => {
	questOnPath();

	for (const { scenario, triggers, logs, regenerate } of [
		{ scenario: "only the PR opts in", triggers: undefined, logs: ["hash"], regenerate: false },
		{ scenario: "no unit was parsed", triggers: ["hash"], logs: [""], regenerate: false },
		{
			scenario: "a second job reports an unrelated failure",
			triggers: ["hash"],
			logs: ["hash", "lint"],
			regenerate: false,
		},
		{ scenario: "all reported units match", triggers: ["hash", "lock"], logs: ["hash", "lock"], regenerate: true },
	]) {
		test(`generated files after failed checks when ${scenario}`, async () => {
			const { repo, state, context } = recoverySetup();
			const manifest =
				'[tests.hash]\ntier = "gate"\nrun = "hash"\n[tests.lock]\ntier = "gate"\nrun = "lock"\n[land.generated]\npaths = ["hash"]\ncommand = ["cp", "lock", "hash"]\n';
			const built = repo.advance({
				"quest.toml": manifest + (triggers ? `on_failure_units = ${JSON.stringify(triggers)}\n` : ""),
				lock: "1",
				hash: "1",
			});
			const head = repo.pull(5, {
				lock: "2",
				...(!triggers ? { "quest.toml": `${manifest}on_failure_units = ["hash"]\n` } : {}),
			});
			const run = failedRun(5, at(3), built);
			run.jobs = logs.map((unit, id) => ({
				...run.jobs[3],
				id: 71 + id,
				name: `job-${id}`,
				log: unit ? `quest: ${unit} failed\n` : "build failed\n",
			}));
			const github = {
				...world([dropped(5, head, "failed_checks")], [run]),
				origin: repo.origin,
				now: Date.parse(at(6)),
			};
			context.generator = join(state, "generator");
			writeFileSync(context.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
			const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
			const out = await watch();
			if (!regenerate) {
				expect(out).toContain("handback 5");
				expect(context.running).toBeUndefined();
				expect(git(repo.origin, "rev-parse", "refs/heads/branch-5")).toBe(head);
				return;
			}
			await context.running!.done;
			const result = await watch();
			const fixed = git(repo.origin, "rev-parse", "refs/heads/branch-5");
			expect(result).toContain(`requeued 5 ${fixed}`);
			expect(git(repo.origin, "show", `${fixed}:hash`)).toBe("2");
		});
	}

	test.each(["failure", "startup_failure", "cancelled", "in_progress"])(
		"expired checks cannot hide a %s job",
		async (conclusion) => {
			const { repo, state, context } = recoverySetup();
			const head = repo.pull(5, { feature: "new" });
			const run = failedRun(5, at(3), repo.main());
			if (conclusion === "in_progress") Object.assign(run.jobs[3], { status: conclusion, conclusion: null });
			else run.jobs[3].conclusion = conclusion;
			const github = { ...world([dropped(5, head)], [run]), origin: repo.origin, now: Date.parse(at(6)) };
			expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 5");
			expect(github.mutations).toEqual([]);
		},
	);

	test("expired checks without job evidence hand back the pick", async () => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(5, { feature: "new" });
		const github = {
			...world([dropped(5, head)]),
			origin: repo.origin,
			now: Date.parse(at(6)),
		};
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 5");
		expect(github.mutations).toEqual([]);
	});

	test("expired checks whose job never started retry unchanged once", async () => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(5, { feature: "new" });
		const github = {
			...world([dropped(5, head)], [waitingRun(5, repo.main())]),
			origin: repo.origin,
			now: Date.parse(at(6)),
		};
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain(`requeued 5 ${head}`);
		expect(github.mutations).toEqual([`enqueuePullRequest 5 ${head}`]);
	});

	test.each([
		"held",
		"draft",
		"closed",
		"changes_requested",
		"unreadable",
		"preflight",
		"destructive_migration",
		"agent_rules",
		"protected_path",
	])("a retry stops before enqueue when validation finds %s", async (reason) => {
		const { repo, state, context } = recoverySetup();
		const path =
			reason === "destructive_migration"
				? "db/migrations/remove.sql"
				: reason === "agent_rules"
					? "AGENTS.md"
					: reason === "protected_path"
						? ".github/workflows/ci.yml"
						: "feature";
		const head = repo.pull(5, { [path]: "DROP TABLE old" });
		const github = world([dropped(5, head)], [waitingRun(5, repo.main())]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		let reads = 0;
		github.onPull = (pull) => {
			// The PR changes after repair selection and the pre-publish read.
			if (++reads !== 3) return;
			if (reason === "held") {
				pull.labels = ["quest:active"];
				pull.queued = at(6);
			}
			if (reason === "draft") pull.draft = true;
			if (reason === "preflight")
				github.onLandingState = () => {
					github.unreadable = () => true;
				};
			if (reason === "closed") pull.state = "CLOSED";
			if (reason === "changes_requested") pull.reviewDecision = "CHANGES_REQUESTED";
			if (reason === "unreadable") github.unreadable = () => true;
		};
		await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(github.mutations).toEqual(reason === "held" ? ["dequeuePullRequest 5"] : []);
		const removal = readRemoval(state, 5)!;
		expect(removal.requeuing).toBeUndefined();
		if (reason === "unreadable" || reason === "preflight") expect(removal.failed).toBeDefined();
		else if (reason === "held" || reason === "draft") expect(removal.taken).toBe("ended");
		else if (reason === "closed") expect(removal.taken).toBe("handback");
		else expect(EJECTED.exec(github.comments[5].at(-1)!.body)?.[1]).toBe(reason);
	});

	test.each([
		{ by: "a writer", settled: true, file: "feature", manual: false, late: false, end: "requeued" },
		{ by: "a writer", settled: true, file: "AGENTS.md", manual: true, late: false, end: "requeued" },
		// A settlement answers its decision, not the file gate, and a file pick answers no decision.
		{ by: "a writer", settled: true, file: "AGENTS.md", manual: false, late: false, end: "agent_rules" },
		{ by: "a writer", settled: false, file: "AGENTS.md", manual: true, late: false, end: "held" },
		{ by: "an outsider", settled: true, file: "AGENTS.md", manual: true, late: false, end: "held" },
		// The body changed once the repair was chosen, so the last read before the enqueue must judge it.
		{ by: "a writer", settled: false, file: "AGENTS.md", manual: true, late: true, end: "held" },
		{ by: "an outsider", settled: true, file: "AGENTS.md", manual: true, late: true, end: "held" },
	])(
		"recovery judges an AFK (unsure) decision and the file pick apart: $by, settled $settled, $file, manual pick $manual, late $late: $end",
		async ({ by, settled, file, manual, late, end }) => {
			const { repo, state, context } = recoverySetup();
			const head = repo.pull(5, { [file]: "new" });
			const unsure = "## Decisions\n\n- AFK (unsure): kept the old flag\n";
			const body = settled ? `${unsure}- Maintainer: [settles ${decisions(unsure)[0]!.id}] confirmed\n` : unsure;
			const pull = {
				...dropped(5, head),
				...(by === "an outsider" && { author: { login: "outsider", association: "CONTRIBUTOR" } }),
				...(!late && { body }),
				...(manual && {
					armed: at(1),
					arm: { commitBody: pin(head, true), enabledBy: { __typename: "User", login: "maintainer" } },
				}),
			};
			const github = world([pull], [waitingRun(5, repo.main())]);
			github.origin = repo.origin;
			github.now = Date.parse(at(6));
			let reads = 0;
			github.onPull = (read) => {
				if (late && ++reads === 3) read.body = body;
			};
			const lines = await watchPass(REPOSITORY, { state }, deps(github), context);
			if (late) expect(reads).toBeGreaterThanOrEqual(3);
			const enqueued = github.mutations.filter((mutation) => mutation.startsWith("enqueue"));
			expect(enqueued).toEqual(end === "requeued" ? [`enqueuePullRequest 5 ${head}`] : []);
			if (end === "requeued") expect(lines).toContain(`requeued 5 ${head}`);
			else if (end === "agent_rules") expect(EJECTED.exec(github.comments[5].at(-1)!.body)?.[1]).toBe(end);
			else expect(lines.join("\n")).toMatch(/held/);
		},
	);

	test("recovery that keeps failing hands the PR back with its reason", async () => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(5, { feature: "new" });
		const github = world([dropped(5, head, "failed_checks")]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		const warnings: string[] = [];
		const broken: Recovery = {
			...context,
			read: async () => {
				throw new Error("fetch refused");
			},
		};
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, broken);
		await watch();
		for (let attempt = 2; attempt <= 3; attempt++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(warnings.at(-1)).toMatch(/set aside recovery for PR 5 after attempt 3/);
		// The handback's comment has attempts of its own, starting on the next pass.
		await watch();
		const said = github.comments[5].at(-1)!.body;
		expect(said).toContain("handed back to the author after 3 failed recovery attempts");
		expect(EJECTED.exec(said)?.[1]).toBe("failed_checks");
		expect(github.mutations).toEqual([]);
	});

	test("a GitHub outage longer than the recovery attempts never hands the PR back", async () => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(5, { feature: "new" });
		const github = world([dropped(5, head, "failed_checks")]);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		const warnings: string[] = [];
		const outage = { on: true };
		const flaky: Recovery = {
			...context,
			read: async (root, args) => {
				if (outage.on) throw new GitHubOutage("git fetch failed: The requested URL returned error: 503");
				return context.read(root, args);
			},
		};
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, flaky);
		await watch();
		const said = github.comments[5]!.length;
		for (let minute = 1; minute <= 5; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(warnings.filter((line) => line.includes("will retry recovery for PR 5 after an outage"))).toHaveLength(6);
		expect(readRemoval(state, 5)).toMatchObject({ failed: { attempts: 0 } });
		expect(readRemoval(state, 5)!.taken).toBeUndefined();
		expect(github.comments[5]).toHaveLength(said);
		// Its own failure is judged once GitHub is back.
		outage.on = false;
		github.now += IDLE_DELAY;
		expect(await watch()).toContain("handback 5");
	});

	test.each(["CLEAN", "BLOCKED"])(
		"a cancelled %s retry never requeues when its announcement resumes",
		async (mergeState) => {
			const { repo, state, context } = recoverySetup();
			const head = repo.pull(5, { feature: "new" });
			const pull = { ...dropped(5, head), mergeState };
			const github = world([pull], [waitingRun(5, repo.main())]);
			github.origin = repo.origin;
			github.now = Date.parse(at(6));
			github.refuse = ["requeued R5"];
			const watch = () => watchPass(REPOSITORY, { state }, deps(github), { ...context });
			expect(await watch()).toContain(`requeued 5 ${head}`);
			expect(github.mutations).toHaveLength(1);
			expect(github.comments[5]).toHaveLength(1);
			pull.queued = pull.armed = undefined;
			github.now += IDLE_DELAY;
			await watch();
			await watch();
			expect(github.mutations).toHaveLength(1);
			expect(github.comments[5]).toHaveLength(2);
			expect(github.comments[5][1].body).toContain("requeued R5");
		},
	);

	test("repeated publication refusals isolate one PR and leave its neighbors recoverable", async () => {
		const { repo, state, context } = recoverySetup();
		const pulls = [5, 6].map((n) => dropped(n, repo.pull(n, { feature: String(n) }), "failed_checks"));
		const github = world(pulls);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		github.refuse = Array(4).fill("handback R5");
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		expect(await watch()).toContain("handback 6");
		expect(github.comments[6].at(-1)!.body).toContain("handback R6");
		await watch();
		expect(github.refuse).toHaveLength(3);
		for (let minute = 1; minute <= 3; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(github.refuse).toHaveLength(1);
		expect(warnings.at(-1)).toMatch(/set aside.*5/);
	});

	test("a refused removal notice cannot block another PR's retry", async () => {
		const { repo, state, context } = recoverySetup();
		const github = world(
			[5, 6].map((n) => dropped(n, repo.pull(n, { feature: String(n) }))),
			[5, 6].map((n) => waitingRun(n, repo.main())),
		);
		github.origin = repo.origin;
		github.now = Date.parse(at(6));
		github.refuse = Array(3).fill("removed R5");
		const watch = () => watchPass(REPOSITORY, { state }, deps(github), context);
		expect(await watch()).toContain(`requeued 6 ${github.pulls[1].head}`);
		for (let minute = 1; minute <= 2; minute++) {
			github.now += IDLE_DELAY;
			await watch();
		}
		expect(github.refuse).toEqual([]);
		expect(github.mutations).toEqual([
			`enqueuePullRequest 6 ${github.pulls[1].head}`,
			`enqueuePullRequest 5 ${github.pulls[0].head}`,
		]);
	});

	test("a repair GitHub refuses to re-enqueue is handed back at the watcher's own pushed head", async () => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(3, {
			"quest/m0/launch.md": LAUNCH(["a", "c"]),
			"quest/m0/c.md": "# [S] C\n\n## Goal\n\nC.\n",
		});
		repo.advance({ "quest/m0/launch.md": LAUNCH(["a", "b"]), "quest/m0/b.md": "# [S] B\n\n## Goal\n\nB.\n" });
		const github = { ...world([dropped(3, head, "merge_conflict")]), origin: repo.origin, now: Date.parse(at(7)) };
		github.refuseEnqueue = () => "Pull request is not mergeable";
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toContain("handback 3");
		expect(git(repo.origin, "rev-parse", "refs/heads/branch-3")).not.toBe(head);
	});

	test("a required finding and an uncovered protected head keep distinct landing-stopped reasons", async () => {
		const { repo, state, context } = recoverySetup();
		const signal = dropped(5, repo.pull(5, { feature: "new" }));
		signal.activity = {
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: "https://github.com/upstream/project/pull/5#pullrequestreview-1",
						author: { __typename: "Bot", login: "rabbit" },
						body: "[P1] Drops the last frame",
						submittedAt: at(3),
						commit: { oid: signal.head },
					},
				],
			},
		};
		signal.requiredBy = { [signal.head]: ["rabbit[bot]"] };
		const protectedPull = dropped(6, repo.pull(6, { ".github/workflows/ci.yml": "new" }));
		const github = world(
			[signal, protectedPull],
			[5, 6].map((n) => waitingRun(n, repo.main())),
		);
		github.origin = repo.origin;
		github.reviews = { [signal.head]: [passed(github, signal.head)] };
		github.now = Date.parse(at(6));
		await watchPass(REPOSITORY, { state }, deps(github), context);
		expect(EJECTED.exec(github.comments[5].at(-1)!.body)?.[1]).toBe("unanswered_signal");
		expect(EJECTED.exec(github.comments[6].at(-1)!.body)?.[1]).toBe("unreviewed");
		expect(github.mutations).toEqual([]);
	});

	test("a runner that fails before a PR's code runs requeues it unfixed once, hands back a second failure, and pauses recovery when it fails another PR", async () => {
		const { repo, state, context } = recoverySetup();
		const base = repo.main();
		const heads = [5, 6, 7].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const github = { ...world([], []), origin: repo.origin };
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		const drop = (number: number, minute: number, runner: string) => {
			const pull = github.pulls.find((item) => item.number === number);
			const removal = {
				id: `R${minute}`,
				createdAt: at(minute),
				reason: "failed_checks",
				actor: "github-merge-queue",
				before: heads[number - 5],
			};
			if (pull) {
				pull.queued = undefined;
				pull.removals.push(removal);
			} else
				github.pulls.push({
					number,
					head: heads[number - 5],
					enqueues: [{ createdAt: at(minute - 5), actor: "maintainer" }],
					removals: [removal],
				});
			const run = failedRun(number, at(minute - 2), base);
			run.jobs[3].log = brokenRunner(runner);
			github.runs.push({
				...run,
				id: minute,
				jobs: run.jobs.map((job) => ({ ...job, id: job.id + minute * 10 })),
			});
			github.now = Date.parse(at(minute + 1));
		};
		drop(5, 10, "ci-1");

		expect(await watch()).toEqual(["removed 5 failed_checks fix", `requeued 5 ${heads[0]}`]);
		drop(5, 20, "ci-1");
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
		// The same runner failing another PR pauses recovery, so no dropped PR goes back to it until the pause ends.
		drop(6, 25, "ci-1");
		const until = new Date(Date.parse(at(56))).toISOString();
		expect(await watch()).toEqual(["removed 6 failed_checks fix", `paused ci-1 ${until}`]);
		expect(warnings).toEqual([
			`quest-land: runner ci-1 failed the builds of 5 and 6 before their code ran (Check / test: [WARN ] the disk holding /var/cache has 2.4 GiB free, under the 25.0 GiB minimum); paused taking dropped pull requests until ${until}`,
		]);
		drop(7, 30, "ci-2");
		expect(await watch()).toEqual(["removed 7 failed_checks fix"]);
		github.now = Date.parse(at(57));
		expect((await watch()).sort()).toEqual([`requeued 6 ${heads[1]}`, `requeued 7 ${heads[2]}`]);
		expect(warnings).toHaveLength(1);
	});

	/** A build of `number` dropped at `minute`, whose jobs ended as `[job conclusion, last step's conclusion]`. */
	const cutOff = (number: number, minute: number, base: string, ends: [string, string][]): Run => ({
		...failedRun(number, at(minute - 2), base),
		id: minute,
		jobs: ends.map(([conclusion, step], index) => ({
			id: minute * 10 + index,
			name: `job ${index}`,
			status: "completed",
			conclusion,
			steps: [
				{ name: "Set up job", conclusion: "success" },
				{ name: "Check and test", conclusion: step },
				{ name: "Complete job", conclusion: "success" },
			],
			// The setup names the same runner every time, which must not count against it.
			log: "Runner name: 'ci-1'\n##[group]Run just test\n##[error]The runner has received a shutdown signal.",
		})),
	});
	const SHUTDOWN: [string, string] = ["failure", "cancelled"];

	test("a runner shut down mid-step requeues each PR unfixed once, hands back a second failure, and never pauses recovery", async () => {
		const { repo, state, context } = recoverySetup();
		const base = repo.main();
		const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const removal = (minute: number, before: string) => ({
			id: `R${minute}`,
			createdAt: at(minute),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before,
		});
		const github = {
			...world(
				[5, 6].map((number, index) => ({
					number,
					head: heads[index],
					enqueues: [{ createdAt: at(1), actor: "maintainer" }],
					removals: [removal(10 + index, heads[index])],
				})),
				[cutOff(5, 10, base, [SHUTDOWN, SHUTDOWN]), cutOff(6, 11, base, [SHUTDOWN])],
			),
			origin: repo.origin,
		};
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		github.now = Date.parse(at(12));
		expect((await watch()).sort()).toEqual([
			"removed 5 failed_checks fix",
			"removed 6 failed_checks fix",
			`requeued 5 ${heads[0]}`,
			`requeued 6 ${heads[1]}`,
		]);
		expect(github.comments[5].at(-1)!.body).toContain("its runner shut down during Check and test");
		github.pulls[0].queued = undefined;
		github.pulls[0].removals.push(removal(20, heads[0]));
		github.runs.push(cutOff(5, 20, base, [SHUTDOWN]));
		github.now = Date.parse(at(21));
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
	});

	test("a transient infrastructure failure requeues each PR unfixed once after a minute, and never pauses recovery", async () => {
		const { repo, state, context } = recoverySetup();
		const base = repo.main();
		const heads = [5, 6].map((number) => repo.pull(number, { [`feature-${number}.txt`]: "new\n" }));
		const removal = (minute: number, before: string) => ({
			id: `R${minute}`,
			createdAt: at(minute),
			reason: "failed_checks",
			actor: "github-merge-queue",
			before,
		});
		const failed = (number: number, minute: number): Run => {
			const run = cutOff(number, minute, base, [["failure", "failure"]]);
			run.jobs[0]!.log = [
				"Runner name: 'ci-1'",
				...queueRun(NIX_503),
				...TELEMETRY,
				"Post job cleanup.",
				"##[group]Run '/nix/store/pn7a1nblp5yd5qnxl5nsws8rbj0fk9wy-ci-cache-gc.sh/bin/ci-cache-gc.sh'",
			].join("\n");
			return run;
		};
		const github = {
			...world(
				[5, 6].map((number, index) => ({
					number,
					head: heads[index],
					enqueues: [{ createdAt: at(1), actor: "maintainer" }],
					removals: [removal(10, heads[index]!)],
				})),
				[failed(5, 10), { ...failed(6, 10), id: 11 }],
			),
			origin: repo.origin,
		};
		const warnings: string[] = [];
		const watch = () =>
			watchPass(REPOSITORY, { state }, { ...deps(github), warn: (line) => warnings.push(line) }, context);
		github.now = Date.parse(at(10));
		expect((await watch()).sort()).toEqual(["removed 5 failed_checks fix", "removed 6 failed_checks fix"]);
		const comment = github.comments[5].at(-1)!.body;
		expect(comment).toContain("HTTP error 503");
		expect(comment).not.toContain("uploaded 3 files");
		expect(comment).not.toContain("ci-cache-gc.sh");
		github.now = Date.parse(at(11));
		expect((await watch()).sort()).toEqual([`requeued 5 ${heads[0]}`, `requeued 6 ${heads[1]}`]);
		expect(github.comments[5].at(-1)!.body).toContain("HTTP error 503");
		expect(existsSync(join(state, "runner-health.json"))).toBe(false);
		github.pulls[0].queued = undefined;
		github.pulls[0].removals.push(removal(20, heads[0]!));
		github.runs.push(failed(5, 20));
		github.now = Date.parse(at(20));
		expect(await watch()).toEqual(["removed 5 failed_checks fix", "handback 5"]);
		expect(github.comments[5].at(-1)!.body).toContain("unchanged retry also failed");
		expect(warnings).toEqual([]);
	});

	test.each<[string, [string, string][]]>([
		["a failed step", [["failure", "failure"]]],
		["a job past its timeout-minutes", [["cancelled", "cancelled"]]],
		["a shutdown beside a failed step", [SHUTDOWN, ["failure", "failure"]]],
	])("%s is handed back without a retry", async (_, ends) => {
		const { repo, state, context } = recoverySetup();
		const head = repo.pull(5, { "feature.txt": "new\n" });
		const github = {
			...world(
				[
					{
						number: 5,
						head,
						enqueues: [{ createdAt: at(1), actor: "maintainer" }],
						removals: [
							{ id: "R", createdAt: at(10), reason: "failed_checks", actor: "github-merge-queue", before: head },
						],
					},
				],
				[cutOff(5, 10, repo.main(), ends)],
			),
			origin: repo.origin,
		};
		github.now = Date.parse(at(11));
		expect(await watchPass(REPOSITORY, { state }, deps(github), context)).toEqual([
			"removed 5 failed_checks fix",
			"handback 5",
		]);
	});
});
