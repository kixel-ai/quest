import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import {
	type Holdings,
	type PullRequest,
	forgeJson,
	parseForgeAnswer,
	parseForgeInfo,
	parseForgeRequest,
} from "../packages/core/src/core";
import { WaitTimeout } from "../packages/cli/src/wait";
import { type GitHubReadDependencies } from "../packages/core/src/github/client";
import { GitHubForge } from "../packages/core/src/github/forge";
import * as status from "./status-fakes";
import * as wait from "./wait-fakes";

const repository = { owner: "example", repo: "project" };

describe("status", () => {
	const scenarios: [string, () => ReturnType<typeof status.setup>][] = [
		[
			"checks, reviews, reactions, and threads",
			() =>
				status.setup(
					[
						status.pull({
							checks: status.page([
								status.run("lint", "COMPLETED", "FAILURE", true),
								status.run("test", "IN_PROGRESS", null, true),
								status.run("build", "COMPLETED", "SUCCESS", true),
								{ __typename: "StatusContext", context: "ci/legacy", state: "ERROR", targetUrl: null },
							]),
							reviews: status.page([
								status.review("alice", "APPROVED", status.B, 1),
								status.review("alice", "COMMENTED", status.A, 3, [
									{
										content: "THUMBS_UP",
										createdAt: "2026-10-07T12:04:00Z",
										user: { login: "codex[bot]" },
									},
								]),
								status.review("gone", "COMMENTED", null, 5),
							]),
							threads: status.page([
								status.thread("T1", true),
								status.thread("T2", false, null, "author"),
							]),
							reactions: [{ content: "EYES", createdAt: "2026-10-07T12:00:00Z", user: null }],
						}),
					],
					{ runs: [] },
				),
		],
		[
			"a queued draft with auto-merge",
			() =>
				status.setup([
					status.pull({
						isDraft: true,
						reviewDecision: null,
						autoMergeRequest: {
							enabledAt: "2026-10-07T12:00:00Z",
							mergeMethod: "SQUASH",
							enabledBy: { login: "kixelated" },
						},
						mergeQueueEntry: { state: "AWAITING_CHECKS", position: 2, enqueuedAt: "2026-10-07T12:01:00Z" },
						checks: null,
						reviews: status.page([]),
						threads: status.page([]),
					}),
				]),
		],
		...[
			[
				"a passing status on the head",
				{
					[status.A]: status.reviewStatus(
						"SUCCESS",
						`Risk high, class wire, risk file ${status.RISK_ID}: passed`,
						status.A,
					),
				},
				{},
			],
			[
				"a passing status on an earlier commit with another diff",
				{
					[status.B]: status.reviewStatus(
						"SUCCESS",
						`Risk low, risk file ${status.RISK_ID}: passed`,
						status.B,
					),
				},
				{ diffs: { [status.A]: "new", [status.B]: "old" } },
			],
		].map(([name, statuses, options]): (typeof scenarios)[number] => [
			name as string,
			() =>
				status.setup([status.pull({ checks: null, reviews: status.page([]), threads: status.page([]) })], {
					permissions: { maintainer: "admin" },
					statuses,
					...(options as object),
				} as Parameters<typeof status.setup>[1]),
		]),
		[
			"a maintainer decision and a hold",
			() =>
				status.setup(
					[
						status.pull({
							checks: null,
							reviews: status.page([]),
							threads: status.page([]),
							labels: { nodes: [{ name: "quest:active" }] },
						}),
					],
					{
						now: Date.parse("2026-10-07T12:00:00Z"),
						holdFields: {
							timelineItems: {
								nodes: [
									{
										__typename: "LabeledEvent",
										id: "token",
										createdAt: "2026-10-07T11:00:00Z",
										label: { name: "quest:active" },
									},
								],
							},
						},
						eventPages: [
							{
								rows: [
									{
										node_id: "token",
										event: "labeled",
										label: { name: "quest:active" },
										url: "event-url",
									},
								],
							},
						],
						signals: {
							comments: status.page([
								{
									author: { __typename: "User", login: "kixelated" },
									authorAssociation: "OWNER",
									body: "Maintainer decision: raise the timeout.",
									createdAt: "2026-10-16T01:00:00Z",
									url: `${status.URL_}#issuecomment-9`,
								},
							]),
						},
					},
				),
		],
	];

	test.each(scenarios)("%s round-trips through the status wire", async (_, scenario) => {
		const direct = await new GitHubForge(scenario().deps).status(status.pr);
		expect(parseForgeAnswer("status", JSON.parse(forgeJson(direct)))).toEqual(direct);
	});
});

