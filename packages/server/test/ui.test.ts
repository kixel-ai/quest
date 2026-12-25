import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	ENDED_EXPERIMENTS,
	EXPERIMENTS,
	type Experiment,
	HOST_METRICS_LIMITS,
	type HostGateRun,
	type HostMetricsUpload,
	TASK_CACHE_EVENTS_LIMIT,
	TASK_CACHE_EVENTS_PATH,
} from "@kixel-ai/quest-core";
import { pages } from "../dashboards/pages";
import { parameters, type QueryId, queries } from "../dashboards/queries";
import { ingestTokens } from "../src/auth";
import { STALE_MINUTES } from "../src/health";
import { routes } from "../src/main";
import { type Connection, exec, insert, rows, send } from "../src/shared/clickhouse";
import { concurrent, sharedClickHouse } from "./clickhouse";
import {
	admit,
	breakage,
	DAY,
	finding,
	iso,
	pricingCodes,
	pull,
	repositoryId,
	reviewRun,
	round,
	session,
	sha,
	snapshot,
} from "./seed";
import { CANONICAL } from "./wire";

/** Every stream ui_ingestion_health reports, as the stream freshness table lists them with none arrived: never-seen
 * streams by name, then the admitted repositories. */
const STREAMS = [
	"alerts",
	"breakage_reports",
	"cache_savings",
	"ci_runs",
	"ci_stages",
	"decisions",
	"host_gate_runs",
	"pulls",
	"quest_trees",
	"queue_events",
	"queue_snapshots",
	"review_runs",
	"sessions",
	"workflow_jobs",
	"workflow_runs",
	"app_repositories",
];

let db: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
let eventAt: number | undefined;
const cacheToken = "cache-test-token";
const HOST_TOKEN = "host-metrics-test-token";
const SECOND_HOST_TOKEN = "second-host-metrics-test-token";
const postCacheEvent = (body: unknown, token = cacheToken, path = TASK_CACHE_EVENTS_PATH) =>
	fetch(new URL(path, server.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});

/** Run the same filters and defaults the dashboard binds. */
async function data(id: QueryId, query = "") {
	const response = await send(reader, queries[id].sql, {
		...parameters(new URLSearchParams(query)),
		default_format: "JSONCompact",
		wait_end_of_query: "1",
	});
	const text = await response.text();
	expect(response.status, `${id}: ${text}`).toBe(200);
	const body = JSON.parse(text) as {
		meta: { name: string }[];
		data: unknown[][];
	};
	return {
		rows: body.data.map((row) => Object.fromEntries(body.meta.map(({ name }, i) => [name, row[i]]))),
	};
}

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	// Every repository a test's breakages name, as the App's seed admits them.
	await admit(
		db,
		...["kixel-ai/quest", "kixel-ai/other", "cost/lifetime", "cost/edges", "cost/spanning"],
		...["example/paged", "example/rules", "example/month", "example/edges", "example/stale"],
	);
	reader = clickhouse.reader;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: clickhouse.reader, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(
					[
						`dev:1@ops-fixture=${new Bun.CryptoHasher("sha256").update(HOST_TOKEN).digest("hex")}`,
						`second:2@ops-fixture=${new Bun.CryptoHasher("sha256").update(SECOND_HOST_TOKEN).digest("hex")}`,
					].join(","),
				),
				taskCacheTokens: [createHash("sha256").update(cacheToken).digest()],
				oidc: null,
				now: () => eventAt ?? Date.now(),
			},
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
});

test("every panel's query handles an empty store", async () => {
	// The totals are one row each, each daily count chart lists the window's 8 dates (7 days back to today), and stream
	// freshness lists every stream.
	const totals = ["pulse", "health", "attribution"];
	const filled = ["spend", "escapes", "rework", "queue"];
	await concurrent(Object.keys(queries) as QueryId[], 4, async (id) => {
		const result = await data(id, id.startsWith("pr") && id !== "prCost" && id !== "prReviews" ? "?repo=x&pr=1" : "");
		const expected = totals.includes(id) ? 1 : filled.includes(id) ? 8 : id === "ingestion" ? STREAMS.length : 0;
		expect(result.rows.length, id).toBe(expected);
	});
	// Only the admitted repositories have arrived, so every other stream reads as empty rather than missing.
	const streams = (await data("ingestion")).rows.map(({ stream, status, events, latest_at }) => [
		stream,
		status,
		events,
		latest_at !== null,
	]);
	expect(streams).toEqual(
		STREAMS.map((stream) =>
			stream === "app_repositories" ? [stream, "fresh", 10, true] : [stream, "never-seen", 0, false],
		),
	);
	expect((await data("health")).rows).toEqual([
		{ active_hosts: 0, quiet_hosts: 0, missing_streams: STREAMS.length - 1 },
	]);
});

test("remote cache events roll up by UTC day and show weighted hit rates and saved time on the caches dashboard", async () => {
	const repo = "kixel-ai/quest";
	const event = {
		repository: repo,
		authenticated: true,
		units: [
			{ task: "check", seconds: 12.5 },
			{ task: "check", seconds: null },
			{ task: "check", seconds: 0 },
			{ task: "test", seconds: null },
		],
	};
	const post = postCacheEvent;
	expect((await post(event, "wrong")).status).toBe(401);
	expect((await post(event, cacheToken, "/ingest/records")).status).toBe(401);
	expect((await post({ ...event, authenticated: undefined })).status).toBe(400);
	expect((await post({ ...event, authenticated: "false" })).status).toBe(400);
	expect((await post({ ...event, units: [...event.units, { task: "bad", seconds: -1 }] })).status).toBe(400);
	expect((await post("x".repeat(TASK_CACHE_EVENTS_LIMIT))).status).toBe(413);

	const now = Date.now();
	try {
		eventAt = now - 2 * DAY;
		expect((await post({ ...event, units: [{ task: "check", seconds: 5 }] })).status).toBe(204);
		eventAt = now;
		const posts = await Promise.all([
			post(event),
			post({ ...event, repository: "moq-dev/moq", units: [{ task: "check", seconds: 900 }] }),
			post({ ...event, units: [{ task: "build", seconds: null }] }),
			post({
				...event,
				authenticated: false,
				units: Array.from({ length: 30 }, () => ({ task: "check", seconds: null })),
			}),
			...Array.from({ length: 19 }, () => post({ ...event, units: [{ task: "test", seconds: null }] })),
		]);
		expect(posts.map((response) => response.status)).toEqual(Array(23).fill(204));
	} finally {
		eventAt = undefined;
	}
	await exec(db, "OPTIMIZE TABLE task_cache_events FINAL");
	expect(
		await rows(
			db,
			`SELECT day, lookups, hits, saved_seconds FROM ui_task_cache WHERE days = 7
				AND repository = '${repo}' AND task = 'check' AND authenticated ORDER BY day`,
		),
	).toEqual([
		{ day: iso(now - 2 * DAY).slice(0, 10), lookups: 1, hits: 1, saved_seconds: 5 },
		{ day: iso(now).slice(0, 10), lookups: 3, hits: 2, saved_seconds: 12.5 },
	]);
	const filter = "?repo=kixel-ai%2Fquest";
	const tasks = await data("taskCacheTasks", filter);
	expect(tasks.rows).toEqual([
		{
			repository: repo,
			task: "test",
			lookups: 20,
			hits: 0,
			hit_pct: 0,
			estimated_wall_seconds_saved: 0,
			status: "Low hit rate",
		},
		{
			repository: repo,
			task: "check",
			lookups: 4,
			hits: 3,
			hit_pct: 75,
			estimated_wall_seconds_saved: 17.5,
			status: "",
		},
		{
			repository: repo,
			task: "build",
			lookups: 1,
			hits: 0,
			hit_pct: 0,
			estimated_wall_seconds_saved: 0,
			status: "",
		},
	]);
	expect((await data("taskCacheRepos", filter)).rows).toEqual([
		{ repository: repo, lookups: 25, hits: 3, hit_pct: 12, estimated_wall_seconds_saved: 17.5 },
	]);
	expect((await data("taskCacheRepos", `${filter}&days=1`)).rows[0]).toMatchObject({
		lookups: 24,
		hits: 2,
		estimated_wall_seconds_saved: 12.5,
	});
	expect((await data("taskCacheTasks", `${filter}&lookups=authenticated`)).rows).toEqual(tasks.rows);
	const all = `${filter}&lookups=all`;
	expect((await data("taskCacheRepos", all)).rows).toEqual([
		{ repository: repo, lookups: 55, hits: 3, hit_pct: 300 / 55, estimated_wall_seconds_saved: 17.5 },
	]);
	const allTasks = await data("taskCacheTasks", all);
	expect(allTasks.rows[0]).toEqual(tasks.rows[0]);
	expect(allTasks.rows[1]).toEqual({
		repository: repo,
		task: "check",
		lookups: 34,
		hits: 3,
		hit_pct: 300 / 34,
		estimated_wall_seconds_saved: 17.5,
		status: "",
	});
});

test("anonymous remote cache events attribute proved pairs and share one bucket for unknown misses", async () => {
	const repository = "kixel-ai/cache-attribution";
	const hour = Math.floor((Date.now() - 12 * 3_600_000) / 3_600_000) * 3600;
	const post = async (
		repository: string,
		authenticated: boolean,
		units: { task: string; seconds: number | null }[],
	) => {
		const response = await postCacheEvent({ repository, authenticated, units });
		expect(response.status).toBe(204);
	};
	try {
		eventAt = hour * 1000;
		await post(repository, true, [{ task: "check", seconds: 5 }]);
		await post("kixel-ai/other-cache", true, [{ task: "build", seconds: null }]);
		await Promise.all([
			post(repository, false, [
				{ task: "check", seconds: null },
				{ task: "build", seconds: null },
				{ task: "lint", seconds: null },
				{ task: "lint", seconds: 2 },
			]),
			post("kixel-ai/arbitrary-repo", false, [{ task: "check", seconds: null }]),
		]);
		await post(repository, false, [
			{ task: "lint", seconds: null },
			{ task: "arbitrary-task", seconds: null },
		]);
		await post("kixel-ai/arbitrary-repo", false, [{ task: "lint", seconds: null }]);
		await post("kixel-ai/another-repo", false, [{ task: "test", seconds: 0 }]);
	} finally {
		eventAt = undefined;
	}
	await exec(db, "OPTIMIZE TABLE task_cache_events FINAL");
	expect(
		await rows(
			db,
			`SELECT repository, task, requests, lookups, hits, saved_seconds FROM task_cache_events
		WHERE NOT authenticated AND hour = toDateTime(${hour}) ORDER BY repository, task`,
		),
	).toEqual([
		{ repository: "Unattributed", task: "Unattributed", requests: 4, lookups: 4, hits: 0, saved_seconds: 0 },
		{ repository: "kixel-ai/another-repo", task: "test", requests: 1, lookups: 1, hits: 1, saved_seconds: 0 },
		{ repository, task: "check", requests: 1, lookups: 1, hits: 0, saved_seconds: 0 },
		{ repository, task: "lint", requests: 2, lookups: 3, hits: 1, saved_seconds: 2 },
	]);
	const all = "?lookups=all";
	const total = { repository: "Unattributed", lookups: 4, hits: 0, hit_pct: 0, estimated_wall_seconds_saved: 0 };
	expect((await data("taskCacheRepos", all)).rows).toContainEqual(total);
	expect((await data("taskCacheTasks", all)).rows).toContainEqual({ ...total, task: "Unattributed", status: "" });
	expect((await data("taskCacheRepos")).rows.some((row) => row.repository === total.repository)).toBe(false);
	const filter = `?repo=${encodeURIComponent(repository)}&lookups=all`;
	expect((await data("taskCacheRepos", filter)).rows).toEqual([
		{ repository, lookups: 5, hits: 2, hit_pct: 40, estimated_wall_seconds_saved: 7 },
	]);
	expect((await data("taskCacheTasks", filter)).rows).toContainEqual({
		repository,
		task: "lint",
		lookups: 3,
		hits: 1,
		hit_pct: 100 / 3,
		estimated_wall_seconds_saved: 2,
		status: "",
	});
	expect(
		(await data("taskCacheTasks", `?repo=${encodeURIComponent(repository)}`)).rows.map(({ task }) => task),
	).toEqual(["check"]);
});

