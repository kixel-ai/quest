// Drive the ingest and health routes over the same store the dashboard user reads.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { ingestTokens, queueSenders, tokenDigests } from "../src/auth";
import { type Health } from "../src/health";
import { routes } from "../src/main";
import { type Connection, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { DAY, admit, iso, repositoryId, sha } from "./seed";
import { CANONICAL } from "./wire";

const repository = "org/new";
const id = repositoryId(repository);
const base = "main";
const minute = 60_000;
const now = Date.now();
const ago = (minutes: number) => iso(now - minutes * minute);
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let grafana: Connection;
let server: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	grafana = clickhouse.grafana;
	await admit(clickhouse.db, repository);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: clickhouse.reader, tokens: tokenDigests(digest("read")) },
			ingest: {
				db: clickhouse.db,
				tokens: ingestTokens(["one", "two", "other"].map((host) => `dev:1@${host}=${digest(host)}`).join(",")),
				queueSenders: queueSenders("dev@one, dev@two"),
				oidc: null,
				now: () => now,
			},
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
});

const read = (sql: string) => rows(grafana, sql, { use_query_cache: "0" });
const post = async (kind: "queue" | "ci", body: unknown, token = "one", expected = 200) => {
	const response = await fetch(new URL("/ingest/" + kind, server.url), {
		method: "POST",
		headers: { Authorization: "Bearer " + token },
		body: JSON.stringify(body),
	});
	expect(response.status, await response.text()).toBe(expected);
};
const health = async (status: number) => {
	const response = await fetch(new URL("/api/health", server.url), { headers: { Authorization: "Bearer read" } });
	const result = (await response.json()) as Health;
	expect(response.status, JSON.stringify(result)).toBe(status);
	return result.checks.queue;
};

test("both land hosts confirm landings, and only they can post or clear a snapshot", async () => {
	expect(() => queueSenders("dev@one, two")).toThrow(/QUEST_QUEUE_SENDER/);
	const snapshot = { repository, base, at: ago(2), entries: [] };
	const landing = (number: number) => ({ ...CANONICAL.queue[0].events[0], repository, number, at: ago(1) });
	for (const [index, token] of ["one", "two", "other"].entries())
		await post("queue", { repositoryId: id, events: [landing(10 + index)] }, token);
	await post("queue", { repositoryId: id, events: [landing(13)], snapshot }, "other", 403);
	// A broken daemon clock must not keep every later refresh from replacing this row.
	await post("queue", { repositoryId: id, events: [], snapshot: { ...snapshot, at: ago(-60) } }, "one", 400);
	expect(await read("SELECT number FROM queue_landings ORDER BY number")).toEqual([{ number: 10 }, { number: 11 }]);
	expect(await read("SELECT number FROM queue_events ORDER BY number")).toEqual([
		{ number: 10 },
		{ number: 11 },
		{ number: 12 },
	]);
	expect(await read("SELECT * FROM ui_queue_backlog")).toEqual([]);
	expect(await health(200)).toEqual({ ok: true, stallMinutes: 60, stale: [], stalled: [] });
});

