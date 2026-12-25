// The models pages.

import { expect, test } from "bun:test";
import { insert } from "../src/shared/clickhouse";
import { admit, breakage, DAY, iso, pull, session } from "./seed";
import { clock, db, get, servePages } from "./site";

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