test("panels agree with a seeded cross-repository fix, a partial review, and queue/CI samples", async () => {
	const repository = "kixel-ai/quest";
	const now = Date.now(),
		at = iso(now - 3600000),
		quest = "quest/m0/a.md";
	const seed = snapshot(repository, 2, now, [{ path: quest, state: "waiting", waits: ["choose"] }]);
	const past = snapshot(repository, 1, now - 8 * DAY, [{ path: quest }, { path: "quest/m0/b.md" }]);
	await insert(db, "quest_trees", [past.tree, seed.tree]);
	await insert(db, "quest_snapshots", [...past.quests, ...seed.quests]);
	await insert(db, "sessions", [
		session({ pulls: [1], quest, cost: 3, start: at, model: "writer" }),
		session({ session: "fix", repository: "kixel-ai/other", pulls: [2], cost: 2, start: at }),
		session({ session: "unclaimed", cost: 1, start: at }),
		session({ session: "review", harness: "codex", role: "reviewing", cost: 1, pulls: [1], start: at }),
	]);
	await insert(db, "pulls", [
		pull({ number: 1, quest, state: "merged", merged_at: at }),
		pull({
			repository: "kixel-ai/other",
			number: 2,
			state: "merged",
			merged_at: at,
			body: `This reverts commit ${sha(1)}`,
		}),
		pull({ number: 3, quest, waits: ["review"] }),
		pull({ number: 4, state: "merged", merged_at: iso(now - 50 * DAY) }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ fix_repository: "kixel-ai/other", found: "reviewer", reviewer: "seat", at }),
		breakage({ culprit: 4, incident: "old", fix: 5, at: iso(now - 45 * DAY) }),
	]);
	const disputes = JSON.stringify([{ finding: 1, seat: "writer", ruling: "refuted" }]);
	await insert(db, "review_runs", [reviewRun({ disputes })]);
	await insert(db, "review_rounds", [round({ session: "review", seat: "shadow", findings: 1 })]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 1, harness: "codex", session: "review", round: 1, finding: 1, outcome: "fixed" },
	]);
	await insert(
		db,
		"queue_events",
		["testing", "landed", "dropped"].map((state, i) => ({
			repository,
			base: "main",
			number: i + 1,
			candidate: sha(i),
			state,
			at,
			duration_ms: i === 0 ? 3000 : null,
			reason: i === 2 ? "failed" : null,
		})),
	);
	await insert(
		db,
		"benchmarks",
		[10, 12].map((value, i) => ({
			repository,
			branch: "main",
			commit: sha(i),
			run_id: i + 1,
			attempt: 1,
			at: iso(now - (2 - i) * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value,
		})),
	);
	// Another job's sample between them, on another machine, which the change leaves out.
	await insert(db, "benchmarks", [
		{
			repository,
			branch: "main",
			commit: sha(0),
			run_id: 1,
			attempt: 1,
			job: "windows-ARM64",
			at: iso(now - 1.5 * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value: 100,
		},
	]);
	await insert(db, "host_metrics", [
		{ host: "build", hour: at, cores: 2, cpu_ms: 3600000, gate_runs: 2, gate_queue_ms: 400 },
	]);
	await insert(db, "quota_samples", [
		{ host: "build", person: "dev", resource: "core", at, limit: 5000, used: 1250, reset: at },
	]);
	const filter = "?repo=kixel-ai%2Fquest&days=1";
	const measured = (await data("prBenchmark", `${filter}&pr=1`)).rows;
	expect(measured).toHaveLength(1);
	expect(measured[0]).toMatchObject({
		number: 1,
		risk_tier: "medium",
		risk_reason: "touches the CLI",
		sessions: 2,
		sessions_without_turns: 2,
	});
	const reviews = (await data("prRounds", `${filter}&pr=1`)).rows;
	expect(reviews).toHaveLength(1);
	expect(reviews[0]).toMatchObject({ seat: "shadow", model: "gpt", score: 8, findings: 1 });
	expect(reviews[0]).not.toHaveProperty("notes");
	expect((await data("prRounds", `${filter}&pr=3`)).rows).toEqual([]);
	expect((await data("prReviews", filter)).rows).toEqual([expect.objectContaining({ number: 1, seat: "shadow" })]);
	expect((await data("prDisputes", `${filter}&pr=1`)).rows).toEqual([
		expect.objectContaining({ head: sha(1), tier: "medium", disputes }),
	]);
	expect((await data("prDisputes", `${filter}&pr=3`)).rows).toEqual([]);
	expect((await data("prSpend", `${filter}&pr=1`)).rows).toEqual([
		expect.objectContaining({ total_usd: 6, fix_usd: 2, pr_url: "https://github.com/kixel-ai/quest/pull/1" }),
	]);
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 5,
		escaped_bugs: 1,
		open_waiting_items: 2,
	});
	expect((await data("milestones", filter)).rows[0]).toMatchObject({ progress_pct: 50 });
	// Charts read oldest first, so the latest day is last.
	expect((await data("burndown", filter)).rows.at(-1)).toMatchObject({ open_quests: 1 });
	expect((await data("quests", `${filter}&state=ready`)).rows).toEqual([]);
	expect((await data("quests", `${filter}&milestone=m0&state=claimed`)).rows[0]?.quest_url).toContain(quest);
	expect((await data("claims", filter)).rows[0]?.claim_url).toContain("/pull/3");
	expect((await data("pulls", filter)).rows[0]?.waiting).toBe(1);
	// Daily count charts fill the window's quiet days with zeros.
	const day = (rows: Record<string, unknown>[], key: string) => rows.filter((row) => Number(row[key]) !== 0);
	const spend = (await data("spend", filter)).rows;
	expect(spend.length).toBeGreaterThanOrEqual(2);
	expect(day(spend, "attributed_usd")).toEqual([expect.objectContaining({ attributed_usd: 4, unclaimed_usd: 1 })]);
	expect((await data("breakdown", `${filter}&dimension=role`)).rows).toContainEqual(
		expect.objectContaining({ series: "implementing", spend_usd: 4 }),
	);
	expect((await data("models")).rows).toContainEqual(
		expect.objectContaining({ model: "writer", rounds_per_pull: 0, escape_pct: null }),
	);
	// The retired shadow seat stays out of reviewer ROI.
	expect((await data("reviewers", filter)).rows).toEqual([]);
	for (const id of ["prCost", "questCost"] as const)
		expect((await data(id, filter)).rows[0]).toMatchObject({ total_usd: 6, fix_usd: 2 });
	expect(day((await data("escapes", filter)).rows, "escaped_bugs")).toEqual([
		expect.objectContaining({ escaped_bugs: 1 }),
	]);
	expect((await data("culprits", filter)).rows[0]).toMatchObject({
		model: "writer",
		risk_tier: "medium",
		culprit_pct: 100,
	});
	expect((await data("finders", filter)).rows[0]?.reviewer).toBe("seat");
	expect(day((await data("rework", "?repo=kixel-ai%2Fother")).rows, "fixes")).toEqual([
		expect.objectContaining({ fixes: 1, reverts: 1 }),
	]);
	expect((await data("bugs", filter)).rows[0]).toMatchObject({
		culprit_url: "https://github.com/kixel-ai/quest/pull/1",
		fix_url: "https://github.com/kixel-ai/other/pull/2",
	});
	expect((await data("prBugs", `${filter}&pr=4`)).rows).toEqual([expect.objectContaining({ incident: "old" })]);
	// A fixing PR's detail lists the breakage it fixed, across repositories.
	expect((await data("prBugs", "?repo=kixel-ai%2Fother&pr=2")).rows).toEqual([
		expect.objectContaining({ culprit_url: "https://github.com/kixel-ai/quest/pull/1" }),
	]);
	expect(day((await data("queue", filter)).rows, "landed")).toEqual([
		expect.objectContaining({ landed: 1, dropped: 1 }),
	]);
	// The first observed transition was into testing, so its duration has no known previous state.
	expect((await data("queueWait", filter)).rows).toEqual([]);
	await insert(db, "queue_events", [
		{ repository, base: "main", number: 1, candidate: sha(0), state: "queued", at: iso(Date.parse(at) - 3000) },
		{
			repository,
			base: "main",
			number: 1,
			candidate: sha(0),
			state: "landed",
			at: iso(Date.parse(at) + 5000),
			duration_ms: 5000,
		},
	]);
	expect((await data("queueWait", filter)).rows).toEqual([
		expect.objectContaining({ p50_wait_ms: 3000, p95_wait_ms: 3000, max_wait_ms: 3000 }),
	]);
	expect((await data("queueBuild", filter)).rows).toEqual([
		expect.objectContaining({ p50_build_ms: 5000, p95_build_ms: 5000, max_build_ms: 5000 }),
	]);
	expect((await data("drops", filter)).rows[0]?.reason).toBe("failed");
	expect((await data("benchmarks", filter)).rows[0]?.change_pct).toBe(20);
	expect((await data("hosts", "?host=build")).rows).toEqual([expect.objectContaining({ cpu_pct: 50 })]);
	expect((await data("hostQueueWaits", "?host=build")).rows).toEqual([
		expect.objectContaining({ gate_queue_ms_per_run: 200 }),
	]);
	expect((await data("quota", "?host=build")).rows).toEqual([expect.objectContaining({ remaining_pct: 75 })]);
	expect((await data("quests", "?repo=%27%20OR%201%3D1")).rows).toEqual([]);
});

