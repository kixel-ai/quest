// The checks and required workflows `quest pr status` reports or expects.

import { expect, test } from "bun:test";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { classifyCheck, requiredOf } from "@kixel-ai/quest-github/status";
import { A, B, CI, page, pr, pull, review, run, setup, thread } from "@kixel-ai/quest-github/test/status-fakes";
import { statusLines } from "../src/pr/status";
import { pullRequestStatus } from "./status-fixture";

test("classifies a contradictory completed CheckRun by its conclusion", () => {
	const context = {
		__typename: "CheckRun",
		name: "build",
		status: "IN_PROGRESS",
		conclusion: "SUCCESS",
		completedAt: "2026-12-19T20:00:00Z",
		checkSuite: { status: "COMPLETED" },
	};
	expect(classifyCheck(context)).toEqual({
		check: { name: "build", required: false, result: "success", url: null },
		outcome: "passed",
	});
});

test("a required check or workflow nothing reports is expected, except the gate's own check", async () => {
	const job = (name: string, workflow: string) => ({
		...run(name, "COMPLETED", "SUCCESS", false),
		databaseId: 1,
		checkSuite: {
			databaseId: 10,
			app: { databaseId: 15368 },
			workflowRun: { file: { path: workflow, repositoryName: "example/project" } },
		},
	});
	const rules = [
		{
			type: "required_status_checks",
			parameters: {
				required_status_checks: [{ context: "test" }, { context: "lint" }, { context: "quest land" }],
			},
		},
		{
			type: "workflows",
			parameters: {
				workflows: [
					{ path: CI, repository_id: 1 },
					{ path: ".github/workflows/pr.yml", repository_id: 1 },
				],
			},
		},
	];
	const fixture = setup([pull({ checks: page([job("test", CI)]), reviews: page([]), threads: page([]) })], {
		rules,
	});
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(statusLines(status).filter((line) => line.startsWith("check"))).toEqual([
		"checks expected passed=1 failing=0 pending=0 expected=2",
		"check expected required - lint",
		"check expected required - example/project:.github/workflows/pr.yml",
	]);
	// With no checks on the head at all, the requirements still leave it expected (unreported, not running).
	const empty = setup([pull({ checks: null, reviews: page([]), threads: page([]) })], { rules });
	const emptyStatus = await pullRequestStatus(pr, empty.deps);
	expect(emptyStatus.checks.state).toBe("expected");
	expect(statusLines(emptyStatus).filter((line) => line.startsWith("check"))).toEqual([
		"checks expected passed=0 failing=0 pending=0 expected=4",
		"check expected required - test",
		"check expected required - lint",
		"check expected required - example/project:.github/workflows/ci.yml",
		"check expected required - example/project:.github/workflows/pr.yml",
	]);
});

test("a base's requirements read once give the status a read of its own would, and another base's are refused", async () => {
	const rules = [
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "lint" }] } },
		{ type: "workflows", parameters: { workflows: [{ path: ".github/workflows/pr.yml", repository_id: 1 }] } },
	];
	const body = () =>
		pull({ checks: page([run("test", "COMPLETED", "SUCCESS", false)]), reviews: page([]), threads: page([]) });
	/** The fixture, recording each request for the base's rules. */
	const counted = () => {
		const fixture = setup([body()], { rules });
		const reads: string[] = [];
		const fetch = fixture.deps.fetch;
		fixture.deps.fetch = (url, init) => {
			const path = new URL(String(url)).pathname;
			if (/\/(branches|rules\/branches|repositories)\//.test(path)) reads.push(path);
			return fetch(url, init);
		};
		return { deps: fixture.deps, reads };
	};
	const own = counted();
	const expected = await pullRequestStatus(pr, own.deps);
	expect(own.reads).not.toEqual([]);

	const shared = counted();
	const needs = await requiredOf(new GitHubReader(shared.deps), pr, "main");
	const before = shared.reads.length;
	expect(await pullRequestStatus(pr, shared.deps, { base: { ...pr, branch: "main", needs } })).toEqual(expected);
	expect(shared.reads).toHaveLength(before);
	expect(expected.checks.expected.map((check) => check.name)).toEqual([
		"lint",
		"example/project:.github/workflows/pr.yml",
	]);

	// The PR moved to another base after its requirements were read.
	await expect(pullRequestStatus(pr, counted().deps, { base: { ...pr, branch: "release", needs } })).rejects.toThrow(
		"the PR's base is main, not the release whose requirements were read",
	);
	// Another repository's requirements are refused, whatever their branch; names ignore case.
	const other = counted();
	await expect(
		pullRequestStatus(pr, other.deps, { base: { owner: "example", repo: "policies", branch: "main", needs } }),
	).rejects.toThrow("the requirements passed for example/project#1 were read for example/policies");
	expect(other.reads).toEqual([]);
	expect(
		await pullRequestStatus(pr, counted().deps, {
			base: { owner: "Example", repo: "Project", branch: "main", needs },
		}),
	).toEqual(expected);
});

