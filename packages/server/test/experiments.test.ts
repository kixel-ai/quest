// The A/B arms: which one each PR counts in, and what its arm costs.

import { expect, test } from "bun:test";
import type { Experiment } from "@kixel-ai/quest-core/experiments";
import { experimentQueries, reviewers } from "../dashboards/routing";
import { insert, rows } from "../src/shared/clickhouse";
import { db, servePanels } from "./panels";
import { admit, breakage, DAY, iso, pull, round, session, sha } from "./seed";

servePanels();

const start = iso(Date.now() - 5 * DAY).slice(0, 10);
const arms = [
	{ arm: "B", share: 64, label: "Pilot" },
	{ arm: "A", share: 192, label: "Control" },
] as const;
const experiment = (id: string, question: string, surface: Experiment["surface"], sizes: Experiment["sizes"]) =>
	({ id, question, surface, sizes, control: "A", hashPrefix: id, start, arms }) satisfies Experiment;
const queries = experimentQueries([
	experiment("m-try", "try", "writer", ["M"]),
	experiment("l-try", "try", "writer", ["L"]),
	experiment("review-try", "review-try", "reviewer", ["M"]),
]);

const opus = "claude-opus-5-5";
const astra = "gpt-6.3-astra";
/** The API dollars one subscription dollar buys on each model. */
const perSub = { [opus]: 58.6, [astra]: 52.4 } as const;
/** A session that spent `sub` subscription dollars on `model`. */
const spent = (model: keyof typeof perSub, sub: number) => priced(model, sub * perSub[model]);
const priced = (model: string, cost: number) => {
	const tokens = { input: 1, cache_write: 0, cache_read: 0, output: 1 };
	return { model, cost, models: [{ model, effort: "high", ...tokens, cost, complete: true }] };
};

/** One clock read, so sessions dated alike end alike: one ending a tick later would read as the others' resume. */
const at = (days: number) => {
	const start = Date.now() - days * DAY;
	return { start: iso(start), end: iso(start + 60_000) };
};
const placed = async (repository: string) =>
	Object.fromEntries(
		(
			await rows<{ number: number; cells: string[] }>(
				db,
				`SELECT number, arraySort(groupArray(cell)) AS cells FROM (${queries.assigned(`repository = '${repository}'`)}) GROUP BY number`,
			)
		).map(({ number, cells }) => [number, cells]),
	);
const cell = async (repository: string, name: string) =>
	(
		await rows<Record<string, number | boolean | null>>(
			db,
			`SELECT * FROM (${queries.experiments(`repository = '${repository}'`)}) WHERE cell = '${name}'`,
		)
	)[0]!;

test("a writer PR stays in the arm it drew when a backup model runs, and a start kept out counts nowhere", async () => {
	const repository = "arms/writer";
	await admit(db, repository);
	const quest = "quest/m0/a.md";
	const drew = (arm: string) => ({ arm, cohort: "m-try", experiments: { "m-try": arm } });
	const passed = JSON.stringify({ routing: { passed: [{ harness: "claude", model: opus, effort: "low" }] } });
	await insert(db, "pulls", [
		...[1, 2, 3].map((number) => pull({ repository, number, quest, size: "M" })),
		// Resized since its draw, which the cohort of its new size never made.
		pull({ repository, number: 4, quest, size: "L" }),
		pull({ repository, number: 5, quest, size: "L" }),
	]);
	const write = (number: number, fields: Record<string, unknown>) =>
		session({ repository, session: `arms-writer-${number}`, pulls: [number], ...spent(opus, 1), ...at(1), ...fields });
	await insert(db, "sessions", [
		write(1, { ...drew("B"), harness: "codex", ...spent(astra, 1), raw: passed }),
		write(2, { experiments: { "m-try": "excluded" } }),
		write(3, {}),
		write(4, drew("A")),
		// Kept out at M before its resize.
		write(5, { experiments: { "m-try": "excluded" } }),
	]);
	expect(await placed(repository)).toEqual({
		1: ["arm:m-try:B"],
		3: ["arm:m-try:unknown"],
		4: ["arm:m-try:A"],
	});
	expect(
		await rows(db, `SELECT model, fell_through FROM ui_writer_pulls WHERE repository = '${repository}' AND number = 1`),
	).toEqual([{ model: astra, fell_through: true }]);
});

test("writer attribution ranks implementation spend alone and falls back to iterates only for missing starts", async () => {
	const repository = "arms/rework";
	await admit(db, repository);
	const iterateModel = "claude-opus-5-6";
	const write = (number: number, role: string, model: string, cost: number, days: number) =>
		session({
			repository,
			session: `rework-${number}-${days}`,
			harness: model === astra ? "codex" : "claude",
			pulls: [number],
			role,
			arm: "A",
			cohort: "m-try",
			experiments: { "m-try": "A" },
			...priced(model, cost),
			...at(days),
		});
	await insert(db, "sessions", [
		write(1, "implementing", astra, 2, 3),
		write(2, "implementing", astra, 2, 3),
		// Pooling by model before ranking would credit Opus with $8.10 of implementation.
		write(2, "implementing", iterateModel, 0.1, 2),
		...[1, 2, 3].map((number) => write(number, "iterating", iterateModel, 8, 1)),
	]);
	expect(
		await rows(
			db,
			`SELECT number, ran_writer, total_cost FROM (${queries.assigned(`repository = '${repository}'`)})
			WHERE cell = 'arm:m-try:A' ORDER BY number`,
		),
	).toEqual([
		{ number: 1, ran_writer: `${astra} high`, total_cost: 10 },
		{ number: 2, ran_writer: `${astra} high`, total_cost: 10.1 },
		{ number: 3, ran_writer: `${iterateModel} high`, total_cost: 8 },
	]);
});

