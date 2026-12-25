// How `quest status` reports auto-merge and why a landing stopped.

import { describe, expect, test } from "bun:test";
import { A, B, type Node, page, pr, pull, setup } from "@kixel-ai/quest-github/test/status-fakes";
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

test("reports quest land's ejection after the auto-merge it disabled, ignoring other comments", async () => {
	const comment = (body: string, author: Node, authorAssociation = "NONE") => ({
		__typename: "IssueComment",
		createdAt: "2026-10-07T12:02:00Z",
		body,
		authorAssociation,
		author,
	});
	const ejected =
		"quest land removed this pull request from the queue: it conflicts.\n\n<!-- quest land: merge_conflict -->";
	const nodes = [
		{
			__typename: "AutoMergeDisabledEvent",
			createdAt: "2026-10-07T12:01:00Z",
			reasonCode: "manually_disabled",
			actor: { login: "gate[bot]" },
		},
		comment(ejected, { __typename: "Bot", login: "gate" }),
		comment("Thanks!", { __typename: "User", login: "kixelated" }, "OWNER"),
		comment(ejected, { __typename: "User", login: "drive-by" }),
	];
	const body = pull({ checks: null, reviews: page([]), threads: page([]), timelineItems: { nodes } });
	const status = await pullRequestStatus(pr, setup([body]).deps);
	expect(status.landingStopped).toEqual({ reason: "merge_conflict", actor: "gate", at: "2026-10-07T12:02:00Z" });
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
		createdAt: "2026-10-07T12:01:00Z",
		body: "quest land removed this pull request from the queue: it conflicts.\n\n<!-- quest land: merge_conflict -->",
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
		return (await pullRequestStatus(pr, setup([body]).deps)).landingStopped?.reason ?? null;
	};
	// `quest merge --land` disables auto-merge and enables it again, often within the same second.
	expect(await stopped(disabled, { autoMergeRequest: autoMerge("2026-10-07T12:01:00Z") })).toBeNull();
	expect(await stopped(ejected, { autoMergeRequest: autoMerge("2026-10-07T12:05:00Z") })).toBeNull();
	expect(await stopped(removed, { mergeQueueEntry: queue("2026-10-07T12:05:00Z") })).toBeNull();
	// An entry that began before the exit is not a new one.
	expect(await stopped(removed, { autoMergeRequest: autoMerge("2026-10-07T12:00:00Z") })).toBe("merge_conflict");
	expect(await stopped(ejected, { mergeQueueEntry: queue("2026-10-07T12:00:59Z") })).toBe("merge_conflict");
});