test("a required check from another app than its requirement names stays expected, and a closed PR reads no requirements", async () => {
	const rules = [
		{
			type: "required_status_checks",
			parameters: { required_status_checks: [{ context: "test", integration_id: 99 }] },
		},
	];
	const test = {
		...run("test", "COMPLETED", "SUCCESS", false),
		databaseId: 1,
		checkSuite: {
			databaseId: 10,
			app: { databaseId: 15368 },
			workflowRun: { file: { path: CI, repositoryName: "example/project" } },
		},
	};
	const open = setup([pull({ checks: page([test]), reviews: page([]), threads: page([]) })], { rules });
	expect(statusLines(await pullRequestStatus(pr, open.deps)).filter((line) => line.startsWith("check"))).toEqual([
		"checks expected passed=1 failing=0 pending=0 expected=1",
		"check expected required - test (from app 99)",
	]);
	// The fixture answers whatever is asked, so the query must ask for what tells runs apart.
	expect(open.texts[0].replace(/\s+/g, " ")).toContain(
		"... on CheckRun { databaseId name status conclusion completedAt detailsUrl isRequired(pullRequestNumber: $number) checkSuite { databaseId status app { databaseId } workflowRun { file { path repositoryName } } } }",
	);
	// A merged PR's base may be gone, and nothing it requires can change the PR anymore.
	const merged = setup([pull({ state: "MERGED", checks: page([test]), reviews: page([]), threads: page([]) })], {
		rules: undefined,
		noBase: true,
	});
	expect((await pullRequestStatus(pr, merged.deps)).checks.state).toBe("success");
});

test("a replacing run that has not started yet stands in by its creation time", async () => {
	const job = {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
		...run("Tests (${{ matrix.os }})", "COMPLETED", "CANCELLED", false),
		databaseId: 1,
		checkSuite: {
			databaseId: 10,
			app: { databaseId: 15368 },
			workflowRun: { file: { path: CI, repositoryName: "example/project" } },
		},
	};
	const fixture = setup([pull({ checks: page([job]), reviews: page([]), threads: page([]) })], {
		runs: [
			{ id: 1, workflow_id: 7, check_suite_id: 10, run_started_at: "2026-11-12T23:42:53Z" },
			{ id: 2, workflow_id: 7, check_suite_id: 20, run_started_at: null, created_at: "2026-11-12T23:42:56Z" },
		],
	});
	expect((await pullRequestStatus(pr, fixture.deps)).checks).toEqual({
		state: "success",
		passed: 0,
		failing: [],
		pending: [],
		expected: [],
	});
});

test("a required workflow matches its repository as well as its path", async () => {
	const build = {
		...run("build", "COMPLETED", "SUCCESS", false),
		databaseId: 1,
		checkSuite: {
			databaseId: 10,
			app: { databaseId: 15368 },
			workflowRun: { file: { path: CI, repositoryName: "example/project" } },
		},
	};
	// The rule requires example/policies's ci.yml, which the local ci.yml at the same path does not satisfy.
	const fixture = setup([pull({ checks: page([build]), reviews: page([]), threads: page([]) })], {
		rules: [{ type: "workflows", parameters: { workflows: [{ path: CI, repository_id: 2 }] } }],
	});
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(status.checks.state).toBe("expected");
	expect(status.checks.expected.map((check) => check.name)).toEqual([`example/policies:${CI}`]);
});

