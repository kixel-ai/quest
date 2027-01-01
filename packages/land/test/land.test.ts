// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandEnvironment } from "@kixel-ai/quest-cli/sys/program";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import {
	GitHub,
	GitHubOutage,
	GitHubReader,
	memoryResponseCache,
	reading,
	requirements,
} from "@kixel-ai/quest-github/client";
import { pin } from "@kixel-ai/quest-github/land";
import { ACTIONS_APP, type Pull } from "@kixel-ai/quest-test-support/github";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admissionChecks, mergeBase, parseCandidateCheck, resolveQueue, UPHELD } from "../src/land";
import {
	ACTIVE_MAX_DELAY,
	ACTIVE_MIN_DELAY,
	activePollDelay,
	apiDependencies,
	daemonLoop,
	defaultState,
	excerpt,
	IDLE_DELAY,
	installationToken,
	keyPath,
	landApp,
	lockCheckout,
	lockRepository,
	type PassState,
	PermissionRefused,
	type RateLimit,
	recordRateLimit,
	startDaemon,
} from "../src/land-daemon";
import { Forge, git, MERGE, questOnPath, REPOSITORY, SQUASH } from "./land-shared";

questOnPath();

describe("quest land", () => {
	test("a preparation merge refusal returns merge_conflict", async () => {
		const forge = new Forge();
		const pull = forge.pull("Conflict", { "code.txt": "PR\n" });
		forge.advance({ "code.txt": "base\n" });
		const root = forge.clone();
		git(root, "fetch", "origin", pull.head!);
		expect(mergeBase(root, pull.head!, forge.main())).toMatchObject({ reason: "merge_conflict" });
	});

	test("agent-rule edits require a head-bound manual pick", async () => {
		const forge = new Forge();
		const pull = forge.pull("Rules", { "AGENTS.md": "new rules\n" });
		let plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "agent_rules" }]);
		expect(plan.eject[0]!.detail).toContain("quest pr land --pick");
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
		plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toEqual([]);
		expect(plan.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test("a marker without a verified human writer cannot clear policy", async () => {
		const forge = new Forge();
		const pull = forge.pull("Rules", { "AGENTS.md": "changed" });
		for (const enabledBy of [
			null,
			{ __typename: "Bot", login: "gate[bot]" },
			{ __typename: "User", login: "reader" },
		]) {
			pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true), enabledBy };
			expect((await resolveQueue(REPOSITORY, SQUASH, await forge.deps())).eject).toMatchObject([
				{ reason: "agent_rules" },
			]);
		}
	});

	test("quest-drop PRs require a head-bound manual pick", async () => {
		const forge = new Forge();
		forge.advance({ "quest/m1/old.md": "# [S] Old quest\n\n## Goal\n\nOld.\n" });
		const pull = forge.pull("Drop old quest", { "quest/m1/old.md": null });
		let plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "quest_drop" }]);
		expect(plan.eject[0]!.detail).toContain("quest pr land --pick");
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
		plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toEqual([]);
		expect(plan.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test("repository decision changes require a head-bound manual pick", async () => {
		const forge = new Forge();
		forge.advance({ "quest.toml": '[repo]\ndecisions = "maintainer"\n' });
		const pull = forge.pull("Enable orchestrator", { "quest.toml": '[repo]\ndecisions = "orchestrator"\n' });
		let plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "repo_decisions" }]);
		expect(plan.eject[0]!.detail).toContain("quest pr land --pick");
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
		plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test.each<[string, Record<string, string | null>, Record<string, string>]>([
		["a workflow", { ".github/workflows/ci.yml": "on: push\n" }, {}],
		["an action", { ".github/actions/a/action.yml": "name: a\n" }, {}],
		["the code owners", { CODEOWNERS: "* @writer\n" }, {}],
		[
			"a workflow renamed away",
			{ ".github/workflows/old.yml": null, "old.yml": "on: push # one\n" },
			{ ".github/workflows/old.yml": "on: push # one\n" },
		],
	])("a protected path requires a head-bound manual pick: %s", async (_, files, base) => {
		const forge = new Forge();
		forge.advance({ ...base, "quest.toml": '[repo]\ndecisions = "orchestrator"\n' });
		const pull = forge.pull("Protected", files);
		const agentRules = {};
		const resolve = async () => resolveQueue(REPOSITORY, SQUASH, await forge.deps(), { agentRules });
		for (const plan of [await resolve(), await resolve()]) {
			expect(plan.queue).toEqual([]);
			expect(plan.eject).toMatchObject([{ number: pull.number, reason: "protected_path" }]);
			expect(plan.eject[0]!.detail).toContain(Object.keys(files)[0]!);
			expect(plan.eject[0]!.detail).toContain("quest pr land --pick");
		}
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin("f".repeat(40), true) };
		expect((await resolve()).eject).toMatchObject([{ reason: "head_moved" }]);
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
		const picked = await resolve();
		expect(picked.eject).toEqual([]);
		expect(picked.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test("a cached verdict that never judged protected paths is read again", async () => {
		const forge = new Forge();
		const pull = forge.pull("Protected", { ".github/workflows/ci.yml": "on: push\n" });
		const agentRules: NonNullable<Parameters<typeof resolveQueue>[3]>["agentRules"] = {};
		await resolveQueue(REPOSITORY, SQUASH, await forge.deps(), { agentRules });
		delete agentRules[String(pull.number)]!.protectedPath;
		const plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps(), { agentRules });
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "protected_path" }]);
	});

	test("dropping the review guard requires a manual pick even where the orchestrator decides", async () => {
		const forge = new Forge();
		const base = '[repo]\ndecisions = "orchestrator"\n';
		forge.advance({ "quest.toml": `${base}review = "guarded"\n` });
		const pull = forge.pull("Loosen", { "quest.toml": base });
		let plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "repo_decisions" }]);
		expect(plan.eject[0]!.detail).toContain('[repo] review from "guarded" to "sized"');
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!, true) };
		plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test("ignores a base decision change after an unrelated quest.toml edit branched", async () => {
		const forge = new Forge();
		forge.advance({ "quest.toml": '[repo]\ndecisions = "maintainer"\n' });
		const pull = forge.pull("Add a test", {
			"quest.toml": '[repo]\ndecisions = "maintainer"\n\n[tests.example]\nrun = "true"\n',
		});
		forge.advance({ "quest.toml": '[repo]\ndecisions = "orchestrator"\n' });
		const plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps());
		expect(plan.eject).toEqual([]);
		expect(plan.queue.map(({ number }) => number)).toEqual([pull.number]);
	});

	test("does not reuse an unpinned agent-rule result after the same head is picked", async () => {
		const forge = new Forge();
		const pull = forge.pull("Rules", { "AGENTS.md": "new rules\n" });
		const agentRules: Record<string, { key: string; reason: string | null; questDrop: string | null }> = {};
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin("f".repeat(40)) };
		let plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps(), { agentRules });
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "head_moved" }]);
		pull.autoMerge = { ...pull.autoMerge!, commitBody: pin(pull.head!) };
		plan = await resolveQueue(REPOSITORY, SQUASH, await forge.deps(), { agentRules });
		expect(plan.eject).toMatchObject([{ number: pull.number, reason: "agent_rules" }]);
	});

	test("ejects auto-merging PRs that are not queued or not ready, in enqueue order, and waits on running checks and approvals", async () => {
		const forge = new Forge();
		forge.pull(
			"Unpinned",
			{ "1.txt": "1\n" },
			{ pull: { autoMerge: { enabledAt: "2026-10-26T00:00:09Z", commitBody: "" } } },
		);
		const moved = forge.pull("Moved", { "2.txt": "2\n" });
		moved.autoMerge = { ...moved.autoMerge!, commitBody: pin("f".repeat(40)) };
		const unreviewed = forge.pull("Unreviewed", { "3.txt": "3\n" }, { pull: { review: "REVIEW_REQUIRED" } });
		forge.pull("Red", { "4.txt": "4\n" }, { pull: { runs: [{ name: "test", conclusion: "FAILURE", url: "u" }] } });
		const running = forge.pull("Running", { "5.txt": "5\n" }, { pull: { runs: [] } });
		forge.pull("Ready", { "6.txt": "6\n" });
		forge.pull("Not landing", { "7.txt": "7\n" }, { pull: { landing: false } });
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([6]);
		expect(plan.eject.map((ejected) => [ejected.number, ejected.reason])).toEqual([
			[2, "head_moved"],
			[4, "failed_checks"],
			[1, "not_pinned"],
		]);
		// Its approval or its required checks are still to come: it stays queued, keeping its auto-merge, and sits out batches.
		expect(plan.waiting).toEqual([
			{
				entry: expect.objectContaining({
					number: 3,
					url: "https://github.com/upstream/project/pull/3",
					enabledAt: "2026-10-26T00:00:03Z",
					head: unreviewed.head,
				}),
				pending: [],
				approval: true,
			},
			{
				entry: expect.objectContaining({
					number: 5,
					url: "https://github.com/upstream/project/pull/5",
					enabledAt: "2026-10-26T00:00:05Z",
					head: running.head,
				}),
				pending: ["test"],
				approval: false,
			},
		]);
	});

	test("refuses a base that does not require the quest land check", async () => {
		const forge = new Forge();
		forge.repo.required = ["test"];
		await expect(resolveQueue(REPOSITORY, SQUASH, await forge.deps())).rejects.toThrow(
			"does not require the quest land check",
		);
	});

	test("reads every page of a head's checks", async () => {
		const forge = new Forge();
		const other = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ name: `job ${index}`, conclusion: "SUCCESS", url: "u" }));
		forge.pull(
			"Late pass",
			{ "1.txt": "1\n" },
			{ pull: { runs: [...other(250), { name: "test", conclusion: "SUCCESS", url: "u" }] } },
		);
		forge.pull(
			"Late fail",
			{ "2.txt": "2\n" },
			{
				pull: {
					runs: [
						{ name: "test", conclusion: "SUCCESS", url: "u" },
						...other(150),
						{ name: "test", conclusion: "FAILURE", url: "u" },
					],
				},
			},
		);
		forge.pull("Missing", { "3.txt": "3\n" }, { pull: { runs: other(201) } });
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([1]);
		expect(plan.eject.map((ejected) => [ejected.number, ejected.reason])).toEqual([[2, "failed_checks"]]);
		expect(plan.waiting?.map(({ entry }) => entry.number)).toEqual([3]);
	});

	test("refuses a required workflow from a repository it cannot read", async () => {
		const forge = new Forge();
		forge.repo.rules = [
			{
				type: "workflows",
				ruleset_id: 4,
				parameters: { workflows: [{ path: ".github/workflows/ci.yml", repository_id: 999 }] },
			},
		];
		await expect(resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps())).rejects.toThrow(
			"requires workflows from repositories the gate cannot read, so no job can satisfy them: repository 999:.github/workflows/ci.yml",
		);
	});

	test("counts every job of a required workflow, and waits on one nothing reports", async () => {
		const forge = new Forge();
		const CI = ".github/workflows/ci.yml";
		forge.repo.rules = [
			{ type: "workflows", ruleset_id: 4, parameters: { workflows: [{ path: CI, repository_id: 10 }] } },
		];
		const runs = (
			...jobs: { name: string; conclusion: string; workflow?: string; running?: boolean; suite?: number }[]
		) => ({
			pull: {
				runs: [{ name: "test", conclusion: "SUCCESS", url: "u" }, ...jobs.map((job) => ({ url: "u", ...job }))],
			},
		});
		forge.pull("Ran", { "1.txt": "1\n" }, runs({ name: "build", conclusion: "SUCCESS", workflow: CI }));
		forge.pull("Never ran", { "2.txt": "2\n" }, runs());
		forge.pull(
			"Other workflow",
			{ "3.txt": "3\n" },
			runs({ name: "build", conclusion: "SUCCESS", workflow: ".github/workflows/other.yml" }),
		);
		forge.pull(
			"Failed",
			{ "4.txt": "4\n" },
			runs(
				{ name: "build", conclusion: "SUCCESS", workflow: CI },
				{ name: "lint", conclusion: "FAILURE", workflow: CI },
			),
		);
		// A passed job whose run is still going may yet be followed by a failing one.
		forge.pull(
			"Going",
			{ "5.txt": "5\n" },
			runs({ name: "build", conclusion: "SUCCESS", workflow: CI, running: true }),
		);
		// A newer run cancelled this one and has yet to report a job; the cancelled job drops, the passed one stays.
		const replaced = forge.pull(
			"Replaced",
			{ "6.txt": "6\n" },
			runs(
				{ name: "build", conclusion: "SUCCESS", workflow: CI },
				{ name: "lint", conclusion: "CANCELLED", workflow: CI, suite: 10 },
			),
		);
		for (const [id, status, started] of [
			[1, "completed", "2026-11-12T10:00:00Z"],
			[2, "queued", "2026-11-12T11:00:00Z"],
		] as const) {
			forge.repo.actionRuns ??= [];
			forge.repo.actionRuns.push({
				id,
				workflow_id: 7,
				check_suite_id: id * 10,
				run_started_at: started,
				name: "CI",
				head_branch: replaced.branch ?? "",
				head_sha: replaced.head!,
				// A required workflow from another repository runs here, under its own path form.
				path: `org/.github/${CI}@refs/heads/main`,
				repository: { full_name: "upstream/project" },
				status,
				conclusion: status === "queued" ? null : "cancelled",
				html_url: "u",
				jobs: [],
			});
		}
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([1]);
		expect(plan.waiting?.map(({ entry, pending }) => [entry.number, pending])).toEqual([
			[2, [`upstream/project:${CI}`]],
			[3, [`upstream/project:${CI}`]],
			[5, [`upstream/project:${CI}`]],
			[6, [`upstream/project:${CI}`]],
		]);
		expect(plan.eject.map((ejected) => [ejected.number, ejected.detail])).toEqual([
			[4, `required checks or workflows failed on its head: upstream/project:${CI} (lint)`],
		]);
	});

	test("counts a required check only from the app its rule names", async () => {
		const forge = new Forge();
		forge.repo.rules = [
			{
				type: "required_status_checks",
				ruleset_id: 3,
				parameters: { required_status_checks: [{ context: "lint", integration_id: 99 }] },
			},
		];
		const lint = (run: Partial<NonNullable<Pull["runs"]>[number]>) => ({
			pull: {
				runs: [
					{ name: "test", conclusion: "SUCCESS", url: "u" },
					{ name: "lint", conclusion: "SUCCESS", url: "u", ...run },
				],
			},
		});
		forge.pull("Pinned app", { "1.txt": "1\n" }, lint({ app: 99 }));
		forge.pull("Other app", { "2.txt": "2\n" }, lint({ app: ACTIONS_APP }));
		forge.pull("Status", { "3.txt": "3\n" }, lint({ context: true }));
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([1]);
		expect(plan.eject).toEqual([]);
		expect(plan.waiting?.map(({ entry }) => entry.number)).toEqual([2, 3]);
	});

	test("refuses ruleset rules it does not uphold before reading the queue", async () => {
		const forge = new Forge();
		forge.pull("Ready", { "1.txt": "1\n" });
		forge.repo.rules = [
			{ type: "deletion", ruleset_id: 1, parameters: null },
			{ type: "non_fast_forward", ruleset_id: 1, parameters: null },
			{
				type: "pull_request",
				ruleset_id: 2,
				parameters: { required_approving_review_count: 1, require_code_owner_review: true },
			},
		];
		expect((await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps())).queue).toHaveLength(
			1,
		);
		forge.repo.rules.push(
			{
				type: "update",
				ruleset_id: 4,
				parameters: null,
			},
			{
				type: "pull_request",
				ruleset_id: 5,
				parameters: { required_review_thread_resolution: true, allowed_merge_methods: ["merge"] },
			},
		);
		const refused = resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		await expect(refused).rejects.toThrow(
			"update from ruleset 4; pull_request (allowed_merge_methods without squash) from ruleset 5",
		);
		await expect(refused).rejects.toThrow(`It upholds only ${Object.keys(UPHELD).join(", ")}`);
		expect(forge.repo.pulls[0].landing).toBe(true);
	});

	test("refuses an update rule rather than widening who can move the base", async () => {
		const forge = new Forge();
		forge.pull("Ready", { "1.txt": "1\n" });
		forge.repo.rules = [{ type: "update", ruleset_id: 7, parameters: null }];
		await expect(resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps())).rejects.toThrow(
			"update from ruleset 7",
		);
		expect(forge.repo.pulls[0].landing).toBe(true);
	});

	test("enforces a ruleset's app-pinned checks and conversation resolution", async () => {
		const forge = new Forge();
		forge.repo.rules = [
			{
				type: "required_status_checks",
				ruleset_id: 2,
				parameters: { required_status_checks: [{ context: "lint", integration_id: 99 }] },
			},
			{ type: "pull_request", ruleset_id: 2, parameters: { required_review_thread_resolution: true } },
		];
		const runs = (lint: boolean) => [
			{ name: "test", conclusion: "SUCCESS", url: "u" },
			...(lint ? [{ name: "lint", conclusion: "SUCCESS", url: "u", app: 99 }] : []),
		];
		const thread = (resolved: boolean) => ({ path: "1.txt", line: 1, resolved, comments: [] });
		forge.pull("Ready", { "1.txt": "1\n" }, { pull: { runs: runs(true), threads: [thread(true)] } });
		forge.pull("Unchecked", { "2.txt": "2\n" }, { pull: { runs: runs(false) } });
		forge.pull("Unresolved", { "3.txt": "3\n" }, { pull: { runs: runs(true), threads: [thread(false)] } });
		forge.pull("Unreviewed", { "4.txt": "4\n" }, { pull: { runs: runs(true), review: "REVIEW_REQUIRED" } });
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([1]);
		expect(plan.eject.map((ejected) => [ejected.number, ejected.reason])).toEqual([[3, "unresolved_conversations"]]);
		expect(plan.waiting?.map(({ entry }) => entry.number)).toEqual([2, 4]);
	});

	test("ejects a pick whose head draws an unanswered finding from a reviewer the base requires", async () => {
		const forge = new Forge();
		forge.repo.required!.push("Rabbit");
		const runs = [
			{ name: "test", conclusion: "SUCCESS", url: "u" },
			{ name: "Rabbit", conclusion: "SUCCESS", url: "r", context: true, poster: "rabbit[bot]" },
		];
		forge.pull("Ready", { "1.txt": "1\n" }, { pull: { runs } });
		forge.pull(
			"Found",
			{ "2.txt": "2\n" },
			{ pull: { runs, reviews: [{ state: "COMMENTED", author: "rabbit[bot]", body: "[P1] Drops a frame" }] } },
		);
		// No check of its reviewer's is required, so its finding is a suggestion.
		forge.pull(
			"Suggested",
			{ "3.txt": "3\n" },
			{ pull: { runs, reviews: [{ state: "COMMENTED", author: "frog[bot]", body: "[P2] Rename it" }] } },
		);
		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps());
		expect(plan.queue.map((entry) => entry.number)).toEqual([1, 3]);
		expect(plan.eject.map((ejected) => [ejected.number, ejected.reason])).toEqual([[2, "unanswered_signal"]]);
		expect(plan.eject[0]!.detail).toContain("finding by rabbit[bot]: drops a frame");
	});

	test("refuses a base the queue's fast-forward cannot land on: classic protection, or a ruleset it cannot bypass", async () => {
		const forge = new Forge();
		forge.pull("Ready", { "1.txt": "1\n" });
		const squashing = { base: "main", method: "squash" } as const;
		expect((await resolveQueue(REPOSITORY, squashing, await forge.deps())).queue).toHaveLength(1);
		// `exempt` skips the rules altogether, which fast-forwards as well as a bypass.
		forge.repo.rules = [{ type: "pull_request", ruleset_id: 7, parameters: {} }];
		forge.repo.rulesets = { 7: { name: "Reviews", current_user_can_bypass: "exempt" } };
		expect((await resolveQueue(REPOSITORY, squashing, await forge.deps())).queue).toHaveLength(1);
		forge.repo.rulesets = { 7: { name: "Reviews", current_user_can_bypass: "pull_requests_only" } };
		await expect(resolveQueue(REPOSITORY, squashing, await forge.deps())).rejects.toThrow(
			"has ruleset Reviews, which the App cannot bypass (current_user_can_bypass pull_requests_only)",
		);
		// The required checks' own ruleset needs the bypass too.
		forge.repo.rules = [];
		forge.repo.rulesets = { 1: { name: "Checks", current_user_can_bypass: "never" } };
		await expect(resolveQueue(REPOSITORY, squashing, await forge.deps())).rejects.toThrow("has ruleset Checks");
		forge.repo.rulesets = {};
		forge.repo.protection = { required_status_checks: { contexts: [] } };
		await expect(resolveQueue(REPOSITORY, squashing, await forge.deps())).rejects.toThrow(
			"has classic branch protection, which the queue's fast-forward of main cannot bypass",
		);
		expect(forge.repo.pulls[0].landing).toBe(true);
	});

	test("reads classic protection as off when GitHub says the branch is unprotected without saying it is off", async () => {
		const forge = new Forge();
		const github = new GitHub(await forge.deps());
		expect((await requirements(github, REPOSITORY, "topic")).classic).toBe(false);
		forge.repo.branchRules = { topic: [{ type: "deletion", ruleset_id: 2 }] };
		expect((await requirements(github, REPOSITORY, "topic")).classic).toBe(true);
	});

	test("parses ruleset capabilities once on requirements", async () => {
		const forge = new Forge();
		forge.repo.required = [];
		forge.repo.rules = [
			{
				type: "required_status_checks",
				ruleset_id: 2,
				parameters: {
					required_status_checks: [
						{ context: "quest land", integration_id: 7 },
						{ context: "lint", integration_id: 9 },
					],
				},
			},
			{
				type: "pull_request",
				ruleset_id: 3,
				parameters: {
					required_review_thread_resolution: true,
					required_approving_review_count: 1,
					allowed_merge_methods: ["merge", "squash"],
				},
			},
			{
				type: "pull_request",
				ruleset_id: 4,
				parameters: { required_approving_review_count: 2, allowed_merge_methods: ["squash", "rebase"] },
			},
			{ type: "merge_queue", ruleset_id: 5, parameters: {} },
		];
		const found = await requirements(new GitHub(await forge.deps()), REPOSITORY, "main");
		expect(found.checks).toEqual([
			{ name: "quest land", app: 7 },
			{ name: "lint", app: 9 },
		]);
		expect(found.landApps).toEqual([7]);
		expect(found.resolvesThreads).toBe(true);
		expect(found.mergeQueue).toBe(true);
		expect(found.allowedMergeMethods).toEqual(["squash"]);
		expect(found.requiredApprovals).toBe(2);
	});

	test("refuses merge commits on a base that requires linear history or disallows them", async () => {
		const forge = new Forge();
		forge.pull("Ready", { "1.txt": "1\n" });
		const merging = { base: "main", method: "merge" } as const;
		const squashing = { base: "main", method: "squash" } as const;
		forge.repo.rules = [
			{ type: "required_linear_history", ruleset_id: 3, parameters: null },
			{ type: "pull_request", ruleset_id: 5, parameters: { allowed_merge_methods: ["squash"] } },
		];
		expect((await resolveQueue(REPOSITORY, squashing, await forge.deps())).queue).toHaveLength(1);
		await expect(resolveQueue(REPOSITORY, merging, await forge.deps())).rejects.toThrow(
			"required_linear_history (with merge commits) from ruleset 3; pull_request (allowed_merge_methods without merge) from ruleset 5.",
		);
		forge.repo.rules = [{ type: "pull_request", ruleset_id: 5, parameters: { allowed_merge_methods: ["merge"] } }];
		const plan = await resolveQueue(REPOSITORY, merging, await forge.deps());
		expect([plan.method, plan.queue.length]).toEqual(["merge", 1]);
		expect(forge.repo.pulls[0].landing).toBe(true);
	});

	test("refuses a method the repository's merge settings disallow", async () => {
		const forge = new Forge();
		forge.pull("Ready", { "1.txt": "1\n" });
		forge.repo.mergeMethods = ["squash"];
		const deps = await forge.deps();
		expect((await resolveQueue(REPOSITORY, SQUASH, deps)).queue).toHaveLength(1);
		await expect(resolveQueue(REPOSITORY, MERGE, deps)).rejects.toThrow(
			"upstream/project does not allow merge commits, so GitHub would refuse every merge the gate checks",
		);
		forge.repo.mergeMethods = ["merge"];
		await expect(resolveQueue(REPOSITORY, SQUASH, deps)).rejects.toThrow("does not allow squash merges");
	});

	test("parseCandidateCheck parses unqualified, app-pinned, and any-source specs and rejects invalid ones", () => {
		expect(parseCandidateCheck("Queue")).toEqual({ name: "Queue", source: "unique" });
		expect(parseCandidateCheck("ci: build/linux")).toEqual({ name: "ci: build/linux", source: "unique" });
		expect(parseCandidateCheck("Queue (from app 15368)")).toEqual({
			name: "Queue",
			source: "pinned",
			app: 15368,
		});
		expect(parseCandidateCheck("Main queue (from app any)")).toEqual({
			name: "Main queue",
			source: "pinned",
			app: null,
		});
		for (const invalid of [
			"",
			"   ",
			"quest land",
			"quest land (from app any)",
			"quest land (from app 15368)",
			" (from app 15368)",
			"Queue (from app )",
			"Queue (from app 0)",
			"Queue (from app -1)",
			"Queue (from app abc)",
			"Queue (from app 99999999999999999999)",
		])
			expect(() => parseCandidateCheck(invalid)).toThrow();
	});

	test("admits clean picks missing explicitly classified candidate-only checks while enforcing PR-head checks, workflows, and approvals", async () => {
		const forge = new Forge();
		const CI = ".github/workflows/pr.yml";
		forge.repo.required = ["quest land"];
		forge.repo.rules = [
			{
				type: "required_status_checks",
				ruleset_id: 2,
				parameters: {
					required_status_checks: [
						{ context: "Queue", integration_id: ACTIONS_APP },
						{ context: "lint", integration_id: 99 },
					],
				},
			},
			{ type: "workflows", ruleset_id: 2, parameters: { workflows: [{ path: CI, repository_id: 10 }] } },
			{ type: "pull_request", ruleset_id: 2, parameters: { required_review_thread_resolution: true } },
		];
		const baseRuns = [
			{ name: "lint", conclusion: "SUCCESS", url: "u", app: 99 },
			{ name: "pr-job", conclusion: "SUCCESS", url: "u", workflow: CI },
		];
		// Clean pick missing only candidate-only Queue is admitted.
		forge.pull("Clean candidate-only", { "1.txt": "1\n" }, { pull: { runs: baseRuns } });
		// Missing PR-head lint still waits.
		forge.pull("Missing lint", { "2.txt": "2\n" }, { pull: { runs: [baseRuns[1]!] } });
		// Wrong-app lint still waits.
		forge.pull(
			"Wrong app lint",
			{ "3.txt": "3\n" },
			{ pull: { runs: [{ name: "lint", conclusion: "SUCCESS", url: "u", app: ACTIONS_APP }, baseRuns[1]!] } },
		);
		// Failing PR-head lint still ejects.
		forge.pull(
			"Failed lint",
			{ "4.txt": "4\n" },
			{ pull: { runs: [{ name: "lint", conclusion: "FAILURE", url: "u", app: 99 }, baseRuns[1]!] } },
		);
		// Missing required workflow still waits.
		forge.pull("Missing workflow", { "5.txt": "5\n" }, { pull: { runs: [baseRuns[0]!] } });
		// Missing PR approval still waits.
		forge.pull("Unapproved", { "6.txt": "6\n" }, { pull: { runs: baseRuns, review: "REVIEW_REQUIRED" } });
		// Unresolved review thread still ejects.
		forge.pull(
			"Unresolved",
			{ "7.txt": "7\n" },
			{ pull: { runs: baseRuns, threads: [{ path: "7.txt", line: 1, resolved: false, comments: [] }] } },
		);

		const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, await forge.deps(), {
			candidateChecks: [parseCandidateCheck("Queue")],
		});
		expect(plan.queue.map((entry) => entry.number)).toEqual([1]);
		expect(plan.eject.map((item) => [item.number, item.reason])).toEqual([
			[4, "failed_checks"],
			[7, "unresolved_conversations"],
		]);
		expect(plan.waiting?.map(({ entry, pending, approval }) => [entry.number, pending, approval])).toEqual([
			[2, ["lint (from app 99)"], false],
			[3, ["lint (from app 99)"], false],
			[5, [`upstream/project:${CI}`], false],
			[6, [], true],
		]);
	});

	test("unknown or ambiguous candidate-only declarations waive nothing and keep picks waiting", async () => {
		const forge = new Forge();
		forge.repo.required = ["quest land"];
		forge.repo.rules = [
			{
				type: "required_status_checks",
				ruleset_id: 2,
				parameters: {
					required_status_checks: [
						{ context: "Queue", integration_id: ACTIONS_APP },
						{ context: "Queue", integration_id: 99 },
					],
				},
			},
		];
		forge.pull("No checks", { "1.txt": "1\n" }, { pull: { runs: [] } });
		forge.pull(
			"App 99 only",
			{ "2.txt": "2\n" },
			{ pull: { runs: [{ name: "Queue", conclusion: "SUCCESS", url: "u", app: 99 }] } },
		);

		const run = async (specs: string[]) => {
			const warnings: string[] = [];
			const deps = { ...(await forge.deps()), warn: (message: string) => void warnings.push(message) };
			const plan = await resolveQueue(REPOSITORY, { base: "main", method: "squash" }, deps, {
				candidateChecks: specs.map(parseCandidateCheck),
			});
			return { plan, warnings };
		};

		// Unqualified name matches two required sources -> ambiguous -> neither waived -> both keep waiting.
		const ambiguous = await run(["Queue"]);
		expect(ambiguous.plan.queue).toEqual([]);
		expect(ambiguous.plan.waiting?.map(({ entry, pending }) => [entry.number, pending])).toEqual([
			[1, [`Queue (from app ${ACTIONS_APP})`, "Queue (from app 99)"]],
			[2, [`Queue (from app ${ACTIONS_APP})`]],
		]);
		expect(ambiguous.warnings).toEqual([
			'quest land: candidate-only check Queue is ambiguous on upstream/project\'s main; pin it with "(from app <id|any>)"',
		]);

		// Ambiguous unqualified declaration alongside a pinned one still refuses to waive that context name.
		const mixedAmbiguous = await run(["Queue", `Queue (from app ${ACTIONS_APP})`]);
		expect(mixedAmbiguous.plan.queue).toEqual([]);
		expect(mixedAmbiguous.plan.waiting).toHaveLength(2);

		// Unknown context name or wrong app ID -> waives nothing -> keeps waiting, with distinct mismatch diagnostics.
		const unknown = await run(["Other", "Queue (from app 777)", "Queue (from app any)"]);
		expect(unknown.plan.queue).toEqual([]);
		expect(unknown.plan.waiting).toHaveLength(2);
		expect(unknown.warnings).toEqual([
			"quest land: candidate-only check Other is not required on upstream/project's main",
			`quest land: candidate-only check Queue (from app 777) does not match upstream/project's main, which requires Queue from app ${ACTIONS_APP}, 99`,
			`quest land: candidate-only check Queue (from app any) does not match upstream/project's main, which requires Queue from app ${ACTIONS_APP}, 99`,
		]);

		// Pinning the exact App disambiguates: waives only ACTIONS_APP while still requiring app 99 on the PR head.
		const pinned = await run([`Queue (from app ${ACTIONS_APP})`]);
		expect(pinned.warnings).toEqual([]);
		expect(pinned.plan.queue.map((entry) => entry.number)).toEqual([2]);
		expect(pinned.plan.waiting?.map(({ entry, pending }) => [entry.number, pending])).toEqual([
			[1, ["Queue (from app 99)"]],
		]);
		expect(pinned.plan.required).toEqual([
			{ name: "Queue", app: ACTIONS_APP },
			{ name: "Queue", app: 99 },
		]);

		// Case mismatch waives nothing.
		expect(
			admissionChecks([{ name: "Queue", app: ACTIONS_APP }], [{ name: "queue", source: "unique" }], "repo's main"),
		).toEqual({
			admission: [{ name: "Queue", app: ACTIONS_APP }],
			warnings: ["quest land: candidate-only check queue is not required on repo's main"],
		});
	});
});