test("lifetime prices preserve partial PR, quest, model and reviewer shares", async () => {
	const repository = "cost/lifetime";
	const quest = "quest/m0/original.md";
	const fallback = "quest/m0/unmatched.md";
	const model = "partially-priced";
	await insert(db, "pulls", [pull({ repository, number: 1, quest }), pull({ repository, number: 2 })]);
	await insert(db, "sessions", [
		session({ repository, session: "original", pulls: [1], cost: 4 }),
		session({
			repository,
			session: "partial",
			harness: "codex",
			model,
			pulls: [2, 3],
			quest: fallback,
			cost: 6,
			complete: false,
		}),
	]);
	await insert(
		db,
		"breakage_reports",
		[1, 4].map((culprit) => breakage({ repository, culprit, fix_repository: repository, fix: 2 })),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 2, session: "partial", model, findings: 1 }),
		round({ repository, number: 3, session: "partial", model }),
		round({ repository, number: 3, session: "missing", model }),
	]);
	await insert(db, "review_findings", [finding({ repository, number: 2, session: "partial" })]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 2, harness: "codex", session: "partial", round: 1, finding: 1, outcome: "fixed" },
	]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	const prs = (await data("prCost", filter)).rows;
	const quests = (await data("questCost", filter)).rows;
	const original = {
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 1.5,
		fix_usd_complete: false,
		total_usd: 5.5,
		total_usd_complete: false,
	};
	expect(prs.find((r) => r.number === 1)).toMatchObject(original);
	expect(quests.find((r) => r.quest === quest)).toMatchObject(original);
	expect(prs.find((r) => r.number === 2)).toMatchObject({
		spend_usd: 3,
		spend_usd_complete: false,
		fix_usd: 0,
		fix_usd_complete: true,
	});
	expect(quests.find((r) => r.quest === fallback)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		total_usd_complete: false,
	});
	expect((await data("models")).rows.find((r) => r.model === model)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
	});
	const reviews = (await data("reviewers", filter)).rows;
	expect(reviews.find((r) => r.size === "M")).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		per_pr_usd: 3,
		per_fix_usd: 6,
	});
	expect(reviews.find((r) => r.size === null)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		per_fix_usd: null,
	});
});

test("unrecorded spend is a lower bound, reviewers carry their sub-agents, and quiet days plot as zero", async () => {
	const repository = "cost/edges";
	await insert(
		db,
		"pulls",
		[1, 2, 4].map((number) => pull({ repository, number })),
	);
	await insert(db, "sessions", [
		session({ repository, session: "culprit", pulls: [1], cost: 2 }),
		session({ repository, session: "fix", pulls: [4], cost: 1 }),
		session({ repository, session: "reviewer", harness: "codex", role: "reviewing", pulls: [1], cost: 1 }),
		session({ repository, session: "child", harness: "codex", parent: "reviewer", role: "reviewing", cost: 2 }),
		// A reviewer's child working on another PR is not the seat's spend.
		session({ repository, session: "elsewhere", harness: "codex", parent: "reviewer", pulls: [9], cost: 4 }),
		...[3, 1].map((ago) =>
			session({
				repository,
				session: `quiet-${ago}`,
				harness: "quiet",
				cost: 5,
				start: iso(Date.now() - ago * DAY),
			}),
		),
	]);
	// Fix 2 has no sessions on record yet; culprit 3 is known only through fix 4.
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 2 }),
		breakage({ repository, culprit: 3, fix_repository: repository, fix: 4 }),
	]);
	await insert(db, "review_rounds", [round({ repository, number: 1, session: "reviewer" })]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	const prs = (await data("prCost", filter)).rows;
	expect(prs.find((r) => r.number === 1)).toMatchObject({
		spend_usd_complete: true,
		fix_usd: 0,
		fix_usd_complete: false,
	});
	expect(prs.find((r) => r.number === 3)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		fix_usd: 1,
		fix_usd_complete: true,
	});
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ spend_usd: 3, spend_usd_complete: true }),
	]);
	const quiet = await data("breakdown", `${filter}&dimension=harness`);
	expect(quiet.rows.filter((row) => row.series === "quiet").map((row) => row.spend_usd)).toEqual([5, 0, 5]);
});

test("a reviewer session spanning PRs charges each sub-agent once", async () => {
	const repository = "cost/spanning";
	const reviewing = { repository, harness: "codex", parent: "spanning", role: "reviewing" };
	await insert(db, "sessions", [
		session({ repository, session: "spanning", harness: "codex", role: "reviewing", pulls: [1, 2], cost: 3 }),
		// One PR's child splits over that PR's one round; an unscoped child over all three.
		session({ ...reviewing, session: "first", pulls: [1], cost: 4 }),
		session({ ...reviewing, session: "anywhere", cost: 6 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "spanning" }),
		round({ repository, number: 2, session: "spanning" }),
		round({ repository, number: 2, session: "spanning", round: 2 }),
	]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ prs: 2, spend_usd: 13, spend_usd_complete: true }),
	]);
});

test("milestone panels sort milestones in path order, numbers by value", async () => {
	const repository = "example/milestones";
	const milestones = ["m10", "m9", "backlog", "0.23.0", "0.22.x", "0.3.0"];
	const tree = snapshot(
		repository,
		1,
		Date.now(),
		milestones.map((milestone) => ({ path: `quest/${milestone}/a.md`, milestone })),
	);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	const sorted = ["0.3.0", "0.22.x", "0.23.0", "backlog", "m9", "m10"];
	for (const id of ["milestones", "quests"] as const)
		expect((await data(id, "?repo=example%2Fmilestones")).rows.map((row) => row.milestone)).toEqual(sorted);
});

test("landing, escape, claim, waiting, spend and tier rules", async () => {
	const repository = "example/rules";
	const now = Date.now();
	const tree = snapshot(repository, 1, now, [
		{ path: "quest/m0/branch#1.md" },
		{ path: "quest/m0/pr.md" },
		{ path: "quest/m0/live.md", state: "waiting", waits: ["now"] },
	]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: repositoryId(repository),
			head_ref: "quest/m0/branch#1",
			head_sha: sha(2),
			version: 1,
		},
	]);
	const at = iso(now - 3_600_000);
	await insert(db, "pulls", [
		// Closed by the merge queue after it landed the PR on the base itself.
		pull({ repository, number: 1, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 2, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 3, quest: "quest/m0/pr.md" }),
	]);
	await insert(db, "queue_events", [
		{
			repository,
			base: "main",
			number: 1,
			candidate: sha(1),
			state: "landed",
			at,
			duration_ms: null,
			reason: null,
		},
	]);
	await insert(db, "queue_landings", [
		{ repository, repository_id: repositoryId(repository), base: "main", number: 1, candidate: sha(1), at },
	]);
	// The queue landed PR 1's head as a base merge it prepared, so no review names that head.
	await insert(db, "review_runs", [reviewRun({ repository, number: 1, head: sha(9), tier: "high" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: at, fix_repository: repository, fix: 4, at }),
		// Found before the queue landed it, which GitHub's missing merge time cannot show.
		breakage({
			repository,
			culprit: 1,
			culprit_merged: null,
			fix_repository: repository,
			fix: 7,
			at: iso(now - 7_200_000),
		}),
		breakage({
			repository,
			culprit: 5,
			culprit_merged: at,
			fix_repository: repository,
			fix: 6,
			at: iso(now - 7_200_000),
		}),
	]);
	const part = (model: string, cost: number, complete: boolean) => ({
		model,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete,
	});
	await insert(db, "sessions", [
		// $3 on a, an unpriced request on b, and $2 no recorded model explains.
		session({
			session: "split",
			unpriced_codes: pricingCodes,
			repository,
			pulls: [1],
			start: at,
			cost: 5,
			complete: false,
			models: [part("a", 3, true), part("b", 0, false)],
		}),
		session({
			session: "other",
			repository,
			start: at,
			cost: 1,
			complete: false,
			models: [part("a", 1, false), part("free", 0, true)],
		}),
	]);
	const filter = "?repo=example%2Frules&days=1";
	const counts = { ...Object.fromEntries(pricingCodes.map((code) => [code, 1])), unspecified: 1 };
	for (const report of ["spend", "attribution"] as const)
		expect((await data(report, filter)).rows).toContainEqual(
			expect.objectContaining({ incomplete_sessions: 2, incomplete_reasons: counts }),
		);
	expect(await rows(reader, pages["models/spend"].prices)).toContainEqual(expect.objectContaining({ r: repository }));
	const escapes = await rows<{ r: string; f: number }>(
		reader,
		"SELECT repository r, fix f FROM ui_bugs WHERE days = 1",
	);
	expect(escapes.filter((row) => row.r === repository)).toEqual([expect.objectContaining({ f: 4 })]);
	expect(await rows(reader, pages["models/spend"].costs)).toContainEqual(
		expect.objectContaining({ r: repository, n: 1, a: 5 }),
	);
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 6,
		incomplete_sessions: 2,
		escaped_bugs: 1,
		open_waiting_items: 1,
	});
	const branch = (await data("quests", filter)).rows.find((row) => String(row.claim_url).includes("/tree/"));
	expect(branch?.quest_url).toEndWith("/quest/m0/branch%231.md");
	expect((await data("claims", filter)).rows.map((row) => [row.quest, row.claim_url])).toEqual([
		["quest/m0/branch#1.md", "https://github.com/example/rules/tree/quest/m0/branch%231"],
		["quest/m0/pr.md", "https://github.com/example/rules/pull/3"],
	]);
	const models = (await data("breakdown", `${filter}&dimension=model`)).rows;
	expect(models.map((row) => [row.series, row.sessions, row.spend_usd, row.incomplete_costs])).toEqual([
		["a", 2, 4, 1],
		["b", 1, 0, 1],
		["free", 1, 0, 0],
		[null, 1, 2, 0],
	]);
	expect(models.filter((row) => row.series === null).map((row) => row.spend_usd)).toEqual([2]);
	expect((await data("breakdown", filter)).rows).toEqual([
		expect.objectContaining({ series: repository, sessions: 2, spend_usd: 6, incomplete_costs: 2 }),
	]);
	expect((await data("culprits", filter)).rows).toEqual([
		expect.objectContaining({ risk_tier: null, merged_prs: 1, culprits: 1 }),
	]);
});

