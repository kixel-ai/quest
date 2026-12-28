import { beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { tokenDigests } from "../src/auth";
import { classify, type Health, type HealthConfig, QUEUE_STALL_MINUTES } from "../src/health";
import { routes } from "../src/main";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { refreshViews, sharedClickHouse } from "./clickhouse";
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
	await refreshViews(db, "ui_ingestion_health");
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
	await refreshViews(db, "ui_ingestion_health");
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

test("a poll past the configured stall window is stale, and stays stale when a delayed upload of an old one arrives late", async () => {
	await insert(db, "queue_snapshots", [snapshot(ago(30), ago(30))]);
	expect((await reported()).queue_snapshots).toBe("fresh (empty)");
	const strict = await health({ queueStallMinutes: 15 });
	expect(strict.status).toBe(503);
	expect(strict.body.checks.queue).toMatchObject({ ok: false, status: "reported", stallMinutes: 15 });
	expect((await reported({ queueStallMinutes: 15 })).queue_snapshots).toBe("stale");
	await exec(db, "TRUNCATE TABLE queue_snapshots");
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
	// Sessions too: a late flush arrives without freshening the stream.
	const old = iso(Date.now() - 3 * 24 * 60 * MINUTE);
	await insert(db, "sessions", [{ ...session({ start: old, end: old }), ingested_at: ago(0) }]);
	await refreshViews(db, "ui_ingestion_health");
	const [row] = await rows<{ status: string; arrived: number }>(
		reader,
		"SELECT status, latest_at > now64(3) - INTERVAL 1 MINUTE AS arrived FROM ui_ingestion_health WHERE days = 1 AND stream = 'sessions'",
	);
	expect(row).toEqual({ status: "quiet", arrived: 1 });
	await insert(db, "queue_snapshots", [snapshot(ago(0), ago(0))]);
	// Quiet never degrades.
	expect((await health()).status).toBe(200);
	await insert(db, "sessions", [{ ...session({ session: "now", start: ago(5), end: ago(0) }), ingested_at: ago(0) }]);
	expect(await statuses(1, "sessions")).toEqual({ sessions: "fresh" });
});

test("CI runs stay fresh once their jobs stop sending stages", async () => {
	const job = { repository: "org/repo", attempt: 1, workflow: "ci", job: "build" };
	await insert(db, "ci_runs", [
		{
			...job,
			run_id: 2,
			event: "push",
			branch: "main",
			commit: "a".repeat(40),
			status: "success",
			started_at: ago(10),
			ended_at: ago(5),
			host: "runner",
		},
	]);
	await insert(db, "ci_stages", [
		{ ...job, run_id: 1, started_at: ago(3 * 24 * 60), stage: "test", status: "success", wall_ms: 1 },
	]);
	expect(await statuses(1, "ci_runs", "ci_stages")).toEqual({ ci_runs: "fresh", ci_stages: "quiet" });
});

test("an archived repository's silent queue is not stale, but another's still is, and so is its own once unarchived", async () => {
	const [archived, live] = [8201, 8202];
	const old = ago(QUEUE_STALL_MINUTES + 30);
	await insert(db, "queue_snapshots", [
		{ ...snapshot(old, old, [{ number: 7, enqueued_at: old, testing_since: null }]), repository_id: archived },
		{ ...snapshot(ago(1), ago(1)), repository_id: live, repository: "org/live" },
	]);
	const archive = (value: boolean, at: number) =>
		insert(db, "app_repositories", [
			{ repository_id: archived, installation: 1, admitted: true, archived: value, at: ago(at) },
		]);
	const stale = async () => {
		const { status, body } = await health();
		if (!("stale" in body.checks.queue)) throw new Error("the queue check reported no queues");
		return { status, queues: body.checks.queue.queues, stale: body.checks.queue.stale.map((q) => q.repository) };
	};
	expect(await stale()).toEqual({ status: 503, queues: 2, stale: ["org/repo"] });
	await archive(true, 2);
	expect(await stale()).toEqual({ status: 200, queues: 1, stale: [] });
	await insert(db, "queue_snapshots", [{ ...snapshot(old, old), repository_id: 8203, repository: "org/silent" }]);
	expect(await stale()).toEqual({ status: 503, queues: 2, stale: ["org/silent"] });
	await archive(false, 1);
	expect(await stale()).toEqual({ status: 503, queues: 3, stale: ["org/repo", "org/silent"] });
});