test("a refreshed snapshot reports each stall by time in state and clears on empty across renames", async () => {
	const queued = { number: 1, state: "queued", enqueuedAt: ago(85) };
	const testing = { number: 2, state: "testing", enqueuedAt: ago(120), testingSince: ago(70) };
	const entries = [queued, testing, { ...testing, number: 3, testingSince: ago(8) }];
	const snapshot = { repository: "org/old", base, at: ago(5), entries };
	const upload = { repositoryId: id, events: [], snapshot };
	await post("queue", upload);
	await post("queue", { ...upload, snapshot: { ...snapshot, repository, at: ago(1) } }, "two");
	await post("queue", upload);
	await post("queue", { ...upload, snapshot: { ...snapshot, repository, at: ago(0), entries: [] } }, "other", 403);
	expect(
		await read(`SELECT repository, base, depth, queued, testing, intDiv(oldest_wait_ms, 60000) AS wait,
		intDiv(longest_build_ms,60000) AS build FROM ui_queue_backlog`),
	).toEqual([{ repository, base, depth: 3, queued: 1, testing: 2, wait: 85, build: 70 }]);
	expect(await health(503)).toEqual({
		ok: false,
		stallMinutes: 60,
		stale: [],
		stalled: [
			{ repository, base, number: 1, state: "queued", ageMinutes: 85 },
			{ repository, base, number: 2, state: "testing", ageMinutes: 70 },
		],
	});
	await post("queue", { ...upload, snapshot: { repository, base, at: ago(0), entries: [] } });
	expect(await read("SELECT depth, oldest_wait_ms, longest_build_ms FROM ui_queue_backlog")).toEqual([
		{ depth: 0, oldest_wait_ms: null, longest_build_ms: null },
	]);
	expect(await health(200)).toMatchObject({ ok: true, stalled: [] });
});

test("approval waits omitted from snapshots never page, stale snapshots page even when empty, and expire after a week", async () => {
	const event = { ...CANONICAL.queue[0].events[0], repository, base: "release", state: "queued", at: ago(100) };
	await post("queue", {
		repositoryId: id,
		events: [event],
		snapshot: { repository, base: "release", at: ago(5), entries: [] },
	});
	await post("queue", {
		repositoryId: id,
		events: [],
		snapshot: {
			repository,
			base: "gone",
			at: ago(8 * 24 * 60),
			entries: [{ number: 1, state: "queued", enqueuedAt: ago(9 * 24 * 60) }],
		},
	});
	expect(await health(200)).toMatchObject({ ok: true });
	const stale = { repository, base: "old", at: ago(75) };
	await post("queue", { repositoryId: id, events: [], snapshot: { ...stale, entries: [] } });
	expect(await health(503)).toMatchObject({ ok: false, stale: [stale], stalled: [] });
	await post("queue", { repositoryId: id, events: [], snapshot: { ...stale, at: ago(1), entries: [] } });
	expect(await health(200)).toMatchObject({ ok: true });
});

test("wait and build percentiles follow the observed prior state across the window boundary", async () => {
	const at = Math.floor((now - 2 * 3600000) / 3600000) * 3600000;
	const event = (number: number, state: string, durationMs: number | null, offset: number) => ({
		repository: "org/old",
		base: "timing",
		number,
		candidate: sha(number),
		state,
		at: iso(at + offset),
		durationMs,
		reason: null,
	});
	const events = [
		event(1, "queued", null, -DAY),
		event(1, "testing", 100, 1),
		event(1, "landed", 400, 2),
		event(2, "queued", null, 0),
		event(2, "dropped", 300, 1),
		event(3, "testing", 9000, 1),
		event(3, "dropped", 600, 2),
		event(4, "queued", null, 0),
		{ ...event(4, "dropped", 9000, 2), candidate: sha(5) },
		event(5, "landed", 9000, 1),
	];
	await post("queue", { repositoryId: id, events });
	for (const days of [1, 7, 30]) {
		expect(
			await read(`SELECT repository, landed, dropped, mean_wait_ms, p50_wait_ms, p95_wait_ms, max_wait_ms,
			mean_build_ms, p50_build_ms, p95_build_ms, max_build_ms FROM ui_queue_timings
			WHERE days = ${days} AND base = 'timing' AND landed > 0`),
		).toEqual([
			{
				repository,
				landed: 2,
				dropped: 3,
				mean_wait_ms: 200,
				p50_wait_ms: 200,
				p95_wait_ms: 290,
				max_wait_ms: 300,
				mean_build_ms: 500,
				p50_build_ms: 500,
				p95_build_ms: 590,
				max_build_ms: 600,
			},
		]);
	}
});