test("the monthly benchmark range rolls up by day while shorter windows keep per-run series", async () => {
	const repository = "example/month";
	const latest = new Date(Date.now() - 60_000).toISOString();
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', leftPad(toString(number), 40, '0'), number, 1,
			parseDateTime64BestEffort('${latest}', 3, 'UTC') - toIntervalDay(intDiv(number, 20)),
			toString(number % 10), 'latency', 'ms', intDiv(number % 20, 10)
		FROM numbers(560)`,
	);
	const filter = "?repo=example%2Fmonth&days=";
	const daily = await data("benchmarks", `${filter}30`);
	expect(daily.rows).toHaveLength(28 * 10);
	for (const row of daily.rows) expect(row).toMatchObject({ minimum: 0, value: 0.5, maximum: 1, change_pct: null });
	const trend = await data("benchmarkTrend", `${filter}30`);
	expect(trend.rows).toHaveLength(28 * 10);
	for (const row of trend.rows) expect(row).toMatchObject({ value: 0.5 });
	for (const days of [1, 7]) {
		const runs = await data("benchmarks", filter + days);
		expect(runs.rows.filter((row) => String(row.at).startsWith(latest.slice(0, 10)))).toHaveLength(20);
		expect(runs.rows[0]).toHaveProperty("change_pct");
		// Runs sharing a time chart as their mean, giving one point per series and time.
		const points = await data("benchmarkTrend", filter + days);
		const keys = points.rows.map((row) => JSON.stringify([row.at, row.benchmark]));
		expect(new Set(keys).size).toBe(keys.length);
	}
});

test("quest spend retains only the unmatched PR shares, windows exclude future runs, and CRLF reverts count", async () => {
	const repository = "example/edges";
	const recorded = "quest/m0/recorded.md";
	const claimed = "quest/m0/claimed.md";
	const ambiguous = ["quest/m0/candidate-a.md", "quest/m0/candidate-b.md"];
	const at = iso(Date.now() - 3600000);
	await insert(db, "sessions", [
		session({ repository, session: "split-quest", quest: recorded, pulls: [1, 2], cost: 8, start: at }),
		session({ repository, session: "same-quest", quest: recorded, pulls: [2], cost: 0 }),
		session({ repository, session: "followup", pulls: [3], cost: 3, complete: false }),
		session({ repository, session: "ambiguous-followup", pulls: [6], cost: 2 }),
		...ambiguous.map((quest) => session({ repository, session: quest, quest, pulls: [5], cost: 1 })),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 2, fix_repository: repository, fix: 3, at }),
		breakage({ repository, culprit: 5, fix_repository: repository, fix: 6, at }),
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 8, at: iso(Date.now() + DAY) }),
		breakage({ repository, culprit: 9, fix_repository: repository, fix: 1, at: iso(Date.now() + DAY) }),
	]);
	const now = Date.now();
	const midnight = Math.floor(now / DAY) * DAY;
	const first = snapshot(repository, 1, midnight, [{ path: claimed }]);
	const last = snapshot(repository, 2, Math.max(now, midnight + 1), [{ path: claimed }, { path: recorded }]);
	await insert(db, "quest_trees", [first.tree, last.tree]);
	await insert(db, "quest_snapshots", [...first.quests, ...last.quests]);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			quest: claimed,
			state: "merged",
			merged_at: at,
			body: "reverts example/edges#9\r\n\r\nDetails",
		}),
	]);
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', repeat('0',40), 1, 1, now64(3) + INTERVAL 1 HOUR, 'future', 'time', 'ms', 1`,
	);
	const query = `?repo=${encodeURIComponent(repository)}`;
	const burndown = await data("burndown", query);
	// The day's last push sets its count.
	expect(burndown.rows[0]?.open_quests).toBe(2);
	expect((await data("culprits", query)).rows[0]?.culprits).toBe(0);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.fixes), 0)).toBe(0);
	const costs = (await data("questCost", query)).rows;
	expect(costs.find((r) => r.quest === claimed)).toMatchObject({ spend_usd: 4, total_usd: 4 });
	for (const quest of ambiguous)
		expect(costs.find((r) => r.quest === quest)).toMatchObject({
			spend_usd: 1,
			spend_usd_complete: true,
			fix_usd: 0,
			fix_usd_complete: false,
			total_usd_complete: false,
		});
	expect(costs.find((r) => r.quest === recorded)).toMatchObject({
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 3,
		fix_usd_complete: false,
		total_usd: 7,
		total_usd_complete: false,
	});
	for (const days of [1, 7, 30]) expect((await data("benchmarks", `${query}&days=${days}`)).rows).toEqual([]);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.reverts), 0)).toBe(1);
});

test("30-day operations panels roll up hourly samples within each UTC day", async () => {
	const host = "daily-test";
	const midnight = Date.parse(`${new Date(Date.now() - DAY).toISOString().slice(0, 10)}T00:00:00Z`);
	const hours = [iso(midnight + 3_600_000), iso(midnight + 7_200_000)];
	const sample = iso(midnight + 7_200_000 + 15 * 60_000);
	await insert(
		db,
		"host_metrics",
		hours.map((hour, i) => ({
			host,
			hour,
			cores: 2,
			cpu_ms: i * 7_200_000,
			memory_bytes: 100,
			memory_avg_bytes: i * 80,
			gate_runs: i ? 3 : 1,
			gate_queue_ms: i ? 120 : 80,
			admit_waits: i,
			admit_wait_ms: i * 50,
		})),
	);
	await insert(
		db,
		"quota_samples",
		[hours[0], sample].map((at, i) => ({
			host,
			at,
			person: "dev",
			resource: "core",
			limit: 100,
			used: 25 + i * 50,
			reset: at,
		})),
	);
	expect(await rows(reader, pages["system/fleet"].quota)).toContainEqual({
		h: host,
		r: "core",
		p: 25,
		x: sample.slice(0, 19).replace("T", " "),
	});
	for (const [id, expected] of [
		["hosts", { cpu_pct: 50, memory_pct: 40 }],
		["hostQueueWaits", { gate_queue_ms_per_run: 50, admit_ms_per_wait: 50 }],
		["quota", { remaining_pct: 25 }],
	] as const) {
		expect((await data(id, "?days=7")).rows.filter((row) => row.host === host)).toHaveLength(2);
		expect((await data(id, "?days=30")).rows.filter((row) => row.host === host)).toEqual([
			expect.objectContaining({ hour: iso(midnight).slice(0, 19).replace("T", " "), ...expected }),
		]);
	}
});

