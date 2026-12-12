// The Cost & Routing dashboard's routing view, seeded and read as Grafana's user: writer cells with their lifetime cost,
// later fixes, and mature escapes; reviewer ROI by seat; A/B arms with their targets and ETAs; and PR coverage by host.

import { beforeAll, expect, test } from "bun:test";

import { COHORTS, preStartAdvice } from "../../cli/src/models";
import { type QueryId, queries } from "../dashboards/queries";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { ALL, type Value, interpolate } from "./grafana";
import { DAY, admit, breakage, finding, iso, pull, round, session, sha } from "./seed";

const REPOSITORY = "routing/view";
const NOW = Date.now();
const OPUS = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
const SOL = { harness: "codex", model: "gpt-6.2-sol", effort: "high" };
const landed = { 1: NOW - 29.5 * DAY, 2: NOW - 19 * DAY, 3: NOW - 10 * DAY, 4: NOW - 3 * DAY, 8: NOW - 2 * DAY };

let db: Connection;
let grafana: Connection;

/** A panel's rows for the seeded repository as Grafana's user reads them, `days` and `cell` set as given. */
async function data(id: QueryId, variables: Record<string, Value> = {}) {
	const sql = interpolate(queries[id].sql, { days: "30", repo: REPOSITORY, cell: ALL, ...variables });
	return rows<Record<string, unknown>>(grafana, sql, {
		use_query_cache: "0",
		output_format_json_quote_64bit_integers: "0",
	});
}

const spend = (model: string, effort: string, cost: number) => ({
	model,
	effort,
	input: 1,
	cache_write: 0,
	cache_read: 0,
	output: 1,
	cost,
	complete: true,
});

/** A writing session on `pull` running `entry`, priced at `cost`. */
const writer = (name: string, pull: number, cost: number, fields: Record<string, unknown> = {}) =>
	session({
		repository: REPOSITORY,
		session: name,
		pulls: [pull],
		cost,
		start: iso(NOW - 40 * DAY + pull * 1000),
		models: [spend(OPUS.model, OPUS.effort, cost)],
		...fields,
	});