/** A fake GitHub holding open PRs and a merged one, as the claim reads list them. */
function claimsGitHub(): GitHubReadDependencies {
	const pull = (number: number, ref: string, extra: Record<string, unknown> = {}) => ({
		number,
		url: `https://github.com/example/project/pull/${number}`,
		headRefName: ref,
		headRefOid: "c".repeat(40),
		headRepository: { nameWithOwner: "example/project" },
		baseRefName: "main",
		isDraft: true,
		createdAt: `2026-10-0${number}T00:00:00Z`,
		updatedAt: `2026-10-0${number}T01:00:00Z`,
		body: number === 2 ? "## Waiting\n\n- Maintainer: pick" : "",
		...extra,
	});
	const open = [pull(1, "quest/m0/one"), pull(2, "quest/m0/two"), pull(3, "feature", { isDraft: false, body: "" })];
	const merged = [
		pull(4, "quest/m0/done", {
			headRefOid: "d".repeat(40),
			state: "MERGED",
			mergeCommit: { oid: "e".repeat(40) },
		}),
	];
	return {
		readToken: "test-token",
		quota: "fail",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === "/repos/example/project") return Response.json({ default_branch: "main" });
			if (url.pathname !== "/graphql") throw Error(url.pathname);
			const {
				variables: { branch },
			} = JSON.parse(String(init?.body));
			const nodes = branch === undefined ? open : merged.filter((row) => row.headRefName === branch);
			return Response.json({
				data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } },
			});
		},
	};
}

