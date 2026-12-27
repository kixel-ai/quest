// Queue events the `quest land` daemon reports to the ingest server.
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import type { GitHub } from "@kixel-ai/quest-github/client";
import { parseQueue, type QueueEvent, type QueueSnapshot } from "@kixel-ai/quest-protocol/queue";
import { IDLE_DELAY } from "../src/land-daemon";
import { queueReporter, requiredCheckFailures } from "../src/land-events";
import { observeQueue } from "../src/land-watch";

/** Let the reporter's posts, which wait on the repository's ID, reach `fetch`. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

type Removal = { id: string; reason: string; createdAt: string };
const pull = (removals: Removal[], enqueuedAt: string) => ({
	id: "PR_1",
	number: 1,
	headRefOid: "aaa",
	mergeQueueEntry: { id: "MQE", state: "AWAITING_CHECKS", enqueuedAt },
	removals: { pageInfo: { hasNextPage: false }, nodes: removals },
});

test("required-check telemetry matches only the complete job name without check decorations", () => {
	const jobs = [{ name: "Build", units: ["test:packages/land"] }];
	expect(requiredCheckFailures(["test"], jobs)).toEqual([
		{ workflow: "Required checks", job: "test", step: null, units: ["test"] },
	]);
	expect(requiredCheckFailures(["test (ubuntu)"], jobs)).toEqual([
		{ workflow: "Required checks", job: "test (ubuntu)", step: null, units: ["test (ubuntu)"] },
	]);
	expect(requiredCheckFailures(["test (linux) (from app 15368)"], [{ name: "test (linux)" }])).toEqual([]);
	expect(requiredCheckFailures(["Build (from app 15368) (skipped, not success)"], jobs)).toEqual([]);
	expect(requiredCheckFailures(["Build"], [{ name: "Queue build / Build" }])).toEqual([
		{ workflow: "Required checks", job: "Build", step: null, units: ["Build"] },
	]);
	expect(requiredCheckFailures(["Queue build / Build"], jobs)).toEqual([
		{ workflow: "Required checks", job: "Queue build / Build", step: null, units: ["Queue build / Build"] },
	]);
	expect(requiredCheckFailures(["upstream/project:.github/workflows/ci.yml (Job A)"], [{ name: "Job A" }])).toEqual([]);
	expect(requiredCheckFailures(["ci.yaml (Build, test (linux))"], [...jobs, { name: "test (linux)" }])).toEqual([]);
	expect(requiredCheckFailures(["ci.yml (Build, missing)"], jobs)).toHaveLength(1);
	expect(requiredCheckFailures(["test (Build)"], jobs)).toHaveLength(1);
});

test("a GitHub queue drop requeued between two polls still reports the drop and its reason", async () => {
	const events: string[] = [];
	const report = queueReporter(
		"acme/proj",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => 0,
			warn: () => {},
			fetch: (async (_input, init) => {
				const [event] = JSON.parse(String(init?.body)).events;
				if (!event) return Response.json({});
				events.push(`${event.state} ${event.candidate} ${event.reason ?? "-"}`);
				return Response.json({ rows: {} });
			}) as typeof fetch,
		},
	)!;
	const observe = observeQueue(report, () => {});
	const github = {} as GitHub;
	const old = { id: "R0", reason: "MANUAL", createdAt: "2026-12-01T09:00:00Z" };
	const failed = { id: "R1", reason: "FAILED_CHECKS", createdAt: "2026-12-01T10:30:00Z" };
	const late = { id: "R2", reason: "MANUAL", createdAt: "2026-12-01T10:15:00Z" };
	const merged = { id: "R3", reason: "MERGED", createdAt: "2026-12-01T11:30:00Z" };
	// An old removal, from before the daemon saw the entry, drops nothing.
	observe([pull([old], "2026-12-01T10:00:00Z")], github);
	observe([pull([old, failed], "2026-12-01T11:00:00Z")], github);
	// One shown late, from before the requeue, drops nothing either, nor does a merge.
	observe([pull([old, failed, late, merged], "2026-12-01T11:00:00Z")], github);
	await settled();
	expect(events).toEqual(["testing aaa -", "dropped aaa FAILED_CHECKS", "testing aaa -"]);
});

test("an older candidate's late outcome keeps the newer candidate's queue timing, each post naming the repository's ID", async () => {
	const events: (string | number | null)[][] = [];
	const ids: number[] = [];
	let reads = 0;
	let now = 0;
	const report = queueReporter(
		"acme/proj",
		async () => {
			reads++;
			return 7;
		},
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const body = JSON.parse(String(init?.body));
				ids.push(body.repositoryId);
				const [event] = body.events;
				events.push([event.state, event.candidate, event.durationMs]);
				return Response.json({ rows: {} });
			}) as typeof fetch,
		},
	)!;
	report(1, "aaa", "testing");
	now = 10;
	report(1, "bbb", "testing");
	now = 20;
	report(1, "aaa", "dropped");
	now = 30;
	report(1, "bbb", "landed");
	await settled();
	// Read once, when the first event posted.
	expect(reads).toBe(1);
	expect(ids).toEqual([7, 7, 7, 7]);
	expect(events).toEqual([
		["testing", "aaa", null],
		["testing", "bbb", null],
		["dropped", "aaa", null],
		["landed", "bbb", 20],
	]);
});

test("a failed ID read is read again by the next event", async () => {
	const ids: number[] = [];
	const warnings: string[] = [];
	let reads = 0;
	const report = queueReporter(
		"acme/proj",
		async () => {
			if (++reads === 1) throw new Error("GitHub is down");
			return 7;
		},
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => 0,
			warn: (line) => warnings.push(line),
			fetch: (async (_input, init) => {
				ids.push(JSON.parse(String(init?.body)).repositoryId);
				return Response.json({ rows: {} });
			}) as typeof fetch,
		},
	)!;
	report(1, "aaa", "testing");
	await settled();
	report(1, "aaa", "landed");
	await settled();
	expect(warnings).toEqual(["quest land: posting queue event failed: Error: GitHub is down"]);
	expect(reads).toBe(2);
	expect(ids).toEqual([7]);
});

test("landings the server has not taken stay with the caller, each posted until it is, and a refused one blocks no other", async () => {
	const posts: QueueEvent[] = [];
	const refused = new Set([1, 2]);
	let now = 0;
	const report = queueReporter(
		"Acme/Proj",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const [event] = parseQueue(JSON.parse(String(init?.body))).events;
				if (event!.state === "landed") posts.push(event!);
				return new Response(null, { status: refused.has(event!.number) ? 503 : 200 });
			}) as typeof fetch,
		},
	)!;
	const [candidate, commit] = ["a".repeat(40), "b".repeat(40)];
	report(1, candidate, "testing");
	now = 20;
	const landings = [1, 2, 3].map((number) => report.landed(number, candidate, commit));
	expect(landings[0]).toEqual({
		repository: "acme/proj",
		base: "main",
		number: 1,
		candidate,
		commit,
		state: "landed",
		at: new Date(20).toISOString(),
		durationMs: 20,
		reason: null,
	});
	expect(report.deliver(landings)).toEqual(landings);
	// A pass during the posts starts no second round of them.
	expect(report.deliver(landings)).toEqual(landings);
	await settled();
	expect(posts.splice(0)).toEqual(landings);
	refused.delete(1);
	expect(report.deliver(landings)).toEqual(landings.slice(0, 2));
	await settled();
	refused.clear();
	expect(report.deliver(landings.slice(0, 2))).toEqual([landings[1]!]);
	await settled();
	expect(report.deliver([landings[1]!])).toEqual([]);
	expect(posts.map(({ number }) => number)).toEqual([1, 2, 2]);
});

test("a permanently refused landing is settled and warned once", async () => {
	const warnings: string[] = [];
	const report = queueReporter(
		"acme/proj",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => 0,
			warn: (line) => warnings.push(line),
			fetch: (async () => new Response(null, { status: 422 })) as typeof fetch,
		},
	)!;
	const event = report.landed(1, "a".repeat(40), "b".repeat(40));
	expect(report.deliver([event])).toEqual([event]);
	await settled();
	expect(report.deliver([event])).toEqual([]);
	expect(warnings).toEqual(["quest land: posting queue event refused permanently (HTTP 422)"]);
});

test("a misconfigured ingest server fails at startup", () => {
	const deps = { now: () => 0, warn: () => {}, fetch };
	expect(() => queueReporter("acme/proj", async () => 7, "main", { QUEST_INGEST_TOKEN: "host" }, deps)).toThrow(
		"QUEST_INGEST_TOKEN is set without QUEST_INGEST_URL",
	);
});

test("GitHub snapshots keep test age, refresh without transitions and clear when empty", async () => {
	const snapshots: QueueSnapshot[] = [];
	let now = Date.parse("2026-12-01T11:00:00Z");
	const report = queueReporter(
		"Acme/Proj",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const { snapshot } = parseQueue(JSON.parse(String(init?.body)));
				if (snapshot) snapshots.push(snapshot);
				return Response.json({});
			}) as typeof fetch,
		},
	)!;
	const observe = observeQueue(report, () => {});
	const github = {} as GitHub;
	const entry = { ...pull([], "2026-12-01T10:30:00Z"), headRefOid: "a".repeat(40) };
	observe([entry], github);
	now += 5000;
	observe([entry], github);
	now += 60000;
	observe([entry], github);
	observe([], github);
	await settled();
	expect(snapshots).toHaveLength(3);
	expect(snapshots[0].entries).toEqual([
		{ number: 1, state: "testing", enqueuedAt: "2026-12-01T10:30:00.000Z", testingSince: snapshots[0].at },
	]);
	expect(snapshots[1]).toEqual({ ...snapshots[0], at: new Date(now).toISOString() });
	expect(snapshots[2].entries).toEqual([]);
});

test("a native pick's wait starts at eligibility and resets after a hold", async () => {
	const ages: number[] = [];
	let now = 3_600_000;
	const report = queueReporter(
		"acme/proj",
		async () => 7,
		"main",
		{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
		{
			now: () => now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const snapshot = parseQueue(JSON.parse(String(init?.body))).snapshot!;
				if (snapshot.entries.length) ages.push(Date.parse(snapshot.at) - Date.parse(snapshot.entries[0].enqueuedAt));
				return Response.json({});
			}) as typeof fetch,
		},
	)!;
	const pick = { number: 1, pick: new Date(0).toISOString(), testing: false };
	report.snapshot([pick]);
	now += 60_000;
	report.snapshot([pick]);
	report.snapshot([]);
	now += 3_600_000;
	report.snapshot([pick]);
	await settled();
	expect(ages).toEqual([0, 60_000, 0]);
});

test("a refused token is read again, so a rotation in ingest.json resumes reporting without a restart", async () => {
	const config = tempDir();
	const path = join(config, "quest", "ingest.json");
	mkdirSync(join(config, "quest"));
	const rotate = (token: string) =>
		writeFileSync(path, JSON.stringify({ url: "https://ingest.example", token }), { mode: 0o600 });
	rotate("old");
	const live = { token: "new" };
	const posts: string[] = [];
	let now = 0;
	const report = queueReporter(
		"acme/proj",
		async () => 7,
		"main",
		{ XDG_CONFIG_HOME: config, HOME: config },
		{
			now: () => now,
			warn: () => {},
			fetch: (async (_input, init) => {
				const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
				const [event] = JSON.parse(String(init?.body)).events;
				posts.push(`${token} ${event.state} ${event.candidate}`);
				return new Response(null, { status: token === live.token ? 200 : 401 });
			}) as typeof fetch,
		},
	)!;
	const say = async (...args: Parameters<typeof report>) => {
		report(...args);
		await settled();
		return posts.splice(0);
	};
	expect(await say(1, "aaa", "testing")).toEqual(["old testing aaa"]);
	// Unchanged, it waits a minute, then two, before asking again.
	expect(await say(1, "aaa", "landed")).toEqual([]);
	now += IDLE_DELAY;
	expect(await say(1, "bbb", "testing")).toEqual(["old testing bbb"]);
	now += IDLE_DELAY;
	expect(await say(1, "bbb", "landed")).toEqual([]);
	// A file caught mid-write changes nothing; a new token is used at once.
	writeFileSync(path, "{");
	expect(await say(1, "bbb", "landed")).toEqual([]);
	rotate("new");
	expect(await say(2, "ccc", "testing")).toEqual(["new testing ccc"]);
	// Rotated between two posts, the refused one is sent again with the new token, losing nothing.
	live.token = "newer";
	rotate("newer");
	expect(await say(2, "ccc", "landed")).toEqual(["new landed ccc", "newer landed ccc"]);
});
