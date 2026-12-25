import { expect, test } from "bun:test";
import { ENDED_EXPERIMENTS, EXPERIMENTS, type Experiment } from "@kixel-ai/quest-core/experiments";
import { pages } from "../dashboards/pages";
import { type QueryId, queries } from "../dashboards/queries";
import { exec, insert, rows } from "../src/shared/clickhouse";
import { concurrent } from "./clickhouse";
import { data, db, reader, STREAMS, servePanels } from "./panels";
import {
	admit,
	breakage,
	DAY,
	finding,
	iso,
	pricingCodes,
	pull,
	repositoryId,
	reviewRun,
	round,
	session,
	sha,
	snapshot,
} from "./seed";

servePanels();

test("every panel's query handles an empty store", async () => {
	// The totals are one row each, each daily count chart lists the window's 8 dates (7 days back to today), and stream
	// freshness lists every stream.
	const totals = ["pulse", "health", "attribution"];
	const filled = ["spend", "escapes", "rework", "queue"];
	await concurrent(Object.keys(queries) as QueryId[], 4, async (id) => {
		const result = await data(id, id.startsWith("pr") && id !== "prCost" && id !== "prReviews" ? "?repo=x&pr=1" : "");
		const expected = totals.includes(id) ? 1 : filled.includes(id) ? 8 : id === "ingestion" ? STREAMS.length : 0;
		expect(result.rows.length, id).toBe(expected);
	});
	// Only the admitted repositories have arrived, so every other stream reads as empty rather than missing.
	const streams = (await data("ingestion")).rows.map(({ stream, status, events, latest_at }) => [
		stream,
		status,
		events,
		latest_at !== null,
	]);
	expect(streams).toEqual(
		STREAMS.map((stream) =>
			stream === "app_repositories" ? [stream, "fresh", 10, true] : [stream, "never-seen", 0, false],
		),
	);
	expect((await data("health")).rows).toEqual([
		{ active_hosts: 0, quiet_hosts: 0, missing_streams: STREAMS.length - 1 },
	]);
});

