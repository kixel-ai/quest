// Drive the ingest and health routes over the same store the dashboard user reads.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ciPost } from "@kixel-ai/quest-cli/ci/ci-post";
import { ingestTokens, queueSenders, tokenDigests } from "@kixel-ai/quest-server/auth";
import type { Health } from "@kixel-ai/quest-server/health";
import { routes } from "@kixel-ai/quest-server/main";
import { type Connection, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { admit, DAY, iso, repositoryId, sha } from "@kixel-ai/quest-server/test/seed";
import { legacyCi } from "@kixel-ai/quest-server/test/wire/ci";
import { canonical as queue } from "@kixel-ai/quest-server/test/wire/queue";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

const repository = "org/new";
const id = repositoryId(repository);
const base = "main";
const minute = 60_000;
const now = Date.now();
const ago = (minutes: number) => iso(now - minutes * minute);
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
let handlers: () => ReturnType<typeof routes>;
beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	reader = clickhouse.reader;
	await admit(clickhouse.db, repository);
	handlers = () =>
		routes({
			query: { readonly: clickhouse.reader, tokens: tokenDigests(digest("read")) },
			// The signal never expires, so a busy host cannot fail a check by outlasting the real deadline.
			health: {
				expectedHosts: [],
				staleMinutes: 120,
				redelivery: () => ({ status: "unconfigured" }),
				signal: () => new AbortController().signal,
			},
			ingest: {
				db: clickhouse.db,
				tokens: ingestTokens(["one", "two", "other"].map((host) => `dev:1@${host}=${digest(host)}`).join(",")),
				queueSenders: queueSenders("dev@one, dev@two"),
				canPush: async () => true,
				oidc: null,
				now: () => now,
			},
		});
	server = Bun.serve({ hostname: "127.0.0.1", port: 0, ...handlers() });
});
afterAll(async () => {
	await server?.stop(true);
});

const read = (sql: string) => rows(reader, sql);
const post = async (kind: "queue" | "ci", body: unknown, token = "one", expected = 200) => {
	const response = await fetch(new URL(`/ingest/${kind}`, server.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});
	expect(response.status, await response.text()).toBe(expected);
};
const health = async (status: number) => {
	// New handlers share no earlier evaluation.
	const response = await handlers().fetch(
		new Request("http://server/api/health", { headers: { Authorization: "Bearer read" } }),
	);
	const result = (await response.json()) as Health;
	expect(response.status, JSON.stringify(result)).toBe(status);
	return result.checks.queue;
};

test("both land hosts confirm landings, and only they can post or clear a snapshot", async () => {
	expect(() => queueSenders("dev@one, two")).toThrow(/QUEST_QUEUE_SENDER/);
	const snapshot = { repository, base, at: ago(2), entries: [] };
	const landing = (number: number, commit?: string) => ({
		...queue[1].events[0],
		repository,
		number,
		...(commit !== undefined && { commit }),
		at: ago(1),
	});
	await post("queue", { repositoryId: id, events: [landing(10, sha(100))] }, "one");
	await post("queue", { repositoryId: id, events: [landing(11)] }, "two");
	await post("queue", { repositoryId: id, events: [landing(12)] }, "other");
	await post("queue", { repositoryId: id, events: [landing(13)], snapshot }, "other", 403);
	// A broken daemon clock must not keep every later refresh from replacing this row.
	await post("queue", { repositoryId: id, events: [], snapshot: { ...snapshot, at: ago(-60) } }, "one", 400);
	expect(await read("SELECT number, commit FROM queue_landings ORDER BY number")).toEqual([
		{ number: 10, commit: sha(100) },
		{ number: 11, commit: null },
	]);
	expect(await read("SELECT number FROM queue_events ORDER BY number")).toEqual([
		{ number: 10 },
		{ number: 11 },
		{ number: 12 },
	]);
	expect(await read("SELECT * FROM ui_queue_backlog")).toEqual([]);
	// No snapshot yet, so nothing shows the land daemon is alive.
	expect(await health(503)).toEqual({ ok: false, status: "never-seen", stallMinutes: 60 });
});

test("a refreshed snapshot reports a stuck build but no PR behind a live one, and clears on empty across renames", async () => {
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
		status: "reported",
		stallMinutes: 60,
		queues: 1,
		empty: 0,
		stale: [],
		// PR 1 waits behind PR 3's live build, and the queue landed PRs a minute ago.
		stalled: [{ repository, base, number: 2, state: "testing", ageMinutes: 70 }],
	});
	await post("queue", { ...upload, snapshot: { repository, base, at: ago(0), entries: [] } });
	expect(await read("SELECT depth, oldest_wait_ms, longest_build_ms FROM ui_queue_backlog")).toEqual([
		{ depth: 0, oldest_wait_ms: null, longest_build_ms: null },
	]);
	expect(await health(200)).toMatchObject({ ok: true, queues: 1, empty: 1, stalled: [] });
});

