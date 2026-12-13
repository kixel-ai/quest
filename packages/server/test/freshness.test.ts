import { beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { tokenDigests } from "../src/auth";
import { type Health, type HealthConfig, QUEUE_STALL_MINUTES } from "../src/health";
import { routes } from "../src/main";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { iso } from "./seed";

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
	for (const table of ["queue_snapshots", "host_gate_runs", "ci_runs", "ci_stages"])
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

async function health(config: Partial<HealthConfig> = {}) {
	const handler = routes({
		query: { readonly: reader, tokens },
		health: { expectedHosts: [], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }), ...config },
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

test("the view's queue snapshot window is the queue check's default", async () => {
	expect(
		await rows(reader, "SELECT DISTINCT stale_minutes FROM ui_ingestion_health WHERE stream = 'queue_snapshots'"),
	).toEqual([{ stale_minutes: QUEUE_STALL_MINUTES }]);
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
	expect(await statuses(1, "queue_snapshots")).toEqual({ queue_snapshots: "stale" });
	// A replay of an older poll arrives now: the stream has a recent arrival but no recent observation.
	await insert(db, "queue_snapshots", [
		{ ...snapshot(ago(QUEUE_STALL_MINUTES + 20), ago(0)), repository_id: 2, base: "release" },
	]);
	expect(await statuses(1, "queue_snapshots")).toEqual({ queue_snapshots: "stale" });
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

test("CI jobs without stage resources are partial coverage, and skipped jobs are not expected", async () => {
	const job = (job: string, status = "success") => ({
		repository: "org/repo",
		run_id: 1,
		attempt: 1,
		workflow: "ci",
		job,
		event: "push",
		branch: "main",
		commit: "a".repeat(40),
		status,
		started_at: ago(10),
		ended_at: ago(5),
		host: "runner",
	});
	await insert(db, "ci_runs", [job("check"), job("test"), job("docs", "skipped")]);
	await insert(db, "ci_stages", [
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
