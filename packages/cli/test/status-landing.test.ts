// How `quest pr status` reports auto-merge and why a landing stopped.

import { describe, expect, test } from "bun:test";
import { bodyDigest } from "@kixel-ai/quest-github/review-trust";
import { A, B, type Node, page, pr, pull, reviewStatus, run, setup } from "@kixel-ai/quest-github/test/status-fakes";
import { statusLines } from "../src/pr/status";
import { pullRequestStatus } from "./status-fixture";

describe("the head auto-merge was enabled on", () => {
	const ENABLED = "2026-10-07T12:00:00Z";
	const push = (after: string, timestamp: string, activity_type = "push") => ({ after, timestamp, activity_type });
	const enabled = async (
		request: Node,
		activity: { rows: Node[]; next?: string; status?: number }[] = [],
		head = B,
		warnings?: string[],
	): Promise<{ line: string | undefined; requests: string[] }> => {
		const body = pull({
			head,
			checks: null,
			reviews: page([]),
			threads: page([]),
			headRefName: "feature/x",
			headRepository: { id: "R_fork", nameWithOwner: "fork/project" },
			autoMergeRequest: {
				enabledAt: ENABLED,
				mergeMethod: "MERGE",
				enabledBy: { login: "kixelated" },
				...request,
			},
		});
		const fixture = setup([body], { activity, warnings });
		const status = await pullRequestStatus(pr, fixture.deps);
		return {
			line: statusLines(status).find((line) => line.startsWith("auto-merge ")),
			requests: fixture.activityRequests,
		};
	};

	test("is the head a quest land pin names, without reading activity", async () => {
		const result = await enabled({ commitBody: `Quest-Land-Head: ${A}` });
		expect(result.line).toBe(`auto-merge merge kixelated ${ENABLED} ${A}`);
		expect(result.requests).toEqual([]);
	});

	test("is otherwise the last push before it was enabled, paging the head branch's activity", async () => {
		const result = await enabled({ commitBody: null }, [
			{
				rows: [push(B, "2026-10-07T12:05:00Z")],
				next: "https://api.github.com/repos/fork/project/activity?page=2",
			},
			{ rows: [push(A, "2026-10-07T11:59:00Z", "force_push"), push("c".repeat(40), "2026-10-07T11:00:00Z")] },
		]);
		expect(result.line).toBe(`auto-merge merge kixelated ${ENABLED} ${A}`);
		expect(result.requests).toEqual([
			"/repos/fork/project/activity?ref=feature%2Fx&per_page=100",
			"/repos/fork/project/activity?page=2",
		]);
	});

	test("counts a merge into the head branch as moving its head", async () => {
		const result = await enabled({}, [
			{
				rows: [push(B, "2026-10-07T12:05:00Z", "pr_merge"), push(A, "2026-10-07T11:59:00Z", "merge_queue_merge")],
			},
		]);
		expect(result.line).toBe(`auto-merge merge kixelated ${ENABLED} ${A}`);
	});

	test("matches the head when no push followed", async () => {
		const result = await enabled({ commitBody: "" }, [{ rows: [push(B, "2026-10-07T11:59:59Z")] }]);
		expect(result.line).toBe(`auto-merge merge kixelated ${ENABLED} ${B}`);
	});

	test("is unknown until GitHub lists the current head's push, or when a push shares the second", async () => {
		expect((await enabled({}, [{ rows: [push(A, "2026-10-07T11:59:00Z")] }])).line).toBe(
			`auto-merge merge kixelated ${ENABLED} -`,
		);
		expect((await enabled({}, [{ rows: [push(B, ENABLED), push(A, "2026-10-07T11:59:00Z")] }])).line).toBe(
			`auto-merge merge kixelated ${ENABLED} -`,
		);
		// A head repository the token cannot see.
		expect((await enabled({}, [])).line).toBe(`auto-merge merge kixelated ${ENABLED} -`);
	});

	test("is unknown, with a warning, when the token may not read the activity, and status still prints", async () => {
		const warnings: string[] = [];
		const result = await enabled({}, [{ rows: [], status: 403 }], B, warnings);
		expect(result.line).toBe(`auto-merge merge kixelated ${ENABLED} -`);
		expect(warnings).toEqual([
			"cannot read fork/project's push activity, so the head auto-merge was enabled on is unknown: GitHub HTTP 403 for /repos/fork/project/activity; Resource not accessible by integration",
		]);
	});
});