test.each([
	["SUCCESS", "success", []],
	["FAILURE", "failure", [["build", true]]],
])(
	"a required workflow's job is judged by its own run when another workflow's same-named job passed later: %s",
	async (conclusion, state, failing) => {
		const build = (databaseId: number, path: string, conclusion: string) => ({
			...run("build", "COMPLETED", conclusion, false),
			databaseId,
			checkSuite: {
				databaseId: databaseId * 10,
				app: { databaseId: 15368 },
				workflowRun: { file: { path, repositoryName: "example/project" } },
			},
		});
		const fixture = setup(
			[
				pull({
					checks: page([build(1, CI, conclusion), build(2, ".github/workflows/docs.yml", "SUCCESS")]),
					reviews: page([]),
					threads: page([]),
				}),
			],
			{ rules: [{ type: "workflows", parameters: { workflows: [{ path: CI, repository_id: 1 }] } }] },
		);
		const status = await pullRequestStatus(pr, fixture.deps);
		expect(status.checks.state).toBe(state);
		expect(status.checks.failing.map((check) => [check.name, check.required])).toEqual(failing);
	},
);

test("a required workflow whose only job a queued run replaced is expected", async () => {
	const build = {
		...run("build", "COMPLETED", "CANCELLED", false),
		databaseId: 1,
		checkSuite: {
			databaseId: 10,
			app: { databaseId: 15368 },
			workflowRun: { file: { path: CI, repositoryName: "example/project" } },
		},
	};
	const fixture = setup([pull({ checks: page([build]), reviews: page([]), threads: page([]) })], {
		rules: [{ type: "workflows", parameters: { workflows: [{ path: CI, repository_id: 1 }] } }],
		runs: [
			{ id: 1, workflow_id: 7, check_suite_id: 10, run_started_at: "2026-11-12T23:42:53Z" },
			{ id: 2, workflow_id: 7, check_suite_id: 20, run_started_at: null, created_at: "2026-11-12T23:42:56Z" },
		],
	});
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(status.checks.state).toBe("expected");
	expect(status.checks.expected.map((check) => check.name)).toEqual([`example/project:${CI}`]);
});

test("long lists page only the connections that have more, keeping the first page's PR fields", async () => {
	const fixture = setup([
		pull({
			checks: page([run("one", "COMPLETED", "FAILURE", true)], "c1"),
			reviews: page([review("alice", "APPROVED", B, 1)], "r1"),
			threads: page([thread("T1", false)]),
			reactions: [{ content: "HEART", createdAt: "2026-10-07T12:00:00Z", user: { login: "x" } }],
		}),
		pull({
			checks: page([run("two", "QUEUED", null, false)]),
			reviews: page([review("alice", "APPROVED", A, 2)], "r2"),
			reactions: [{ content: "HEART", createdAt: "2026-10-07T12:00:00Z", user: { login: "x" } }],
		}),
		pull({ reviews: page([review("bob", "COMMENTED", A, 3)]) }),
	]);
	const status = await pullRequestStatus(pr, fixture.deps);
	expect(
		fixture.queries.map(({ checks, reviews, threads, moreChecks, moreReviews, moreThreads }) => ({
			checks,
			reviews,
			threads,
			moreChecks,
			moreReviews,
			moreThreads,
		})),
	).toEqual([
		{ checks: null, reviews: null, threads: null, moreChecks: true, moreReviews: true, moreThreads: true },
		{ checks: "c1", reviews: "r1", threads: null, moreChecks: true, moreReviews: true, moreThreads: false },
		{ checks: null, reviews: "r2", threads: null, moreChecks: false, moreReviews: true, moreThreads: false },
	]);
	expect(status.checks.failing.map((check) => check.name)).toEqual(["one"]);
	expect(status.checks.pending.map((check) => check.name)).toEqual(["two"]);
	expect(status.reviews.map((r) => [r.reviewer, r.current])).toEqual([
		["alice", true],
		["bob", true],
	]);
	expect(status.reactions).toHaveLength(1);
	expect(status.threads.map((t) => t.id)).toEqual(["T1"]);
});
