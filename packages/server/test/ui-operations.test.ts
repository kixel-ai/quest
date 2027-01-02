// The host, cache and ingestion panels.

import { expect, test } from "bun:test";
import type { HostGateRun, HostMetricsUpload } from "@kixel-ai/quest-core/host-metrics";
import { TASK_CACHE_EVENTS_LIMIT } from "@kixel-ai/quest-protocol/task-cache";
import { STALE_MINUTES } from "../src/health";
import { exec, insert, rows } from "../src/shared/clickhouse";
import {
	cacheToken,
	clock,
	data,
	db,
	HOST_TOKEN,
	postCacheEvent,
	reader,
	SECOND_HOST_TOKEN,
	STREAMS,
	servePanels,
	server,
} from "./panels";
import { admit, breakage, DAY, iso, repositoryId, reviewRun, session } from "./seed";
import { canonical as hostMetrics } from "./wire/host-metrics";

servePanels();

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
		clock.at = now - 2 * DAY;
		expect((await post({ ...event, units: [{ task: "check", seconds: 5 }] })).status).toBe(204);
		clock.at = now;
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
		clock.at = undefined;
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
		clock.at = hour * 1000;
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
		clock.at = undefined;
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

test("30-day gate and admission waits roll up hours within each UTC day", async () => {
	const host = "daily-test";
	const midnight = Date.parse(`${new Date(Date.now() - DAY).toISOString().slice(0, 10)}T00:00:00Z`);
	const hours = [iso(midnight + 3_600_000), iso(midnight + 7_200_000)];
	await insert(
		db,
		"host_gate_runs",
		[80, 40, 40, 40].map((wait, i) => {
			const start = hours[i ? 1 : 0]!;
			return {
				host,
				event_id: String(i),
				start,
				admitted: iso(Date.parse(start) + wait),
				end: iso(Date.parse(start) + 100),
			};
		}),
	);
	await insert(db, "host_admit_waits", [{ host, start: hours[1], end: iso(midnight + 7_200_050) }]);
	expect((await data("hostQueueWaits", "?days=7")).rows.filter((row) => row.host === host)).toHaveLength(2);
	expect((await data("hostQueueWaits", "?days=30")).rows.filter((row) => row.host === host)).toEqual([
		{ host, hour: iso(midnight).slice(0, 19).replace("T", " "), gate_queue_ms_per_run: 50, admit_ms_per_wait: 50 },
	]);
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
		gateRuns: [manual],
		admitWaits: [{ kind: "agent-admit", harness: "codex", session: sessionId, start, end, waitReason: "memory" }],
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

	expect((await post("host-metrics", upload, "wrong")).status).toBe(401);
	// Old clients posting any retired top-level field are refused whole under the strict contract, storing no rows.
	const retired = {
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
		rollups: [],
		cacheSavings: [],
		cacheScrapes: [{ kind: "scrape", source: "mbx", start, end, counters: { actionHits: 7 } }],
	};
	for (const [key, value] of Object.entries(retired)) {
		const refused = await post("host-metrics", { ...upload, [key]: value });
		expect(refused.status, key).toBe(400);
		expect(JSON.stringify(refused.body), key).toContain(`unknown field ${key}`);
	}
	expect((await post("host-metrics", { ...upload, ...retired })).status).toBe(400);
	for (const table of ["host_gate_runs", "host_admit_waits", "host_metrics", "cache_savings"])
		expect(await rows(db, `SELECT count() AS n FROM ${table} WHERE host = 'ops-fixture'`), table).toEqual([{ n: 0 }]);

	expect((await post("host-metrics", upload)).status).toBe(200);
	expect((await post("host-metrics", upload)).status).toBe(200);
	expect(
		(
			await post("host-metrics", {
				...upload,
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
			`SELECT host, gate_runs, gate_queue_ms, admit_waits
			 FROM v_host_health WHERE host = 'ops-fixture' ORDER BY hour DESC`,
		),
	).toEqual([
		{ host: "ops-fixture", gate_runs: 3, gate_queue_ms: 1400, admit_waits: 1 },
		{ host: "ops-fixture", gate_runs: 1, gate_queue_ms: 1000, admit_waits: 0 },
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

	const filter = "?host=ops-fixture";
	// The retired tables remain intact for historical reads, and slim uploads write nothing to them.
	for (const table of ["host_metrics", "cache_savings"])
		expect(await rows(db, `SELECT count() AS n FROM ${table} FINAL WHERE host = 'ops-fixture'`), table).toEqual([
			{ n: 0 },
		]);
	expect((await data("hostCommands", "?host=untrusted-host-label")).rows).toEqual([]);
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
			`SELECT person, sum(gate_runs) AS gate_runs, sum(admit_waits) AS admit_waits
			 FROM v_host_health WHERE host = 'ops-fixture' GROUP BY person ORDER BY person`,
		),
	).toEqual([
		{ person: "dev", gate_runs: 4, admit_waits: 1 },
		{ person: "second", gate_runs: 1, admit_waits: 1 },
	]);
});

test("ingestion health flags quiet hosts and empty streams and splits spend", async () => {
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
			gate_runs: 0,
		},
		{
			host: "cover-silent",
			host_status: "no heartbeat",
			beat: false,
			sessions: 1,
			reviews: 0,
			gate_runs: 0,
		},
		{
			host: "cover-stale",
			host_status: "stale",
			beat: true,
			sessions: 0,
			reviews: 0,
			gate_runs: 0,
		},
		{
			host: "cover-active",
			host_status: "active",
			beat: true,
			sessions: 1,
			reviews: 1,
			gate_runs: 1,
		},
		{
			host: "cover-partial",
			host_status: "active",
			beat: true,
			sessions: 1,
			reviews: 0,
			gate_runs: 0,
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
		host_gate_runs: 1,
	});
	expect(after.rows.find(({ stream }) => stream === "review_runs")!.latest_at).not.toBeNull();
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

test("a slim upload stores an Antigravity caller's gate runs and admission waits", async () => {
	const now = Date.now();
	const caller = { harness: "agy" as const, session: "5d3c2b1a-6f7e-4d8c-9b0a-1f2e3d4c5b6a" };
	const [sample] = hostMetrics;
	const span = { start: iso(now - 60_000), end: iso(now - 30_000) };
	const upload: HostMetricsUpload = {
		host: sample.host,
		at: iso(now),
		gateRuns: [{ ...sample.gateRuns[0], ...span, admitted: span.start, ...caller }],
		admitWaits: [{ ...sample.admitWaits[0], ...span, ...caller }],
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