test("reports why the latest landing stopped, from a merge queue or auto-merge", async () => {
	const stopped = async (node: Node) => {
		const body = pull({ checks: null, reviews: page([]), threads: page([]), timelineItems: { nodes: [node] } });
		return statusLines(await pullRequestStatus(pr, setup([body]).deps)).find((line) =>
			line.startsWith("landing-stopped "),
		);
	};
	expect(
		await stopped({
			createdAt: "2026-10-07T12:00:00Z",
			reason: "MERGE_CONFLICT",
			actor: { login: "github-merge-queue" },
		}),
	).toBe("landing-stopped merge_conflict github-merge-queue 2026-10-07T12:00:00Z");
	expect(
		await stopped({
			createdAt: "2026-10-07T12:01:00Z",
			reasonCode: "manually_disabled",
			actor: { login: "kixelated" },
		}),
	).toBe("landing-stopped manually_disabled kixelated 2026-10-07T12:01:00Z");
});

/** The base's requirement of the gate's own check, from the App `quest-land` runs as. */
const LAND_RULES = [
	{
		type: "required_status_checks",
		parameters: { required_status_checks: [{ context: "quest land", integration_id: 7 }] },
	},
];
const EJECTION =
	"quest land removed this pull request from the queue: it conflicts.\n\n<!-- quest land: merge_conflict -->";

test("reports quest land's ejection after the auto-merge it disabled, trusting only its App and verified writers", async () => {
	const disabled = {
		__typename: "AutoMergeDisabledEvent",
		createdAt: "2026-10-07T12:01:00Z",
		reasonCode: "manually_disabled",
		actor: { __typename: "Bot", login: "gate" },
	};
	let id = 0;
	const comment = (login: string, authorAssociation = "NONE", body = EJECTION, __typename = "User") => ({
		__typename: "IssueComment",
		fullDatabaseId: String(++id),
		createdAt: "2026-10-07T12:02:00Z",
		body,
		authorAssociation,
		author: { __typename, login },
	});
	const bot = (login: string) => comment(login, "CONTRIBUTOR", EJECTION, "Bot");
	const read = async (nodes: Node[], rules: Node[] = LAND_RULES, fields: Node = {}) => {
		const body = pull({ checks: null, reviews: page([]), threads: page([]), timelineItems: { nodes }, ...fields });
		const fixture = setup([body], {
			rules,
			permissions: { writer: "write", member: "read", collaborator: "read", "drive-by": "read" },
			commentApps: Object.fromEntries(
				nodes.map((node) => [node.fullDatabaseId, (node.author as Node)?.login === "gate" ? 7 : 8]),
			),
		});
		const { landingStopped } = await pullRequestStatus(pr, fixture.deps);
		const { permissionRequests, commentRequests } = fixture;
		return {
			stopped: landingStopped && `${landingStopped.reason} ${landingStopped.actor}`,
			permissionRequests,
			commentRequests,
		};
	};

	// Nothing but a marker costs a lookup, and each author costs one.
	const forged = [bot("other"), bot("other"), comment("drive-by"), comment("drive-by"), comment("drive-by")];
	expect(
		await read([
			disabled,
			bot("gate"),
			comment("kixelated", "OWNER", "Thanks!"),
			comment("chatty", "MEMBER", "Hi"),
			...forged,
		]),
	).toEqual({ stopped: "merge_conflict gate", permissionRequests: ["drive-by"], commentRequests: ["6", "2"] });

	const untrusted = "manually_disabled gate";
	const stopped = async (node: Node, rules?: Node[]) => (await read([disabled, node], rules)).stopped;
	expect(await stopped(bot("other"))).toBe(untrusted);
	expect(await stopped(comment("member", "MEMBER"))).toBe(untrusted);
	expect(await stopped(comment("collaborator", "COLLABORATOR"))).toBe(untrusted);
	expect(await stopped(comment("writer", "MEMBER"))).toBe("merge_conflict writer");
	expect(await stopped(comment("kixelated", "OWNER"))).toBe("merge_conflict kixelated");
	// Without a base naming the App, only Kixel Quest's own queue is known.
	expect(await stopped(bot("gate"), [])).toBe(untrusted);
	expect(await stopped(bot("kixel-quest"), [])).toBe("merge_conflict kixel-quest");
	// A base taking the check from any App trusts the bot shown to have write access, unless it is the PR's author.
	const unpinned = [
		{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "quest land" }] } },
	];
	expect(await stopped(bot("gate"), unpinned)).toBe("merge_conflict gate");
	expect(await stopped(bot("other"), unpinned)).toBe(untrusted);
	const own = { author: { __typename: "Bot", login: "gate" }, authorAssociation: "NONE" };
	expect((await read([disabled, bot("gate")], unpinned, own)).stopped).toBe(untrusted);
});