test("CI summaries distinguish missing measurements and compare each job and stage to its own preceding week", async () => {
	const resources = {
		cpuMs: 3600000,
		peakMemoryBytes: 200,
		ioReadBytes: 3,
		ioWriteBytes: 4,
		psiCpuMs: 5,
		psiMemoryMs: 6,
		psiIoMs: 7,
		nixBuiltPaths: 0,
		nixSubstitutedPaths: 9,
		nixDownloadedBytes: 10,
	};
	const sample = (job: string, minutes: number, wallMs: number, metrics: Record<string, number>) => ({
		run: {
			...CANONICAL.ci[0].run,
			repository,
			job,
			runId: minutes,
			startedAt: ago(minutes),
			endedAt: iso(now - minutes * minute + wallMs),
			...metrics,
		},
		tests: [],
		benchmarks: [],
		stages: [
			{ name: "compile", status: "success", wallMs, cpuMs: 100, peakMemoryBytes: 20, nixBuiltPaths: 0 },
			{ name: "link", status: "failure", wallMs: 50 },
		],
	});
	for (const job of ["wall", "cpu", "builds", "normal", "legacy"]) {
		await post("ci", sample(job, 8 * 24 * 60, 100000, { ...resources, cpuMs: 100000000, nixBuiltPaths: 80 }));
		if (job !== "legacy") await post("ci", sample(job, 2 * 24 * 60, 1000, resources));
		const run = sample(
			job,
			90,
			job === "wall" ? 2001 : 2000,
			job === "legacy"
				? {}
				: { ...resources, cpuMs: job === "cpu" ? 7200001 : 3600000, nixBuiltPaths: job === "builds" ? 1 : 0 },
		);
		await post("ci", run);
		await post("ci", run);
	}
	expect(await read("SELECT job, runs, anomaly FROM ui_ci_runs WHERE days = 1 ORDER BY job")).toEqual([
		{ job: "builds", runs: 1, anomaly: true },
		{ job: "cpu", runs: 1, anomaly: true },
		{ job: "legacy", runs: 1, anomaly: false },
		{ job: "normal", runs: 1, anomaly: false },
		{ job: "wall", runs: 1, anomaly: true },
	]);
	expect(
		await read(`SELECT mean_wall_ms, p50_wall_ms, p95_wall_ms, max_wall_ms, cpu_hours, peak_memory_bytes,
		io_read_bytes, io_write_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms, nix_built_paths, nix_substituted_paths,
		nix_downloaded_bytes FROM ui_ci_runs WHERE days=7 AND job='normal'`),
	).toEqual([
		{
			mean_wall_ms: 1500,
			p50_wall_ms: 1500,
			p95_wall_ms: 1950,
			max_wall_ms: 2000,
			cpu_hours: 2,
			peak_memory_bytes: 200,
			io_read_bytes: 6,
			io_write_bytes: 8,
			psi_cpu_ms: 10,
			psi_memory_ms: 12,
			psi_io_ms: 14,
			nix_built_paths: 0,
			nix_substituted_paths: 18,
			nix_downloaded_bytes: 20,
		},
	]);
	expect(await read("SELECT cpu_hours,nix_built_paths FROM ui_ci_runs WHERE days=1 AND job='legacy'")).toEqual([
		{ cpu_hours: null, nix_built_paths: null },
	]);
	expect(
		await read(`SELECT stage,runs,failures,max_wall_ms,peak_memory_bytes,nix_built_paths,anomaly
		FROM ui_ci_stages WHERE days=1 AND job='wall' ORDER BY stage`),
	).toEqual([
		{
			stage: "compile",
			runs: 1,
			failures: 0,
			max_wall_ms: 2001,
			peak_memory_bytes: 20,
			nix_built_paths: 0,
			anomaly: true,
		},
		{
			stage: "link",
			runs: 1,
			failures: 1,
			max_wall_ms: 50,
			peak_memory_bytes: null,
			nix_built_paths: null,
			anomaly: false,
		},
	]);
});
