// The evidence that lets a coordinator act directly on quest next's JSON.
import { expect, test } from "bun:test";
import { back } from "../src/pr/back";
import { reporter } from "../src/pr/next/checks";
import { AT, check, decide, facts, HEAD, hold, LATER, OLD, plan, pull, QUEUE_WORKFLOW, stopped } from "./next-fixture";

test("only a counting attestation answers Ask first, and a tripped gate stays human under --afk", () => {
	const record = { state: "current", head: HEAD, localReview: true } as const;
	const fallback = "dispatch_review: ask_first";
	expect(decide({ reviewRecord: { ...record, askFirst: [] } })).toBe("merge_candidate: gates_passed");
	expect(decide({ reviewRecord: { ...record, askFirst: ["irreversible"] } }, { afk: true })).toBe(
		"ask_human: ask_first hold",
	);
	expect(decide({ reviewRecord: { ...record, askFirst: null } })).toBe(fallback);
	expect(decide({ reviewRecord: { ...record, state: "stale", head: OLD, askFirst: [] } })).toBe(
		"dispatch_review: stale_review",
	);
});

test("--back keeps breaking PRs awaiting a pick and omits PRs that need a fresh review", () => {
	const title = "feat(api)!: change";
	const breaking = pull({ title });
	const unattested = pull({ reviewRecord: { state: "current", head: HEAD, localReview: true, askFirst: null } }, 2);
	const actions = plan(facts({ pulls: [breaking, unattested] }));
	expect(back(actions, new Set(), [])).toMatchObject({
		heldReady: [{ action: "ask_human", reasons: [{ code: "breaking" }] }],
		blockers: [],
	});
	expect(plan(facts({ pulls: [{ ...breaking, orchestratorDecisions: true }] }))[0]!.action).toBe("merge_candidate");
});

test("later activity never renews a manual pick, and only a new head or rerun repairs a queue failure", () => {
	for (const [head, rerun] of [
		[HEAD, false],
		[null, false],
		[OLD, false],
		[HEAD, true],
	] as const) {
		const given = { idleSince: LATER, ...stopped("failed_checks", head, rerun) };
		expect(decide(given)).toBe(
			head === OLD || rerun ? "merge_candidate: gates_passed" : "dispatch_iterate: landing_stopped",
		);
		expect(decide(stopped("manual", head, rerun), { afk: true })).toBe("ask_human: manual_dequeue hold");
	}
});

test("the maintainer must name each flagged location, even when only the line differs", () => {
	const flagged = (body: string) => decide({ decisions: "pending", body }, { afk: true });
	const review = "## Review\n\n";
	const listed = `${review}- pick src/a.ts:3\n- pick src/a.ts:30\n\n## Decisions\n\n- Maintainer: keep src/a.ts:30\n`;
	expect(flagged(review)).toBe("dispatch_review: decisions_pending");
	expect(flagged(listed)).toBe("ask_human: decisions_pending hold");
	expect(flagged(`${listed}- Maintainer: change src/a.ts:3\n`)).toBe("merge_candidate: gates_passed");
});

test("held waits expose the acquisition from the snapshot that decided them", () => {
	const holder = { owner: "other", session: "codex-session" };
	const sweep = { hold: hold.label, holdTakenAt: AT, holder, idleReason: "held" as const };
	const states = [
		{ ...pull({ sweep }), status: null },
		pull({ holds: [hold], holder, idleReason: "held" }),
		{ ...pull({ sweep: { draft: true, idleReason: "held", author: "writer" } }), status: null },
		pull({ sweep, draft: true, starterHold: { lastActive: LATER, age: "1 day", url: "u" }, idleReason: "held" }),
		pull({ sweep, holds: [{ ...hold, takenAt: null }], idleReason: "held" }),
	];
	const results = plan(facts({ pulls: states }));
	const active = { label: hold.label, ...holder, takenAt: AT, starterHold: false };
	const draft = { label: null, owner: "writer", session: null, takenAt: null, starterHold: true };
	expect(results.map((item) => item.action === "wait" && item.hold)).toEqual([
		active,
		active,
		draft,
		draft,
		{ ...active, owner: null, session: null, takenAt: null },
	]);
	for (const item of results) expect(item).toMatchObject({ judge: [], reasons: [{ code: "held" }] });
	const [moved] = plan(facts({ pulls: [pull({ sweep, head: OLD, holds: [hold] })] }));
	expect(moved).toMatchObject({ action: "wait", reasons: [{ code: "head_moved" }] });
	expect(moved).not.toHaveProperty("hold");
});

test.each(["Node LTS", "Node (LTS)"])("pull checks with matrix value %s are awaited", (value) => {
	const workflow = "on: pull_request\njobs:\n  build:\n    strategy: {}";
	const name = `build (${value})`;
	const wait = (name: string, source: string) =>
		decide({ checks: { expected: [check(name, true, "expected")] }, workflows: [source] });
	expect(wait(name, workflow)).toBe("wait: checks_unreported");
	expect(wait(`${name} / Test`, `${workflow}\n    uses: ./.github/workflows/build.yml`)).toBe(
		"wait: checks_unreported",
	);
	expect(wait(`other (${value})`, workflow)).toBe("merge_candidate: gates_passed [queue_only_checks]");
});

test("queue-only checks use the reusable workflow caller's trigger and full job name", () => {
	const runs = (name: string, ...workflows: string[]) =>
		reporter(name, workflows, { base: "main", branch: "quest/m1/a" });
	const caller = "jobs:\n  build:\n    name: Queue / build\n    uses: o/r/.github/workflows/build.yml@main";
	const queue = `on:\n  push:\n    branches: ['quest-queue/**']\n${caller}`;
	const nested = "Queue / build (linux) / Test / Build";
	const nestedMatrix = "Queue / build (Node (LTS)) / Test / Build";
	expect(runs(nested, queue)).toBe("queue");
	expect(runs(nestedMatrix, queue)).toBe("queue");
	const ordinary = "on: pull_request\njobs:\n  build:\n    name: Queue / build\n    strategy: {}";
	expect(runs("Queue / build (linux) / Test (node)", ordinary, queue)).toBe("queue");
	expect(runs("Queue / build (Node (LTS)) / Test (node)", queue, ordinary)).toBe("queue");
	expect(runs("Queue / build (Node (LTS)", ordinary)).toBe("unknown");
	expect(runs(nested, queue, `on: [workflow_call, pull_request]\n${caller}`)).toBe("pull");
	expect(runs("Build", "on: workflow_call\njobs:\n  build:\n    name: Build")).toBe("unknown");
	expect(runs("Queue build / Build", "on: merge_group\njobs:\n  build:\n    name: Queue build")).toBe("unknown");
	expect(runs("Queue build / Build", QUEUE_WORKFLOW.replace("main", "other"))).toBe("unknown");
	const expected = ["quest land (from app 7)", "quest queue", nested].map((name) => check(name, true, "expected"));
	expect(decide({ checks: { expected }, workflows: [queue] })).toBe(
		"merge_candidate: gates_passed [queue_only_checks]",
	);
});