test("host uploads, late events and record retries reach the distilled operations panels", async () => {
	const now = Date.now();
	const hour = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
	const start = iso(hour + 1000);
	const end = iso(hour + 2000);
	const repository = "example/host-metrics";
	await admit(db, repository);
	const sessionId = crypto.randomUUID();
	const post = async (kind: string, body: unknown, token = HOST_TOKEN) => {
		const response = await fetch(new URL(`/ingest/${kind}`, server.url), {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	};
	const manual: HostGateRun = {
		kind: "gate",
		context: "manual",
		repository,
		command: "cargo test",
		recipe: "check",
		task: "test",
		crate: "foo",
		start,
		admitted: iso(hour + 1500),
		end,
		waitReason: "load",
		exit: 1,
		cancelled: false,
		cpuMs: 3_600_000,
		peakMemBytes: 1000,
		ioReadBytes: 4,
		ioWriteBytes: 6,
		cpuUserMs: null,
		cpuSystemMs: null,
		cpuThrottledMs: null,
		peakSwapBytes: null,
		oomKills: null,
		memHighEvents: null,
		ioReadOps: null,
		ioWriteOps: null,
		psiCpuMs: 70,
		psiMemMs: 80,
		psiIoMs: 90,
	};
	const upload: HostMetricsUpload = {
		host: "untrusted-host-label",
		at: iso(now),
		spec: {
			host: "untrusted-host-label",
			os: "linux",
			arch: "x64",
			cpuModel: "test CPU",
			physicalCores: 1,
			logicalCores: 2,
			memTotalBytes: 1000,
			diskTotalBytes: 4000,
			isBattery: false,
		},
		rollups: [
			{
				start: iso(hour),
				end: iso(hour + 3_600_000),
				samples: 60,
				cpu: {
					userMs: 600,
					systemMs: 400,
					iowaitMs: 0,
					idleMs: 3000,
					stealMs: 0,
					load1mMean: 1,
					load1mMax: 3,
					groups: {
						land: {
							cpuMs: 250,
							memMeanBytes: 250,
							memMaxBytes: 400,
							ioReadBytes: 6,
							ioWriteBytes: 7,
							psiCpuSomeMs: 10,
							psiCpuFullMs: null,
							psiMemSomeMs: 20,
							psiMemFullMs: 0,
							psiIoSomeMs: 30,
							psiIoFullMs: 0,
						},
					},
				},
				memory: {
					usedMeanBytes: 400,
					usedP95Bytes: 450,
					usedMaxBytes: 500,
					availMinBytes: 500,
					swapUsedMaxBytes: 20,
					majorFaults: 2,
					oomKills: 1,
				},
				psi: { cpuSome: 36_000, cpuFull: 0, memSome: 10_000, memFull: 100, ioSome: 320, ioFull: 40 },
				disk: {
					freeMinBytes: 1000,
					totalBytes: 4000,
					readBytes: 2,
					writeBytes: 4,
					ioTimeMs: 8,
					caches: { questTasksBytes: 50, nixStoreBytes: 200 },
				},
				network: {
					overlayRxBytes: 25,
					overlayTxBytes: 30,
					physicalRxBytes: 100,
					physicalTxBytes: 110,
					rxDrops: 0,
					txDrops: 0,
				},
				slots: { activeAgentsMax: 4, activeGatesMax: 2, queuedGatesMax: 3 },
			},
		],
		gateRuns: [manual],
		admitWaits: [{ kind: "agent-admit", harness: "codex", session: sessionId, start, end, waitReason: "memory" }],
		cacheSavings: [],
		cacheScrapes: [{ kind: "scrape", source: "mbx", start, end, counters: { actionHits: 7, packBlobsMissing: 3 } }],
	};
	const model = {
		model: "gpt-6.2-sol",
		effort: "high",
		input: 1,
		cacheWrite: 0,
		cacheRead: 1_000_000,
		output: 1,
		cost: 1,
		complete: true,
	};
	const record = (session: string, parent: string | null, models: unknown[] = []) => ({
		harness: "codex",
		session,
		parent,
		repository,
		branch: "main",
		quest: null,
		pulls: [17],
		role: "implementing",
		models,
		cost: models.length,
		complete: true,
		start,
		end,
		waits: [],
		gated: [],
		shell: null,
		split: null,
		routing: null,
		rulesVersion: "dev",
	});
	const records = {
		repositoryId: repositoryId(repository),
		records: [
			record(sessionId, null, [model]),
			record("middle", sessionId),
			record("child", "middle"),
			record("unrelated", null, [{ ...model, model: "unmatched-model", cacheRead: 125 }]),
			{ ...record("claude-session", null, [{ ...model, model: "claude-opus-5-5" }]), harness: "claude" },
		],
		breakages: [],
	};
	expect((await post("records", records)).status).toBe(200);
	expect((await post("records", records)).status).toBe(200);

	const unit = (
		task: string,
		outcome: "hit-local" | "hit-remote" | "skipped-diff" | "ran",
		baselineProvenance: "local" | "remote" | null,
		cpu = 7200,
	) => ({
		unit: task,
		task,
		crate: null,
		outcome,
		baselineProvenance,
		seconds: cpu / 1000,
		cpuMs: cpu,
		peakMemBytes: null,
		savedSeconds: 7,
		savedCpuMs: 7200,
		savedPeakMemBytes: null,
		remoteLatencyMs: null,
		reportBytes: null,
	});
	const summary = (at: string, units: HostMetricsUpload["cacheSavings"][number]["units"]) => ({
		kind: "run" as const,
		at,
		repository,
		tier: "gate" as const,
		devShellEvalMs: null,
		devShellCaptureMs: null,
		nix: null,
		units,
	});
	const cargoTasks = ["build", "clippy", "docs", "test"];
	const cratesPerTask = HOST_METRICS_LIMITS.units / cargoTasks.length;
	upload.cacheSavings.push(
		{
			...summary(end, [
				unit("local-lookup", "hit-local", "remote"),
				unit("remote-lookup", "hit-remote", "local"),
				unit("no-producer", "hit-remote", null),
				...cargoTasks.map((task) => unit(task, "skipped-diff", null)),
			]),
			nix: { substituters: { "cache.example": { paths: 5, downloadBytes: 144 } }, builds: 0 },
		},
		{
			...summary(
				iso(hour - DAY),
				cargoTasks.flatMap((task) =>
					Array.from({ length: cratesPerTask }, (_, i) => ({
						...unit(task, "ran", null, 6),
						unit: `${task}:crate-${i}`,
						crate: `crate-${i}`,
					})),
				),
			),
			cargoBaselines: cargoTasks.map((task) => ({ task, cpuMs: 3000, seconds: 3 })),
		},
		{
			...summary(iso(hour - DAY + 1000), [
				{ ...unit("build", "ran", null, 3000), unit: "build:a", crate: "a" },
				{ ...unit("build", "ran", null, 4000), unit: "build:b", crate: "b" },
			]),
			cargoBaselines: [{ task: "build", cpuMs: 7000, seconds: 7 }],
		},
		summary(iso(hour - DAY + 2000), [{ ...unit("build", "ran", null, 100), unit: "build:a", crate: "a" }]),
	);
	expect((await post("host-metrics", upload, "wrong")).status).toBe(401);
	expect((await post("host-metrics", { ...upload, rollups: [{ ...upload.rollups[0], start }] })).status).toBe(400);
	expect((await post("host-metrics", upload)).status).toBe(200);
	expect((await post("host-metrics", upload)).status).toBe(200);
	expect(
		(
			await post("host-metrics", {
				...upload,
				rollups: [],
				cacheSavings: [],
				cacheScrapes: [],
				admitWaits: [],
				gateRuns: [
					{
						...manual,
						command: "setup",
						start: iso(hour + 1100),
						waitReason: null,
						waited: { load: 0, memory: 0, queue: 0 },
					},
					{
						...manual,
						command: "bun test",
						context: "agent",
						repository: null,
						harness: "codex",
						session: sessionId,
						exit: 0,
						waitReason: "queue",
						waited: { load: 0, memory: 200, queue: 300 },
					},
					{
						...manual,
						context: "agent",
						repository: "example/other",
						harness: "codex",
						session: sessionId,
						start: iso(hour - 3_600_000),
						admitted: iso(hour - 3_599_000),
						end: iso(hour - 3_598_000),
					},
				],
			})
		).status,
	).toBe(200);
	expect(
		await rows(
			db,
			`SELECT host, cpu_utilization, gate_runs, gate_queue_ms, admit_waits
			 FROM v_host_health WHERE host = 'ops-fixture' ORDER BY hour DESC`,
		),
	).toEqual([
		{ host: "ops-fixture", cpu_utilization: 0.25, gate_runs: 3, gate_queue_ms: 1400, admit_waits: 1 },
		{ host: "ops-fixture", cpu_utilization: null, gate_runs: 1, gate_queue_ms: 1000, admit_waits: 0 },
	]);
	// A sender's per-reason split lands beside its single reason; an older sender's run, without one, reads null.
	expect(
		await rows(
			db,
			`SELECT wait_reason, wait_ms, waited_load_ms, waited_memory_ms, waited_queue_ms
			 FROM v_host_waits WHERE host = 'ops-fixture' AND kind = 'gate-queue' ORDER BY start DESC, wait_reason`,
		),
	).toEqual([
		{ wait_reason: null, wait_ms: 400, waited_load_ms: 0, waited_memory_ms: 0, waited_queue_ms: 0 },
		{ wait_reason: "load", wait_ms: 500, waited_load_ms: null, waited_memory_ms: null, waited_queue_ms: null },
		{ wait_reason: "queue", wait_ms: 500, waited_load_ms: 0, waited_memory_ms: 200, waited_queue_ms: 300 },
		{ wait_reason: "load", wait_ms: 1000, waited_load_ms: null, waited_memory_ms: null, waited_queue_ms: null },
	]);
	expect(
		await rows(
			db,
			`SELECT task, sum(misses) AS misses FROM cache_savings FINAL
			 WHERE host = 'ops-fixture' AND outcome = 'ran' GROUP BY task ORDER BY task`,
		),
	).toEqual(cargoTasks.map((task) => ({ task, misses: cratesPerTask + (task === "build" ? 3 : 0) })));

	const filter = "?host=ops-fixture";
	expect((await data("saturation", filter)).rows).toEqual([
		expect.objectContaining({
			host: "ops-fixture",
			person: "dev",
			cpu_pct: 25,
			peak_ram_pct: 50,
			peak_load_per_core: 1.5,
			cpu_stall_pct: 1,
			overlay_rx_bytes: 25,
			physical_rx_bytes: 100,
			queued_gates: 3,
		}),
	]);
	expect((await data("saturation", "?host=untrusted-host-label")).rows).toEqual([]);
	expect((await data("workloads", filter)).rows[0]).toMatchObject({ workload: "land", host_cpu_share_pct: 25 });
	expect((await data("hostCommands", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				context: "manual",
				command: "cargo test",
				crate: "foo",
				recipe: "check",
				runs: 1,
				cpu_hours: 1,
				failures: 1,
				failed_cpu_hours: 1,
			}),
			expect.objectContaining({
				context: "agent",
				command: "bun test",
				repository,
				pulls: [17],
				failed_cpu_hours: null,
			}),
			expect.objectContaining({ context: "agent", repository: "example/other", pulls: [] }),
		]),
	);
	const waits = (await data("hostWaits", filter)).rows;
	expect(waits).toHaveLength(5);
	expect(waits).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ context: "manual", kind: "gate-queue", reason: "load", wait_seconds: 0.5 }),
			expect.objectContaining({
				context: "agent",
				kind: "gate-queue",
				reason: "queue",
				waits: 1,
				wait_seconds: 0.3,
			}),
			expect.objectContaining({
				context: "agent",
				kind: "gate-queue",
				reason: "memory",
				waits: 1,
				wait_seconds: 0.2,
			}),
			expect.objectContaining({
				context: "agent",
				kind: "agent-admit",
				repository,
				reason: "memory",
				wait_seconds: 1,
			}),
		]),
	);
	expect((await data("hostCacheEstimates", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				lookup_or_skip: "hit-local",
				baseline: "remote",
				hits_or_skips: 1,
				estimated_wall_seconds: 7,
			}),
			expect.objectContaining({
				lookup_or_skip: "hit-remote",
				baseline: "local",
				hits_or_skips: 1,
				estimated_cpu_hours: 0.002,
			}),
			expect.objectContaining({
				task: "no-producer",
				hits_or_skips: 1,
				baseline: null,
				estimated_cpu_hours: null,
				estimated_wall_seconds: null,
			}),
			...cargoTasks.map((task) =>
				expect.objectContaining({
					task,
					lookup_or_skip: "skipped-diff",
					baseline: "historical median",
					estimated_wall_seconds: task === "build" ? 5 : 3,
				}),
			),
		]),
	);
	expect((await data("hostCacheCounts", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ cache: "mbx", counter: "actionHits", count: 7, downloaded_bytes: null }),
			expect.objectContaining({ cache: "nix-substitute", counter: "paths", count: 5, downloaded_bytes: 144 }),
		]),
	);
	expect((await data("promptCache", filter)).rows).toEqual([
		expect.objectContaining({
			model: "claude-opus-5-5",
			cache_read_tokens: 1_000_000,
			unpriced_cache_read_tokens: 0,
			estimated_savings_usd: 3.8,
		}),
		expect.objectContaining({
			model: "gpt-6.2-sol",
			cache_read_tokens: 1_000_000,
			unpriced_cache_read_tokens: 0,
			estimated_savings_usd: 1.9,
		}),
		expect.objectContaining({
			model: "unmatched-model",
			cache_read_tokens: 125,
			unpriced_cache_read_tokens: 125,
			estimated_savings_usd: null,
		}),
	]);
	expect((await post("host-metrics", upload, SECOND_HOST_TOKEN)).status).toBe(200);
	expect(
		await rows(
			db,
			`SELECT person, sum(gate_runs) AS gate_runs, sum(cache_hits) AS cache_hits
			 FROM v_host_health WHERE host = 'ops-fixture' GROUP BY person ORDER BY person`,
		),
	).toEqual([
		{ person: "dev", gate_runs: 4, cache_hits: 3 },
		{ person: "second", gate_runs: 1, cache_hits: 3 },
	]);
});

