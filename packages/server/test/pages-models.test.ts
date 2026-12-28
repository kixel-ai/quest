// The models pages.

import { expect, test } from "bun:test";
import { dashboard } from "../dashboards/server";
import { sharedHealth } from "../src/health";
import { insert, rows } from "../src/shared/clickhouse";
import { refreshViews } from "./clickhouse";
import { admit, breakage, DAY, iso, pull, session } from "./seed";
import { clock, db, get, META_REPO, servePages } from "./site";

servePages();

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
	clock.at += 60_000;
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
	await refreshViews(db, "ui_spend");
	clock.at += 60_000;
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

type Efficiency = Record<string, number> & { x: string; has_meta: boolean };

test("efficiency splits every day's spend into disjoint buckets that sum to its total", async () => {
	const repository = "efficiency/product";
	await admit(db, repository, META_REPO);
	const start = iso(Date.parse(iso(Date.now() - 2 * DAY).slice(0, 10)));
	const at = start.slice(0, 10);
	const read = async () => {
		clock.at += 60_000;
		return (await get("/dashboard/models/spend")).data.efficiency as Efficiency[];
	};
	const on = (rows: Efficiency[]) => rows.find(({ x }) => x === at)!;
	const before = on(await read());
	await insert(db, "pulls", [
		...[1, 2].map((number) => pull({ repository, number })),
		pull({ repository: META_REPO, number: 1 }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, fix_repository: repository, culprit: 1, fix: 2 }),
		breakage({ repository: META_REPO, fix_repository: META_REPO, culprit: 2, fix: 1 }),
	]);
	const model = (name: string, cost: number) => ({
		model: name,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete: true,
	});
	// claude-opus-5-6 is worth $66.07 of API value per subscription dollar.
	let sessionOffset = 0;
	const spent = (name: string, cost: number, fields: object) =>
		session({
			repository,
			session: `efficiency-${name}`,
			start: iso(Date.parse(start) + sessionOffset++ * 1_000),
			cost,
			models: [model("claude-opus-5-6", cost)],
			...fields,
		});
	await insert(db, "sessions", [
		spent("build", 66.07, { pulls: [1] }),
		// Half of this session's spend went to the fix.
		spent("both", 132.14, { pulls: [1, 2] }),
		spent("fix-review", 66.07, { pulls: [2], role: "reviewing" }),
		spent("review", 66.07, { pulls: [1], role: "reviewing" }),
		spent("chat", 66.07, { role: "interactive" }),
		spent("meta", 66.07, { repository: META_REPO, pulls: [5] }),
		spent("meta-fix", 66.07, { repository: META_REPO, pulls: [1] }),
		// The models' costs exceed the session's, which caps them.
		spent("capped", 66.07, { models: [model("claude-opus-5-6", 132.14)] }),
		spent("unmapped", 10, { models: [model("no-subscription", 10)] }),
	]);
	const days = await read();
	expect(days).toHaveLength(30);
	const after = on(days);
	const buckets = ["build", "overhead", "fix", "meta"];
	const added = (key: string) => after[key]! - before[key]!;
	for (const [bucket, dollars, extra] of [
		["build", 3, 10],
		["overhead", 2, 0],
		["fix", 2, 0],
		["meta", 2, 0],
	] as const) {
		expect(added(bucket), bucket).toBeCloseTo(dollars * 66.07 + extra, 4);
		expect(added(`sub_${bucket}`), bucket).toBeCloseTo(dollars, 4);
	}
	expect(added("unmapped")).toBeCloseTo(10, 4);
	// ui_spend totals the same sessions by another path. Its window opens partway through the oldest day.
	await refreshViews(db, "ui_spend");
	const totals = await rows<{ x: string; usd: number; sub: number }>(
		db,
		"SELECT toString(day) AS x, sum(spend) AS usd, sum(sub_spend) AS sub FROM ui_spend WHERE days = 30 GROUP BY x",
	);
	for (const day of days.slice(1)) {
		const total = totals.find(({ x }) => x === day.x);
		for (const [sub, expected] of [
			["", total?.usd],
			["sub_", total?.sub],
		] as const) {
			const split = buckets.reduce((sum, bucket) => sum + day[sub + bucket]!, 0);
			expect(split, day.x).toBeCloseTo(day[`${sub}total`]!, 4);
			expect(split, day.x).toBeCloseTo(Number(expected ?? 0), 4);
		}
	}
	const last = days.at(-1)!;
	const week = (key: string) => days.slice(-7).reduce((sum, day) => sum + day[key]!, 0);
	expect(last.net_new_pct).toBeCloseTo((100 * week("build")) / week("total"), 6);
	expect(last.sub_net_new_pct).toBeCloseTo((100 * week("sub_build")) / week("sub_total"), 6);
	expect(last.sub_spend_complete as unknown).toBe(false);
	expect((await get("/dashboard/projects")).data.efficiency).toEqual([
		expect.objectContaining({ x: last.x, net_new_pct: expect.closeTo(last.net_new_pct!, 6), has_meta: true }),
	]);

	// Without configured repositories, the same spend falls to the other buckets.
	const plain = dashboard(async () => "user", {
		db,
		health: sharedHealth(db, { expectedHosts: [], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) }),
	});
	const response = await plain(new Request("http://dashboard/dashboard/models/spend"));
	const unset = on(((await response.json()) as { data: { efficiency: Efficiency[] } }).data.efficiency);
	expect(unset).toMatchObject({ meta: 0, has_meta: false });
	expect(unset.total).toBeCloseTo(after.total!, 4);
	expect(unset.build! - after.build!).toBeCloseTo(66.07, 4);
	expect(unset.fix! - after.fix!).toBeCloseTo(66.07, 4);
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
