import { beforeAll, expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { parameters, queries } from "../dashboards/queries";
import { dashboard } from "../dashboards/server";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { issueEvent, seedIssues } from "../src/shared/issues";
import { concurrent, sharedClickHouse } from "./clickhouse";
import { ENDED_WRITER, populate, syntheticWriter } from "./fixture";
import { admit, breakage, DAY, iso, pull, repositoryId, reviewRun, round, session, snapshot } from "./seed";

let db: Connection;
let at = Date.now();
let site: ReturnType<typeof dashboard>;
const repository = "kixel-ai/quest";
const id = repositoryId(repository);
beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	await populate(db, 0.25, 16);
	site = dashboard(
		async () => "user",
		clickhouse.reader,
		{ expectedHosts: ["absent"], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) },
		() => at,
	);
});
async function get<Row = { cpu_hours: number }>(path: string) {
	const res = await site(new Request(`http://dashboard${path}`));
	expect(res.status, path).toBe(200);
	return (await res.json()) as {
		data: Record<string, unknown[]> & {
			repoSummary: { r: string; seeded: unknown; imports: number | null }[];
		};
		more: boolean;
		rows: Row[];
	};
}
// EXPLAIN runs scalar subqueries rather than printing them, so it shows every fold but v_breakage_lookup's shared one.
test("no read plans more than one breakage fold of its own", async () => {
	const reads = [
		...Object.entries(pages).flatMap(([page, reads]) =>
			Object.entries(reads).map(([key, sql]) => ({
				name: `${page} ${key}`,
				sql,
				params: { param_repo: repository, param_stall: "10" },
			})),
		),
		...Object.entries(queries).map(([name, { sql }]) => ({ name, sql, params: parameters(new URLSearchParams()) })),
	];
	const folds = new Map<string, number>();
	await concurrent(reads, 3, async ({ name, sql, params }) => {
		const plan = await exec(db, `EXPLAIN ${sql}`, { ...params, final: "1" });
		folds.set(name, plan.split(`${db.database}.breakage_reports`).length - 1);
	});
	// The bugs report shows each breakage's own fields, so it folds them itself.
	expect(folds.get("bugs")).toBe(1);
	expect([...folds].filter(([, count]) => count > 1)).toEqual([]);
});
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
			expect(data.anomalies).toMatchObject({
				spend: { ok: true },
				escapeRate: { ok: true },
				cacheHitRate: { ok: expect.any(Boolean) },
				runawaySessions: { ok: true },
				unpricedModels: { ok: true },
				alertEscalations: { ok: true, active: 0 },
			});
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
test("a repository's page needs an admitted one, which may have no telemetry", async () => {
	expect((await site(new Request("http://dashboard/dashboard/project?repo=unknown/repo"))).status).toBe(404);
	await admit(db, "empty/repo");
	at += 60_000;
	const { data } = await get("/dashboard/project?repo=empty/repo");
	for (const key of Object.keys(pages.project)) expect(Array.isArray(data[key]), key).toBe(true);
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
test("an empty listing, issue edits, late webhooks and PRs remain distinct across refreshes", async () => {
	const start = new Date(at).toISOString();
	const base = { title: "one", number: 5, labels: [], state: "open", updated_at: start };
	const event = (issue: object) => issueEvent(db, { repository: { id, full_name: repository }, issue });
	await seedIssues(db, id, start, [
		{ ...base, pull_request: {} },
		{ ...base, number: 1 },
	]);
	await event({ ...base, labels: [{ name: "Quest" }], updated_at: new Date(at + 2000).toISOString() });
	await event({ ...base, state: "closed" });
	const imports = async () =>
		(await get("/dashboard/projects")).data.repoSummary.find((x) => x.r === repository)?.imports;
	at += 60_000;
	expect(await imports()).toBe(1);
	await seedIssues(db, id, new Date(at).toISOString(), []);
	expect(await imports()).toBe(1);
	at += 60_000;
	expect(await imports()).toBe(0);
});

test("an archived repository stays listed with no untriaged issues or open PRs", async () => {
	const repository = "archived/pages";
	const id = repositoryId(repository);
	await admit(db, repository);
	await seedIssues(db, id, iso(at), [{ title: "one", number: 1, labels: [], state: "open", updated_at: iso(at) }]);
	await insert(db, "pulls", [pull({ repository, number: 1 })]);
	const summary = async () => {
		at += 60_000;
		return (await get("/dashboard/projects")).data.repoSummary.find((x) => x.r === repository);
	};
	expect(await summary()).toMatchObject({ archived: false, imports: 1, ready: 1 });
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: true, archived: true, at: iso(at) },
	]);
	expect(await summary()).toMatchObject({ archived: true, imports: 0, ready: 0 });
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
	await insert(db, "decisions", [
		{ ...key, at: time(55), surfaced: true, answer_ms: 5, title: "Pick" },
		{ ...key, at: time(56), surfaced: false, title: "Local" },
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
		"decision",
		"decision",
		"ci",
		"session",
		"session",
		"queue",
		...Array(101).fill("pull"),
	]);
	expect(events[0]!.detail).toContain("passed");
	expect(events[0]!.detail).toContain("2 findings");
	expect(events[1]!.detail).toContain("1 ms");
	expect(events[9]!.detail).toContain("conflict");
	expect(new Set(events.map((x) => x.at)).size).toBe(events.length);
});

