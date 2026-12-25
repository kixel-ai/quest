// Candidate-only required checks, candidate replacement, and CLI batch-size flags.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRemote, run, tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { GitHub } from "@kixel-ai/quest-github/client";
import { ACTIONS_APP, type Pull } from "@kixel-ai/quest-test-support/github";
import { parseCandidateCheck } from "../src/land";
import { candidateBranch } from "../src/land-queue";
import { readRemoval } from "../src/land-recovery";
import { ownQueue, watchPermissions } from "../src/land-watch";
import { BROKEN_RUNNER } from "./land-queue-helpers";
import { Forge, git, questOnPath, queued, queueSetup, REPOSITORY, report, shown } from "./land-shared";

questOnPath();

describe("the watcher's own batch-and-bisect queue (checks and replacement)", () => {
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
				forge.repo.actionRuns ??= [];
				forge.repo.actionRuns.push({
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
			reportContext(forge, { name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/status", context: true }, tip);
			expect(await pass()).toEqual([]);
			expect(forge.main()).toBe(base);
			expect(pull.merged).toBeFalsy();

			// Only SUCCESS from the pinned App on the exact tip advances the base.
			reportContext(forge, { name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/ok", app: ACTIONS_APP }, tip);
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
			reportContext(forge, { name: "Queue", conclusion: "SUCCESS", url: "https://ci.test/q", app: ACTIONS_APP }, tip);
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
