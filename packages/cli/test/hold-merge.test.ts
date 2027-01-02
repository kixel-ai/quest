// `quest merge --land`: its gates, and arming auto-merge or the merge queue.

import { describe, expect, test } from "bun:test";
import { Refusal } from "@kixel-ai/quest-core/forge";
import { withoutHandBack } from "@kixel-ai/quest-core/pr-body";
import { GitHub, type ObjectValue } from "@kixel-ai/quest-github/client";
import { parseMerges } from "@kixel-ai/quest-protocol/ingest/merges";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
import { release, take } from "../src/pr/hold-lock";
import { land } from "../src/pr/land-flow";
import { flushReviews } from "../src/review/queue";
import { tempDir } from "./fixture";
import { BASE, clean, FakePull, FORK, HEAD, PR, refused, URL_ } from "./hold-fixture";

describe("merge --land", () => {
	test.each(["CLEAN", "BLOCKED", "UNKNOWN"])("refuses auto-merge off (%s)", async (state) => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = state;
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"CONTRIBUTING.md or AGENTS.md",
		);
		expect(pull.writes).toEqual([]);
		expect(pull.state).toBe("OPEN");
	});

	test("refuses a head that failed a check, though not over a required pending one or the queue's own", async () => {
		const pull = new FakePull();
		const run = (name: string, conclusion: string | null) => ({
			__typename: "CheckRun",
			databaseId: 1,
			name,
			status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
			conclusion,
			detailsUrl: "https://ci.example/1",
			checkSuite: { app: { databaseId: 15368 } },
		});
		pull.checks = [run("Check", "FAILURE")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head ${HEAD} failed a check: Check (https://ci.example/1)`,
		);
		expect(pull.writes).toEqual([]);
		// Without a queue, an optional pending check refuses automatic landing so it is not merged past.
		pull.checks = [run("Lint", null), run("quest queue", "FAILURE")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain("Lint");
		expect(pull.writes).toEqual([]);
		// A required pending check (or a queued base) and the queue's own failure do not block landing.
		pull.required = ["Lint"];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);
	});

	test("enforces optOut, changes_requested, optional pending checks, and workflow checks_unreported in auto_land (cleared by --pick)", async () => {
		const optOut = new FakePull();
		optOut.manifestText = "[repo]\nauto_merge = false\n";
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, optOut.deps()))).toContain(
			"auto_merge = false",
		);
		expect(optOut.writes).toEqual([]);
		await land(PR, { sha: HEAD, auto: false, method: "merge", check: clean }, optOut.deps());
		expect(optOut.writes).not.toEqual([]);

		const requested = new FakePull();
		requested.reviewDecision = "CHANGES_REQUESTED";
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, requested.deps()))).toContain(
			"requested changes",
		);
		expect(requested.writes).toEqual([]);
		await land(PR, { sha: HEAD, auto: false, method: "merge", check: clean }, requested.deps());
		expect(requested.writes).not.toEqual([]);

		const workflow = "on:\n  pull_request:\n    paths: ['src/**']\njobs:\n  ci:\n    runs-on: ubuntu-latest\n";
		const unreported = new FakePull();
		unreported.workflows = { "ci.yml": workflow };
		unreported.files = ["src/a.ts"];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, unreported.deps()))).toContain(
			".github/workflows/ci.yml",
		);
		expect(unreported.writes).toEqual([]);
		// Docs-only PR skipped by the path filter lands without waiting.
		unreported.files = ["docs/guide.md"];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, unreported.deps());
		expect(unreported.writes).not.toEqual([]);

		// Re-reads live checks and branch protection at apply time, failing closed if a check appears mid-flight.
		const midFlight = new FakePull();
		midFlight.mergeState = "CLEAN";
		const check = async () => {
			midFlight.checks = [
				{
					__typename: "CheckRun",
					databaseId: 2,
					name: "Slow CI",
					status: "IN_PROGRESS",
					conclusion: null,
					detailsUrl: "https://ci.example/2",
					checkSuite: { app: { databaseId: 15368 } },
				},
			];
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check }, midFlight.deps()))).toContain("Slow CI");
		expect(midFlight.writes).toEqual([]);

		// Re-reads opt-out on the live base ref even when `baseRefOid` lags unchanged.
		const lateOptOut = new FakePull();
		lateOptOut.queue = true;
		const flipOptOut = async () => {
			lateOptOut.manifestText = "[repo]\nauto_merge = false\n";
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: flipOptOut }, lateOptOut.deps()))).toContain(
			"auto_merge = false",
		);
		expect(lateOptOut.writes).toEqual([]);

		// Mixed required-job + optional downstream job in an IN_PROGRESS workflow suite must block auto_land (not inherit required).
		const mixedSuite = new FakePull();
		mixedSuite.required = ["build"];
		mixedSuite.mergeState = "CLEAN";
		mixedSuite.checks = [
			{
				__typename: "CheckRun",
				databaseId: 3,
				name: "build",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				completedAt: "2026-10-21T11:31:00Z",
				detailsUrl: "https://ci.example/3",
				isRequired: true,
				checkSuite: {
					databaseId: 30,
					status: "IN_PROGRESS",
					app: { databaseId: 15368 },
					workflowRun: { file: { path: ".github/workflows/ci.yml", repositoryName: "example/project" } },
				},
			},
		];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, mixedSuite.deps()))).toContain(
			".github/workflows/ci.yml",
		);
		expect(mixedSuite.writes).toEqual([]);

		// A workflow added on base after the PR's last push (absent from head tree) does not stall on checks_unreported.
		const addedOnBase = new FakePull();
		addedOnBase.workflows = { "lint.yml": "on: pull_request\njobs:\n  lint:\n    runs-on: ubuntu-latest\n" };
		addedOnBase.headWorkflowNames = [];
		addedOnBase.comparison = "behind";
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, addedOnBase.deps()))).toContain(
			"does not contain main",
		);
		expect(addedOnBase.writes).toEqual([]);

		// A workflow disabled in GitHub Actions settings does not block landing.
		const disabled = new FakePull();
		disabled.workflows = { "slow.yml": "on: pull_request\njobs:\n  slow:\n    runs-on: ubuntu-latest\n" };
		disabled.disabledWorkflows.add(".github/workflows/slow.yml");
		await land(PR, { sha: HEAD, method: "merge", check: clean }, disabled.deps());
		expect(disabled.writes).not.toEqual([]);

		// An incomplete `/actions/workflows` response (`{"total_count":1,"workflows":[]}`) must keep expecting unlisted workflows.
		const incomplete = new FakePull();
		incomplete.workflows = { "ci.yml": "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n" };
		incomplete.incompleteWorkflows = true;
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, incomplete.deps()))).toContain(
			".github/workflows/ci.yml",
		);
		expect(incomplete.writes).toEqual([]);

		// Fails closed if branch protection or pull-request rules change mid-flight.
		const changedRules = new FakePull();
		const flipRules = async () => {
			changedRules.rules = [
				{
					type: "pull_request",
					parameters: { required_review_thread_resolution: true, required_approving_review_count: 1 },
				},
			];
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: flipRules }, changedRules.deps()))).toContain(
			"branch protection settings changed",
		);
		expect(changedRules.writes).toEqual([]);
	});

	test("refuses a head an unanswered online finding or a newer maintainer decision holds", async () => {
		const pull = new FakePull();
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		const decision = `${URL_}#issuecomment-9`;
		pull.activity = {
			comments: {
				...empty,
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: add the timeout.",
						createdAt: "2026-10-21T11:30:00Z",
						url: decision,
					},
				],
			},
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head ${HEAD} is held by decision by maintainer: Maintainer decision: add the timeout. (${decision})`,
		);
		expect(pull.writes).toEqual([]);
		// A head committed after it may apply it.
		pull.committed = "2026-10-21T11:45:00Z";
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);
	});

	test("an online finding holds the head only when its reviewer posts a check the base requires", async () => {
		const pull = new FakePull();
		const finding = `${URL_}#pullrequestreview-1`;
		pull.activity = {
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: finding,
						author: { __typename: "Bot", login: "rabbit" },
						body: "[P2] Rename the handle",
						submittedAt: "2026-10-21T11:30:00Z",
						commit: { oid: HEAD },
					},
				],
			},
		};
		const status = (login: string) => ({
			__typename: "StatusContext",
			context: "Rabbit",
			state: "SUCCESS",
			createdAt: "2026-10-21T11:31:00Z",
			isRequired: true,
			creator: { __typename: "Bot", login },
		});
		// Another app posts the check the base requires: the reviewer is optional, and its finding a suggestion.
		pull.required = ["Rabbit"];
		pull.checks = [status("ci")];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).not.toEqual([]);

		const required = new FakePull();
		required.activity = pull.activity;
		required.required = ["Rabbit"];
		required.checks = [status("rabbit")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, required.deps()))).toContain(
			`head ${HEAD} is held by finding by rabbit[bot]: rename the handle (${finding})`,
		);
		expect(required.writes).toEqual([]);

		// A named reviewer is required by the account it posts under: a bot's holds, a person's never does.
		const named = (author: ObjectValue) => ({
			reviews: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						id: "r1",
						url: finding,
						author,
						authorAssociation: "OWNER",
						body: "Automated review by Claude\n\n[P2] Rename the handle",
						submittedAt: "2026-10-21T11:30:00Z",
						commit: { oid: HEAD },
					},
				],
			},
		});
		const viaBot = new FakePull();
		viaBot.activity = named({ __typename: "Bot", login: "rabbit" });
		viaBot.required = ["Rabbit"];
		viaBot.checks = [status("rabbit")];
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, viaBot.deps()))).toContain(
			"finding by Claude: rename the handle",
		);
		const viaPerson = new FakePull();
		viaPerson.activity = named({ __typename: "User", login: "maintainer" });
		viaPerson.required = ["Rabbit"];
		viaPerson.checks = [{ ...status("maintainer"), creator: { __typename: "User", login: "maintainer" } }];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, viaPerson.deps());
		expect(viaPerson.writes).not.toEqual([]);
	});

	test("rechecks signals right before a direct merge", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		pull.afterCompare = () => {
			pull.activity = {
				comments: {
					...empty,
					nodes: [
						{
							author: { __typename: "User", login: "maintainer" },
							authorAssociation: "OWNER",
							body: "Maintainer decision: late.",
							createdAt: "2026-10-21T11:30:00Z",
							url: `${URL_}#issuecomment-9`,
						},
					],
				},
			};
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", direct: true, check: clean }, pull.deps()))).toContain(
			"Maintainer decision: late.",
		);
		expect(pull.writes).toEqual([]);
	});

	test.each([
		["a merge queue", (pull: FakePull) => (pull.queue = true)],
		["the quest land gate", (pull: FakePull) => (pull.required = ["quest land"])],
	])("rechecks signals after the quest check before queueing on %s", async (_, gate) => {
		const pull = new FakePull();
		gate(pull);
		const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
		// A decision posted while the quest check fetched and read the head.
		const check = async () => {
			pull.activity = {
				comments: {
					...empty,
					nodes: [
						{
							author: { __typename: "User", login: "maintainer" },
							authorAssociation: "OWNER",
							body: "Maintainer decision: during the check.",
							createdAt: "2026-10-21T11:30:00Z",
							url: `${URL_}#issuecomment-10`,
						},
					],
				},
			};
			return [];
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check }, pull.deps()))).toContain(
			"Maintainer decision: during the check.",
		);
		expect(pull.writes).toEqual([]);
	});

	test("refuses when the token cannot see the auto-merge setting", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = null;
		pull.mergeState = "CLEAN";
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"not visible to this token",
		);
		expect(pull.writes).toEqual([]);
	});

	test("takes no label, and refuses while a session holds the PR", async () => {
		const pull = new FakePull();
		const { token } = (await take(PR, null, pull.deps()))!;
		const message = await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()));
		expect(message).toContain("held by quest:active, added just now");
		expect(message).not.toContain(token);
		await release(PR, token, pull.deps());
		pull.label("quest:active");
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"held by quest:active",
		);
		pull.labels = ["quest:merge"];
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		expect(pull.labels).toEqual(["quest:merge"]);
	});

	test.each([false, true])("refuses a PR retargeted while its policy was read (gated: %s)", async (gated) => {
		const pull = new FakePull();
		pull.required = gated ? ["quest land"] : [];
		pull.afterRead = () => {
			pull.afterRead = undefined;
			pull.baseRef = "release";
		};
		expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()))).toContain(
			"retargeted from main to release",
		);
		expect(pull.writes).toEqual([]);
	});

	test("passes the PR body's issue closures to the landing check and refuses its findings", async () => {
		const pull = new FakePull();
		pull.body = [
			"CLoSeS: #7, resolving the first issue.",
			"Fixed other/project#8 and resolves https://github.com/example/project/issues/9/.",
			"Closes [this issue][tracked].",
			"",
			"[tracked]: https://github.com/example/project/issues/10",
			"",
			"`Fixes #11`",
			"",
			"<!-- Resolves #12 -->",
			"",
			"~~~",
			"Fixes #13",
			"~~~",
		].join("\n");
		const check = async ({ closing }: { closing: ReadonlySet<string> }) => {
			expect(closing).toEqual(
				new Set(["example/project#7", "other/project#8", "example/project#9", "example/project#10"]),
			);
			return [{ path: "quest/m0/one.md", line: null, message: "the issue's quest survives" }];
		};
		expect(await refused(land(PR, { sha: HEAD, check }, pull.deps()))).toContain("the issue's quest survives");
		expect(pull.writes).toEqual([]);
	});

	test("recognizes a formatted closing keyword with no plain keyword in the body", async () => {
		const pull = new FakePull();
		pull.body = "**Closes** #7";
		const check = async ({ closing }: { closing: ReadonlySet<string> }) => {
			expect(closing).toEqual(new Set(["example/project#7"]));
			return [];
		};
		await land(PR, { sha: HEAD, check }, pull.deps());
	});

	test.each(["keywords", "base"])("refuses changed closing inputs before queueing: %s", async (change) => {
		const pull = new FakePull();
		pull.queue = true;
		const check = async () => {
			if (change === "keywords") pull.body = "Closes #7";
			else pull.base = FORK;
			return [];
		};
		if (change === "base") pull.body = "Closes #7";
		expect(await refused(land(PR, { sha: HEAD, check }, pull.deps()))).toContain("Land it again");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a merged PR or a draft its starter still holds", async () => {
		const pull = new FakePull();
		pull.draft = true;
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			"its starter still holds",
		);
		pull.state = "MERGED";
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain("is merged");
		expect(pull.writes).toEqual([]);
	});

	test("leaves a merge queue to decide, even with auto-merge off", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.queue = true;
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
	});

	test.each(["CLEAN", "HAS_HOOKS", "UNSTABLE", "BEHIND", "DIRTY"])(
		"enqueues a %s head on a queue base even when it lacks the base",
		async (state) => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = state;
			pull.comparison = "diverged";
			const warnings: string[] = [];
			await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps(warnings));
			expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
			expect(pull.queueEntry).not.toBeNull();
			expect(warnings).toEqual([]);
		},
	);

	test("arms auto-merge bound to the head while a queue base's required checks are pending", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "BLOCKED";
		expect(await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).toEqual({
			head: HEAD,
			outcome: "armed",
		});
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
	});

	test.each([true, false])("checks the armed head against branch activity (known: %s)", async (known) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: null };
		const old = "c".repeat(40);
		pull.pushes = [
			{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:45:00Z" },
			...(known ? [{ activity_type: "push", after: old, timestamp: "2026-10-21T11:00:00Z" }] : []),
		];
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain(known ? old : "cannot verify");
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test.each(["BLOCKED", "CLEAN"])("picks a %s head with a verified existing auto-merge request", async (state) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = state;
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: null };
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		const ready = state === "CLEAN";
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({
			head: HEAD,
			outcome: ready ? "queued" : "armed",
		});
		expect(pull.writes).toEqual(ready ? [`enqueuePullRequest ${HEAD}`] : []);
	});

	test.each(["SQUASH", "MERGE"])("adopts an existing %s auto-merge request only for its own method", async (armed) => {
		const pull = new FakePull();
		pull.mergeState = "BLOCKED";
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", mergeMethod: armed, commitBody: null };
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		const landing = land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		if (armed === "SQUASH") expect(await landing).toEqual({ head: HEAD, outcome: "armed" });
		else {
			const refusal = await refused(landing);
			expect(refusal).toContain("auto-merge was enabled with MERGE, but the pick is for SQUASH");
			expect(refusal).toContain("disarm auto-merge");
		}
		expect(pull.writes).toEqual([]);
	});

	test("never reports auto-merge another session armed with a different method as its own", async () => {
		const pull = new FakePull();
		pull.mergeState = "BLOCKED";
		pull.beforeAutoMerge = () => {
			pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", mergeMethod: "MERGE", commitBody: null };
			return undefined;
		};
		await expect(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps())).rejects.toThrow(
			"did not confirm landing head",
		);
	});

	test.each([false, true])("reports the queue entry created by auto-merge (lost response: %s)", async (lost) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.dropLandingReply = lost;
		pull.afterAutoMerge = () => {
			pull.queueEntry = pull.entry();
			pull.autoMerge = null;
		};
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		expect(pull.confirmations).toBe(lost ? 1 : 0);
	});

	test("enqueues the head directly when its final snapshot changed from UNKNOWN to CLEAN", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "UNKNOWN";
		const check = async () => {
			pull.mergeState = "CLEAN";
			return [];
		};
		expect(await land(PR, { sha: HEAD, check }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual([`enqueuePullRequest ${HEAD}`]);
		expect(pull.confirmations).toBe(0);
	});

	test("enqueues an UNKNOWN head GitHub finds clean when arming auto-merge", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "UNKNOWN";
		pull.beforeAutoMerge = () => "Pull request is in clean status";
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`, `enqueuePullRequest ${HEAD}`]);
	});

	test("fails when GitHub refuses to enqueue the head, saying to fix the PR", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "DIRTY";
		pull.beforeEnqueue = () => ({ message: "Pull request is not mergeable", type: "UNPROCESSABLE" });
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toBe(
			`${URL_}: GitHub refused to enqueue ${HEAD} (GitHub GraphQL error: Pull request is not mergeable); fix the PR, for example with /quest-iterate, and land it again`,
		);
		expect(pull.queueEntry).toBeNull();
	});

	test.each([false, true])("reports an already queued head (queued before final read: %s)", async (already) => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		const entry = pull.entry();
		if (already) pull.queueEntry = entry;
		pull.beforeEnqueue = () => {
			pull.queueEntry = entry;
			return { message: "Pull request is already queued" };
		};
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "queued" });
		expect(pull.writes).toEqual(already ? [] : [`enqueuePullRequest ${HEAD}`]);
	});

	test("refuses when the head moved before GitHub refused to enqueue it", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		pull.beforeEnqueue = () => {
			pull.head = "c".repeat(40);
			return { message: "Head ref has moved" };
		};
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head moved to ${"c".repeat(40)}`,
		);
	});

	test("passes on an enqueue error that faults the token rather than the PR", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.mergeState = "CLEAN";
		pull.beforeEnqueue = () => ({ message: "Resource not accessible by integration", type: "FORBIDDEN" });
		const error = await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()).catch(
			(caught: unknown) => caught,
		);
		expect(error).not.toBeInstanceOf(Refusal);
		expect(error).toMatchObject({ message: "GitHub GraphQL error: Resource not accessible by integration" });
	});

	test("the CLI defaults to automatic gates even when attested, and requires an explicit pick to override them", async () => {
		const pull = new FakePull();
		pull.required = ["quest land"];
		pull.title = "feat!: change";
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		const run = async (...flags: string[]) => {
			let stderr = "";
			const code = await main(["pr", "land", URL_, HEAD, ...flags], {
				stdout: () => {},
				stderr: (s) => {
					stderr += s;
				},
			});
			return { code, stderr };
		};
		try {
			stubEnv("QUEST_USER_ASKED", undefined);
			expect((await run("--auto")).code).toBe(2);
			expect((await run("--allow-unreviewed")).stderr).toContain("QUEST_USER_ASKED=1");
			expect((await run()).code).toBe(3);
			stubEnv("CODEX_THREAD_ID", "test");
			for (const flag of ["--pick", "--direct", "--allow-unreviewed"])
				expect(await run(flag)).toMatchObject({ code: 2, stderr: expect.stringContaining("QUEST_USER_ASKED=1") });
			stubEnv("QUEST_USER_ASKED", "1");
			for (const flags of [[], ["--direct"]])
				expect(await run(...flags)).toMatchObject({ code: 3, stderr: expect.stringContaining("quest pr land --pick") });
			expect([pull.writes, pull.comments]).toEqual([[], []]);
			expect((await run("--pick")).code).toBe(0);
			expect(pull.comments[0]!.body).toStartWith(`Maintainer decision: land ${HEAD}\n`);
			expect(pull.writes.at(-1)).toContain("manual-pick");
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	for (const flag of ["", "--pick", "--allow-unreviewed"])
		test(`merge queues a ${flag || "coordinator"} pick through an offline flush`, async () => {
			const pull = new FakePull();
			pull.queue = true;
			pull.mergeState = "CLEAN";
			stubEnv("GH_TOKEN", "token");
			stubEnv("XDG_STATE_HOME", tempDir());
			stubEnv("QUEST_INGEST_URL", "https://example.org");
			stubEnv("QUEST_INGEST_TOKEN", "test");
			stubGlobal("fetch", pull.deps().fetch);
			try {
				if (flag === "--allow-unreviewed") stubEnv("QUEST_USER_ASKED", "1");
				const code = await main(["pr", "land", URL_, HEAD, ...(flag ? [flag] : [])], {
					stdout: () => undefined,
					stderr: () => undefined,
				});
				expect(code).toBe(0);
				const sent: unknown[] = [];
				const deps = {
					env: process.env,
					now: Date.now,
					fetch: (async (input: string, init?: RequestInit) => {
						if (input === "https://example.org/ingest/repositories")
							return Response.json({ repositories: ["example/renamed"] });
						expect(input).toBe("https://example.org/ingest/merges");
						sent.push(parseMerges(JSON.parse(String(init?.body))));
						if (sent.length === 1) throw new Error("offline");
						return Response.json({});
					}) as typeof fetch,
				};
				await expect(flushReviews(deps)).rejects.toThrow("offline");
				await flushReviews(deps);
				await flushReviews(deps);
				expect(sent).toHaveLength(2);
				expect(sent[1]).toEqual(sent[0]);
				expect(sent[0]).toEqual({
					repositoryId: 123,
					picks: [
						{
							repository: "example/renamed",
							number: 7,
							head: HEAD,
							mode: flag ? "manual" : "auto_merge",
							at: expect.any(String),
							rulesVersion: "dev",
						},
					],
				});
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		});

	test("--direct explicitly permits a clean merge with auto-merge off", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = "CLEAN";
		stubEnv("GH_TOKEN", "token");
		stubEnv("QUEST_INGEST_URL", "https://example.org");
		stubEnv("QUEST_INGEST_TOKEN", "");
		stubGlobal("fetch", pull.deps().fetch);
		try {
			let stdout = "";
			expect(
				await main(["pr", "land", URL_, HEAD, "--direct"], {
					stdout: (text) => {
						stdout += text;
					},
					stderr: () => undefined,
				}),
			).toBe(0);
			expect(pull.writes).toEqual([`mergePullRequest ${HEAD} MERGE`]);
			expect(stdout).toBe(`merged ${HEAD}\n`);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("reports the merge after GitHub confirms a lost direct merge response", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.dropLandingReply = true;
		expect(await land(PR, { sha: HEAD, check: clean }, pull.deps())).toEqual({ head: HEAD, outcome: "merged" });
		expect(pull.writes).toEqual([`mergePullRequest ${HEAD} MERGE`]);
		expect(pull.confirmations).toBe(1);
	});

	test.each(["UNKNOWN", "BLOCKED"])("--direct merges at once in %s with auto-merge off", async (state) => {
		const pull = new FakePull();
		pull.allowAutoMerge = false;
		pull.mergeState = state;
		await land(PR, { sha: HEAD, method: "squash", direct: true, check: clean }, pull.deps());
		expect(pull.writes).toEqual([`mergePullRequest ${HEAD} SQUASH`]);
	});

	test.each(["behind", "diverged"])(
		"refuses a stale ungated head (%s), then accepts it after a base merge",
		async (status) => {
			const pull = new FakePull();
			pull.comparison = status;
			const refusal = await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps()));
			expect(refusal).toContain(`head ${HEAD} does not contain main at ${BASE}`);
			expect(pull.writes).toEqual([]);
			pull.head = "c".repeat(40);
			pull.comparison = "ahead";
			await land(PR, { sha: pull.head, method: "squash", check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${pull.head} SQUASH`);
		},
	);

	test("accepts a head identical to the current base", async () => {
		const pull = new FakePull();
		pull.comparison = "identical";
		pull.base = HEAD;
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
	});

	test("enables auto-merge with a merge commit by default, bound to the head", async () => {
		const pull = new FakePull();
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE`]);
		expect(pull.labels).toEqual([]);
	});

	test("merges at once when nothing is left to wait for, with --squash or --rebase", async () => {
		for (const method of ["squash", "rebase"] as const) {
			const pull = new FakePull();
			pull.mergeState = "CLEAN";
			await land(PR, { sha: HEAD, method: method, check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`mergePullRequest ${HEAD} ${method.toUpperCase()}`);
		}
	});

	describe("picks the repository's merge method", () => {
		const allowing = (...methods: string[]) => {
			const pull = new FakePull();
			pull.methods = {
				allow_merge_commit: methods.includes("merge"),
				allow_squash_merge: methods.includes("squash"),
				allow_rebase_merge: methods.includes("rebase"),
			};
			return pull;
		};

		test("uses the only method allowed without a flag", async () => {
			for (const method of ["squash", "rebase"]) {
				const pull = allowing(method);
				await land(PR, { sha: HEAD, check: clean }, pull.deps());
				expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} ${method.toUpperCase()}`);
			}
		});

		test("keeps a merge commit by default while one is allowed", async () => {
			const pull = allowing("merge", "squash");
			await land(PR, { sha: HEAD, check: clean }, pull.deps());
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		});

		test("an unattended landing refuses an open choice instead of using a merge commit", async () => {
			for (const methods of [
				["merge", "squash"],
				["squash", "rebase"],
				["merge", "squash", "rebase"],
			]) {
				const pull = allowing(...methods);
				expect(await refused(land(PR, { sha: HEAD, unattended: true, check: clean }, pull.deps()))).toContain(
					"land it with quest pr land and the method its CONTRIBUTING.md or AGENTS.md names",
				);
				expect(pull.writes).toEqual([]);
			}
			const hidden = allowing("merge");
			hidden.methods = {};
			expect(await refused(land(PR, { sha: HEAD, unattended: true, check: clean }, hidden.deps()))).toContain(
				"hides its merge methods",
			);
			expect(hidden.writes).toEqual([]);

			const only = allowing("squash");
			await land(PR, { sha: HEAD, unattended: true, check: clean }, only.deps());
			expect(only.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} SQUASH`);
			// A base with its own queue applies its own method, so nothing is left open.
			const gated = allowing("merge", "squash");
			gated.required = ["quest land"];
			await land(PR, { sha: HEAD, unattended: true, check: clean }, gated.deps());
			expect(gated.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} SQUASH Quest-Land-Head: ${HEAD}`);
		});

		test("also applies with --direct", async () => {
			const pull = allowing("squash");
			pull.allowAutoMerge = false;
			pull.mergeState = "CLEAN";
			await land(PR, { sha: HEAD, direct: true, check: clean }, pull.deps());
			expect(pull.writes).toEqual([`mergePullRequest ${HEAD} SQUASH`]);
		});

		test("refuses a named method the repository disallows, or a choice it leaves open", async () => {
			const cases: [string[], "merge" | "squash" | "rebase" | undefined, string][] = [
				[["squash"], "merge", "does not allow merge commits; it allows squash merges"],
				[["merge", "squash"], "rebase", "does not allow rebase merges; it allows merge commits, squash merges"],
				[["squash", "rebase"], undefined, "pass --squash or --rebase"],
				[[], undefined, "allows no merge method"],
			];
			for (const [methods, named, refusal] of cases) {
				const pull = allowing(...methods);
				expect(await refused(land(PR, { sha: HEAD, method: named, check: clean }, pull.deps()))).toContain(refusal);
				expect(pull.writes).toEqual([]);
			}
		});

		test("leaves a gated base or a merge queue to its own method", async () => {
			// The gate's auto-merge only signals the queue: squash where allowed, else a method the base allows.
			// A base's rulesets narrow the methods its repository allows.
			for (const [methods, ruled, signal] of [
				[["merge", "squash"], null, "SQUASH"],
				[["merge"], null, "MERGE"],
				[["merge", "squash", "rebase"], ["rebase", "merge"], "MERGE"],
			] as const) {
				const gated = allowing(...methods);
				gated.required = ["quest land"];
				if (ruled) gated.rules = [{ type: "pull_request", parameters: { allowed_merge_methods: [...ruled] } }];
				await land(PR, { sha: HEAD, check: clean }, gated.deps());
				expect(gated.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} ${signal} Quest-Land-Head: ${HEAD}`);
			}
			const refusing = allowing("merge", "squash");
			refusing.required = ["quest land"];
			refusing.rules = [{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"] } }];
			expect(await refused(land(PR, { sha: HEAD, method: "squash", check: clean }, refusing.deps()))).toContain(
				"cannot land with squash merges on main, by its repository settings or rulesets",
			);
			refusing.rules.push({ type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } });
			expect(await refused(land(PR, { sha: HEAD, check: clean }, refusing.deps()))).toContain(
				"has no merge method its repository and main's rulesets both allow",
			);
			expect(refusing.writes).toEqual([]);

			const queued = allowing("squash");
			queued.queue = true;
			const warnings: string[] = [];
			await land(PR, { sha: HEAD, check: clean }, queued.deps(warnings));
			expect(queued.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
			expect(warnings).toEqual([]);
		});
	});

	test("warns that a merge queue applies its own method", async () => {
		const pull = new FakePull();
		pull.mergeState = "CLEAN";
		pull.queue = true;
		const warnings: string[] = [];
		await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps(warnings));
		expect(pull.writes.at(-1)).toBe(`enqueuePullRequest ${HEAD}`);
		expect(warnings).toEqual([`${URL_} lands through a merge queue, which applies its own merge method`]);
	});

	test("queues a gated base's PR for quest land: auto-merge pinning the head", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		pull.allowAutoMerge = false; // The host-gated path does not use the ungated pre-check.
		pull.comparison = "diverged";
		const warnings: string[] = [];
		expect(await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps(warnings))).toEqual({
			head: HEAD,
			outcome: "armed",
		});
		expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} MERGE Quest-Land-Head: ${HEAD}`]);
		expect(warnings).toEqual([`${URL_} lands through quest land, which applies its own merge method`]);
	});

	test("a writer can enqueue protected files directly without posting a landing comment", async () => {
		const pull = new FakePull();
		pull.queue = true;
		pull.files = ["AGENTS.md"];
		pull.mergeState = "CLEAN";
		expect(await land(PR, { sha: HEAD, auto: false, check: clean }, pull.deps())).toMatchObject({ outcome: "queued" });
		expect(pull.comments).toEqual([]);
	});

	test.each([false, true])("upgrades a bot request when a person picks the same head (marker %s)", async (marked) => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		pull.autoMerge = {
			enabledAt: "2026-10-21T11:30:00Z",
			enabledBy: { __typename: "Bot", login: "robot" },
			commitBody: `Quest-Land-Head: ${HEAD}${marked ? "\n<!-- quest land: manual-pick -->" : ""}`,
		};
		pull.headRepository = "writer/fork";
		const read: string[] = [];
		await land(PR, { sha: HEAD, auto: false, check: clean }, pull.deps(), {
			repositoryReader: async ({ owner, repo }) => {
				read.push(`${owner}/${repo}`);
				return new GitHub(pull.deps());
			},
		});
		expect(read).toContain("writer/fork");
		expect(pull.writes).toEqual([
			"disablePullRequestAutoMerge",
			`enablePullRequestAutoMerge ${HEAD} SQUASH Quest-Land-Head: ${HEAD}\n<!-- quest land: manual-pick -->`,
		]);
	});

	test("refuses a gated PR already auto-merging on an older pin", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		const old = "0".repeat(40);
		pull.autoMerge = { enabledAt: "2026-10-20T12:00:00Z", commitBody: `Quest-Land-Head: ${old}` };
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain(old);
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test("refuses an unpinned request on the Quest queue even when its head is known", async () => {
		const pull = new FakePull();
		pull.required = ["test", "quest land"];
		pull.autoMerge = { enabledAt: "2026-10-21T11:30:00Z", commitBody: "" };
		pull.pushes = [{ activity_type: "push", after: HEAD, timestamp: "2026-10-21T11:00:00Z" }];
		const refusal = await refused(land(PR, { sha: HEAD, check: clean }, pull.deps()));
		expect(refusal).toContain("lacks the Quest queue pin");
		expect(refusal).toContain("disarm auto-merge");
		expect(pull.writes).toEqual([]);
	});

	test.each(["CLEAN", "HAS_HOOKS", "UNSTABLE"])(
		"rereads an UNKNOWN state once after a clean refusal, then merges %s at the same head",
		async (state) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => {
				pull.mergeState = state;
				return "Pull request is in clean status";
			};
			await land(PR, { sha: HEAD, method: "squash", check: clean }, pull.deps());
			expect(pull.writes).toEqual([`enablePullRequestAutoMerge ${HEAD} SQUASH`, `mergePullRequest ${HEAD} SQUASH`]);
			expect(pull.reads).toBe(3); // The first read, the reread before landing, then one after refusal.
			expect(pull.state).toBe("MERGED");
		},
	);

	test("keeps UNKNOWN on auto-merge when GitHub accepts it", async () => {
		const pull = new FakePull();
		pull.mergeState = "UNKNOWN";
		await land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps());
		expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		expect(pull.reads).toBe(2);
		expect(pull.state).toBe("OPEN");
	});

	test.each(["Pull request is in clean status", "Auto merge is not allowed for this repository"])(
		"preserves a refused UNKNOWN auto-merge: %s",
		async (reason) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => reason;
			await expect(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).rejects.toThrow(reason);
			expect(pull.reads).toBe(reason.includes("clean status") ? 3 : 2);
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		},
	);

	test.each(["head", "hold", "base", "gate", "queue"])(
		"does not merge after the clean refusal changes its %s",
		async (change) => {
			const pull = new FakePull();
			pull.mergeState = "UNKNOWN";
			pull.beforeAutoMerge = () => {
				pull.mergeState = "CLEAN";
				if (change === "head") pull.head = "b".repeat(40);
				if (change === "hold") pull.label("quest:active");
				if (change === "base") pull.baseRef = "release";
				if (change === "gate") pull.required = ["quest land"];
				if (change === "queue") pull.queue = true;
				return "Pull request is in clean status";
			};
			await expect(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps())).rejects.toThrow();
			expect(pull.state).toBe("OPEN");
			expect(pull.writes.at(-1)).toBe(`enablePullRequestAutoMerge ${HEAD} MERGE`);
		},
	);

	test("refuses a head that moved", async () => {
		const pull = new FakePull();
		pull.head = "b".repeat(40);
		expect(await refused(land(PR, { sha: HEAD, method: "merge", check: clean }, pull.deps()))).toContain(
			`head moved to ${"b".repeat(40)}`,
		);
		expect(pull.writes).toEqual([]);
	});
});

test("drops each Waiting section up to the next heading, whatever its line endings or closing hashes", () => {
	expect(withoutHandBack("Summary.\n\n## Waiting\n\n- Maintainer: pick.\n\n## Validation\n\nTests pass.")).toBe(
		"Summary.\n\n## Validation\n\nTests pass.",
	);
	expect(withoutHandBack("Summary.\r\n\r\n## Waiting\r\n\r\n1. Pick.\r\n### Detail\r\nMore.\r\n")).toBe("Summary.");
	expect(withoutHandBack("# Title\n\n## Waiting ##\n- one\n# Next\nkept")).toBe("# Title\n\n# Next\nkept");
});