describe("a landing exit on a busy PR", () => {
	const exit = (createdAt: string) => ({
		__typename: "RemovedFromMergeQueueEvent",
		createdAt,
		reason: "MANUAL",
		actor: { login: "kixelated" },
	});
	const chatter = (createdAt: string) =>
		Array.from({ length: 100 }, () => ({
			__typename: "IssueComment",
			createdAt,
			body: "noise",
			authorAssociation: "NONE",
			author: { __typename: "Bot", login: "noise" },
		}));
	const ejection = {
		...chatter("2026-10-07T12:01:00Z")[0]!,
		fullDatabaseId: "1",
		body: "quest land removed this pull request from the queue.\n\n<!-- quest land: failed_checks -->",
		author: { __typename: "Bot", login: "gate" },
	};
	const comments = (nodes: Node[], startCursor?: string) => ({
		landingComments: {
			pageInfo: { hasPreviousPage: startCursor !== undefined, startCursor: startCursor ?? null },
			nodes,
		},
	});
	const read = async (fields: Node, earlier: Node[] = []) => {
		const body = pull({ checks: null, reviews: page([]), threads: page([]), ...fields });
		return (await pullRequestStatus(pr, setup([body], { earlier, rules: LAND_RULES, commentApps: { 1: 7 } }).deps))
			.landingStopped;
	};

	test("keeps a manual dequeue that over 100 comments followed, reading none of the older ones", async () => {
		const exits = { exits: { nodes: [exit("2026-10-07T12:00:00Z")] } };
		// Comments reach past the exit, so no older one can matter.
		const nodes = [...chatter("2026-10-07T11:59:00Z").slice(0, 1), ...chatter("2026-10-07T12:05:00Z")];
		expect((await read({ ...exits, ...comments(nodes, "c") }))?.reason).toBe("manual");
	});

	test("reads comments back to an ejection beyond the newest 100", async () => {
		const newest = comments(chatter("2026-10-07T12:05:00Z"), "c2");
		const earlier = [comments(chatter("2026-10-07T12:04:00Z"), "c1"), comments([ejection])];
		expect((await read(newest, earlier))?.reason).toBe("failed_checks");
		expect(earlier).toEqual([]);
	});

	test("stops at the start of the timeline, or once the PR was queued after what is left", async () => {
		const newest = comments(chatter("2026-10-07T12:05:00Z"), "c2");
		expect(await read(newest, [comments(chatter("2026-10-07T12:04:00Z"))])).toBeNull();
		const queued = { mergeQueueEntry: { state: "QUEUED", position: 1, enqueuedAt: "2026-10-07T12:06:00Z" } };
		expect(await read({ ...newest, ...queued })).toBeNull();
	});
});

