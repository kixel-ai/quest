import { expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { queries } from "../dashboards/queries";
import { insert, rows } from "../src/shared/clickhouse";
import { concurrent } from "./clickhouse";
import { ENDED_WRITER, syntheticWriter } from "./fixture";
import { admit, DAY, iso, pull, repositoryId, reviewRun, round, session } from "./seed";
import { clock, db, get, repository, servePages } from "./site";

servePages();

const pathFor = (name: string) => `/dashboard/${name}${name === "project" ? `?repo=${repository}` : ""}`;
test("every tab reads a populated store as the restricted reader", async () => {
	await concurrent(Object.keys(pages), 3, async (name) => {
		const { data } = await get(pathFor(name));
		for (const key of Object.keys(pages[name as keyof typeof pages])) expect(Array.isArray(data[key]), key).toBe(true);
		if (name === "attention" || name === "projects") {
			expect(data.quests).toBeUndefined();
			expect(data.repoSummary).toHaveLength(4);
			expect(JSON.stringify(data.repoSummary)).not.toContain("quest/m");
		}
		if (name === "attention") {
			expect(data.pulse).toHaveLength(30);
			expect(data.ciTrend).toHaveLength(30);
			expect(data.cacheTrend).toHaveLength(30);
			const cacheLookups = (data.cacheTrend as { h: number | string; m: number | string }[]).reduce(
				(sum, row) => sum + Number(row.h) + Number(row.m),
				0,
			);
			expect(cacheLookups).toBeGreaterThan(0);
			expect(data.anomalies).toMatchObject({
				spend: { ok: true },
				escapeRate: { ok: true },
				cacheHitRate: { ok: expect.any(Boolean), remote: expect.any(Object) },
				runawaySessions: { ok: true },
				unpricedModels: { ok: true },
				alertEscalations: { ok: true, active: 0 },
			});
			expect((data.anomalies as unknown as { cacheHitRate: object }).cacheHitRate).not.toHaveProperty("host");
			expect(data.hosts).toContainEqual(expect.objectContaining({ h: "absent", s: "missing" }));
		}
		if (name === "attention" || name === "system/ci") expect(data.redStreaks).toEqual([]);
		if (name === "system/alerts") expect(data.escalations).toMatchObject({ active: 0, escalations: [] });
		if (name === "projects") {
			expect(data.releases).toHaveLength(1);
		}
		if (name === "project") {
			expect(data.trends).toHaveLength(30);
			expect(data.ciTrend).toHaveLength(30);
			expect(data.repoSummary).toEqual([expect.objectContaining({ r: repository })]);
			for (const key of ["queueTimes", "ci"])
				for (const row of data[key]!) expect(row).toMatchObject({ r: repository });
		}
		if (name === "models/spend") expect(data.prices.length).toBeGreaterThan(0);
		if (name === "system/fleet") expect(data.expected).toEqual(["absent"]);
		if (name === "models/health") {
			const arms = new Set((data.experiments as { cell: string }[]).map((row) => row.cell));
			expect(arms.has(`arm:${ENDED_WRITER}:A`)).toBe(true);
			for (const arm of ["A", "B"]) expect(arms.has(`arm:${syntheticWriter.id}:${arm}`)).toBe(false);
		}
		if (name === "projects") {
			expect(data.releases).toMatchObject([
				{ upstream_repository: repository, tag: "v1", repository: "moq-dev/moq", current: false },
			]);
			expect(data.repoSummary.every((r) => r.seeded === null)).toBe(true);
		}
	});
});

test("every report accepts its named filters and the default window", async () => {
	await concurrent(Object.keys(queries), 3, async (name) => {
		const filter = queries[name as keyof typeof queries].sql.includes("{pr:") ? "?repo=kixel-ai%2Fquest&pr=1" : "";
		const result = await get(`/reports/${name}${filter}`);
		expect(result.rows.length).toBeLessThanOrEqual(100);
	});
	const result = await get("/reports/hostCommands?days=7");
	const source = await rows<{ hours: number }>(
		db,
		"SELECT sum(cpu_ms)/3600000 hours FROM host_gate_runs FINAL WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)",
	);
	expect(source[0]!.hours).toBeGreaterThan(0);
	expect(result.rows.reduce((n: number, x: { cpu_hours: number }) => n + x.cpu_hours, 0)).toBeCloseTo(source[0]!.hours);
	expect((await get(`/reports/pulls?repo=${encodeURIComponent("x' OR 1=1 --")}`)).rows).toEqual([]);
});

test("PR detail merges overlapping seats and pages only this PR's events across a rename", async () => {
	const repository = "timeline/old";
	const repo = "timeline/current";
	const key = { repository, number: 42 };
	await admit(db, repository);
	const time = (ms: number) => iso(Date.UTC(2026, 0, 1) + ms);
	await insert(db, "repository_names", [
		{ repository_id: repositoryId(repository), name: repo, at: time(1000), source: "seed" },
	]);
	await insert(db, "pulls", [pull(key)]);
	const seats = [
		[10, 40],
		[20, 50],
		[22, 25],
		[80, 90],
		[95, 92],
	] as const;
	await insert(
		db,
		"sessions",
		seats.map(([start, end], i) =>
			session({
				repository,
				session: `timeline-${i}`,
				harness: "codex",
				role: "reviewing",
				pulls: i ? [] : [42],
				start: time(start),
				end: time(end),
			}),
		),
	);
	await insert(
		db,
		"review_rounds",
		seats.map((_, i) => round({ ...key, session: `timeline-${i}`, seat: i ? "second" : "pick", findings: 2 })),
	);
	await insert(db, "review_runs", [reviewRun(key)]);
	await insert(db, "host_gate_runs", [
		{
			session: "timeline-0",
			harness: "codex",
			start: time(11),
			admitted: time(12),
			end: time(15),
			command: "just test",
		},
		{ session: "timeline-0", harness: "codex", repository: "another/repo", start: time(13), end: time(16) },
	]);
	await insert(
		db,
		"ci_runs",
		[42, 43, null].map((number, i) => ({
			repository,
			number,
			branch: "shared",
			run_id: i,
			started_at: time(60),
			ended_at: time(65),
			status: "success",
		})),
	);
	await insert(db, "queue_events", [{ ...key, state: "dropped", reason: "conflict", at: time(100) }]);
	await insert(db, "pull_events", [
		...Array.from({ length: 101 }, (_, i) => ({ ...key, action: "opened", at: time(110 + i) })),
		{ ...key, repository: "other/repo", at: time(1) },
		{ ...key, number: 43, at: time(2) },
	]);
	const report = (name: string) => `/reports/${name}?repo=${repo}&pr=42`;
	for (const name of ["prLifecycle", "prWaits"])
		expect((await get(report(name))).rows[0]).toMatchObject({
			review_ms: 85,
			review_active_ms: 50,
			review_session_ms: 73,
			review_gap_ms: 35,
		});
	type Event = { kind: string; detail: string; at: string };
	const first = await get<Event>(report("prTimeline"));
	expect(first.rows).toHaveLength(100);
	expect(first.more).toBe(true);
	const last = await get<Event>(`${report("prTimeline")}&offset=100`);
	expect(last.more).toBe(false);
	const events = [...first.rows, ...last.rows];
	expect(events.map((x) => x.kind)).toEqual([
		"session",
		"gate",
		"session",
		"session",
		"ci",
		"session",
		"session",
		"queue",
		...Array(101).fill("pull"),
	]);
	expect(events[0]!.detail).toContain("passed");
	expect(events[0]!.detail).toContain("2 findings");
	expect(events[1]!.detail).toContain("1 ms");
	expect(events[7]!.detail).toContain("conflict");
	expect(new Set(events.map((x) => x.at)).size).toBe(events.length);
});

test("System links keep their repository when another project takes its name", async () => {
	const old = "ops/old";
	await admit(db, old, "ops/other");
	const start = Date.now() - DAY;
	const caller = { harness: "claude", session: "ops-rename", host: "ops-rename" };
	const event = { ...caller, person: "dev", event_id: "ops", start: iso(start), end: iso(start + 60000) };
	await insert(db, "sessions", [session({ ...caller, repository: old, named_at: iso(start) })]);
	await insert(db, "host_admit_waits", [{ ...event, wait_reason: "memory" }]);
	await insert(db, "host_gate_runs", [{ ...event, context: "agent", repository: old, cpu_ms: 3600000 }]);
	await insert(db, "repository_names", [
		{ repository_id: repositoryId(old), name: "ops/current", at: iso(start + 70000), source: "repository.renamed" },
		{ repository_id: repositoryId("ops/other"), name: old, at: iso(start + 80000), source: "repository.renamed" },
	]);
	const job = { repository: old, workflow: "ops", job: "build", attempt: 1 };
	await insert(db, "ci_runs", [
		{ ...job, run_id: 1, status: "failure", started_at: iso(start), ended_at: iso(start + 1000) },
		{ ...job, run_id: 2, status: "failure", started_at: iso(start + 1000), ended_at: iso(start + 2000) },
		{ ...job, run_id: 3, status: "failure", started_at: iso(start + 2000), ended_at: iso(start + 3000) },
		{ ...job, run_id: 4, status: "success", started_at: iso(start + 90000), ended_at: iso(start + 91000) },
	]);
	clock.at += 60_000;
	const { data } = await get("/dashboard/system/fleet");
	for (const key of ["cpu", "waits"]) {
		expect(data[key]).toContainEqual(expect.objectContaining({ h: caller.host, r: "ops/current" }));
		expect(data[key]).not.toContainEqual(expect.objectContaining({ h: caller.host, r: old }));
	}
	const { data: ci } = await get("/dashboard/system/ci");
	expect(ci.ci).toContainEqual(expect.objectContaining({ w: "ops", r: "ops/current", n: 3, f: 3 }));
	expect(ci.ci).not.toContainEqual(expect.objectContaining({ w: "ops", r: old }));

	const filter = `?days=7&repo=${encodeURIComponent(old)}`;
	expect((await get(`/reports/ciRuns${filter}`)).rows).toContainEqual(expect.objectContaining({ runs: 4 }));
	for (const report of ["hostCommands", "hostWaits"]) {
		expect((await get(`/reports/${report}${filter}`)).rows).toContainEqual(
			expect.objectContaining({ host: caller.host }),
		);
	}
});