describe("wait deadlines and arguments", () => {
	test("a rate-limited viewer read on GitHub gives up at the wait's timeout", async () => {
		const fixture = wait.setup([wait.pull(), wait.response([wait.pushed()]), wait.response([])], [wait.A], {
			viewer: wait.response(
				{ message: "API rate limit exceeded" },
				{
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(Date.parse("2026-10-07T13:10:00Z") / 1000),
				},
				403,
			),
		});
		const error = await wait.waitOn(wait.pr, { timeout: 60 }, fixture.deps).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(WaitTimeout);
		expect(fixture.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(60_000);
	});

	test("a viewer read that failed is read again, not kept", async () => {
		let viewers = 0;
		const github: GitHubReadDependencies = {
			...claimsGitHub(),
			fetch: async () =>
				++viewers === 1
					? Response.json({ message: "Bad gateway" }, { status: 400 })
					: Response.json({ data: { viewer: { login: "kixelated" } } }),
		};
		const forge = new GitHubForge(github);
		await expect(forge.viewer()).rejects.toThrow("Bad gateway");
		expect(await forge.viewer()).toBe("kixelated");
		expect(await forge.viewer()).toBe("kixelated");
		expect(viewers).toBe(2);
	});
});
describe("wire", () => {
	const pull: PullRequest = { owner: "example", repo: "project", number: 7 };
	/** A `quest status` answer in the shape Kixel Quest sent before its pin reached #868. */
	const statusBefore868 = () =>
		JSON.parse(readFileSync(new URL("./fixtures/status-before-868.json", import.meta.url), "utf8"));

	test("requests and answers round-trip, maps included", () => {
		const holdings: Holdings = {
			claims: [{ branch: "quest/m0/one", url: null, pull: null, contributor: null }],
			landed: new Map([["quest/m0/done", "d".repeat(40)]]),
		};
		const sources = { upstream: { repository, tips: new Map([["quest/m0/one", "c".repeat(40)]]) } };
		expect(parseForgeRequest("held", JSON.parse(forgeJson({ sources, branches: ["quest/m0/one"] })))).toEqual({
			sources,
			branches: ["quest/m0/one"],
		});
		expect(parseForgeAnswer("held", JSON.parse(forgeJson({ value: holdings, asOf: null })))).toEqual({
			value: holdings,
			asOf: null,
		});
		expect(parseForgeRequest("watch", { pull, from: null })).toEqual({ pull, from: null });
		expect(parseForgeInfo({ login: "kixelated", repositories: ["moq-dev/quest"] })).toEqual({
			login: "kixelated",
			repositories: ["moq-dev/quest"],
		});
	});

	test("anything missing or ill-typed is refused whole, and so is a request's unknown field", () => {
		expect(() => parseForgeRequest("status", { pull: { ...pull, number: 0 } })).toThrow("request.pull.number");
		expect(() => parseForgeRequest("status", { pull, extra: 1 })).toThrow("request.extra: expected no such field");
		// Strict at every depth, as an unknown field there would be dropped too.
		expect(() => parseForgeRequest("watch", { pull: { ...pull, base: "main" }, from: null })).toThrow(
			"request.pull.base: expected no such field",
		);
		expect(() => parseForgeRequest("held", { sources: { upstream: { repository } }, branches: ["main"] })).toThrow(
			"request.branches[0]: expected a quest branch",
		);
		expect(() =>
			parseForgeAnswer("held", { value: { claims: [], landed: { "quest/m0/a": "short" } }, asOf: null }),
		).toThrow("answer.value.landed.quest/m0/a: expected a full commit SHA");
		expect(() => parseForgeAnswer("watch", { value: { events: [], cursor: "q1.x" }, asOf: null })).toThrow(
			"answer.value.pollInterval: expected a value",
		);
		expect(() => parseForgeAnswer("pulls", { value: [], asOf: "yesterday" })).toThrow("answer.asOf");
		expect(() => parseForgeInfo({ login: "kixelated", repositories: ["Moq-Dev/Quest"] })).toThrow(
			"lowercase owner/repo",
		);
	});

	test("the writers read takes a PR and answers each writer, refusing a missing field or a cost that is no number", () => {
		const writer = {
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			arm: "A",
			cost: 1.5,
			complete: true,
		};
		const unrecorded = { harness: "claude", model: null, effort: null, arm: null, cost: 0.25, complete: false };
		expect(parseForgeRequest("writers", { pull })).toEqual({ pull });
		expect(() => parseForgeRequest("writers", { pull, extra: 1 })).toThrow("request.extra");
		expect(parseForgeAnswer("writers", { value: [writer, unrecorded], asOf: null })).toEqual({
			value: [writer, unrecorded],
			asOf: null,
		});
		expect(parseForgeAnswer("writers", { value: [], asOf: null }).value).toEqual([]);
		for (const field of Object.keys(writer))
			expect(() =>
				parseForgeAnswer("writers", { value: [{ ...writer, [field]: undefined }], asOf: null }),
			).toThrow(`answer.value[0].${field}`);
		for (const cost of ["1.5", null, Number.NaN, Number.POSITIVE_INFINITY, -1])
			expect(() => parseForgeAnswer("writers", { value: [{ ...writer, cost }], asOf: null })).toThrow(
				"answer.value[0].cost: expected a cost",
			);
	});

	test("an answer from a server older than the client reads, each later field failing closed", () => {
		// Clients rejected this on 2026-11-25, as it has no `localReview`.
		const older = statusBefore868();
		const { value } = parseForgeAnswer("status", older);
		// That server counted records no maintainer attests, so the record counts for none.
		expect(value.reviewRecord).toBeNull();
		expect(value.checks).toEqual(older.value.checks);
		// An attested record reads as sent, the risk tier that server also sent dropped.
		const attested = { ...older.value, reviewRecord: { ...older.value.reviewRecord, localReview: true } };
		const read = parseForgeAnswer("status", { ...older, value: attested }).value;
		expect(read).toMatchObject({ reviewRecord: attested.reviewRecord });
		expect(read).not.toHaveProperty("risk");
		// A server before the unrecorded status sends none; one that does keeps whether its post is stored.
		expect(read.unrecorded).toBeNull();
		const waiting = { oid: "a".repeat(40), outcome: "passed", status: "SC_one", stored: false };
		expect(
			parseForgeAnswer("status", { ...older, value: { ...attested, unrecorded: waiting } }).value.unrecorded,
		).toEqual(waiting);
		expect(() =>
			parseForgeAnswer("status", {
				...older,
				value: { ...attested, unrecorded: { ...waiting, outcome: "findings open" } },
			}),
		).toThrow("answer.value.unrecorded.outcome");
		// A server before the exemption sends none, so the client reads `securityPass` alone.
		expect(read.securityPassExempt).toBe(false);
		expect(
			parseForgeAnswer("status", { ...older, value: { ...attested, securityPassExempt: true } }).value
				.securityPassExempt,
		).toBe(true);
		// A server before the AFK count sends none, which prints no `afk-unsure` line; one that does keeps it.
		expect(read).not.toHaveProperty("afkUnsure");
		expect(parseForgeAnswer("status", { ...older, value: { ...attested, afkUnsure: 2 } }).value.afkUnsure).toBe(2);
		expect(() => parseForgeAnswer("status", { ...older, value: { ...attested, afkUnsure: "2" } })).toThrow(
			"answer.value.afkUnsure: expected a count",
		);
		// A server before the decisions field sends none, which reads as unknown; one that does keeps it.
		expect(read).not.toHaveProperty("decisions");
		for (const decisions of ["pending", "clear"])
			expect(parseForgeAnswer("status", { ...older, value: { ...attested, decisions } }).value.decisions).toBe(
				decisions,
			);
		expect(() => parseForgeAnswer("status", { ...older, value: { ...attested, decisions: "held" } })).toThrow(
			"answer.value.decisions",
		);
		// A field that has no default is still required.
		const { head: __, ...headless } = attested.reviewRecord;
		expect(() => parseForgeAnswer("status", { ...older, value: { ...attested, reviewRecord: headless } })).toThrow(
			"answer.value.reviewRecord.head: expected a value",
		);
	});

	test("a status always carries the empty duplicates list quest v0.32.1 and older require", () => {
		// A row the Worker cached before it dropped the field, and one it cached with duplicates, both read as empty.
		const older = statusBefore868();
		expect(parseForgeAnswer("status", older).value.duplicates).toEqual([]);
		const other = {
			path: "quest/m0/a.md",
			url: "https://github.com/example/project/pull/8",
			other: "quest/m0/a.md",
		};
		const listed = { ...older, value: { ...older.value, duplicates: [other] } };
		expect(parseForgeAnswer("status", listed).value.duplicates).toEqual([]);
		expect(() => parseForgeAnswer("status", { ...older, value: { ...older.value, duplicates: null } })).toThrow(
			"answer.value.duplicates: expected a list",
		);
	});

	test("an answer from a server newer than the client drops the fields it does not know, at any depth", () => {
		const older = statusBefore868();
		const current = {
			...older,
			value: { ...older.value, reviewRecord: { ...older.value.reviewRecord, localReview: false } },
		};
		const known = parseForgeAnswer("status", current);
		const newer = {
			...current,
			served: "index",
			value: {
				...current.value,
				merged: null,
				reviewRecord: { ...current.value.reviewRecord, round: 3 },
				checks: { ...current.value.checks, skipped: 1 },
			},
		};
		expect(parseForgeAnswer("status", newer)).toEqual(known);
		expect(parseForgeInfo({ login: "kixelated", repositories: ["moq-dev/quest"], plan: "free" })).toEqual({
			login: "kixelated",
			repositories: ["moq-dev/quest"],
		});
	});
});