test("panels agree with a seeded cross-repository fix, a partial review, and queue/CI samples", async () => {
	const repository = "kixel-ai/quest";
	const now = Date.now(),
		at = iso(now - 3600000),
		quest = "quest/m0/a.md";
	const seed = snapshot(repository, 2, now, [{ path: quest, state: "waiting", waits: ["choose"] }]);
	const past = snapshot(repository, 1, now - 8 * DAY, [{ path: quest }, { path: "quest/m0/b.md" }]);
	await insert(db, "quest_trees", [past.tree, seed.tree]);
	await insert(db, "quest_snapshots", [...past.quests, ...seed.quests]);
	await insert(db, "sessions", [
		session({ pulls: [1], quest, cost: 3, start: at, model: "writer" }),
		session({ session: "fix", repository: "kixel-ai/other", pulls: [2], cost: 2, start: at }),
		session({ session: "unclaimed", cost: 1, start: iso(Date.parse(at) + 1) }),
		session({ session: "review", harness: "codex", role: "reviewing", cost: 1, pulls: [1], start: at }),
	]);
	await insert(db, "pulls", [
		pull({ number: 1, quest, state: "merged", merged_at: at }),
		pull({
			repository: "kixel-ai/other",
			number: 2,
			state: "merged",
			merged_at: at,
			body: `This reverts commit ${sha(1)}`,
		}),
		pull({ number: 3, quest, waits: ["review"] }),
		pull({ number: 4, state: "merged", merged_at: iso(now - 50 * DAY) }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ fix_repository: "kixel-ai/other", found: "reviewer", reviewer: "seat", at }),
		breakage({ culprit: 4, incident: "old", fix: 5, at: iso(now - 45 * DAY) }),
	]);
	const disputes = JSON.stringify([{ finding: 1, seat: "writer", ruling: "refuted" }]);
	await insert(db, "review_runs", [reviewRun({ disputes })]);
	await insert(db, "review_rounds", [round({ session: "review", seat: "shadow", findings: 1 })]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 1, harness: "codex", session: "review", round: 1, finding: 1, outcome: "fixed" },
	]);
	await insert(
		db,
		"queue_events",
		["testing", "landed", "dropped"].map((state, i) => ({
			repository,
			base: "main",
			number: i + 1,
			candidate: sha(i),
			state,
			at,
			duration_ms: i === 0 ? 3000 : null,
			reason: i === 2 ? "failed" : null,
		})),
	);
	await insert(
		db,
		"benchmarks",
		[10, 12].map((value, i) => ({
			repository,
			branch: "main",
			commit: sha(i),
			run_id: i + 1,
			attempt: 1,
			at: iso(now - (2 - i) * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value,
		})),
	);
	// Another job's sample between them, on another machine, which the change leaves out.
	await insert(db, "benchmarks", [
		{
			repository,
			branch: "main",
			commit: sha(0),
			run_id: 1,
			attempt: 1,
			job: "windows-ARM64",
			at: iso(now - 1.5 * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value: 100,
		},
	]);
	await insert(db, "host_metrics", [
		{ host: "build", hour: at, cores: 2, cpu_ms: 3600000, gate_runs: 2, gate_queue_ms: 400 },
	]);
	await insert(db, "quota_samples", [
		{ host: "build", person: "dev", resource: "core", at, limit: 5000, used: 1250, reset: at },
	]);
	const filter = "?repo=kixel-ai%2Fquest&days=1";
	const measured = (await data("prBenchmark", `${filter}&pr=1`)).rows;
	expect(measured).toHaveLength(1);
	expect(measured[0]).toMatchObject({
		number: 1,
		risk_tier: "medium",
		risk_reason: "touches the CLI",
		sessions: 2,
		sessions_without_turns: 2,
	});
	const reviews = (await data("prRounds", `${filter}&pr=1`)).rows;
	expect(reviews).toHaveLength(1);
	expect(reviews[0]).toMatchObject({ seat: "shadow", model: "gpt", score: 8, findings: 1 });
	expect(reviews[0]).not.toHaveProperty("notes");
	expect((await data("prRounds", `${filter}&pr=3`)).rows).toEqual([]);
	expect((await data("prReviews", filter)).rows).toEqual([expect.objectContaining({ number: 1, seat: "shadow" })]);
	expect((await data("prDisputes", `${filter}&pr=1`)).rows).toEqual([
		expect.objectContaining({ head: sha(1), tier: "medium", disputes }),
	]);
	expect((await data("prDisputes", `${filter}&pr=3`)).rows).toEqual([]);
	expect((await data("prSpend", `${filter}&pr=1`)).rows).toEqual([
		expect.objectContaining({ total_usd: 6, fix_usd: 2, pr_url: "https://github.com/kixel-ai/quest/pull/1" }),
	]);
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 5,
		escaped_bugs: 1,
		open_waiting_items: 2,
	});
	expect((await data("milestones", filter)).rows[0]).toMatchObject({ progress_pct: 50 });
	// Charts read oldest first, so the latest day is last.
	expect((await data("burndown", filter)).rows.at(-1)).toMatchObject({ open_quests: 1 });
	expect((await data("quests", `${filter}&state=ready`)).rows).toEqual([]);
	expect((await data("quests", `${filter}&milestone=m0&state=claimed`)).rows[0]?.quest_url).toContain(quest);
	expect((await data("claims", filter)).rows[0]?.claim_url).toContain("/pull/3");
	expect((await data("pulls", filter)).rows[0]?.waiting).toBe(1);
	// Daily count charts fill the window's quiet days with zeros.
	const day = (rows: Record<string, unknown>[], key: string) => rows.filter((row) => Number(row[key]) !== 0);
	const spend = (await data("spend", filter)).rows;
	expect(spend.length).toBeGreaterThanOrEqual(2);
	expect(day(spend, "attributed_usd")).toEqual([expect.objectContaining({ attributed_usd: 4, unclaimed_usd: 1 })]);
	expect((await data("breakdown", `${filter}&dimension=role`)).rows).toContainEqual(
		expect.objectContaining({ series: "implementing", spend_usd: 4 }),
	);
	expect((await data("models")).rows).toContainEqual(
		expect.objectContaining({ model: "writer", rounds_per_pull: 0, escape_pct: null }),
	);
	// The retired shadow seat stays out of reviewer ROI.
	expect((await data("reviewers", filter)).rows).toEqual([]);
	for (const id of ["prCost", "questCost"] as const)
		expect((await data(id, filter)).rows[0]).toMatchObject({ total_usd: 6, fix_usd: 2 });
	expect(day((await data("escapes", filter)).rows, "escaped_bugs")).toEqual([
		expect.objectContaining({ escaped_bugs: 1 }),
	]);
	expect((await data("culprits", filter)).rows[0]).toMatchObject({
		model: "writer",
		risk_tier: "medium",
		culprit_pct: 100,
	});
	expect((await data("finders", filter)).rows[0]?.reviewer).toBe("seat");
	expect(day((await data("rework", "?repo=kixel-ai%2Fother")).rows, "fixes")).toEqual([
		expect.objectContaining({ fixes: 1, reverts: 1 }),
	]);
	expect((await data("bugs", filter)).rows[0]).toMatchObject({
		culprit_url: "https://github.com/kixel-ai/quest/pull/1",
		fix_url: "https://github.com/kixel-ai/other/pull/2",
	});
	expect((await data("prBugs", `${filter}&pr=4`)).rows).toEqual([expect.objectContaining({ incident: "old" })]);
	// A fixing PR's detail lists the breakage it fixed, across repositories.
	expect((await data("prBugs", "?repo=kixel-ai%2Fother&pr=2")).rows).toEqual([
		expect.objectContaining({ culprit_url: "https://github.com/kixel-ai/quest/pull/1" }),
	]);
	expect(day((await data("queue", filter)).rows, "landed")).toEqual([
		expect.objectContaining({ landed: 1, dropped: 1 }),
	]);
	// The first observed transition was into testing, so its duration has no known previous state.
	expect((await data("queueWait", filter)).rows).toEqual([]);
	await insert(db, "queue_events", [
		{ repository, base: "main", number: 1, candidate: sha(0), state: "queued", at: iso(Date.parse(at) - 3000) },
		{
			repository,
			base: "main",
			number: 1,
			candidate: sha(0),
			state: "landed",
			at: iso(Date.parse(at) + 5000),
			duration_ms: 5000,
		},
	]);
	expect((await data("queueWait", filter)).rows).toEqual([
		expect.objectContaining({ p50_wait_ms: 3000, p95_wait_ms: 3000, max_wait_ms: 3000 }),
	]);
	expect((await data("queueBuild", filter)).rows).toEqual([
		expect.objectContaining({ p50_build_ms: 5000, p95_build_ms: 5000, max_build_ms: 5000 }),
	]);
	expect((await data("drops", filter)).rows[0]?.reason).toBe("failed");
	expect((await data("benchmarks", filter)).rows[0]?.change_pct).toBe(20);
	expect((await data("hosts", "?host=build")).rows).toEqual([expect.objectContaining({ cpu_pct: 50 })]);
	expect((await data("hostQueueWaits", "?host=build")).rows).toEqual([
		expect.objectContaining({ gate_queue_ms_per_run: 200 }),
	]);
	expect((await data("quota", "?host=build")).rows).toEqual([expect.objectContaining({ remaining_pct: 75 })]);
	expect((await data("quests", "?repo=%27%20OR%201%3D1")).rows).toEqual([]);
});