test("Project detail summarizes untriaged issues and GitHub merge flags under the current repository name", async () => {
	const old = "backlog/before";
	const r = "backlog/after";
	const repository_id = repositoryId(old);
	await admit(db, old);
	await seedIssues(db, repository_id, iso(at), [{ number: 11, title: "Import me", labels: [] }]);
	await insert(db, "pulls", [pull({ repository: old, number: 12, auto_merge: false, merge_queue: true })]);
	await insert(db, "repository_names", [{ repository_id, name: r, at: iso(at), source: "repository.renamed" }]);
	at += 60_000;
	const { data } = await get(`/dashboard/project?repo=${encodeURIComponent(r)}`);
	expect(data.repoSummary).toEqual([expect.objectContaining({ r, imports: 1, merging: 1, ready: 0, draft: 0 })]);
});

test("attention separates hand-backs and merge picks from queued work", async () => {
	const repository = "demo/triage";
	await admit(db, repository);
	const now = Date.now();
	const wait_items = [{ party: "Maintainer", kind: "action", pc: true, text: "Connect device", choices: "[]" }];
	const tree = snapshot(repository, 1, now, [{ path: "quest/m0/a.md", wait_items, state: "waiting" }]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	const pulls = [
		{ draft: true, wait_items },
		{ afk_unsure: true },
		{},
		{ auto_merge: true },
		{ merge_queue: true },
		{},
		{ draft: true },
		{ wait_items },
		{},
	];
	await insert(
		db,
		"pulls",
		pulls.map((fields, i) => pull({ repository, number: i + 1, updated_at: iso(now - i * 1000), ...fields })),
	);
	await insert(
		db,
		"review_runs",
		[3, 4, 5, 6, 7, 9].map((number) => reviewRun({ repository, number, outcome: "passed" })),
	);
	await insert(db, "queue_snapshots", [
		{
			repository,
			repository_id: repositoryId(repository),
			base: "main",
			at: iso(now - 2000),
			entries: [3, 6].map((number) => ({ number, enqueued_at: iso(now - 3000), testing_since: null })),
		},
	]);
	await insert(
		db,
		"queue_events",
		["queued", "dropped", "testing"].map((state, i) => ({
			repository,
			repository_id: repositoryId(repository),
			base: "main",
			number: state === "testing" ? 9 : 3,
			candidate: "1".padStart(40, "0"),
			state,
			at: iso(now - 1000 + i),
			reason: state === "dropped" ? "conflict" : null,
		})),
	);
	await insert(db, "sessions", [
		session({
			repository,
			session: "fallback",
			pulls: [1],
			end: iso(now),
			model: null,
			effort: null,
			models: [
				{
					model: "fallback",
					effort: "high",
					input: 0,
					cache_write: 0,
					cache_read: 0,
					output: 0,
					cost: 0,
					complete: true,
				},
			],
		}),
	]);
	await insert(db, "heartbeats", [{ host: "quiet", at: iso(now - DAY) }]);
	await insert(
		db,
		"ci_runs",
		["success", "failure", "failure"].map((status, i) => ({
			repository,
			run_id: i + 1,
			workflow: "check",
			job: "gate",
			status,
			started_at: iso(now - 2000),
			ended_at: iso(now - 1000),
		})),
	);
	at += 60_000;
	const { data } = await get("/dashboard/attention");
	expect(data.queueBacklogs).toContainEqual(expect.objectContaining({ r: repository, n: 3, reason: "conflict" }));
	expect(data.ciFailing).toContainEqual(expect.objectContaining({ r: repository, j: "gate" }));
	expect(data.hosts).toContainEqual(expect.objectContaining({ h: "quiet", s: "stale" }));
	expect(data.repoSummary).toContainEqual(
		expect.objectContaining({
			r: repository,
			draft: 2,
			ready: 3,
			merging: 4,
			maintainer_waiting: 2,
		}),
	);
	const path = `/dashboard/project?repo=${repository}`;
	const detail = (await get(path)).data;
	expect(detail.repoSummary).toEqual([expect.objectContaining({ r: repository, draft: 2, ready: 3, merging: 4 })]);
	await insert(db, "pulls", [pull({ repository, number: 10 })]);
	expect((await get(path)).data.repoSummary).toEqual([expect.objectContaining({ r: repository, ready: 3 })]);
	at += 60_000;
	expect((await get(path)).data.repoSummary).toEqual([expect.objectContaining({ r: repository, ready: 4 })]);
});

test("weekly spend summarizes closed-unmerged PRs across repositories", async () => {
	const ended = iso(Date.now() - DAY);
	const repository = "weekly/waste";
	const before = ((await get("/dashboard/models/spend")).data.wastedTrend as { closed_prs: number }[]).reduce(
		(total, row) => total + Number(row.closed_prs),
		0,
	);
	await insert(db, "pulls", [
		...Array.from({ length: 500 }, (_, i) =>
			pull({ repository: `weekly/merged${i}`, state: "merged", merged_at: ended }),
		),
		pull({ repository, state: "closed", closed_at: ended }),
	]);
	at += 60_000;
	const after = ((await get("/dashboard/models/spend")).data.wastedTrend as { closed_prs: number }[]).reduce(
		(total, row) => total + Number(row.closed_prs),
		0,
	);
	expect(after).toBe(before + 1);
});
test("Quality counts a repository's escapes and merges by week, and Spend its models and each landing's fixes", async () => {
	const repository = "quality/escapes";
	await admit(db, repository);
	const ago = (days: number) => iso(Date.now() - days * DAY);
	const trend = async () => {
		const { data } = await get("/dashboard/models/quality");
		const rows = data.escapesTrend as { x: string; people: number }[];
		return { data, people: Number(rows.find(({ x }) => x === ago(1).slice(0, 10))!.people) };
	};
	const before = (await trend()).people;
	const landed = (number: number, days: number) => pull({ repository, number, state: "merged", merged_at: ago(days) });
	await insert(db, "pulls", [landed(1, 2), landed(2, 10), landed(3, 1)]);
	const escaped = (culprit: number, days: number, found: string) =>
		breakage({ repository, fix_repository: repository, culprit, fix: 3, found, at: ago(days) });
	await insert(db, "breakage_reports", [escaped(1, 1, "person"), escaped(2, 9, "check")]);
	const spent = (name: string, number: number, cost: number, days: number) =>
		session({
			repository,
			session: name,
			pulls: [number],
			cost,
			start: ago(days),
			models: [
				{
					model: "quality-model",
					effort: "high",
					input: 0,
					cache_write: 0,
					cache_read: 0,
					output: 0,
					cost,
					complete: true,
				},
			],
		});
	// Costly enough to stay among the landings the panel lists.
	await insert(db, "sessions", [spent("quality-write", 1, 30_000, 2), spent("quality-fix", 3, 40_000, 1)]);
	at += 60_000;
	const { data, people } = await trend();
	expect(people).toBe(before + 1);
	expect((data.escapesByRepo as { r: string }[]).filter((row) => row.r === repository)).toEqual([
		{ r: repository, e7: 1, m7: 2, e_prior: 1, m_prior: 1, people: 1, checks: 0, reviewers: 0 } as { r: string },
	]);
	const spend = (await get("/dashboard/models/spend")).data;
	const shifts = (spend.shifts as { m: string; a: number }[]).filter((row) => row.m === "quality-model");
	expect(shifts.reduce((total, row) => total + Number(row.a), 0)).toBe(70_000);
	// The fix's cost splits evenly between the two PRs it repaired.
	expect(spend.costs).toContainEqual(expect.objectContaining({ r: repository, n: 1, a: 30_000, f: 20_000, c: 50_000 }));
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
	at += 60_000;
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

test("Model Health times sessions that report no turns, recent beside baseline", async () => {
	const now = Date.now();
	const ran = (name: string, ago: number, minutes: number) =>
		session({
			session: name,
			model: "timed-model",
			start: iso(now - ago - minutes * 60_000),
			end: iso(now - ago),
			timing: null,
		});
	await insert(db, "sessions", [
		ran("timed-recent", 60_000, 10),
		ran("timed-base-1", 3 * DAY, 20),
		ran("timed-base-2", 4 * DAY, 40),
	]);
	const { data } = await get("/dashboard/models/health");
	expect(data.durations).toContainEqual(
		expect.objectContaining({ m: "timed-model", rn: 1, bn: 2, rp: 600_000, bp: 1_800_000 }),
	);
});