test("ingestion health flags quiet hosts and empty streams, attributes decisions by session, and splits spend", async () => {
	const now = Date.now();
	const minutes = (n: number) => iso(now - n * 60_000);
	const before = await data("ingestion", "days=1");
	await insert(db, "heartbeats", [
		{ host: "cover-active", at: minutes(10), ended: [] },
		// Just inside and just past the threshold `/api/health` uses.
		{ host: "cover-partial", at: minutes(STALE_MINUTES - 5), ended: [] },
		{ host: "cover-stale", at: minutes(STALE_MINUTES + 5), ended: [] },
		{ host: "cover-stale", at: minutes(3 * 24 * 60), ended: [] },
		// Retired: last heard past the 30-day window, so it drops off every view.
		{ host: "cover-retired", at: minutes(31 * 24 * 60), ended: [] },
		// The backfill keeps an imported heartbeat's receipt time in `at`; it never reads as a live one.
		{ host: "cover-silent", at: minutes(10), ended: [], ingested_at: iso(Date.UTC(1926, 0, 1)) },
		{ host: "cover-imported", at: minutes(10), ended: [], ingested_at: iso(Date.UTC(1926, 0, 1)) },
	]);
	await insert(db, "sessions", [
		session({
			repository: "health/attrib",
			session: "cover-1",
			host: "cover-active",
			cost: 3,
			pulls: [5],
		}),
		session({
			repository: "health/attrib",
			session: "cover-2",
			host: "cover-partial",
			cost: 1,
			complete: false,
		}),
		session({
			repository: "health/attrib",
			session: "cover-3",
			host: "cover-silent",
		}),
		// The backfill's placeholder names no sender, so it counts as unattributed.
		session({
			repository: "health/backfill",
			session: "cover-4",
			host: "r2-backfill",
		}),
	]);
	// A row the backfill imported never reads as the stream's latest arrival.
	await insert(db, "breakage_reports", [
		{
			...breakage({ repository: "health/imported", fix_repository: "health/imported" }),
			ingested_at: iso(Date.UTC(1926, 0, 1)),
		},
	]);
	await insert(db, "review_runs", [reviewRun({ repository: "health/attrib", number: 5, host: "cover-active" })]);
	await insert(db, "host_gate_runs", [
		{
			person: "dev",
			host: "cover-active",
			event_id: "cover",
			start: minutes(6),
			end: minutes(5),
			context: "manual",
		},
	]);
	await insert(db, "cache_savings", [
		{ host: "cover-active", hour: iso(now - (now % 3_600_000)), cache: "tasks", event_id: "cover", hits: 1 },
	]);
	await insert(db, "quota_samples", [
		{
			host: "cover-active",
			person: "dev",
			resource: "core",
			at: minutes(5),
			limit: 5000,
			used: 1,
			reset: minutes(0),
		},
	]);
	const decision = (session: string) => ({
		repository: "health/attrib",
		harness: "claude",
		session,
		surfaced: false,
		ordinal: 0,
		at: minutes(5),
		title: "Pick",
		role: "implementing",
		model: "claude-opus-5-5",
		effort: "high",
		category: "scope",
		prompts: 0,
		waiting: 0,
		rules_version: "1",
	});
	// One decision's session arrived; the other's never did.
	await insert(db, "decisions", [decision("cover-1"), decision("cover-orphan")]);

	const coverage = (await data("coverage", "days=1")).rows;
	const covered = coverage.filter(({ host }) => /^cover-|^\(unknown\)$|^r2-backfill$/.test(String(host)));
	expect(
		covered.map(
			({ last_heartbeat_at, ...row }): Record<string, unknown> => ({
				...row,
				beat: last_heartbeat_at !== null,
			}),
		),
	).toEqual([
		{
			host: "(unknown)",
			host_status: "unattributed",
			beat: false,
			sessions: 1,
			reviews: 0,
			decisions: 1,
			gate_runs: 0,
			cache_savings: 0,
			quota_samples: 0,
		},
		{
			host: "cover-silent",
			host_status: "no heartbeat",
			beat: false,
			sessions: 1,
			reviews: 0,
			decisions: 0,
			gate_runs: 0,
			cache_savings: 0,
			quota_samples: 0,
		},
		{
			host: "cover-stale",
			host_status: "stale",
			beat: true,
			sessions: 0,
			reviews: 0,
			decisions: 0,
			gate_runs: 0,
			cache_savings: 0,
			quota_samples: 0,
		},
		{
			host: "cover-active",
			host_status: "active",
			beat: true,
			sessions: 1,
			reviews: 1,
			decisions: 1,
			gate_runs: 1,
			cache_savings: 1,
			quota_samples: 1,
		},
		{
			host: "cover-partial",
			host_status: "active",
			beat: true,
			sessions: 1,
			reviews: 0,
			decisions: 0,
			gate_runs: 0,
			cache_savings: 0,
			quota_samples: 0,
		},
	]);
	// The latest heartbeat holds in every window; the windows count only their own.
	expect(
		await rows(
			reader,
			"SELECT days, heartbeats, host_status FROM ui_host_coverage WHERE host = 'cover-stale' ORDER BY days",
		),
	).toEqual([
		{ days: 1, heartbeats: 1, host_status: "stale" },
		{ days: 7, heartbeats: 2, host_status: "stale" },
		{ days: 30, heartbeats: 2, host_status: "stale" },
	]);
	expect(
		await rows(reader, "SELECT count() AS n FROM ui_host_coverage WHERE host IN ('cover-retired', 'cover-imported')"),
	).toEqual([{ n: 0 }]);

	const counts = (result: typeof before) =>
		Object.fromEntries(result.rows.map(({ stream, events }) => [stream, events]));
	const after = await data("ingestion", "days=1");
	const added = Object.fromEntries(
		Object.entries(counts(after)).map(([stream, events]) => [stream, Number(events) - Number(counts(before)[stream])]),
	);
	expect(added).toEqual({
		...Object.fromEntries(STREAMS.map((s) => [s, 0])),
		sessions: 4,
		review_runs: 1,
		decisions: 2,
		host_gate_runs: 1,
		cache_savings: 1,
	});
	expect(after.rows.find(({ stream }) => stream === "decisions")!.latest_at).not.toBeNull();
	const latest = (result: typeof before) => result.rows.find(({ stream }) => stream === "breakage_reports")!.latest_at;
	expect(latest(after)).toEqual(latest(before));

	const quiet = coverage.filter(({ host_status }) => host_status === "stale" || host_status === "no heartbeat").length;
	const active = coverage.filter(({ host_status }) => host_status === "active").length;
	const count = (...statuses: string[]) => after.rows.filter(({ status }) => statuses.includes(String(status))).length;
	expect((await data("health", "days=1")).rows).toEqual([
		{
			active_hosts: active,
			quiet_hosts: quiet,
			missing_streams: count("never-seen"),
		},
	]);

	// Sessions start a day back, so the 7-day window holds them.
	expect((await data("attribution", "repo=health%2Fattrib")).rows).toEqual([
		{
			attributed_pct: 75,
			attributed_usd: 3,
			unclaimed_usd: 1,
			incomplete_sessions: 1,
			incomplete_reasons: { unspecified: 1 },
		},
	]);
});

test("lifecycle, dismissal escape, and Quest build panels aggregate across repositories and filter by one", async () => {
	const [a, b] = ["panels/a", "panels/b"];
	await admit(db, a, b);
	const now = Date.now();
	const build = "quest 8.0.0";
	await insert(db, "sessions", [
		session({
			repository: a,
			session: "pa-w",
			pulls: [1],
			cost: 2,
			rules_version: build,
			start: iso(now - 12 * DAY),
		}),
		session({
			repository: b,
			session: "pb-w",
			pulls: [1],
			cost: 4,
			rules_version: build,
			start: iso(now - 12 * DAY),
		}),
	]);
	await insert(db, "pulls", [
		pull({
			repository: a,
			number: 1,
			state: "merged",
			opened_at: iso(now - 11 * DAY),
			merged_at: iso(now - 10 * DAY),
		}),
		pull({
			repository: b,
			number: 1,
			state: "merged",
			opened_at: iso(now - 11 * DAY),
			merged_at: iso(now - 9 * DAY),
		}),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository: a, fix_repository: a, culprit: 1, fix: 2, found: "check", at: iso(now - 8 * DAY) }),
	]);
	await insert(db, "review_rounds", [round({ repository: a, number: 1, session: "pa-r", model: "raiser" })]);
	const dispute = {
		roundId: "codex:pa-r:1",
		finding: 1,
		path: "src/a.ts",
		start: null,
		end: null,
		title: "Races",
		body: "Two writers race.",
		writer: null,
		peer: { harness: "claude", model: "peer", effort: "high", session: "p", refutation: "A lock holds." },
		ruling: {
			harness: "claude",
			model: "tiebreaker",
			effort: "high",
			session: "t",
			verdict: "dismiss",
			irreversible: false,
			closed: true,
			reason: "The lock serializes them.",
		},
	};
	await insert(db, "review_runs", [
		reviewRun({ repository: a, number: 1, rules_version: build, disputes: JSON.stringify([dispute]) }),
	]);

	const deltas = async (repo: string) =>
		(await data("rulesDeltas", `repo=${repo}`)).rows
			.filter((row) => row.rules_version === build)
			.map(({ merged, merged_7d, escaped_7d, escape_pct, reviewed, spend_per_pr_usd }) => ({
				merged,
				merged_7d,
				escaped_7d,
				escape_pct,
				reviewed,
				spend_per_pr_usd,
			}));
	expect(await deltas("")).toEqual([
		{ merged: 2, merged_7d: 2, escaped_7d: 1, escape_pct: 50, reviewed: 1, spend_per_pr_usd: 3 },
	]);
	expect(await deltas(b)).toEqual([
		{ merged: 1, merged_7d: 1, escaped_7d: 0, escape_pct: 0, reviewed: 0, spend_per_pr_usd: 4 },
	]);
	expect(
		(await data("rulesSpend", `repo=${a}`)).rows.map(({ rules_version, prs, per_pr_usd }) => ({
			rules_version,
			prs,
			per_pr_usd,
		})),
	).toEqual([{ rules_version: build, prs: 1, per_pr_usd: 2 }]);

	expect(
		(await data("dismissalEscapes", `repo=${a}`)).rows.map(({ number, seat, raising_model, path, escaped_7d }) => ({
			number,
			seat,
			raising_model,
			path,
			escaped_7d,
		})),
	).toEqual([{ number: 1, seat: "pick", raising_model: "raiser", path: "src/a.ts", escaped_7d: true }]);
	expect((await data("dismissalModels", `repo=${a}`)).rows).toEqual([
		{
			seat: "pick",
			peer_model: "peer",
			tiebreaker_model: "tiebreaker",
			dismissals: 1,
			prs: 1,
			mature_prs: 1,
			escaped_prs: 1,
			escape_pct: 100,
		},
	]);

	// PR a#1 was claimed a day before it opened and merged a day after; nothing reviewed or queued it.
	const stages = (await data("lifecycleStages", `repo=${a}&days=30`)).rows;
	expect(stages.map((row) => row.stage)).toEqual([
		"claim",
		"implement",
		"review",
		"post-review",
		"merge queue",
		"total",
		"review active",
		"review sessions",
		"review gap",
		"iterating",
		"decision wait",
		"person wait",
		"agent queue wait",
	]);
	expect(stages.filter((row) => Number(row.prs) > 0)).toEqual([
		{ stage: "claim", prs: 1, median_ms: DAY, p90_ms: DAY },
		// Its session measured no waits, so they count as unobserved, not as zero.
		{ stage: "total", prs: 1, median_ms: 2 * DAY, p90_ms: 2 * DAY },
	]);
	expect((await data("lifecycle", `repo=${a}&days=7`)).rows).toEqual([]);
	expect((await data("prLifecycle", `repo=${a}&pr=1`)).rows).toEqual([
		{
			pr: "#1",
			title: "A PR",
			claim_ms: DAY,
			implement_ms: null,
			review_ms: null,
			review_active_ms: null,
			review_session_ms: null,
			review_gap_ms: null,
			post_review_ms: null,
			queue_ms: null,
		},
	]);
});

