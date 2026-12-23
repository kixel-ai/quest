import { beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { tokenDigests } from "../src/auth";
import { classify, type Health, type HealthConfig, QUEUE_STALL_MINUTES } from "../src/health";
import { routes } from "../src/main";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { iso, session } from "./seed";

const TOKEN = "query-token";
const tokens = tokenDigests(createHash("sha256").update(TOKEN).digest("hex"));
const MINUTE = 60_000;
const ago = (minutes: number) => iso(Date.now() - minutes * MINUTE);

let db: Connection;
let reader: Connection;

beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
});

beforeEach(async () => {
	for (const table of [
		"queue_snapshots",
		"host_gate_runs",
		"ci_runs",
		"ci_stages",
		"sessions",
		"workflow_jobs",
		"workflow_runs",
	])
		await exec(db, `TRUNCATE TABLE ${table}`);
});

/** Each named stream's status and reason in the `days` window. */
async function statuses(days: number, ...streams: string[]) {
	const list = await rows<{ stream: string; status: string; reason: string }>(
		reader,
		`SELECT stream, status, reason FROM ui_ingestion_health WHERE days = ${days} ORDER BY stream`,
	);
	return Object.fromEntries(list.filter((r) => streams.includes(r.stream)).map((r) => [r.stream, r.status]));
}

/** Each named stream's status in `/api/health`, which applies the deployment's policy over the last day. */
async function reported(config: Partial<HealthConfig> = {}) {
	const { body } = await health(config);
	if (!("streams" in body.checks.streams)) throw new Error(body.checks.streams.error);
	return Object.fromEntries(body.checks.streams.streams.map((r) => [r.stream, r.status]));
}

async function health(config: Partial<HealthConfig> = {}) {
	const handler = routes({
		query: { readonly: reader, tokens },
		// The signal never expires, so a busy host cannot fail a check by outlasting the real deadline.
		health: {
			expectedHosts: [],
			staleMinutes: 120,
			redelivery: () => ({ status: "unconfigured" }),
			signal: () => new AbortController().signal,
			...config,
		},
		ingest: { db, tokens: [], oidc: null, now: Date.now },
	});
	const response = await handler.fetch(
		new Request("http://server/api/health", { headers: { Authorization: `Bearer ${TOKEN}` } }),
	);
	return { status: response.status, body: (await response.json()) as Health };
}

const snapshot = (at: string, ingested_at: string, entries: unknown[] = []) => ({
	repository_id: 1,
	repository: "org/repo",
	base: "main",
	at,
	ingested_at,
	entries,
});

const gateRun = (end: string, ingested_at: string) => ({
	person: "dev",
	host: "builder",
	event_id: end,
	start: end,
	end,
	context: "manual",
	ingested_at,
});

test("queue staleness and disabled streams follow the deployment's policy", () => {
	const view = { status: "fresh (empty)" as const, reason: "", observedAt: 0 };
	const policy = { stallMinutes: 15, disabled: [], now: 30 * MINUTE };
	expect(classify("queue_snapshots", view, policy)).toEqual({
		status: "stale",
		reason: "No observation in the last 15 minutes",
	});
	expect(classify("queue_snapshots", view, { ...policy, stallMinutes: 60 })).toEqual({
		status: "fresh (empty)",
		reason: "",
	});
	// Only queue snapshots are periodic.
	expect(classify("host_gate_runs", view, policy).status).toBe("fresh (empty)");
	expect(classify("queue_snapshots", view, { ...policy, disabled: ["queue_snapshots"] }).status).toBe("disabled");
});

test("a configured stall window marks the queue stream stale where the queue check degrades", async () => {
	await insert(db, "queue_snapshots", [snapshot(ago(30), ago(30))]);
	expect((await reported()).queue_snapshots).toBe("fresh (empty)");
	const { status, body } = await health({ queueStallMinutes: 15 });
	expect(status).toBe(503);
	expect(body.checks.queue).toMatchObject({ ok: false, status: "reported", stallMinutes: 15 });
	expect((await reported({ queueStallMinutes: 15 })).queue_snapshots).toBe("stale");
});

test("a never-seen queue degrades /api/health unless disabled, and other never-seen streams stay informational", async () => {
	expect(await statuses(1, "queue_snapshots", "ci_stages")).toEqual({
		ci_stages: "never-seen",
		queue_snapshots: "never-seen",
	});
	const missing = await health();
	expect(missing.status).toBe(503);
	expect(missing.body.checks.queue).toEqual({ ok: false, status: "never-seen", stallMinutes: QUEUE_STALL_MINUTES });
	expect(missing.body.checks.streams).toMatchObject({
		ok: true,
		streams: expect.arrayContaining([
			{
				stream: "ci_stages",
				status: "never-seen",
				reason: expect.any(String),
				latestAt: null,
				observedAt: null,
				events: 0,
			},
		]),
	});

	expect(await reported()).toMatchObject({ workflow_jobs: "never-seen", workflow_runs: "never-seen" });

	const disabled = await health({ disabledStreams: ["queue_snapshots"] });
	expect(disabled.status).toBe(200);
	expect(disabled.body.checks.queue).toEqual({ ok: true, status: "disabled" });
	expect(disabled.body.checks.streams).toMatchObject({
		streams: expect.arrayContaining([expect.objectContaining({ stream: "queue_snapshots", status: "disabled" })]),
	});
});