/** Two M quest paths drawn into plan-advice's advised and control arms. */
function advicePaths(): { advised: string; control: string } {
	const paths = Array.from({ length: 64 }, (_, i) => `quest/m1/advice-${i}.md`);
	return {
		advised: paths.find((path) => preStartAdvice(path, "M", "code"))!,
		control: paths.find((path) => !preStartAdvice(path, "M", "code"))!,
	};
}

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	grafana = clickhouse.grafana;
	db = clickhouse.db;
	await admit(db, REPOSITORY);
	const { advised, control } = advicePaths();
	const merged = (number: number, fields: Record<string, unknown> = {}) =>
		pull({
			repository: REPOSITORY,
			number,
			head_sha: sha(number),
			size: "M",
			state: "merged",
			opened_at: iso(landed[number as keyof typeof landed] - DAY),
			merged_at: iso(landed[number as keyof typeof landed]),
			updated_at: iso(landed[number as keyof typeof landed]),
			...fields,
		});
	await insert(db, "pulls", [
		merged(1, { quest: "quest/m1/one.md" }),
		merged(2),
		merged(3),
		merged(4),
		merged(8),
		pull({ repository: REPOSITORY, number: 6, size: "M", quest: advised, opened_at: iso(NOW - DAY) }),
		pull({ repository: REPOSITORY, number: 7, size: "M", quest: control, opened_at: iso(NOW - DAY) }),
	]);
	await insert(db, "sessions", [
		// PR 1's first writer fell past a routed entry and drew arm A; the iterate after it ran less on Sol from another
		// host, which priced only a lower bound.
		writer("w1", 1, 6, {
			arm: "A",
			cohort: "m-writer-effort",
			raw: JSON.stringify({ routing: { passed: [{ ...SOL, reason: "limit" }] } }),
		}),
		writer("w1i", 1, 2, {
			harness: "codex",
			role: "iterating",
			host: "laptop",
			complete: false,
			models: [spend(SOL.model, "xhigh", 2)],
		}),
		writer("w2", 2, 4),
		writer("w3", 3, 2),
		writer("w4", 4, 2, { arm: "A", cohort: "m-writer-effort" }),
		writer("w6", 6, 1, {
			model: "claude-sonnet-5-5",
			effort: "medium",
			models: [],
			arm: "B",
			cohort: "m-writer-effort",
		}),
		writer("w7", 7, 1, { models: [spend("claude-haiku-5-5", "low", 1)] }),
		session({ repository: REPOSITORY, session: "rv1", harness: "codex", role: "reviewing", pulls: [1], cost: 3 }),
		session({ repository: REPOSITORY, session: "rv2", role: "reviewing", pulls: [1], cost: 5 }),
		session({ repository: REPOSITORY, session: "rv3", harness: "codex", role: "reviewing", pulls: [3], cost: 1 }),
	]);
	// PR 2 fixed PR 1 ten days after it landed; PR 3 broke two days after landing; PR 4 a day after, too young to judge.
	await insert(db, "breakage_reports", [
		breakage({
			repository: REPOSITORY,
			culprit: 1,
			fix_repository: REPOSITORY,
			fix: 2,
			at: iso(landed[1] + 10 * DAY),
		}),
		breakage({ repository: REPOSITORY, culprit: 3, fix: 0, incident: "deploy-3", at: iso(landed[3] + 2 * DAY) }),
		breakage({ repository: REPOSITORY, culprit: 4, fix: 0, incident: "deploy-4", at: iso(landed[4] + DAY) }),
	]);
	// Two seats on PR 1's head, the pick scoring it the wrong approach, a shadow beside them, and the pick alone on PR 3.
	const pick = { repository: REPOSITORY, ...SOL, seat: "pick" };
	const second = { repository: REPOSITORY, ...OPUS, seat: "second" };
	await insert(db, "review_rounds", [
		round({ ...pick, number: 1, head: sha(1), session: "rv1", findings: 4, score: 2 }),
		round({ ...second, number: 1, head: sha(1), session: "rv2", findings: 2, score: 8 }),
		round({ ...pick, number: 1, head: sha(1), session: "shadow", seat: "shadow", findings: 9 }),
		round({ ...pick, number: 3, head: sha(3), session: "rv3", findings: 1 }),
	]);
	const raised = (session: string, number: number, n: number, path: string, line: number) =>
		finding({
			repository: REPOSITORY,
			harness: session === "rv2" ? "claude" : "codex",
			session,
			number,
			finding: n,
			path,
			line_start: line,
		});
	await insert(db, "review_findings", [
		raised("rv1", 1, 1, "src/a.ts", 10),
		raised("rv1", 1, 2, "src/b.ts", 5),
		raised("rv1", 1, 3, "src/c.ts", 1),
		raised("rv1", 1, 4, "src/d.ts", 5),
		raised("rv2", 1, 1, "src/a.ts", 30),
		raised("rv2", 1, 2, "src/d.ts", 7),
		raised("rv3", 3, 1, "src/e.ts", 1),
	]);
	const settled = (session: string, number: number, n: number, outcome: string) => ({
		repository: REPOSITORY,
		number,
		harness: session === "rv2" ? "claude" : "codex",
		session,
		round: 1,
		finding: n,
		outcome,
		reason: "",
	});
	await insert(db, "finding_outcomes", [
		settled("rv1", 1, 1, "fixed"),
		settled("rv1", 1, 4, "refuted"),
		settled("rv2", 1, 1, "fixed"),
		settled("rv2", 1, 2, "fixed"),
		settled("rv3", 3, 1, "fixed"),
	]);
	await insert(db, "finding_supersessions", [
		{
			repository: REPOSITORY,
			number: 1,
			harness: "codex",
			session: "rv1",
			round: 1,
			finding: 2,
			reason: "carried",
		},
	]);
	// PR 6 was handed back.
	await insert(db, "decisions", [
		{
			repository: REPOSITORY,
			number: 6,
			harness: "claude",
			session: "w6",
			surfaced: true,
			ordinal: 1,
			at: iso(NOW - DAY),
			title: "Pick a schema",
			role: "implementing",
			model: "claude-sonnet-5-5",
			effort: "medium",
			category: "scope",
			prompts: 1,
			waiting: 1,
			rules_version: "1",
		},
	]);
});

/** The mean, its 95% normal interval, and the median as quantileExact picks it, of `values`. */
function costs(values: number[]) {
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1));
	const margin = (1.959964 * sd) / Math.sqrt(values.length);
	return {
		mean,
		low: mean - margin,
		high: mean + margin,
		median: [...values].sort((a, b) => a - b)[values.length >> 1]!,
	};
}

