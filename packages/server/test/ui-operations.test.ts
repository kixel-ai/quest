// The host, cache and ingestion panels.

import { expect, test } from "bun:test";
import {
	type CacheSavingsSummary,
	HOST_METRICS_LIMITS,
	type HostGateRun,
	type HostMetricsUpload,
} from "@kixel-ai/quest-core/host-metrics";
import { TASK_CACHE_EVENTS_LIMIT } from "@kixel-ai/quest-protocol/task-cache";
import { pages } from "../dashboards/pages";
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

test("30-day operations panels roll up hourly samples within each UTC day", async () => {
	const host = "daily-test";
	const midnight = Date.parse(`${new Date(Date.now() - DAY).toISOString().slice(0, 10)}T00:00:00Z`);
	const hours = [iso(midnight + 3_600_000), iso(midnight + 7_200_000)];
	const sample = iso(midnight + 7_200_000 + 15 * 60_000);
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
	const upload: Required<HostMetricsUpload> = {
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
	const summary = (at: string, units: CacheSavingsSummary["units"]) => ({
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
	const slim = { host: upload.host, at: upload.at, gateRuns: upload.gateRuns, admitWaits: upload.admitWaits };
	for (const key of ["rollups", "cacheSavings", "cacheScrapes"] as const)
		expect((await post("host-metrics", { ...slim, [key]: upload[key] })).status, key).toBe(400);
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
	expect(
		await rows(
			db,
			`SELECT task, sum(misses) AS misses FROM cache_savings FINAL
			 WHERE host = 'ops-fixture' AND outcome = 'ran' GROUP BY task ORDER BY task`,
		),
	).toEqual(cargoTasks.map((task) => ({ task, misses: cratesPerTask + (task === "build" ? 3 : 0) })));

	const filter = "?host=ops-fixture";
	// Older senders still write hardware rows under the authenticated host.
	expect(
		await rows(
			db,
			`SELECT host, person, cores, cpu_ms, cpu_capacity_ms, memory_peak_bytes, queued_gates
		FROM host_metrics FINAL WHERE host = 'ops-fixture'`,
		),
	).toEqual([
		{
			host: "ops-fixture",
			person: "dev",
			cores: 2,
			cpu_ms: 1000,
			cpu_capacity_ms: 4000,
			memory_peak_bytes: 500,
			queued_gates: 3,
		},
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