test("a fresh empty poll is fresh (empty), not stale or never-seen", async () => {
	await insert(db, "queue_snapshots", [snapshot(ago(1), ago(1))]);
	expect(await statuses(1, "queue_snapshots")).toEqual({ queue_snapshots: "fresh (empty)" });
	const { status, body } = await health();
	expect(status).toBe(200);
	expect(body.checks.queue).toMatchObject({ ok: true, status: "reported", queues: 1, empty: 1, stale: [] });

	await insert(db, "queue_snapshots", [
		snapshot(ago(0), ago(0), [{ number: 7, enqueued_at: ago(1), testing_since: null }]),
	]);
	expect(await statuses(1, "queue_snapshots")).toEqual({ queue_snapshots: "fresh" });
	expect((await health()).body.checks.queue).toMatchObject({ queues: 1, empty: 0 });
});

test("a stale poll stays stale when a delayed upload of an old one arrives late", async () => {
	await insert(db, "queue_snapshots", [snapshot(ago(QUEUE_STALL_MINUTES + 30), ago(QUEUE_STALL_MINUTES + 30))]);
	expect((await reported()).queue_snapshots).toBe("stale");
	// A replay of an older poll arrives now: the stream has a recent arrival but no recent observation.
	await insert(db, "queue_snapshots", [
		{ ...snapshot(ago(QUEUE_STALL_MINUTES + 20), ago(0)), repository_id: 2, base: "release" },
	]);
	expect((await reported()).queue_snapshots).toBe("stale");
	const [row] = await rows<{ arrived: number }>(
		reader,
		"SELECT latest_at > now64(3) - INTERVAL 1 MINUTE AS arrived FROM ui_ingestion_health WHERE days = 1 AND stream = 'queue_snapshots'",
	);
	expect(row).toEqual({ arrived: 1 });
	const { status, body } = await health();
	expect(status).toBe(503);
	expect(body.checks.queue).toMatchObject({ ok: false, status: "reported" });
});

test("an event-driven stream with no recent work is quiet, and a late upload of old work keeps it quiet", async () => {
	await insert(db, "host_gate_runs", [gateRun(ago(3 * 24 * 60), ago(3 * 24 * 60))]);
	expect(await statuses(1, "host_gate_runs")).toEqual({ host_gate_runs: "quiet" });
	expect(await statuses(7, "host_gate_runs")).toEqual({ host_gate_runs: "fresh" });
	await insert(db, "host_gate_runs", [gateRun(ago(2 * 24 * 60), ago(0))]);
	expect(await statuses(1, "host_gate_runs")).toEqual({ host_gate_runs: "quiet" });
	await insert(db, "host_gate_runs", [gateRun(ago(5), ago(0))]);
	expect(await statuses(1, "host_gate_runs")).toEqual({ host_gate_runs: "fresh" });
	// Quiet never degrades.
	await insert(db, "queue_snapshots", [snapshot(ago(0), ago(0))]);
	expect((await health()).status).toBe(200);
});

test("CI jobs without stage resources are partial coverage, and skipped jobs or jobs that never send stages are not expected", async () => {
	const job = (job: string, status = "success", workflow = "ci") => ({
		repository: "org/repo",
		run_id: 1,
		attempt: 1,
		workflow,
		job,
		event: "push",
		branch: "main",
		commit: "a".repeat(40),
		status,
		started_at: ago(10),
		ended_at: ago(5),
		host: "runner",
	});
	await insert(db, "ci_runs", [job("check"), job("test"), job("docs", "skipped"), job("linux", "success", "platform")]);
	await insert(db, "ci_stages", [
		// An earlier run's `test` sent stages, so this run's `test` should have; `platform` never sends them.
		{
			repository: "org/repo",
			run_id: 0,
			attempt: 1,
			workflow: "ci",
			job: "test",
			started_at: ago(3 * 24 * 60),
			stage: "test",
			status: "success",
			wall_ms: 1,
		},
		{
			repository: "org/repo",
			run_id: 1,
			attempt: 1,
			workflow: "ci",
			job: "check",
			started_at: ago(10),
			stage: "build",
			status: "success",
			wall_ms: 1,
		},
	]);
	expect(
		await rows(
			reader,
			"SELECT status, reason, covered, expected FROM ui_ingestion_health WHERE days = 1 AND stream = 'ci_runs'",
		),
	).toEqual([{ status: "partial", reason: "1 of 2 CI jobs sent no stage resources", covered: 1, expected: 2 }]);
	expect((await health()).body.checks.streams).toMatchObject({
		streams: expect.arrayContaining([
			expect.objectContaining({ stream: "ci_runs", status: "partial", coverage: { covered: 1, expected: 2 } }),
		]),
	});
	await insert(db, "ci_stages", [
		{
			repository: "org/repo",
			run_id: 1,
			attempt: 1,
			workflow: "ci",
			job: "test",
			started_at: ago(10),
			stage: "test",
			status: "success",
			wall_ms: 1,
		},
	]);
	expect(await statuses(1, "ci_runs", "ci_stages")).toEqual({ ci_runs: "fresh", ci_stages: "fresh" });
});

test("a late flush of old sessions arrives without freshening the stream", async () => {
	const old = iso(Date.now() - 3 * 24 * 60 * MINUTE);
	await insert(db, "sessions", [{ ...session({ start: old, end: old }), ingested_at: ago(0) }]);
	const [row] = await rows<{ status: string; arrived: number }>(
		reader,
		"SELECT status, latest_at > now64(3) - INTERVAL 1 MINUTE AS arrived FROM ui_ingestion_health WHERE days = 1 AND stream = 'sessions'",
	);
	expect(row).toEqual({ status: "quiet", arrived: 1 });
	await insert(db, "sessions", [{ ...session({ session: "now", start: ago(5), end: ago(0) }), ingested_at: ago(0) }]);
	expect(await statuses(1, "sessions")).toEqual({ sessions: "fresh" });
});