test("milestone panels sort milestones in path order, numbers by value", async () => {
	const repository = "example/milestones";
	const milestones = ["m10", "m9", "backlog", "0.23.0", "0.22.x", "0.3.0"];
	const tree = snapshot(
		repository,
		1,
		Date.now(),
		milestones.map((milestone) => ({ path: `quest/${milestone}/a.md`, milestone })),
	);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	const sorted = ["0.3.0", "0.22.x", "0.23.0", "backlog", "m9", "m10"];
	for (const id of ["milestones", "quests"] as const)
		expect((await data(id, "?repo=example%2Fmilestones")).rows.map((row) => row.milestone)).toEqual(sorted);
});

test("landing, escape, claim, waiting, spend and tier rules", async () => {
	const repository = "example/rules";
	const now = Date.now();
	const tree = snapshot(repository, 1, now, [
		{ path: "quest/m0/branch#1.md" },
		{ path: "quest/m0/pr.md" },
		{ path: "quest/m0/live.md", state: "waiting", waits: ["now"] },
	]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: repositoryId(repository),
			head_ref: "quest/m0/branch#1",
			head_sha: sha(2),
			version: 1,
		},
	]);
	const at = iso(now - 3_600_000);
	await insert(db, "pulls", [
		// Closed by the merge queue after it landed the PR on the base itself.
		pull({ repository, number: 1, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 2, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 3, quest: "quest/m0/pr.md" }),
	]);
	await insert(db, "queue_events", [
		{
			repository,
			base: "main",
			number: 1,
			candidate: sha(1),
			state: "landed",
			at,
			duration_ms: null,
			reason: null,
		},
	]);
	await insert(db, "queue_landings", [
		{ repository, repository_id: repositoryId(repository), base: "main", number: 1, candidate: sha(1), at },
	]);
	// The queue landed PR 1's head as a base merge it prepared, so no review names that head.
	await insert(db, "review_runs", [reviewRun({ repository, number: 1, head: sha(9), tier: "high" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: at, fix_repository: repository, fix: 4, at }),
		// Found before the queue landed it, which GitHub's missing merge time cannot show.
		breakage({
			repository,
			culprit: 1,
			culprit_merged: null,
			fix_repository: repository,
			fix: 7,
			at: iso(now - 7_200_000),
		}),
		breakage({
			repository,
			culprit: 5,
			culprit_merged: at,
			fix_repository: repository,
			fix: 6,
			at: iso(now - 7_200_000),
		}),
	]);
	const part = (model: string, cost: number, complete: boolean) => ({
		model,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete,
	});
	await insert(db, "sessions", [
		// $3 on a, an unpriced request on b, and $2 no recorded model explains.
		session({
			session: "split",
			unpriced_codes: pricingCodes,
			repository,
			pulls: [1],
			start: at,
			cost: 5,
			complete: false,
			models: [part("a", 3, true), part("b", 0, false)],
		}),
		session({
			session: "other",
			repository,
			start: at,
			cost: 1,
			complete: false,
			models: [part("a", 1, false), part("free", 0, true)],
		}),
	]);
	const filter = "?repo=example%2Frules&days=1";
	const counts = { ...Object.fromEntries(pricingCodes.map((code) => [code, 1])), unspecified: 1 };
	for (const report of ["spend", "attribution"] as const)
		expect((await data(report, filter)).rows).toContainEqual(
			expect.objectContaining({ incomplete_sessions: 2, incomplete_reasons: counts }),
		);
	expect(await rows(reader, pages["models/spend"].prices)).toContainEqual(expect.objectContaining({ r: repository }));
	const escapes = await rows<{ r: string; f: number }>(
		reader,
		"SELECT repository r, fix f FROM ui_bugs WHERE days = 1",
	);
	expect(escapes.filter((row) => row.r === repository)).toEqual([expect.objectContaining({ f: 4 })]);
	expect(await rows(reader, pages["models/spend"].costs)).toContainEqual(
		expect.objectContaining({ r: repository, n: 1, a: 5 }),
	);
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 6,
		incomplete_sessions: 2,
		escaped_bugs: 1,
		open_waiting_items: 1,
	});
	const branch = (await data("quests", filter)).rows.find((row) => String(row.claim_url).includes("/tree/"));
	expect(branch?.quest_url).toEndWith("/quest/m0/branch%231.md");
	expect((await data("claims", filter)).rows.map((row) => [row.quest, row.claim_url])).toEqual([
		["quest/m0/branch#1.md", "https://github.com/example/rules/tree/quest/m0/branch%231"],
		["quest/m0/pr.md", "https://github.com/example/rules/pull/3"],
	]);
	const models = (await data("breakdown", `${filter}&dimension=model`)).rows;
	expect(models.map((row) => [row.series, row.sessions, row.spend_usd, row.incomplete_costs])).toEqual([
		["a", 2, 4, 1],
		["b", 1, 0, 1],
		["free", 1, 0, 0],
		[null, 1, 2, 0],
	]);
	expect(models.filter((row) => row.series === null).map((row) => row.spend_usd)).toEqual([2]);
	expect((await data("breakdown", filter)).rows).toEqual([
		expect.objectContaining({ series: repository, sessions: 2, spend_usd: 6, incomplete_costs: 2 }),
	]);
	expect((await data("culprits", filter)).rows).toEqual([
		expect.objectContaining({ risk_tier: null, merged_prs: 1, culprits: 1 }),
	]);
});