describe("whether a landing exit has a known repair", () => {
	const at = "2026-10-07T12:00:00Z";
	const later = "2026-10-07T12:10:00Z";
	const fork = { headRepository: { id: "R_fork", nameWithOwner: "fork/project" } };
	const push = (after: string, timestamp: string) => ({ activity_type: "push", after, timestamp });
	const stopped = async (
		fields: Node,
		rows: Node[] = [push(A, "2026-10-07T11:00:00Z")],
		reason = "FAILED_CHECKS",
		statuses?: Record<string, Node>,
	) => {
		const nodes = [{ __typename: "RemovedFromMergeQueueEvent", createdAt: at, reason, actor: null }];
		const body = pull({
			checks: null,
			reviews: page([]),
			threads: page([]),
			timelineItems: { nodes },
			updatedAt: later,
			...fork,
			...fields,
		});
		return (await pullRequestStatus(pr, setup([body], { activity: [{ rows }], statuses }).deps)).landingStopped;
	};
	const commit = (extra: Node) => ({
		commits: {
			nodes: [{ commit: { oid: A, committedDate: "2026-10-07T11:30:00Z", statusCheckRollup: null, ...extra } }],
		},
	});

	test("never by a commit date its author set past the exit", async () => {
		expect(await stopped(commit({ committedDate: "2030-01-01T00:00:00Z" }))).toMatchObject({ head: A, rerun: false });
	});

	test("by a push GitHub dates after it, however old the commit", async () => {
		expect(await stopped({}, [push(A, later), push(B, "2026-10-07T11:00:00Z")])).toMatchObject({
			head: B,
			rerun: false,
		});
		// A push GitHub has not listed yet is not known to be one.
		expect(await stopped({}, [push(B, "2026-10-07T11:00:00Z")])).toMatchObject({ head: null, rerun: false });
	});

	test("a comment or unrelated review cannot repair a queue failure", async () => {
		const work = {
			nodes: [
				{ __typename: "IssueComment", createdAt: later, authorAssociation: "OWNER", author: { __typename: "User" } },
			],
		};
		expect(await stopped({ work })).toMatchObject({ head: A, rerun: false });
		expect(await stopped(commit({ status: { context: { createdAt: later } } }))).toMatchObject({
			head: A,
			rerun: false,
		});
	});

	test("only a current success strictly after the drop counts", async () => {
		const green = { ...run("CI", "COMPLETED", "SUCCESS", true), databaseId: 1, completedAt: later };
		const status = { __typename: "StatusContext", context: "CI", state: "SUCCESS", createdAt: later, isRequired: true };
		const rerun = async (...contexts: Node[]) => (await stopped({ checks: page(contexts) }))?.rerun;
		expect(await rerun(green)).toBe(true);
		expect(await rerun(status)).toBe(true);
		expect(await rerun({ ...status, createdAt: at })).toBe(false);
		for (const changed of [
			{ completedAt: at },
			{ completedAt: null },
			{ isRequired: false },
			{ conclusion: "NEUTRAL" },
			{ conclusion: "SKIPPED" },
			{ name: "quest queue" },
			{ name: "quest land" },
			{ name: "quest review" },
		])
			expect(await rerun({ ...green, ...changed })).toBe(false);
		expect(await rerun(green, { ...green, databaseId: 2, conclusion: "FAILURE" })).toBe(false);
	});

	test("no check answers a refused restore, whose head is the one it stopped at until a push moves it", async () => {
		const green = { ...run("CI", "COMPLETED", "SUCCESS", true), completedAt: later };
		const read = (rows?: Node[], reason = "RESTORE_REFUSED") => stopped({ checks: page([green]) }, rows, reason);
		expect(await read()).toMatchObject({ reason: "restore_refused", head: A, rerun: false });
		expect(await read(undefined, "HEAD_MOVED")).toMatchObject({ head: A, rerun: true });
		expect(await read([push(A, later), push(B, "2026-10-07T11:00:00Z")])).toMatchObject({ head: B, rerun: false });
	});

	test("only a fresh verified review answers a review stop", async () => {
		const green = { ...run("CI", "COMPLETED", "SUCCESS", true), completedAt: later };
		const passed = { ...reviewStatus("SUCCESS", "Review: passed", A), createdAt: later };
		const read = (status?: Node) =>
			stopped({ checks: page([green]) }, undefined, "UNREVIEWED", status && { [A]: status });
		expect((await read())?.rerun).toBe(false);
		expect((await read({ ...passed, createdAt: at }))?.rerun).toBe(false);
		expect((await read(passed))?.rerun).toBe(true);
	});

	test("a security stop requires a fresh clear security pass", async () => {
		const green = { ...run("CI", "COMPLETED", "SUCCESS", true), completedAt: later };
		const digest = await bodyDigest("Summary.");
		const review = (security: "clear" | "failed") =>
			({
				...reviewStatus("SUCCESS", `Review, body ${digest}, security ${security}: passed`, A),
				createdAt: later,
			}) satisfies Node;
		const read = (status?: Node, access: "read" | "write" = "read") => {
			const body = pull({
				checks: page([green]),
				reviews: page([]),
				threads: page([]),
				timelineItems: {
					nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: at, reason: "SECURITY_PASS", actor: null }],
				},
				author: { __typename: "User", login: "stranger" },
				authorAssociation: "NONE",
			});
			return pullRequestStatus(
				pr,
				setup([body], {
					author: "stranger",
					permissions: { maintainer: "admin", stranger: access },
					statuses: status ? { [A]: status } : {},
				}).deps,
			);
		};
		expect((await read())?.landingStopped?.rerun).toBe(false);
		expect((await read(review("failed")))?.landingStopped?.rerun).toBe(false);
		expect((await read(review("clear")))?.landingStopped?.rerun).toBe(true);
		const passed = { ...reviewStatus("SUCCESS", "Review: passed", A), createdAt: later };
		expect((await read(passed)).landingStopped?.rerun).toBe(false);
		expect((await read({ ...passed, createdAt: at }, "write")).landingStopped?.rerun).toBe(false);
		expect(await read(passed, "write")).toMatchObject({
			author: { access: "write" },
			securityPass: null,
			landingStopped: { rerun: true },
		});
	});
});