test("an upload's unit digests, pass flags, and lookup and finish times reach cache_savings, and NULL without them", async () => {
	const now = Date.now();
	const at = now - 60_000;
	const repository = "example/cache-digests";
	const digest = "d".repeat(64);
	const base = {
		task: "test",
		crate: null,
		baselineProvenance: null,
		seconds: 2,
		cpuMs: 2000,
		peakMemBytes: null,
		savedSeconds: null,
		savedCpuMs: null,
		savedPeakMemBytes: null,
		remoteLatencyMs: null,
		reportBytes: null,
	};
	const upload: HostMetricsUpload = {
		host: "ops-fixture",
		at: iso(now),
		spec: {
			host: "ops-fixture",
			os: "linux",
			arch: "x64",
			cpuModel: null,
			physicalCores: null,
			logicalCores: 2,
			memTotalBytes: 1000,
			diskTotalBytes: null,
			isBattery: null,
		},
		rollups: [],
		gateRuns: [],
		admitWaits: [],
		cacheSavings: [
			{
				kind: "run",
				at: iso(at),
				repository,
				tier: "gate",
				devShellEvalMs: null,
				devShellCaptureMs: null,
				nix: null,
				units: [
					{
						...base,
						unit: "ran",
						task: "ran",
						outcome: "ran",
						digest,
						passed: true,
						lookedUpAt: iso(at + 100),
						finishedAt: iso(at + 2100),
					},
					{
						...base,
						unit: "hit",
						task: "hit",
						outcome: "hit-local",
						digest,
						passed: null,
						lookedUpAt: iso(at + 100),
						finishedAt: null,
					},
					{ ...base, unit: "legacy", task: "legacy", outcome: "ran" },
				],
			},
		],
		cacheScrapes: [],
	};
	const response = await fetch(new URL("/ingest/host-metrics", server.url), {
		method: "POST",
		headers: { authorization: `Bearer ${HOST_TOKEN}` },
		body: JSON.stringify(upload),
	});
	expect(response.status).toBe(200);
	const ch = (ms: number) => iso(ms).replace("T", " ").replace("Z", "");
	expect(
		await rows(
			db,
			`SELECT task, digest, passed, looked_up_at, finished_at FROM cache_savings FINAL
			 WHERE repository = '${repository}' ORDER BY task`,
		),
	).toEqual([
		{ task: "hit", digest, passed: null, looked_up_at: ch(at + 100), finished_at: null },
		{ task: "legacy", digest: null, passed: null, looked_up_at: null, finished_at: null },
		{ task: "ran", digest, passed: true, looked_up_at: ch(at + 100), finished_at: ch(at + 2100) },
	]);
});

test("v_cache_repeats lists each run of a digest another host passed by its lookup, as a reference model does", async () => {
	const prefix = "repeats/";
	const t0 = Date.parse("2030-01-01T00:00:00Z");
	type Row = {
		host: string;
		repository: string | null;
		task: string;
		crate: string | null;
		digest: string | null;
		outcome: "ran" | "hit-local" | "hit-remote" | "skipped-diff";
		passed: boolean | null;
		lookedUp: number | null;
		finished: number | null;
	};
	const digest = (c: string) => c.repeat(64);
	const scenario = `${prefix}explicit`;
	const row = (r: Partial<Row> & Pick<Row, "host" | "outcome">): Row => ({
		repository: scenario,
		task: "test",
		crate: null,
		digest: digest("a"),
		passed: r.outcome === "ran" ? true : null,
		lookedUp: null,
		finished: null,
		...r,
	});
	const ran = (host: string, lookedUp: number, finished: number, extra: Partial<Row> = {}) =>
		row({ host, outcome: "ran", lookedUp, finished, ...extra });
	const explicit: Row[] = [
		// h1 passes `a` at 10; h1 again at 20 (same host, no repeat), h2 at 20 (repeat of h1's pass).
		ran("h1", 0, 10),
		ran("h1", 20, 30),
		ran("h2", 20, 30),
		// h3 looks `a` up at 5, before any pass finished: a cold run, not a repeat, whose pass at 25 is too late for both.
		ran("h3", 5, 25),
		// `b`: h1 passes at 10; h2 looks up at 8 and spawns later: the pass was not available at the lookup.
		ran("h1", 0, 10, { digest: digest("b") }),
		ran("h2", 8, 40, { digest: digest("b") }),
		// `c`: h1 and h2 overlap cold; neither is a repeat.
		ran("h1", 0, 50, { digest: digest("c") }),
		ran("h2", 1, 51, { digest: digest("c") }),
		// `e`: h1's hit at 3 is a pass from then; h2 fails at 4.
		row({ host: "h1", outcome: "hit-remote", digest: digest("e"), lookedUp: 3 }),
		ran("h2", 4, 9, { digest: digest("e"), passed: false }),
		// `f`: h1's earlier run failed, so h2's run is not a repeat.
		ran("h1", 0, 10, { digest: digest("f"), passed: false }),
		ran("h2", 20, 30, { digest: digest("f") }),
		// No digest, or no repository, matches nothing.
		ran("h1", 0, 10, { digest: null }),
		ran("h2", 20, 30, { digest: null }),
		ran("h1", 0, 10, { repository: null, digest: digest("9") }),
		ran("h2", 20, 30, { repository: null, digest: digest("9") }),
		// `g` passed in another repository does not make this one's run a repeat.
		ran("h1", 0, 10, { repository: `${prefix}other`, digest: digest("8") }),
		ran("h2", 20, 30, { digest: digest("8") }),
	];
	// Seeded generated rows over small domains so digests, hosts, and times collide often.
	let seed = 1;
	const next = (n: number) => {
		seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
		// The low bits of this generator cycle quickly.
		return Math.floor(seed / 2 ** 16) % n;
	};
	const pick = <T>(values: readonly T[]) => values[next(values.length)]!;
	const generated: Row[] = Array.from({ length: 400 }, () => {
		const outcome = pick(["ran", "ran", "ran", "hit-local", "hit-remote", "skipped-diff"] as const);
		const lookedUp = outcome === "skipped-diff" || next(10) === 0 ? null : next(100);
		const task = pick(["test", "build"]);
		return {
			host: pick(["h1", "h2", "h3"]),
			repository: pick([`${prefix}a`, `${prefix}b`, null]),
			task,
			crate: task === "build" ? pick(["x", "y"]) : null,
			digest: outcome === "skipped-diff" || next(8) === 0 ? null : digest(pick(["1", "2", "3"])),
			outcome,
			passed: outcome === "ran" ? next(4) !== 0 : null,
			lookedUp,
			finished: outcome === "ran" ? (lookedUp ?? 0) + next(40) : null,
		};
	});
	const all = [...explicit, ...generated];
	const ch = (s: number | null) =>
		s === null
			? null
			: iso(t0 + s * 1000)
					.replace("T", " ")
					.replace("Z", "");
	await insert(
		db,
		"cache_savings",
		all.map((r, i) => ({
			host: r.host,
			hour: ch(0),
			cache: "tasks",
			hits: Number(r.outcome.startsWith("hit")),
			misses: Number(r.outcome === "ran"),
			saved_ms: 0,
			bytes: 0,
			event_id: `repeat-${i}`,
			person: `p-${r.host}`,
			at: ch(0),
			repository: r.repository,
			os: "linux",
			arch: "x64",
			tier: "pr",
			task: r.task,
			crate: r.crate,
			outcome: r.outcome,
			cpu_ms: i,
			elapsed_seconds: i / 10,
			digest: r.digest,
			passed: r.passed,
			looked_up_at: ch(r.lookedUp),
			finished_at: ch(r.finished),
		})),
	);
	const model = all.flatMap((r, i) => {
		if (r.outcome !== "ran" || r.lookedUp === null || r.digest === null || r.repository === null) return [];
		const passes = all
			.filter(
				(p) =>
					p.repository === r.repository &&
					p.task === r.task &&
					p.crate === r.crate &&
					p.digest === r.digest &&
					p.host !== r.host,
			)
			.flatMap((p) => {
				const available = p.outcome === "ran" ? (p.passed ? p.finished : null) : p.lookedUp;
				return available !== null && available <= r.lookedUp! ? [{ host: p.host, available }] : [];
			})
			.sort((a, b) => a.available - b.available || a.host.localeCompare(b.host));
		const first = passes[0];
		if (first === undefined) return [];
		return [
			{
				host: r.host,
				person: `p-${r.host}`,
				repository: r.repository,
				task: r.task,
				crate: r.crate,
				digest: r.digest,
				passed: r.passed,
				cpu_ms: i,
				first_host: first.host,
				first_available_at: ch(first.available),
			},
		];
	});
	const view = await rows(
		db,
		`SELECT host, person, repository, task, crate, digest, passed, cpu_ms, first_host, first_available_at
		 FROM v_cache_repeats WHERE startsWith(repository, '${prefix}') ORDER BY cpu_ms`,
	);
	expect(view).toEqual(model);
	// The explicit cases: only h2's run after h1's pass of `a`, and h2's failed run after h1's hit of `e`.
	expect(model.filter((r) => r.repository === scenario).map((r) => [r.cpu_ms, r.first_host, r.passed])).toEqual([
		[2, "h1", true],
		[9, "h1", false],
	]);
	expect(model.filter((r) => r.repository !== scenario).length).toBeGreaterThan(10);
});