describe("host daemon", () => {
	afterEach(() => unstubAllEnvs());

	test("revalidates API reads across refresh and revocation and observes the actual 304 budget", async () => {
		let clock = 0;
		let minted = 0;
		const limits = new Map<string, RateLimit>();
		const seen: [string | null, string | null][] = [];
		const send = (async (_input, init) => {
			const headers = new Headers(init?.headers);
			seen.push([headers.get("authorization"), headers.get("if-none-match")]);
			if (seen.length === 1) return Response.json({ state: "open" }, { headers: { etag: '"pr"' } });
			if (seen.length === 3) return new Response(null, { status: 401 });
			return new Response(null, {
				status: 304,
				headers: { "x-ratelimit-limit": "100", "x-ratelimit-remaining": String(100 - seen.length) },
			});
		}) as typeof fetch;
		const deps = apiDependencies(
			async () => `token-${++minted}`,
			{
				quota: "wait",
				now: () => clock,
				sleep: async () => {},
				warn: () => {},
				cache: memoryResponseCache(),
				fetch: send,
			},
			limits,
		);
		expect(deps.fetch).toBe(send);
		const poll = async () => (await new GitHub(deps).request("/repos/upstream/project/pulls/1")).json();
		expect(await poll()).toEqual({ state: "open" });
		clock += 50 * 60_000;
		expect(await poll()).toEqual({ state: "open" });
		expect(await poll()).toEqual({ state: "open" });
		expect(seen).toEqual([
			["Bearer token-1", null],
			["Bearer token-2", '"pr"'],
			["Bearer token-2", '"pr"'],
			["Bearer token-3", '"pr"'],
		]);
		expect(limits.get("core")).toEqual({ remaining: 96, limit: 100 });
	});

	test("a static merge token bypasses the queue credential even when refused", async () => {
		let minted = 0;
		const sent: (string | null)[] = [];
		const deps = apiDependencies(async () => `queue-${++minted}`, {
			quota: "wait",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (_input, init) => {
				sent.push(new Headers(init?.headers).get("authorization"));
				return Response.json({}, { status: init?.method === "PUT" ? 401 : 200 });
			}) as typeof fetch,
		});
		const pr = "/repos/upstream/project/pulls/1";
		const merge = new GitHub({ ...deps, token: "merge" });
		await expect(merge.request(`${pr}/merge`, { method: "PUT", body: {} })).rejects.toThrow("GitHub HTTP 401");
		expect(minted).toBe(0);
		await new GitHub(deps).request(pr);
		expect(sent).toEqual(["Bearer merge", "Bearer queue-1"]);
	});

	test("does not send the installation token to artifact storage", async () => {
		let minted = 0;
		const seen: { url: string; authorization: string | null }[] = [];
		const deps = apiDependencies(async () => `token-${++minted}`, {
			quota: "wait",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (input, init) => {
				const url = String(input);
				const authorization = new Headers(init?.headers).get("Authorization");
				seen.push({ url, authorization });
				if (url === "https://api.github.com/repos/x/actions/artifacts/1/zip")
					return new Response(null, { status: 302, headers: { Location: "https://storage.test/1" } });
				return new Response(null, { status: 200 });
			}) as typeof fetch,
		});
		await new GitHubReader(reading(deps)).download("/repos/x/actions/artifacts/1/zip", 100);
		expect(seen).toEqual([
			{ url: "https://api.github.com/repos/x/actions/artifacts/1/zip", authorization: "Bearer token-1" },
			{ url: "https://storage.test/1", authorization: null },
		]);
		expect(minted).toBe(1);
	});

	test("backs off failed passes and continues rather than exiting the daemon", async () => {
		let attempts = 0;
		const delays: number[] = [];
		const warnings: string[] = [];
		await daemonLoop(
			async () => {
				attempts++;
				if (attempts < 3) throw new Error(attempts === 1 ? "GitHub HTTP 503" : "landing push failed");
				return "idle";
			},
			{
				sleep: async (delay) => {
					delays.push(delay);
				},
				warn: (message) => {
					warnings.push(message);
				},
			},
			() => attempts === 3,
		);
		expect(delays).toEqual([1000, 2000, IDLE_DELAY]);
		expect(warnings).toHaveLength(2);
	});

	test("sleeps by structured pass state and adapts active polling to remaining rate-limit budget", async () => {
		const states: PassState[] = ["immediate", "active", "active", "active", "active", "idle"];
		const limits = new Map<string, RateLimit>();
		let clock = 1_000_000;
		let index = 0;
		const delays: number[] = [];
		await daemonLoop(
			async () => {
				const state = states[index++]!;
				if (index === 2) {
					recordRateLimit(
						limits,
						new Headers({
							"x-ratelimit-resource": "core",
							"x-ratelimit-limit": "5000",
							"x-ratelimit-remaining": "4000",
							"x-ratelimit-reset": String(Math.floor((clock + 3600_000) / 1000)),
						}),
					);
				} else if (index === 3) {
					recordRateLimit(
						limits,
						new Headers({
							"x-ratelimit-resource": "core",
							"x-ratelimit-limit": "5000",
							"x-ratelimit-remaining": "1000",
							"x-ratelimit-reset": String(Math.floor((clock + 3600_000) / 1000)),
						}),
					);
				} else if (index === 4) {
					recordRateLimit(
						limits,
						new Headers({
							"x-ratelimit-resource": "graphql",
							"x-ratelimit-limit": "5000",
							"x-ratelimit-remaining": "200",
							"x-ratelimit-reset": String(Math.floor((clock + 3600_000) / 1000)),
						}),
					);
				} else if (index === 5) {
					// Once reset passes, stale low limits are ignored and polling returns to 5s.
					clock += 3601_000;
				}
				return state;
			},
			{
				sleep: async (delay) => {
					delays.push(delay);
					clock += delay;
				},
				warn: () => {},
			},
			() => index >= states.length,
			() => activePollDelay(limits.values(), clock),
		);
		expect(delays).toEqual([ACTIVE_MIN_DELAY, ACTIVE_MAX_DELAY, IDLE_DELAY, ACTIVE_MIN_DELAY, IDLE_DELAY]);
	});

	test("holds one OS lock per checkout and releases it", async () => {
		const lock = join(tempDir(), "lock");
		const release = await lockCheckout(lock);
		await expect(lockCheckout(lock)).rejects.toThrow("another quest land daemon");
		release();
	});

	test("shares the repository lock across linked worktrees", async () => {
		const forge = new Forge();
		const root = forge.clone();
		const linked = join(tempDir(), "linked");
		git(root, "worktree", "add", "--detach", linked, "HEAD");
		const release = await lockRepository(root, "main");
		try {
			await expect(lockRepository(linked, "main")).rejects.toThrow("another quest land daemon");
		} finally {
			release();
		}
	});

	test("starts one daemon per base from one checkout and refuses a second on the same base", async () => {
		const forge = new Forge();
		const root = forge.clone();
		stubEnv("STATE_DIRECTORY", tempDir());
		const main = { state: "" };
		const release = { state: "", base: "release/v1" };
		const unlockMain = await startDaemon(root, REPOSITORY, main, async () => "main");
		const unlockRelease = await startDaemon(root, REPOSITORY, release, async () => "unused");
		try {
			expect(main).toMatchObject({ base: "main", state: defaultState(REPOSITORY, "main") });
			expect(release.state).toBe(defaultState(REPOSITORY, "release/v1"));
			expect(release.state).not.toBe(main.state);
			// A second watcher on one base is refused.
			await expect(startDaemon(root, REPOSITORY, { state: "" }, async () => "main")).rejects.toThrow(
				"another quest land daemon",
			);
			// A separate state directory on the same base still meets the checkout's lock.
			await expect(
				startDaemon(root, REPOSITORY, { state: tempDir(), base: "release/v1" }, async () => "unused"),
			).rejects.toThrow("another quest land daemon");
		} finally {
			unlockRelease();
			unlockMain();
		}
	});

	test("reads the App key path only from the environment and keeps state outside the checkout", () => {
		stubEnv("QUEST_LAND_KEY", "");
		stubEnv("CREDENTIALS_DIRECTORY", "/run/credentials/quest-land.service");
		expect(keyPath()).toBe("/run/credentials/quest-land.service/github-app-key");
		stubEnv("STATE_DIRECTORY", "/var/lib/quest-land");
		expect(defaultState(REPOSITORY, "release/v1")).toBe(
			join("/var/lib/quest-land", `${REPOSITORY.owner}-${REPOSITORY.repo}@release%2Fv1`),
		);
	});

	test("bounds a comment's log excerpt", () => {
		expect(excerpt("a < b")).toBe("a &lt; b");
		const long = excerpt("&".repeat(100_000));
		expect(long.length).toBeLessThan(65_536 - 1000);
		expect(long.startsWith("…&amp;")).toBe(true);
	});

	test("does not pass credentials or home configuration to generator commands", () => {
		expect(Object.keys(commandEnvironment()).sort()).toEqual(["LANG", "PATH"]);
	});

	test("never finds a program in the checkout through a relative PATH entry", () => {
		// git and the wrappers run with a PR's checkout as their working directory.
		stubEnv("PATH", ".:/usr/bin::relative:/bin:");
		expect(commandEnvironment().PATH).toBe("/usr/bin:/bin");
	});

	test("scopes App tokens to the repository, including when the key is stored as PKCS#8", async () => {
		const key = join(tempDir(), "key.pem");
		writeFileSync(
			key,
			generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
		);
		let body: unknown;
		stubEnv("QUEST_LAND_KEY", key);
		const permissions = { contents: "write", pull_requests: "write", workflows: "write" } as const;
		const app = await landApp("123", {
			now: Date.now,
			fetch: (async (input, init) => {
				if (String(input).endsWith("/installation")) return Response.json({ id: 5 });
				body = JSON.parse(String(init?.body));
				return Response.json({ token: "scoped" });
			}) as typeof fetch,
		});
		expect(await installationToken(REPOSITORY, app, permissions)).toBe("scoped");
		expect(body).toEqual({ repositories: ["project"], permissions });
	});

	test("distinguishes an installation permission refusal from HTTP and network outages", async () => {
		const key = join(tempDir(), "key.pem");
		writeFileSync(
			key,
			generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
		);
		stubEnv("QUEST_LAND_KEY", key);
		let status = 422;
		const app = await landApp("123", {
			now: Date.now,
			fetch: (async (input) => {
				if (String(input).endsWith("/installation")) return Response.json({ id: 5 });
				if (!status) throw new TypeError("connection reset");
				if (status === 403) return Response.json({ message: "secondary rate limit" }, { status });
				return new Response(null, { status });
			}) as typeof fetch,
		});
		const mint = () => installationToken(REPOSITORY, app, { contents: "write" });
		await expect(mint()).rejects.toBeInstanceOf(PermissionRefused);
		for (status of [403, 429, 500, 503, 0]) await expect(mint()).rejects.toBeInstanceOf(GitHubOutage);
	});

	test.each([-15, 15, 120])("signs again by GitHub's clock on a host %i minutes off", async (minutes) => {
		const key = join(tempDir(), "key.pem");
		writeFileSync(
			key,
			generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }),
		);
		stubEnv("QUEST_LAND_KEY", key);
		const server = Date.parse("2030-01-01T00:00:00Z");
		const statuses: number[] = [];
		const app = await landApp("123", {
			now: () => server + minutes * 60_000,
			fetch: (async (input, init) => {
				const jwt = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
				const { iat, exp } = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
				const good = iat * 1000 <= server && exp * 1000 > server && exp * 1000 <= server + 10 * 60_000;
				statuses.push(good ? 200 : 401);
				const headers = { date: new Date(server).toUTCString() };
				if (!good) return Response.json({}, { status: 401, headers });
				return Response.json(String(input).endsWith("/installation") ? { id: 5 } : { token: "t" }, { headers });
			}) as typeof fetch,
		});
		expect(await installationToken(REPOSITORY, app, { contents: "read" })).toBe("t");
		expect(await installationToken(REPOSITORY, app, { contents: "write" })).toBe("t");
		expect(statuses).toEqual([401, 200, 200, 200, 200]);
	});
});