test("drops the landing exit once the PR enters the merge queue or auto-merge again", async () => {
	const disabled = {
		__typename: "AutoMergeDisabledEvent",
		createdAt: "2026-10-07T12:01:00Z",
		reasonCode: "manually_disabled",
		actor: { login: "kixelated" },
	};
	const removed = {
		__typename: "RemovedFromMergeQueueEvent",
		createdAt: "2026-10-07T12:01:00Z",
		reason: "MERGE_CONFLICT",
		actor: { login: "github-merge-queue" },
	};
	const ejected = {
		__typename: "IssueComment",
		fullDatabaseId: "1",
		createdAt: "2026-10-07T12:01:00Z",
		body: EJECTION,
		authorAssociation: "NONE",
		author: { __typename: "Bot", login: "gate" },
	};
	const autoMerge = (enabledAt: string) => ({ enabledAt, mergeMethod: "SQUASH", enabledBy: { login: "kixelated" } });
	const queue = (enqueuedAt: string) => ({ state: "QUEUED", position: 1, enqueuedAt });
	const stopped = async (node: Node, fields: Node) => {
		const body = pull({
			checks: null,
			reviews: page([]),
			threads: page([]),
			timelineItems: { nodes: [node] },
			...fields,
		});
		const { deps } = setup([body], { rules: LAND_RULES, commentApps: { 1: 7 } });
		return (await pullRequestStatus(pr, deps)).landingStopped?.reason ?? null;
	};
	// `quest pr land` disables auto-merge and enables it again, often within the same second.
	expect(await stopped(disabled, { autoMergeRequest: autoMerge("2026-10-07T12:01:00Z") })).toBeNull();
	expect(await stopped(ejected, { autoMergeRequest: autoMerge("2026-10-07T12:05:00Z") })).toBeNull();
	expect(await stopped(removed, { mergeQueueEntry: queue("2026-10-07T12:05:00Z") })).toBeNull();
	// An entry that began before the exit is not a new one.
	expect(await stopped(removed, { autoMergeRequest: autoMerge("2026-10-07T12:00:00Z") })).toBe("merge_conflict");
	expect(await stopped(ejected, { mergeQueueEntry: queue("2026-10-07T12:00:59Z") })).toBe("merge_conflict");
});