/** `hits` of `n` and its Wilson 95% interval, in percent, by the textbook formula. */
function wilson(hits: number, n: number) {
	const z = 1.959964;
	const p = hits / n;
	const center = p + (z * z) / (2 * n);
	const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	return {
		pct: 100 * p,
		low: (100 * (center - spread)) / (1 + (z * z) / n),
		high: (100 * (center + spread)) / (1 + (z * z) / n),
	};
}

test("a writer cell charges each merged PR its sessions and later fixes, and counts only mature escapes", async () => {
	const cells = await data("writers");
	const opus = cells.find((row) => row.cell === "writer:M:claude:claude-opus-5-5:high")!;
	// PR 1: its writers' 6 + 2, both reviewers' 3 + 5, and PR 2's 4 as its fix; then PRs 2, 3 (with a reviewer's 1), 4.
	const expected = costs([20, 4, 3, 2]);
	expect(opus).toMatchObject({ prs: 4, merged_prs: 4, median_usd: expected.median, mean_usd_complete: false });
	expect(opus.mean_usd).toBeCloseTo(expected.mean, 9);
	expect(opus.mean_low_usd).toBeCloseTo(expected.low, 9);
	expect(opus.mean_high_usd).toBeCloseTo(expected.high, 9);
	// PRs 1-3 are 7 days past landing, PR 3 escaped within them; only PR 1 is 28 days past, and its fix came on day 10.
	const sevenDay = wilson(1, 3);
	expect(opus).toMatchObject({ merged_7d: 3, escaped_7d: 1, merged_28d: 1, escaped_28d: 1, escape_28d_pct: 100 });
	expect(opus.escape_7d_pct).toBeCloseTo(sevenDay.pct, 9);
	expect(opus.escape_7d_low_pct).toBeCloseTo(sevenDay.low, 9);
	expect(opus.escape_7d_high_pct).toBeCloseTo(sevenDay.high, 9);
	// PR 1's two seats raised 6 in round 1, the shadow left out; PR 3's one seat raised 1.
	expect(opus).toMatchObject({ first_round_findings_per_pr: 3.5, rounds_per_pr: 1.5, fall_through_pct: 25 });
	expect(opus).toMatchObject({ hand_back_pct: 0, thin: true });
	// PR 6's writer priced nothing, so its routed entry stands; it was handed back and has not landed.
	expect(cells.find((row) => row.cell === "writer:M:claude:claude-sonnet-5-5:medium")).toMatchObject({
		prs: 1,
		merged_prs: 0,
		mean_usd: null,
		hand_back_pct: 100,
		merged_7d: 0,
		escape_7d_pct: null,
	});
	// The XY charts plot the cells with a merged PR.
	expect((await data("writerEscapes")).map((row) => row.cell)).toContain(opus.cell);
	expect((await data("writerFindings")).find((row) => row.cell === opus.cell)).toMatchObject({ rounds_per_pr: 1.5 });
	// A cell's PRs list behind it.
	const behind = await data("cellPulls", { cell: String(opus.cell) });
	expect(behind.map((row) => row.number)).toEqual([4, 3, 2, 1]);
	expect(behind[3]).toMatchObject({ spend_usd: 20, pr_url: `https://github.com/${REPOSITORY}/pull/1` });
});

