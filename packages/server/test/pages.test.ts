import { beforeAll, expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { queries } from "../dashboards/queries";
import { WRITER_EXPERIMENTS } from "@kixel-ai/quest-core/core";
import { dashboard } from "../dashboards/server";
import { sharedClickHouse, concurrent } from "./clickhouse";
import { populate, syntheticWriter } from "./fixture";
import { seedIssues, issueEvent } from "../src/shared/issues";
import { admit, breakage, iso, pull, repositoryId, reviewRun, round, session, snapshot, DAY } from "./seed";
import { exec, insert, rows, type Connection } from "../src/shared/clickhouse";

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
	const res = await site(new Request("http://dashboard" + path));
	expect(res.status, path).toBe(200);
	return (await res.json()) as {
		data: Record<string, unknown[]> & {
			repoSummary: { r: string; seeded: unknown; imports: number | null }[];
		};
		more: boolean;
		rows: Row[];
	};
}
const pathFor = (name: string) => "/dashboard/" + name + (name === "project" ? "?repo=" + repository : "");
test("every tab reads a populated store as the restricted reader", async () => {
	for (const name of Object.keys(pages)) {
		const { data } = await get(pathFor(name));
		for (const key of Object.keys(pages[name as keyof typeof pages]))
			expect(Array.isArray(data[key]), key).toBe(true);
		if (name === "attention" || name === "projects") {
			expect(data.quests).toBeUndefined();
			expect(data.repoSummary).toHaveLength(4);
			expect(JSON.stringify(data.repoSummary)).not.toContain("quest/m");
		}
		if (name === "attention") {
			expect(data.pulse).toHaveLength(14);
			expect(data.recentSessions).toHaveLength(12);
			expect(data.stalePRs.length).toBeLessThanOrEqual(10);
			expect(data.hosts).toContainEqual(expect.objectContaining({ h: "absent", s: "missing" }));
		}
		if (name === "projects") {
			expect(data.milestones).toHaveLength(12);
			expect(data.releases).toHaveLength(2);
		}
		if (name === "project") {
			expect(data.trends).toHaveLength(14);
			expect(data.quests.length).toBeGreaterThan(0);
			for (const key of ["quests", "prs", "polls", "traffic", "queueTimes", "issues", "ci"])
				for (const row of data[key]!) expect(row).toMatchObject({ r: repository });
		}
		if (name === "models/reviewers") {
			expect(data.reviewers.length).toBeGreaterThan(0);
			expect(data.writers).toBeUndefined();
		}
		if (name === "system/sources")
			expect(data.reports).toContainEqual(
				expect.objectContaining({ id: "prBugs", title: "PR culprits and fixes" }),
			);
		if (name === "models/decisions" || name === "models/spend") {
			const report = name === "models/decisions" ? "decisions" : "wasted";
			expect(data[report]!.length).toBeGreaterThan(0);
			expect(data.reports).toContainEqual(
				expect.objectContaining({
					id: report,
					filters: expect.arrayContaining(["days", "repo"]),
				}),
			);
			expect((await get<unknown>("/reports/" + report + "?days=30")).rows).toEqual(data[report]!.slice(0, 100));
		}
		if (name === "models/summary") expect(data.writers.length).toBeGreaterThan(0);
		if (name === "models/coverage") expect(data.prCoverage.length).toBeGreaterThan(0);
		if (name === "models/spend") expect(data.prices.length).toBeGreaterThan(0);
		if (name === "system/fleet") expect(data.expected).toEqual(["absent"]);
		if (name === "models/experiments") {
			const arms = new Set((data.experiments as { cell: string }[]).map((row) => row.cell));
			expect(arms.has(`arm:${WRITER_EXPERIMENTS[0]!.id}:A`)).toBe(true);
			for (const arm of ["A", "B"]) expect(arms.has(`arm:${syntheticWriter.id}:${arm}`)).toBe(false);
		}
		if (name === "projects") {
			expect(data.releases).toMatchObject([
				{ upstream_repository: repository, tag: "v1", repository: "moq-dev/moq", current: false },
				{ upstream_repository: repository, tag: "v1", repository: "kixel-ai/site", current: true },
			]);
			expect(data.repoSummary.every((r) => r.seeded === null)).toBe(true);
		}
	}
});
test("every report accepts its named filters and the default window", async () => {
	await concurrent(Object.keys(queries), 3, async (name) => {
		const filter = queries[name as keyof typeof queries].sql.includes("{pr:") ? "?repo=kixel-ai%2Fquest&pr=1" : "";
		const result = await get("/reports/" + name + filter);
		expect(result.rows.length).toBeLessThanOrEqual(100);
	});
	const result = await get("/reports/hostCommands?days=7");
	const source = await rows<{ hours: number }>(
		db,
		"SELECT sum(cpu_ms)/3600000 hours FROM host_gate_runs FINAL WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)",
	);
	expect(source[0]!.hours).toBeGreaterThan(0);
	expect(result.rows.reduce((n: number, x: { cpu_hours: number }) => n + x.cpu_hours, 0)).toBeCloseTo(
		source[0]!.hours,
	);
	expect((await get("/reports/pulls?repo=" + encodeURIComponent("x' OR 1=1 --"))).rows).toEqual([]);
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
	const current = () => get(pathFor("project")).then((r) => r.data);
	at += 60_000;
	expect((await get(pathFor("project"))).data.issues).toEqual([
		{ r: repository, n: 1, t: "one", imported: false, bug: false },
	]);
	const imports = async () =>
		(await get("/dashboard/projects")).data.repoSummary.find((x) => x.r === repository)?.imports;
	expect(await imports()).toBe(1);
	await seedIssues(db, id, new Date(at).toISOString(), []);
	expect((await current()).issues.length).toBe(1);
	at += 60_000;
	const refreshed = await current();
	expect(refreshed.issues).toEqual([]);
	expect(await imports()).toBe(0);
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
				session: "timeline-" + i,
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
		seats.map((_, i) => round({ ...key, session: "timeline-" + i, seat: i ? "second" : "pick", findings: 2 })),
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
	const report = (name: string) => "/reports/" + name + "?repo=" + repo + "&pr=42";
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
	const last = await get<Event>(report("prTimeline") + "&offset=100");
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

test("Project detail reads issues and GitHub merge flags under the current repository name", async () => {
	const old = "backlog/before";
	const r = "backlog/after";
	const repository_id = repositoryId(old);
	await admit(db, old);
	await seedIssues(db, repository_id, iso(at), [{ number: 11, title: "Import me", labels: [] }]);
	await insert(db, "pulls", [pull({ repository: old, number: 12, auto_merge: false, merge_queue: true })]);
	await insert(db, "repository_names", [{ repository_id, name: r, at: iso(at), source: "repository.renamed" }]);
	at += 60_000;
	const { data } = await get("/dashboard/project?repo=" + encodeURIComponent(r));
	expect(data.issues).toContainEqual(expect.objectContaining({ r, n: 11, imported: false }));
	expect(data.prs).toContainEqual(
		expect.objectContaining({ r, n: 12, d: false, auto_merge: false, merge_queue: true }),
	);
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
	expect(data.needsMe.filter((row) => (row as { r: string }).r === repository)).toMatchObject([
		{ n: 2, afk_unsure: true },
		{ n: 3, o: "passed" },
		{ n: 8, wait_items },
		{ n: 1, d: true, wait_items },
		{ n: null, q: "quest/m0/a.md", wait_items },
	]);
	expect(data.queueBacklogs).toContainEqual(expect.objectContaining({ r: repository, n: 3, reason: "conflict" }));
	expect(data.ciFailing).toContainEqual(expect.objectContaining({ r: repository, j: "gate" }));
	expect(data.hosts).toContainEqual(expect.objectContaining({ h: "quiet", s: "stale" }));
	expect(data.recentSessions).toContainEqual(
		expect.objectContaining({ r: repository, model: "fallback", effort: "high", pulls: [1] }),
	);
	expect(data.repoSummary).toContainEqual(
		expect.objectContaining({
			r: repository,
			draft: 2,
			ready: 3,
			merging: 4,
			maintainer_waiting: 3,
			states: { waiting: 1 },
		}),
	);
	const path = "/dashboard/project?repo=" + repository;
	const detail = (await get(path)).data;
	expect(detail.quests).toMatchObject([{ r: repository, wait_items }]);
	expect(detail.prs).toHaveLength(9);
	expect(detail.prs[0]).toMatchObject({ wait_items });
	expect(detail.prs).toContainEqual(expect.objectContaining({ n: 3, drop_reason: "conflict" }));
	await insert(db, "pulls", [pull({ repository, number: 10 })]);
	expect((await get(pathFor("project"))).data.prs).not.toEqual(detail.prs);
	expect((await get(path)).data.prs).toHaveLength(9);
	at += 60_000;
	expect((await get(path)).data.prs).toHaveLength(10);
});

test("weekly spend includes closed repositories even after many merged-only groups", async () => {
	const ended = iso(Date.now() - DAY);
	const repository = "weekly/waste";
	await insert(db, "pulls", [
		...Array.from({ length: 500 }, (_, i) =>
			pull({ repository: "weekly/merged" + i, state: "merged", merged_at: ended }),
		),
		pull({ repository, state: "closed", closed_at: ended }),
	]);
	at += 60_000;
	expect((await get("/dashboard/models/spend")).data.wasted).toContainEqual(
		expect.objectContaining({ repository, all_models: true, closed_prs: 1 }),
	);
});

test("Quality retains earlier days across large incident batches", async () => {
	const recent = iso(Date.now() - DAY);
	const earlier = iso(Date.now() - 2 * DAY);
	const title = "界".repeat(250);
	await insert(db, "pulls", [pull({ number: 99999, title, state: "merged", merged_at: earlier })]);
	await insert(db, "breakage_reports", [
		breakage({ culprit: 99999, at: earlier }),
		...Array.from({ length: 1000 }, (_, i) => breakage({ culprit: 50000 + i, at: recent })),
	]);
	at += 60_000;
	const { data } = await get("/dashboard/models/quality");
	expect(data.quality).toContainEqual(expect.objectContaining({ n: 99999 }));
	// Repeating a hidden title per incident can exceed the reader's byte budget before its row limit.
	expect(JSON.stringify(data.quality).includes(title)).toBe(false);
});

test("Decisions still loads when grouping by build exceeds the reader limit", async () => {
	await exec(
		db,
		`INSERT INTO decisions (repository, harness, session, ordinal, at, title, role, model, effort, category, rules_version)
 SELECT 'org/builds','codex',toString(number),1,now64(3),'Pick','implementing','gpt','high','scope',toString(number)
 FROM numbers(50001)`,
	);
	at += 60_000;
	expect((await get("/dashboard/models/decisions")).data.decisions.length).toBeGreaterThan(0);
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
		{ ...job, run_id: 2, status: "success", started_at: iso(start + 90000), ended_at: iso(start + 91000) },
	]);
	at += 60_000;
	const { data } = await get("/dashboard/system/commands");
	for (const key of ["cpu", "waits"]) {
		expect(data[key]).toContainEqual(expect.objectContaining({ h: caller.host, r: "ops/current" }));
		expect(data[key]).not.toContainEqual(expect.objectContaining({ h: caller.host, r: old }));
	}
	const { data: ci } = await get("/dashboard/system/ci");
	expect(ci.ci).toContainEqual(expect.objectContaining({ w: "ops", r: "ops/current", n: 1, f: 1 }));
	expect(ci.ci).toContainEqual(expect.objectContaining({ w: "ops", r: old, n: 1, f: 0 }));

	const filter = "?days=7&repo=" + encodeURIComponent(old);
	expect((await get("/reports/ciRuns" + filter)).rows).toContainEqual(expect.objectContaining({ runs: 2 }));
	for (const report of ["hostCommands", "hostWaits"]) {
		expect((await get("/reports/" + report + filter)).rows).toContainEqual(
			expect.objectContaining({ host: caller.host }),
		);
	}
});

test("model throughput dashboard queries preserve health semantics", () => {
	const throughput = pages["models/spend"].throughput;
	expect(throughput).toContain("hourly_trend trend");
	expect(throughput).toContain("FROM v_model_throughput");
	expect(pages.attention.modelThroughput).toContain("FROM v_model_throughput");
	expect(pages["models/spend"].throughput).toContain("brrp");
});