test("an arm's subscription cost counts its open PRs, and is complete only once every one is priced", async () => {
	const repository = "arms/cost";
	await admit(db, repository);
	const quest = "quest/m0/a.md";
	const merged = { state: "merged", merged_at: iso(Date.now() - DAY) };
	await insert(db, "pulls", [
		pull({ repository, number: 1, quest, size: "M", ...merged }),
		pull({ repository, number: 2, quest, size: "M" }),
		pull({ repository, number: 3, quest, size: "M" }),
		pull({ repository, number: 4, quest, size: "M", ...merged }),
		pull({ repository, number: 5, ...merged }),
		pull({ repository, number: 6, ...merged }),
	]);
	const write = (number: number, arm: string | null, sub: number, fields: Record<string, unknown> = {}) =>
		session({
			repository,
			session: `arms-cost-${number}`,
			pulls: [number],
			...(arm && { arm, cohort: "m-try", experiments: { "m-try": arm } }),
			...spent(opus, sub),
			...at(1),
			...fields,
		});
	await insert(db, "sessions", [
		write(1, "A", 2),
		write(2, "A", 4),
		write(3, "B", 1, { complete: false }),
		write(4, "B", 1),
		// Fixes PR 1, half to blame with PR 4.
		write(5, null, 6),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, fix_repository: repository, culprit: 1, fix: 5 }),
		breakage({ repository, fix_repository: repository, culprit: 4, fix: 5 }),
	]);
	const a = await cell(repository, "arm:m-try:A");
	// (2 + 6 / 2 + 4) over the merged and the open PR.
	expect(a).toMatchObject({ prs: 2, merged_prs: 1, sub_usd_complete: true });
	expect(a.sub_per_pr_usd).toBeCloseTo(4.5);
	expect(a.sub_mean_usd).toBeCloseTo(5);
	// Only its open PR is unpriced.
	expect(await cell(repository, "arm:m-try:B")).toMatchObject({ prs: 2, sub_usd_complete: false });

	// A fix no session names yet leaves its culprit's cost a lower bound.
	await insert(db, "breakage_reports", [breakage({ repository, fix_repository: repository, culprit: 1, fix: 6 })]);
	expect(await cell(repository, "arm:m-try:A")).toMatchObject({ prs: 2, sub_usd_complete: false });
});

test("a reviewed PR keeps its earliest real draw and only missing draws in the window count as unknown", async () => {
	const repository = "arms/reviewer";
	await admit(db, repository);
	const opened_at = iso(Date.now() - 20 * DAY);
	await insert(
		db,
		"pulls",
		[1, 2, 3, 4, 5, 6, 7].map((number) => pull({ repository, number, size: "M", opened_at })),
	);
	const seat = (number: number, harness: string, days: number, arm: string | null) => {
		const key = { repository, harness, session: `arms-reviewer-${number}-${days}` };
		return {
			session: session({
				...key,
				role: "reviewing",
				pulls: [number],
				...(arm && { experiments: { "review-try": arm } }),
				...at(days),
			}),
			round: round({ ...key, number, seat: harness, head: sha(days) }),
		};
	};
	const seats = [
		seat(1, "claude", 2, "A"),
		// Lexicographically greater, but later.
		seat(1, "codex", 1, "B"),
		// Opened before the A/B started, first reviewed since.
		seat(2, "claude", 1, null),
		seat(3, "claude", 19, null),
		seat(4, "claude", 2, "excluded"),
		seat(4, "claude", 1, "excluded"),
		// A later draw on the same seat or another seat wins over an earlier exclusion.
		seat(5, "claude", 2, "excluded"),
		seat(5, "claude", 1, "B"),
		seat(6, "claude", 2, "excluded"),
		seat(6, "codex", 1, "A"),
		seat(7, "claude", 2, "A"),
		seat(7, "claude", 1, "excluded"),
	];
	await insert(
		db,
		"sessions",
		seats.map((each) => each.session),
	);
	await insert(
		db,
		"review_rounds",
		seats.map((each) => each.round),
	);
	expect(await placed(repository)).toEqual({
		1: ["arm:review-try:A"],
		2: ["arm:review-try:unknown"],
		5: ["arm:review-try:B"],
		6: ["arm:review-try:A"],
		7: ["arm:review-try:A"],
	});
});

test("a seat that several models ran counts its PR and the bug it missed once in each cell and arm", async () => {
	const repository = "arms/missed";
	await admit(db, repository);
	await insert(db, "pulls", [pull({ repository, number: 1, size: "M" })]);
	const ran = [
		["first", opus],
		["again", opus],
		["backup", "claude-sonnet-5-5"],
	].map(([name, model]) => ({ session: `arms-missed-${name}`, model }));
	await insert(
		db,
		"sessions",
		ran.map((each) =>
			session({ repository, ...each, role: "reviewing", pulls: [1], experiments: { "review-try": "A" }, ...at(1) }),
		),
	);
	await insert(
		db,
		"review_rounds",
		ran.map((each) => round({ repository, harness: "claude", ...each })),
	);
	await insert(db, "breakage_reports", [breakage({ repository, fix_repository: repository, culprit: 1, fix: 2 })]);
	expect(
		await rows(db, `SELECT model, prs, missed_bugs FROM (${reviewers(`repository = '${repository}'`)}) ORDER BY model`),
	).toEqual([
		{ model: opus, prs: 1, missed_bugs: 1 },
		{ model: "claude-sonnet-5-5", prs: 1, missed_bugs: 1 },
	]);
	expect(await cell(repository, "arm:review-try:A")).toMatchObject({ prs: 1, missed_bugs: 1 });
});