test("reviewer ROI splits outcomes, unique catches on shared heads, wrong approaches, and missed escapes by seat", async () => {
	const seats = await data("reviewers");
	expect(seats.map((row) => row.cell).sort()).toEqual([
		"reviewer:M:claude:claude-opus-5-5:high:second",
		"reviewer:M:codex:gpt-6.2-sol:high:pick",
	]);
	const pick = seats.find((row) => row.seat === "pick")!;
	// The superseded finding counts in neither rate, and the open one apart; PR 3's fix stands alone on its head, so it
	// is no unique catch, and the pick's a.ts:10 is, while the second seat's d.ts:7 sits beside the pick's d.ts:5.
	expect(pick).toMatchObject({
		prs: 2,
		spend_usd: 4,
		per_pr_usd: 2,
		findings_per_pr: 2.5,
		fixed_findings: 2,
		settled_findings: 3,
		open_findings: 1,
		superseded_findings: 1,
		wrong_approach_prs: 1,
		unique_catches: 1,
		missed_bugs: 2,
		per_fix_usd: 2,
		spend_usd_complete: true,
	});
	expect(pick.fixed_pct).toBeCloseTo(200 / 3, 9);
	expect(pick.refuted_pct).toBeCloseTo(100 / 3, 9);
	expect(seats.find((row) => row.seat === "second")).toMatchObject({
		prs: 1,
		spend_usd: 5,
		fixed_findings: 2,
		fixed_pct: 100,
		wrong_approach_prs: 0,
		unique_catches: 1,
		missed_bugs: 1,
	});
	expect((await data("reviewerRoi")).find((row) => row.cell === pick.cell)).toMatchObject({ per_pr_usd: 2 });
	expect((await data("cellPulls", { cell: String(pick.cell) })).map((row) => row.number)).toEqual([3, 1]);
});

test("A/B arms count by the writer that ran, with each arm's target and ETA at its recent merge rate", async () => {
	const arms = await data("experiments");
	const writerArm = (arm: string) => arms.find((row) => row.cohort === "m-writer-effort" && row.arm === arm)!;
	// A 50/50 draw needs 686 mature merged PRs per arm to tell a 10% escape rate from 15%, the readout's ~685.
	expect(writerArm("A")).toMatchObject({
		model: OPUS.model,
		effort: OPUS.effort,
		prs: 2,
		merged_prs: 2,
		target_prs: 686,
	});
	// One of its PRs landed in the last 14 days: 684 more at 1/14 a day, then 7 days to mature.
	const eta = Date.parse(`${String(writerArm("A").eta_at).replace(" ", "T")}Z`);
	expect(Math.abs(eta - (NOW + 684 * 14 * DAY + 7 * DAY))).toBeLessThan(60_000);
	expect(writerArm("B")).toMatchObject({ model: "claude-sonnet-5-5", prs: 1, merged_prs: 0, eta_at: null });
	// Plan-advice draws each recent M quest PR by its path, as `quest` does.
	expect(
		arms
			.filter((row) => row.cohort === "plan-advice-M")
			.map(({ arm, prs, model }) => ({ arm, prs, model }))
			.sort((a, b) => String(a.arm).localeCompare(String(b.arm))),
	).toEqual([
		{ arm: "advised", prs: 1, model: null },
		{ arm: "control", prs: 1, model: null },
	]);
});

test("each running writer cohort's arm shares are the ones `quest` draws with", async () => {
	// Every cohort `quest` runs is in the view's map of arm B shares, as models.ts sets them.
	const [view] = await rows<{ sql: string }>(
		db,
		"SELECT create_table_query AS sql FROM system.tables WHERE database = currentDatabase() AND name = 'ui_experiment_pulls'",
	);
	for (const { cohort, shareB } of COHORTS) expect(view!.sql).toContain(`'${cohort}', ${shareB}`);
	const drawn = COHORTS.find((each) => each.cohort === "m-writer-effort")!.shareB;
	expect(
		await rows(
			db,
			`SELECT DISTINCT arm, share FROM ui_experiment_pulls WHERE repository = '${REPOSITORY}' AND cohort = 'm-writer-effort' ORDER BY arm`,
		),
	).toEqual([
		{ arm: "A", share: 256 - drawn },
		{ arm: "B", share: drawn },
	]);
});

test("merged PR coverage splits each host's measured PRs from those no session names", async () => {
	expect(await data("prCoverage")).toEqual([
		{ host: "(no sessions)", prs: 1, merged_pct: 20, complete_prs: 0, incomplete_prs: 1, sessions: 0 },
		{ host: "workstation", prs: 4, merged_pct: 80, complete_prs: 4, incomplete_prs: 0, sessions: 7 },
		{ host: "laptop", prs: 1, merged_pct: 20, complete_prs: 0, incomplete_prs: 1, sessions: 1 },
	]);
	expect(await data("prCoverageTotals")).toEqual([{ merged_prs: 5, measured_pct: 80, complete_pct: 60 }]);
	// The 7-day window holds only PRs 4 and 8.
	expect((await data("prCoverageTotals", { days: "7" }))[0]).toMatchObject({ merged_prs: 2, measured_pct: 50 });
});