test("the monthly benchmark range rolls up by day while shorter windows keep per-run series", async () => {
	const repository = "example/month";
	const latest = new Date(Date.now() - 60_000).toISOString();
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', leftPad(toString(number), 40, '0'), number, 1,
			parseDateTime64BestEffort('${latest}', 3, 'UTC') - toIntervalDay(intDiv(number, 20)),
			toString(number % 10), 'latency', 'ms', intDiv(number % 20, 10)
		FROM numbers(560)`,
	);
	const filter = "?repo=example%2Fmonth&days=";
	const daily = await data("benchmarks", `${filter}30`);
	expect(daily.rows).toHaveLength(28 * 10);
	for (const row of daily.rows) expect(row).toMatchObject({ minimum: 0, value: 0.5, maximum: 1, change_pct: null });
	const trend = await data("benchmarkTrend", `${filter}30`);
	expect(trend.rows).toHaveLength(28 * 10);
	for (const row of trend.rows) expect(row).toMatchObject({ value: 0.5 });
	for (const days of [1, 7]) {
		const runs = await data("benchmarks", filter + days);
		expect(runs.rows.filter((row) => String(row.at).startsWith(latest.slice(0, 10)))).toHaveLength(20);
		expect(runs.rows[0]).toHaveProperty("change_pct");
		// Runs sharing a time chart as their mean, giving one point per series and time.
		const points = await data("benchmarkTrend", filter + days);
		const keys = points.rows.map((row) => JSON.stringify([row.at, row.benchmark]));
		expect(new Set(keys).size).toBe(keys.length);
	}
});

test("lifecycle, dismissal escape, and Quest build panels aggregate across repositories and filter by one", async () => {
	const [a, b] = ["panels/a", "panels/b"];
	await admit(db, a, b);
	const now = Date.now();
	const build = "quest 8.0.0";
	await insert(db, "sessions", [
		session({
			repository: a,
			session: "pa-w",
			pulls: [1],
			cost: 2,
			rules_version: build,
			start: iso(now - 12 * DAY),
		}),
		session({
			repository: b,
			session: "pb-w",
			pulls: [1],
			cost: 4,
			rules_version: build,
			start: iso(now - 12 * DAY),
		}),
	]);
	await insert(db, "pulls", [
		pull({
			repository: a,
			number: 1,
			state: "merged",
			opened_at: iso(now - 11 * DAY),
			merged_at: iso(now - 10 * DAY),
		}),
		pull({
			repository: b,
			number: 1,
			state: "merged",
			opened_at: iso(now - 11 * DAY),
			merged_at: iso(now - 9 * DAY),
		}),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository: a, fix_repository: a, culprit: 1, fix: 2, found: "check", at: iso(now - 8 * DAY) }),
	]);
	await insert(db, "review_rounds", [round({ repository: a, number: 1, session: "pa-r", model: "raiser" })]);
	const dispute = {
		roundId: "codex:pa-r:1",
		finding: 1,
		path: "src/a.ts",
		start: null,
		end: null,
		title: "Races",
		body: "Two writers race.",
		writer: null,
		peer: { harness: "claude", model: "peer", effort: "high", session: "p", refutation: "A lock holds." },
		ruling: {
			harness: "claude",
			model: "tiebreaker",
			effort: "high",
			session: "t",
			verdict: "dismiss",
			irreversible: false,
			closed: true,
			reason: "The lock serializes them.",
		},
	};
	await insert(db, "review_runs", [
		reviewRun({ repository: a, number: 1, rules_version: build, disputes: JSON.stringify([dispute]) }),
	]);

	const deltas = async (repo: string) =>
		(await data("rulesDeltas", `repo=${repo}`)).rows
			.filter((row) => row.rules_version === build)
			.map(({ merged, merged_7d, escaped_7d, escape_pct, reviewed, spend_per_pr_usd }) => ({
				merged,
				merged_7d,
				escaped_7d,
				escape_pct,
				reviewed,
				spend_per_pr_usd,
			}));
	expect(await deltas("")).toEqual([
		{ merged: 2, merged_7d: 2, escaped_7d: 1, escape_pct: 50, reviewed: 1, spend_per_pr_usd: 3 },
	]);
	expect(await deltas(b)).toEqual([
		{ merged: 1, merged_7d: 1, escaped_7d: 0, escape_pct: 0, reviewed: 0, spend_per_pr_usd: 4 },
	]);
	expect(
		(await data("rulesSpend", `repo=${a}`)).rows.map(({ rules_version, prs, per_pr_usd }) => ({
			rules_version,
			prs,
			per_pr_usd,
		})),
	).toEqual([{ rules_version: build, prs: 1, per_pr_usd: 2 }]);

	expect(
		(await data("dismissalEscapes", `repo=${a}`)).rows.map(({ number, seat, raising_model, path, escaped_7d }) => ({
			number,
			seat,
			raising_model,
			path,
			escaped_7d,
		})),
	).toEqual([{ number: 1, seat: "pick", raising_model: "raiser", path: "src/a.ts", escaped_7d: true }]);
	expect((await data("dismissalModels", `repo=${a}`)).rows).toEqual([
		{
			seat: "pick",
			peer_model: "peer",
			tiebreaker_model: "tiebreaker",
			dismissals: 1,
			prs: 1,
			mature_prs: 1,
			escaped_prs: 1,
			escape_pct: 100,
		},
	]);

	// PR a#1 was claimed a day before it opened and merged a day after; nothing reviewed or queued it.
	const stages = (await data("lifecycleStages", `repo=${a}&days=30`)).rows;
	expect(stages.map((row) => row.stage)).toEqual([
		"claim",
		"implement",
		"review",
		"post-review",
		"merge queue",
		"total",
		"review active",
		"review sessions",
		"review gap",
		"iterating",
		"decision wait",
		"person wait",
		"agent queue wait",
	]);
	expect(stages.filter((row) => Number(row.prs) > 0)).toEqual([
		{ stage: "claim", prs: 1, median_ms: DAY, p90_ms: DAY },
		// Its session measured no waits, so they count as unobserved, not as zero.
		{ stage: "total", prs: 1, median_ms: 2 * DAY, p90_ms: 2 * DAY },
	]);
	expect((await data("lifecycle", `repo=${a}&days=7`)).rows).toEqual([]);
	expect((await data("prLifecycle", `repo=${a}&pr=1`)).rows).toEqual([
		{
			pr: "#1",
			title: "A PR",
			claim_ms: DAY,
			implement_ms: null,
			review_ms: null,
			review_active_ms: null,
			review_session_ms: null,
			review_gap_ms: null,
			post_review_ms: null,
			queue_ms: null,
		},
	]);
});

test("a finding later rounds keep open counts once, for the round that raised it", async () => {
	const repository = "credit/quest";
	await admit(db, repository);
	const at = { repository, number: 1 };
	const codex = { ...at, harness: "codex", session: "cr-codex" };
	const claude = { ...at, harness: "claude", session: "cr-claude" };
	const own = { ...at, number: 2, harness: "codex", session: "cr-own" };
	await insert(db, "review_rounds", [
		round({ ...codex, round: 1, head: sha(1), findings: 1 }),
		round({ ...claude, seat: "second", round: 1, head: sha(1), findings: 1 }),
		round({ ...codex, round: 2, head: sha(2), findings: 1 }),
		round({ ...codex, round: 3, head: sha(3), findings: 1 }),
		// Another PR's seat carries its own finding from a head it shared.
		round({ ...own, round: 1, head: sha(4), findings: 1 }),
		round({ ...own, harness: "claude", session: "cr-peer", seat: "second", round: 1, head: sha(4), findings: 0 }),
		round({ ...own, round: 2, head: sha(5), findings: 1 }),
	]);
	await insert(db, "review_findings", [
		// Both raised one bug on the first head. Codex settles its own and keeps Claude's open for two rounds, as edits move it.
		finding({ ...codex, round: 1, line_start: 10 }),
		finding({ ...claude, round: 1, line_start: 11 }),
		finding({ ...codex, round: 2, line_start: 41 }),
		finding({ ...codex, round: 3, line_start: 81 }),
		finding({ ...own, round: 1, line_start: 5 }),
		finding({ ...own, round: 2, line_start: 50 }),
	]);
	const link = (seat: typeof codex, n: number, to: string) => ({
		...seat,
		round: n,
		finding: 1,
		reason: "Still open.",
		carried_round: to,
		carried_finding: 1,
	});
	await insert(db, "finding_supersessions", [
		link(claude, 1, "codex:cr-codex:2"),
		link(codex, 2, "codex:cr-codex:3"),
		link(own, 1, "codex:cr-own:2"),
	]);
	await insert(db, "finding_outcomes", [
		{ ...codex, round: 1, finding: 1, outcome: "refuted" },
		{ ...codex, round: 3, finding: 1, outcome: "fixed" },
		{ ...own, round: 2, finding: 1, outcome: "fixed" },
	]);
	expect(
		await rows(
			db,
			`SELECT number, harness, rounds, findings, fixed, refuted, open, unique_fixed FROM ui_reviewer_pulls
			WHERE repository = '${repository}' ORDER BY number, harness`,
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ number: 1, harness: "claude", rounds: 1, findings: 1, fixed: 1, refuted: 0, open: 0, unique_fixed: 0 },
		{ number: 1, harness: "codex", rounds: 3, findings: 1, fixed: 0, refuted: 1, open: 0, unique_fixed: 0 },
		{ number: 2, harness: "claude", rounds: 1, findings: 0, fixed: 0, refuted: 0, open: 0, unique_fixed: 0 },
		{ number: 2, harness: "codex", rounds: 2, findings: 1, fixed: 1, refuted: 0, open: 0, unique_fixed: 1 },
	]);
});

test("a superseded finding nothing carried still counts for the round that raised it", async () => {
	const repository = "uncarried/quest";
	await admit(db, repository);
	const seat = (number: number, session: string) => ({ repository, number, harness: "codex", session, round: 1 });
	// PR 1's finding was dropped, as by --new; PR 2's only a later session superseded, by its review order; PR 3's was
	// carried into a later session.
	const dropped = seat(1, "un-dropped");
	const older = seat(2, "un-older");
	const newer = seat(2, "un-newer");
	const carried = seat(3, "un-carried");
	const carrier = seat(3, "un-carrier");
	await insert(db, "review_rounds", [
		round({ ...dropped, head: sha(1), findings: 1 }),
		round({ ...older, head: sha(2), findings: 1 }),
		round({ ...newer, head: sha(3), findings: 0 }),
		round({ ...carried, head: sha(4), findings: 1 }),
		round({ ...carrier, head: sha(5), findings: 1 }),
	]);
	await insert(
		db,
		"review_findings",
		[dropped, older, carried, carrier].map((each) => finding(each)),
	);
	await insert(
		db,
		"review_round_orders",
		[older, newer].map((each, i) => ({ ...each, seat: "pick", github_id: 7, review_order: i + 1 })),
	);
	await insert(db, "finding_supersessions", [
		{ ...dropped, finding: 1, reason: "Dropped." },
		{ ...carried, finding: 1, reason: "Still open.", carried_round: "codex:un-carrier:1", carried_finding: 1 },
	]);
	expect(
		await rows(
			db,
			`SELECT number, findings, superseded, open FROM ui_reviewer_pulls
			WHERE repository = '${repository}' ORDER BY number`,
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ number: 1, findings: 1, superseded: 1, open: 0 },
		{ number: 2, findings: 1, superseded: 1, open: 0 },
		{ number: 3, findings: 1, superseded: 1, open: 1 },
	]);
});

test("the Model Health page includes each active and ended arm before telemetry arrives", async () => {
	const designs = await rows(reader, pages["models/health"].designs);
	expect(designs).toEqual(
		[...EXPERIMENTS, ...ENDED_EXPERIMENTS].flatMap(({ id, surface, control, arms, end = "" }: Experiment) =>
			arms.map(({ arm, label, share }) =>
				expect.objectContaining({
					cohort: id,
					surface,
					control,
					arm,
					label,
					share,
					ended: end,
					cell: `arm:${id}:${arm}`,
				}),
			),
		),
	);
});