test("approval waits omitted from snapshots never page, stale snapshots page even when empty, and expire after a week", async () => {
	const event = { ...queue[1].events[0], repository, base: "release", state: "queued", at: ago(100) };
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

const ciRun = (
	job: string,
	minutes: number,
	wallMs: number,
	run: Record<string, unknown> = {},
	stages?: unknown[],
) => ({
	run: {
		...legacyCi.run,
		repository,
		job,
		runId: minutes,
		startedAt: ago(minutes),
		endedAt: iso(now - minutes * minute + wallMs),
		...run,
	},
	tests: [],
	benchmarks: [],
	...(stages && { stages }),
});

test("CI summaries distinguish missing measurements and compare each job and stage to its own preceding week", async () => {
	const resources = {
		cpuMs: 3600000,
		peakMemoryBytes: 200,
		ioReadBytes: 3,
		ioWriteBytes: 4,
		psiCpuMs: 5.25,
		psiMemoryMs: 6,
		psiIoMs: 7,
		nixBuiltPaths: 0,
		nixSubstitutedPaths: 9,
		nixDownloadedBytes: 10,
	};
	const sample = (job: string, minutes: number, wallMs: number, metrics: Record<string, number>) =>
		ciRun(job, minutes, wallMs, metrics, [
			{ name: "compile", status: "success", wallMs, cpuMs: 100.5, peakMemoryBytes: 20, nixBuiltPaths: 0 },
			{ name: "link", status: "failure", wallMs: 50 },
		]);
	for (const job of ["wall", "cpu", "builds", "normal", "legacy"]) {
		await post("ci", sample(job, 8 * 24 * 60, 100000, { ...resources, cpuMs: 100000000, nixBuiltPaths: 80 }));
		if (job !== "legacy") for (const days of [2, 3, 4]) await post("ci", sample(job, days * 24 * 60, 1000, resources));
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
	expect(await read("SELECT job, runs, regressions FROM ui_ci_runs WHERE days = 1 ORDER BY job")).toEqual([
		{ job: "builds", runs: 1, regressions: 1 },
		{ job: "cpu", runs: 1, regressions: 1 },
		{ job: "legacy", runs: 1, regressions: 0 },
		{ job: "normal", runs: 1, regressions: 0 },
		{ job: "wall", runs: 1, regressions: 1 },
	]);
	expect(
		await read(`SELECT mean_wall_ms, p50_wall_ms, p95_wall_ms, max_wall_ms, cpu_hours, peak_memory_bytes,
		io_read_bytes, io_write_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms, nix_built_paths, nix_substituted_paths,
		nix_downloaded_bytes FROM ui_ci_runs WHERE days=7 AND job='normal'`),
	).toEqual([
		{
			mean_wall_ms: 1250,
			p50_wall_ms: 1000,
			p95_wall_ms: expect.closeTo(1850, 6),
			max_wall_ms: 2000,
			cpu_hours: 4,
			peak_memory_bytes: 200,
			io_read_bytes: 12,
			io_write_bytes: 16,
			psi_cpu_ms: 21,
			psi_memory_ms: 24,
			psi_io_ms: 28,
			nix_built_paths: 0,
			nix_substituted_paths: 36,
			nix_downloaded_bytes: 40,
		},
	]);
	expect(await read("SELECT cpu_hours,nix_built_paths FROM ui_ci_runs WHERE days=1 AND job='legacy'")).toEqual([
		{ cpu_hours: null, nix_built_paths: null },
	]);
	expect(
		await read(`SELECT stage,runs,failures,max_wall_ms,round(cpu_hours * 3600000, 3) AS cpu_ms,peak_memory_bytes,nix_built_paths,regressions
		FROM ui_ci_stages WHERE days=1 AND job='wall' ORDER BY stage`),
	).toEqual([
		{
			stage: "compile",
			runs: 1,
			failures: 0,
			max_wall_ms: 2001,
			cpu_ms: 100.5,
			peak_memory_bytes: 20,
			nix_built_paths: 0,
			regressions: 1,
		},
		// A stage that never succeeded has no wall times and no baseline to regress from.
		{
			stage: "link",
			runs: 1,
			failures: 1,
			max_wall_ms: null,
			cpu_ms: null,
			peak_memory_bytes: null,
			nix_built_paths: null,
			regressions: 0,
		},
	]);
});

test("baselines and wall times use only successes, yet every attempt is compared once three successes precede it", async () => {
	const tenMinutes = 10 * minute;
	const post10 = (job: string, at: number, status = "success", wallMs = tenMinutes) =>
		post("ci", ciRun(job, at, wallMs, { status, cpuMs: wallMs }));
	for (const [job, status] of [
		["cancelled", "cancelled"],
		["failed", "failure"],
	] as const) {
		// Interleave so that an all-attempt median would sit at 30 seconds when the last success starts.
		for (let i = 0; i < 6; i++) await post10(job, 300 - i, status, 30000);
		for (let i = 0; i < 4; i++) await post10(job, 200 - i * 10);
		await post10(job, 60);
	}
	for (let i = 0; i < 4; i++) await post10("timeout", 200 - i * 10);
	await post10("timeout", 60, "cancelled", 2 * tenMinutes + 1);
	await post10("single", 200);
	await post10("single", 60, "success", 3 * tenMinutes);
	await post10("two", 200);
	await post10("two", 190);
	await post10("two", 60, "success", 3 * tenMinutes);
	expect(
		await read(`SELECT job, runs, failures, regressions, p50_wall_ms, max_wall_ms, cpu_hours FROM ui_ci_runs
		WHERE days = 1 AND job IN ('cancelled', 'failed', 'timeout', 'single', 'two') ORDER BY job`),
	).toEqual([
		{
			job: "cancelled",
			runs: 11,
			failures: 0,
			regressions: 0,
			p50_wall_ms: tenMinutes,
			max_wall_ms: tenMinutes,
			cpu_hours: 3180000 / 3600000,
		},
		{
			job: "failed",
			runs: 11,
			failures: 6,
			regressions: 0,
			p50_wall_ms: tenMinutes,
			max_wall_ms: tenMinutes,
			cpu_hours: 3180000 / 3600000,
		},
		{
			job: "single",
			runs: 2,
			failures: 0,
			regressions: 0,
			p50_wall_ms: 2 * tenMinutes,
			max_wall_ms: 3 * tenMinutes,
			cpu_hours: 2400000 / 3600000,
		},
		{
			job: "timeout",
			runs: 5,
			failures: 0,
			regressions: 1,
			p50_wall_ms: tenMinutes,
			max_wall_ms: tenMinutes,
			cpu_hours: 3600001 / 3600000,
		},
		{
			job: "two",
			runs: 3,
			failures: 0,
			regressions: 0,
			p50_wall_ms: tenMinutes,
			max_wall_ms: 3 * tenMinutes,
			cpu_hours: 3000000 / 3600000,
		},
	]);
	// Prove the cases above sit just under the gate: one more prior success flags the same run.
	await post10("two", 180);
	expect(await read("SELECT regressions FROM ui_ci_runs WHERE days = 1 AND job = 'two'")).toEqual([{ regressions: 1 }]);
});

test("the CLI's stage artifact reaches job and stage views through the real ingest route", async () => {
	const stages = join(tempDir(), "stages.jsonl");
	writeFileSync(
		stages,
		`${JSON.stringify({ name: "compile", status: "success", wallMs: 123, ioReadBytes: 456, nixBuiltPaths: 2 })}\n`,
	);
	await ciPost(
		{ stages, report: null, status: "success", startedAt: ago(3), endedAt: ago(2), job: "sent" },
		{
			env: {
				GITHUB_REPOSITORY: repository,
				GITHUB_RUN_ID: "123456",
				GITHUB_RUN_ATTEMPT: "1",
				GITHUB_WORKFLOW: "Queue",
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1-test",
				GITHUB_SHA: sha(43),
				QUEST_INGEST_URL: "https://ingest.example",
				QUEST_INGEST_TOKEN: "one",
			},
			now: () => now,
			fetch: (url, init) => fetch(new URL(new URL(url).pathname, server.url), init),
		},
	);
	expect(await read("SELECT io_read_bytes,nix_built_paths FROM ui_ci_runs WHERE days=1 AND job='sent'")).toEqual([
		{ io_read_bytes: 456, nix_built_paths: 2 },
	]);
	expect(await read("SELECT stage,max_wall_ms FROM ui_ci_stages WHERE days=1 AND job='sent'")).toEqual([
		{ stage: "compile", max_wall_ms: 123 },
	]);
});