test("subscription-effective cost views apply $200/mo multipliers and leave unlisted models null", async () => {
	const repo = "sub/cost";
	await admit(db, repo);
	const now = Date.now();
	const when = iso(now - DAY);
	await insert(db, "sessions", [
		session({
			repository: repo,
			harness: "claude",
			session: "sub-opus",
			role: "implementing",
			size: "M",
			model: "claude-opus-5-5",
			effort: "high",
			pulls: [1],
			cost: 66.07,
			models: [
				{
					model: "claude-opus-5-5",
					effort: "high",
					input: 1000,
					cache_write: 0,
					cache_read: 1_000_000,
					output: 100,
					cost: 66.07,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
		session({
			repository: repo,
			harness: "codex",
			session: "sub-astra",
			role: "reviewing",
			size: "M",
			model: "gpt-6.3-astra",
			effort: "medium",
			pulls: [1],
			cost: 45.94,
			models: [
				{
					model: "gpt-6.3-astra",
					effort: "medium",
					input: 1000,
					cache_write: 0,
					cache_read: 1_000_000,
					output: 100,
					cost: 45.94,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
		session({
			repository: repo,
			harness: "codex",
			session: "sub-unlisted",
			role: "reviewing",
			size: "M",
			model: "unlisted-model",
			effort: "low",
			pulls: [1],
			cost: 3,
			models: [
				{
					model: "unlisted-model",
					effort: "low",
					input: 100,
					cache_write: 0,
					cache_read: 0,
					output: 10,
					cost: 3,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
	]);
	await insert(db, "review_rounds", [
		round({
			repository: repo,
			number: 1,
			harness: "codex",
			session: "sub-astra",
			model: "gpt-6.3-astra",
			effort: "medium",
			findings: 2,
		}),
		round({
			repository: repo,
			number: 1,
			harness: "codex",
			session: "sub-unlisted",
			model: "unlisted-model",
			effort: "low",
			findings: 1,
		}),
	]);
	await insert(
		db,
		"review_findings",
		[1, 2].map((n) => finding({ repository: repo, number: 1, session: "sub-astra", finding: n })),
	);
	await insert(db, "finding_outcomes", [
		{ repository: repo, number: 1, harness: "codex", session: "sub-astra", round: 1, finding: 1, outcome: "fixed" },
		{ repository: repo, number: 1, harness: "codex", session: "sub-astra", round: 1, finding: 2, outcome: "fixed" },
	]);

	// ui_spend and pulse: $66.07 / 66.07 ($1) + $45.94 / 45.94 ($1) = $2; unlisted-model ($3 API) stays out of sub_spend_usd.
	const pulse = (await data("pulse", `repo=${encodeURIComponent(repo)}&days=7`)).rows[0]!;
	expect(pulse.spend_usd).toBeCloseTo(115.01, 2);
	expect(pulse.sub_spend_usd).toBeCloseTo(2, 2);

	// ui_models: Astra and Opus divide by their $200 multipliers; unlisted yields null and sorts after mapped models.
	const modelRows = (await data("models")).rows;
	const astraModel = modelRows.find((r) => r.role === "reviewing" && r.model === "gpt-6.3-astra" && r.size === "M")!;
	expect(astraModel.sub_spend_usd).toBeCloseTo(1, 2);
	const unlistedModel = modelRows.find((r) => r.model === "unlisted-model")!;
	expect(unlistedModel.sub_spend_usd).toBeNull();

	// ui_reviewer_pulls: sub_spend_usd ($1), sub_per_pr_usd ($1), sub_per_fix_usd ($0.50 over 2 fixed findings); unlisted is null.
	const revRows = (await data("reviewers", `repo=${encodeURIComponent(repo)}`)).rows;
	const astraRev = revRows.find((r) => r.model === "gpt-6.3-astra")!;
	expect(astraRev.spend_usd).toBeCloseTo(45.94, 2);
	expect(astraRev.sub_spend_usd).toBeCloseTo(1, 2);
	expect(astraRev.sub_per_pr_usd).toBeCloseTo(1, 2);
	expect(astraRev.sub_per_fix_usd).toBeCloseTo(0.5, 2);
	const unlistedRev = revRows.find((r) => r.model === "unlisted-model")!;
	expect(unlistedRev.sub_spend_usd).toBeNull();
	expect(unlistedRev.sub_per_pr_usd).toBeNull();

	// ui_prompt_cache prices gpt-6.3-astra cache reads at $7.6/1M.
	const cache = await rows<{
		model: string;
		estimated_savings_usd: number;
		unpriced_cache_read_tokens: string;
	}>(
		db,
		`SELECT model, estimated_savings_usd, unpriced_cache_read_tokens FROM ui_prompt_cache
		 WHERE days = 7 AND repository = '${repo}' AND model = 'gpt-6.3-astra'`,
	);
	expect(cache).toHaveLength(1);
	expect(cache[0]!.estimated_savings_usd).toBeCloseTo(7.6, 2);
	expect(Number(cache[0]!.unpriced_cache_read_tokens)).toBe(0);
});

test("a finding later rounds keep open counts once, for the round that raised it", async () => {
	const repository = "credit/quest";
	await admit(db, repository);
	const at = { repository, number: 1 };
	const codex = { ...at, harness: "codex", session: "cr-codex" };
	const claude = { ...at, harness: "claude", session: "cr-claude" };
	const own = { ...at, number: 2, harness: "codex", session: "cr-own" };
	await insert(db, "review_rounds", [
		round({ ...codex, round: 1, head: sha(1), findings: 1 }),
		round({ ...claude, seat: "second", round: 1, head: sha(1), findings: 1 }),
		round({ ...codex, round: 2, head: sha(2), findings: 1 }),
		round({ ...codex, round: 3, head: sha(3), findings: 1 }),
		// Another PR's seat carries its own finding from a head it shared.
		round({ ...own, round: 1, head: sha(4), findings: 1 }),
		round({ ...own, harness: "claude", session: "cr-peer", seat: "second", round: 1, head: sha(4), findings: 0 }),
		round({ ...own, round: 2, head: sha(5), findings: 1 }),
	]);
	await insert(db, "review_findings", [
		// Both raised one bug on the first head. Codex settles its own and keeps Claude's open for two rounds, as edits move it.
		finding({ ...codex, round: 1, line_start: 10 }),
		finding({ ...claude, round: 1, line_start: 11 }),
		finding({ ...codex, round: 2, line_start: 41 }),
		finding({ ...codex, round: 3, line_start: 81 }),
		finding({ ...own, round: 1, line_start: 5 }),
		finding({ ...own, round: 2, line_start: 50 }),
	]);
	const link = (seat: typeof codex, n: number, to: string) => ({
		...seat,
		round: n,
		finding: 1,
		reason: "Still open.",
		carried_round: to,
		carried_finding: 1,
	});
	await insert(db, "finding_supersessions", [
		link(claude, 1, "codex:cr-codex:2"),
		link(codex, 2, "codex:cr-codex:3"),
		link(own, 1, "codex:cr-own:2"),
	]);
	await insert(db, "finding_outcomes", [
		{ ...codex, round: 1, finding: 1, outcome: "refuted" },
		{ ...codex, round: 3, finding: 1, outcome: "fixed" },
		{ ...own, round: 2, finding: 1, outcome: "fixed" },
	]);
	expect(
		await rows(
			db,
			`SELECT number, harness, rounds, findings, fixed, refuted, open, unique_fixed FROM ui_reviewer_pulls
			WHERE repository = '${repository}' ORDER BY number, harness`,
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ number: 1, harness: "claude", rounds: 1, findings: 1, fixed: 1, refuted: 0, open: 0, unique_fixed: 0 },
		{ number: 1, harness: "codex", rounds: 3, findings: 1, fixed: 0, refuted: 1, open: 0, unique_fixed: 0 },
		{ number: 2, harness: "claude", rounds: 1, findings: 0, fixed: 0, refuted: 0, open: 0, unique_fixed: 0 },
		{ number: 2, harness: "codex", rounds: 2, findings: 1, fixed: 1, refuted: 0, open: 0, unique_fixed: 1 },
	]);
});

test("weekly outcomes resolve renames, exclude unanswered prompts and split model spend across ended PRs", async () => {
	const repository = "weekly/old";
	const current = "weekly/current";
	const repository_id = repositoryId(repository);
	const at = iso(Date.now() - 3600000);
	await admit(db, repository);
	await insert(db, "repository_names", [
		{
			repository_id,
			name: current,
			at: iso(Date.now() - 1800000),
			source: "seed",
		},
	]);
	await insert(
		db,
		"decisions",
		["agreed", "agreed", "other-option", "override", null, null].map((answer, ordinal) => ({
			repository,
			at,
			ordinal,
			answer,
			surfaced: ordinal !== 5,
			category: ordinal === 5 ? "local-choice" : "scope",
			role: "planning",
			harness: "codex",
			session: "weekly",
			model: "astra",
			effort: "medium",
			rules_version: "v1",
		})),
	);
	// A resumed session repeats its parent's dialog, whose two questions each count once.
	const copy = (session: string, ordinal: number) => ({
		repository,
		at,
		ordinal,
		answer: ordinal === 6 ? "agreed" : "override",
		surfaced: true,
		category: "takeover",
		role: "planning",
		harness: "codex",
		session,
		model: "astra",
		effort: "medium",
		rules_version: "v1",
		dialog_id: "resumed",
	});
	await insert(db, "decisions", [copy("weekly", 6), copy("weekly", 7), copy("resumed", 6), copy("resumed", 7)]);
	const filter = `repo=${current}&days=7`;
	const decisions = (await data("decisions", filter)).rows;
	expect(decisions.find((x) => x.category === "scope")).toMatchObject({
		surfaced: 5,
		answered: 4,
		agreement_pct: 50,
		alternate_pct: 25,
		override_pct: 25,
	});
	expect(decisions.find((x) => x.category === "takeover")).toMatchObject({
		surfaced: 2,
		answered: 2,
		agreement_pct: 50,
	});
	const total = decisions.find((x) => x.all_categories);
	expect(total?.unasked_pct).toBeCloseTo(100 / 8);
	expect(decisions.find((x) => x.category === "local-choice")?.agreement_pct).toBeNull();

	await insert(
		db,
		"pulls",
		[1, 2, 3, 4].map((number) =>
			pull({
				repository,
				number,
				state: number === 4 ? "open" : "closed",
				updated_at: at,
			}),
		),
	);
	await insert(db, "queue_landings", [
		{
			repository,
			repository_id,
			number: 1,
			base: "main",
			candidate: sha(1),
			at,
		},
	]);
	const part = {
		effort: "high",
		input: 1,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		complete: true,
	};
	await insert(db, "sessions", [
		session({
			repository,
			session: "weekly",
			role: "planning",
			pulls: [1, 2],
			cost: 116.01,
			models: [
				{ ...part, model: "claude-opus-5-5", cost: 66.07 },
				{ ...part, model: "gpt-6.3-astra", cost: 45.94 },
			],
		}),
	]);
	const spend = (await data("wasted", filter)).rows;
	expect(spend).toHaveLength(4);
	const all = spend.find((x) => x.all_models);
	expect(all).toMatchObject({
		closed_prs: 2,
		merged_prs: 1,
		wasted_complete: false,
		merged_complete: true,
		sub_merged_complete: false,
	});
	expect(all?.wasted_usd).toBeCloseTo(58.005, 3);
	expect(all?.merged_per_pr_usd).toBeCloseTo(58.005, 3);
	expect(all?.sub_wasted_usd).toBeCloseTo(1);
	expect(spend.find((x) => x.model === "gpt-6.3-astra")).toMatchObject({
		wasted_usd: 22.97,
		sub_merged_per_pr_usd: 0.5,
		sub_wasted_complete: true,
	});
	expect(spend.find((x) => !x.all_models && x.model === null)?.sub_wasted_usd).toBeNull();
});

test("the Model Health page includes each active and ended arm before telemetry arrives", async () => {
	const designs = await rows(reader, pages["models/health"].designs);
	expect(designs).toEqual(
		[...EXPERIMENTS, ...ENDED_EXPERIMENTS].flatMap(({ id, surface, control, arms, end = "" }: Experiment) =>
			arms.map(({ arm, label, share }) =>
				expect.objectContaining({
					cohort: id,
					surface,
					control,
					arm,
					label,
					share,
					ended: end,
					cell: `arm:${id}:${arm}`,
				}),
			),
		),
	);
});

test("an Antigravity caller's gate runs and admission waits are accepted and stored", async () => {
	const now = Date.now();
	const caller = { harness: "agy" as const, session: "5d3c2b1a-6f7e-4d8c-9b0a-1f2e3d4c5b6a" };
	const [sample] = CANONICAL["host-metrics"];
	const span = { start: iso(now - 60_000), end: iso(now - 30_000) };
	const upload: HostMetricsUpload = {
		...sample,
		at: iso(now),
		rollups: [],
		gateRuns: [{ ...sample.gateRuns[0], ...span, admitted: span.start, ...caller }],
		admitWaits: [{ ...sample.admitWaits[0], ...span, ...caller }],
		cacheSavings: [],
		cacheScrapes: [],
	};
	const response = await fetch(new URL("/ingest/host-metrics", server.url), {
		method: "POST",
		headers: { authorization: `Bearer ${HOST_TOKEN}` },
		body: JSON.stringify(upload),
	});
	expect(response.status, await response.text()).toBe(200);
	for (const table of ["host_gate_runs", "host_admit_waits"])
		expect(await rows(db, `SELECT harness, session FROM ${table} FINAL WHERE session = '${caller.session}'`)).toEqual([
			caller,
		]);
});
