// The Models tab's routing view, seeded and read as the dashboard's restricted reader: writer cells with their lifetime
// cost, later fixes, and mature escapes; reviewer ROI by seat; A/B arms by assignment with their targets and ETAs; and
// PR coverage by host.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { progressSql } from "@kixel-ai/quest-cli/review/progress";
import { ENDED_EXPERIMENTS } from "@kixel-ai/quest-core";
import { pages } from "@kixel-ai/quest-server/dashboards/pages";
import { parameters, type QueryId, queries } from "@kixel-ai/quest-server/dashboards/queries";
import { experimentQueries, targets } from "@kixel-ai/quest-server/dashboards/routing";
import { type Connection, exec, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { ENDED_WRITER, syntheticWriter } from "@kixel-ai/quest-server/test/fixture";
import {
	admit,
	breakage,
	DAY,
	finding,
	iso,
	pull,
	repositoryId,
	reviewRun,
	round,
	session,
	sha,
} from "@kixel-ai/quest-server/test/seed";

const ended = (id: string) => ENDED_EXPERIMENTS.find((x) => x.id === id)!;
const REVIEW_SHIFT = ended("review-shift-down");
const DISPUTE_MEDIUM = ended("dispute-medium");
type Arm = (typeof REVIEW_SHIFT)["arms"][number];

const REPOSITORY = "routing/view";
const NOW = Date.now();
const OPUS = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
const SOL = { harness: "codex", model: "gpt-6.2-sol", effort: "high" };
afterAll(async () => {
	await exec(db, "ALTER SETTINGS PROFILE quest_reader SETTINGS max_execution_time = 10");
});

const landed = { 1: NOW - 29.5 * DAY, 2: NOW - 19 * DAY, 3: NOW - 10 * DAY, 4: NOW - 3 * DAY, 8: NOW - 2 * DAY };
const WRITER_COHORT = syntheticWriter.id;

let db: Connection;
let reader: Connection;

/** A report's rows for the seeded repository as the dashboard binds them, `days` and `cell` set as given. */
async function data(id: QueryId, filters: Record<string, string> = {}) {
	const params = parameters(new URLSearchParams({ days: "30", repo: REPOSITORY, ...filters }));
	return rows<Record<string, unknown>>(reader, queries[id].sql, {
		...params,
		use_query_cache: "0",
		output_format_json_quote_64bit_integers: "0",
	});
}

/** A routing as a session's raw record keeps it, holding only what the view reads. */
const routed = (routing: Record<string, unknown>) => JSON.stringify({ routing: { passed: [], ...routing } });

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

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	reader = clickhouse.reader;
	db = clickhouse.db;
	// Production caps reader queries at 10s; give busy CI/test hosts headroom without changing the schema.
	await exec(db, "ALTER SETTINGS PROFILE quest_reader SETTINGS max_execution_time = 60");
	await admit(db, REPOSITORY);
	await insert(db, "quest_trees", [
		{
			repository: "kixel-ai/quest",
			commit: "2885eff9b93dbeef9d32e7931747d699e6f4418a",
			pushed_at: "2026-12-13 20:19:35",
			quests: 1,
		},
	]);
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
		merged(1, { opened_at: iso(NOW - DAY), quest: "quest/m1/one.md" }),
		merged(2),
		merged(3),
		merged(4),
		merged(8),
		pull({ repository: REPOSITORY, number: 6, size: "M", quest: "quest/m1/six.md", opened_at: iso(NOW - DAY) }),
		pull({ repository: REPOSITORY, number: 7, size: "M", quest: "quest/m1/seven.md", opened_at: iso(NOW - DAY) }),
		// PR 9's writer left a wait in its body without recording a decision.
		pull({
			repository: REPOSITORY,
			number: 9,
			size: "M",
			quest: "quest/m1/nine.md",
			opened_at: iso(NOW - DAY),
			waits: ["Maintainer: pick a schema"],
		}),
	]);
	await insert(db, "sessions", [
		// PR 1's first writer fell past a routed entry and drew arm A; the iterate after it ran less on Sol from another
		// host, which priced only a lower bound.
		writer("w1", 1, 6, {
			arm: "A",
			cohort: WRITER_COHORT,
			raw: routed({ arm: "A", cohort: WRITER_COHORT, passed: [{ ...SOL, reason: "limited" }] }),
		}),
		writer("w1i", 1, 2, {
			harness: "codex",
			role: "iterating",
			host: "laptop",
			complete: false,
			models: [spend(SOL.model, "xhigh", 2)],
		}),
		writer("w2", 2, 4),
		writer("w3", 3, 2, { raw: routed({ planAdvice: true }) }),
		writer("w4", 4, 2, { experiments: { [WRITER_COHORT]: "A", [ENDED_WRITER]: "B" } }),
		// PR 4's iterate fell back past a routed entry after its first writer ran normally.
		writer("w4i", 4, 0, {
			role: "iterating",
			start: iso(NOW - 30 * DAY),
			raw: routed({ passed: [{ ...SOL, reason: "limited" }] }),
		}),
		// PR 6 drew arm B, but its entry fell back to Sonnet, which priced nothing; PR 7 has no arm on record; PR 9
		// started today with no assignment on record.
		writer("w6", 6, 1, {
			rules_version: "0.40.0",
			model: "claude-sonnet-5-5",
			effort: "medium",
			models: [],
			arm: "B",
			cohort: WRITER_COHORT,
			raw: routed({ arm: "B", cohort: WRITER_COHORT, planAdvice: true }),
		}),
		writer("w7", 7, 1, {
			rules_version: "0.39.13",
			models: [spend("claude-haiku-5-5", "low", 1)],
			raw: routed({ planAdvice: false }),
		}),
		writer("w7i", 7, 0.5, { role: "iterating", start: iso(NOW - 39 * DAY), raw: routed({ planAdvice: true }) }),
		writer("w9", 9, 1, { rules_version: "2885eff", start: iso(NOW) }),
		session({ repository: REPOSITORY, session: "rv1", harness: "codex", role: "reviewing", pulls: [1], cost: 3 }),
		session({ repository: REPOSITORY, session: "rv2", role: "reviewing", pulls: [1], cost: 5 }),
		session({
			repository: REPOSITORY,
			session: "rv3",
			experiments: { "review-shift-down": "down" },
			start: iso(NOW - DAY),
			harness: "codex",
			role: "reviewing",
			pulls: [3],
			cost: 1,
		}),
		// The pick restarted on PR 3 in a fresh session, whose rounds number from 1 again.
		session({
			repository: REPOSITORY,
			session: "rv3b",
			experiments: { "review-shift-down": "nominal", breaker: "control", "second-review": "A" },
			harness: "codex",
			role: "reviewing",
			pulls: [3],
			start: iso(NOW - DAY + 1),
		}),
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
		round({
			...pick,
			number: 1,
			head: sha(1),
			run: "codex:rv1:1",
			session: "rv1",
			findings: 4,
			score: 2,
		}),
		round({
			...second,
			number: 1,
			head: sha(1),
			session: "rv2",
			findings: 2,
			score: 8,
		}),
		round({
			...pick,
			number: 1,
			head: sha(1),
			session: "shadow",
			seat: "shadow",
			findings: 9,
		}),
		round({ ...pick, number: 3, head: sha(3), session: "rv3", findings: 1 }),
		round({ ...pick, effort: "medium", number: 3, head: sha(3), session: "rv3b", findings: 3 }),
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
		...[1, 2, 3].map((n) => raised("rv3b", 3, n, "src/f.ts", 10 * n)),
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
	// PR 6's writer asked while its body held a wait, so it was handed back; PR 4's asked with none, and a reviewer's
	// decision on PR 3 is no hand-back.
	const decision = (number: number, session: string, role: string, waiting: number) => ({
		repository: REPOSITORY,
		number,
		harness: "claude",
		session,
		surfaced: true,
		ordinal: 1,
		at: iso(NOW - DAY),
		title: "Pick a schema",
		role,
		model: "claude-sonnet-5-5",
		effort: "medium",
		category: "scope",
		prompts: 1,
		waiting,
		rules_version: "1",
	});
	await insert(db, "decisions", [
		decision(6, "w6", "implementing", 1),
		decision(4, "w4", "implementing", 0),
		decision(3, "rv3", "reviewing", 2),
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
	// PR 9 has not landed.
	const expected = costs([20, 4, 3, 2]);
	expect(opus).toMatchObject({ prs: 5, merged_prs: 4, median_usd: expected.median, mean_usd_complete: false });
	expect(opus.mean_usd).toBeCloseTo(expected.mean, 9);
	expect(opus.mean_low_usd).toBeCloseTo(expected.low, 9);
	expect(opus.mean_high_usd).toBeCloseTo(expected.high, 9);
	// PRs 1-3 are 7 days past landing, PR 3 escaped within them; only PR 1 is 28 days past, and its fix came on day 10.
	const sevenDay = wilson(1, 3);
	expect(opus).toMatchObject({ merged_7d: 3, escaped_7d: 1, merged_28d: 1, escaped_28d: 1, escape_28d_pct: 100 });
	expect(opus.escape_7d_pct).toBeCloseTo(sevenDay.pct, 9);
	expect(opus.escape_7d_low_pct).toBeCloseTo(sevenDay.low, 9);
	expect(opus.escape_7d_high_pct).toBeCloseTo(sevenDay.high, 9);
	// PR 1's two seats raised 6 in round 1, the shadow left out; PR 3's seat raised 1 in its first session, and its
	// restart's round 1 is a later review. PRs 1 and 4 fell past an entry, PR 4 only in its iterate. PR 4's writer
	// asked with no wait in its body, and a reviewer's ask on PR 3 is no hand-back; PR 9's body holds a wait.
	expect(opus).toMatchObject({ first_round_findings_per_pr: 3.5, rounds_per_pr: 2, fall_through_pct: 40 });
	expect(opus).toMatchObject({ hand_back_pct: 20, thin: true });
	// PR 6's writer priced nothing, so its routed entry stands; it was handed back and has not landed, so it has no rates.
	expect(cells.find((row) => row.cell === "writer:M:claude:claude-sonnet-5-5:medium")).toMatchObject({
		prs: 1,
		merged_prs: 0,
		mean_usd: null,
		hand_back_pct: 100,
		merged_7d: 0,
		escape_7d_pct: null,
		escape_28d_pct: null,
	});
	// A cell's PRs list behind it.
	const behind = await data("cellPulls", { cell: String(opus.cell) });
	expect(behind.map((row) => row.number)).toEqual([9, 4, 3, 2, 1]);
	expect(behind[4]).toMatchObject({ spend_usd: 20, pr_url: `https://github.com/${REPOSITORY}/pull/1` });
});

test("reviewer ROI splits outcomes, unique catches on shared heads, wrong approaches, and missed escapes by seat", async () => {
	const seats = await data("reviewers");
	expect(seats.map((row) => row.cell).sort()).toEqual([
		"reviewer:M:claude:claude-opus-5-5:high:second",
		"reviewer:M:codex:gpt-6.2-sol:high:pick",
		"reviewer:M:codex:gpt-6.2-sol:medium:pick",
	]);
	expect(seats.find((row) => row.effort === "medium")).toMatchObject({ prs: 1, findings_per_pr: 3 });
	const pick = seats.find((row) => row.seat === "pick" && row.effort === "high")!;
	// The superseded finding counts in neither rate nor findings, and the open one apart; PR 3's fix stands alone on its
	// head, so it is no unique catch and PR 3 no shared PR, and the pick's a.ts:10 is, while the second seat's d.ts:7
	// sits beside the pick's d.ts:5.
	expect(pick).toMatchObject({
		prs: 2,
		spend_usd: 4,
		per_pr_usd: 2,
		findings_per_pr: 2,
		shared_prs: 1,
		unique_per_pr: 1,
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
	// Sol's subscription multiplier prices the pick's $4.
	expect(pick.sub_spend_usd).toBeCloseTo(4 / 19.42, 9);
	expect(seats.find((row) => row.seat === "second")).toMatchObject({
		prs: 1,
		spend_usd: 5,
		fixed_findings: 2,
		fixed_pct: 100,
		wrong_approach_prs: 0,
		unique_catches: 1,
		missed_bugs: 1,
	});
	// Its PRs list behind it by when they landed.
	const behind = await data("cellPulls", { cell: String(pick.cell) });
	expect(behind.map(({ number, landed_at }) => [number, landed_at !== null])).toEqual([
		[3, true],
		[1, true],
	]);
});

test("A/B arms count PRs by their assigned arm, unknown apart, with one design's targets and an ETA", async () => {
	const before = Date.now();
	const seeded = experimentQueries([syntheticWriter, ended(ENDED_WRITER)]);
	const arms = await rows<Record<string, unknown>>(reader, seeded.experiments("true"), {
		output_format_json_quote_64bit_integers: "0",
	});
	const after = Date.now();
	const arm = (cohort: string, name: string) => arms.find((row) => row.cohort === cohort && row.arm === name);
	const design = targets(syntheticWriter);
	// Arm A holds PRs 1 and 4, its target from the cohort's one design.
	expect(arm(WRITER_COHORT, "A")).toMatchObject({ prs: 2, merged_prs: 2, target_prs: design.A, share: 64 });
	// The writer also pays for PR 2's fix. Reviews without model breakdowns leave the estimate partial.
	expect(arm(WRITER_COHORT, "A")!.sub_mean_usd).toBeCloseTo(((6 + 4 + 2) / 66.07 + 2 / 19.42) / 2, 9);
	expect(arm(WRITER_COHORT, "A")!.sub_usd_complete).toBeFalsy();
	expect((await data("cellPulls", { cell: `arm:${ENDED_WRITER}:B` })).map((x) => x.number)).toEqual([4]);
	// Its rate counts the landings in its recent window, the last 14 days or since the cohort started if later, as at
	// least a day; the rest come at that rate, then mature for 7 days.
	const eta = arm(WRITER_COHORT, "A")!.eta_at;
	const start = Date.parse(`${syntheticWriter.start}T00:00:00Z`);
	const bound = (now: number) => {
		const since = Math.max(start, now - 14 * DAY);
		const recent = [landed[1], landed[4]].filter((at) => at >= since).length;
		// ClickHouse measures the window in whole seconds.
		const window = Math.max(DAY, Math.floor((now - since) / 1000) * 1000);
		return recent === 0 ? null : now + ((design.A! - 2) * window) / recent + 7 * DAY;
	};
	if (bound(after) === null) expect(eta).toBeNull();
	else {
		const at = Date.parse(`${String(eta).replace(" ", "T")}Z`);
		expect(at).toBeGreaterThanOrEqual(Math.min(bound(before)!, bound(after)!) - 1000);
		expect(at).toBeLessThanOrEqual(Math.max(bound(before)!, bound(after)!) + 1000);
	}
	// PR 6 fell back to Sonnet and stays in arm B, the model that ran listed apart; PR 9 has no arm on record.
	expect(arm(WRITER_COHORT, "B")).toMatchObject({
		prs: 1,
		merged_prs: 0,
		writers: ["claude-sonnet-5-5 medium ×1"],
		target_prs: design.B,
		eta_at: null,
	});
	expect(arm(WRITER_COHORT, "unknown")).toMatchObject({ prs: 1, target_prs: null, share: null, eta_at: null });
	// A cohort the registry no longer names leaves the table.
	await insert(db, "sessions", [
		writer("ended", 10, 1, {
			arm: "B",
			cohort: "l-neon-writer",
			raw: routed({ arm: "B", cohort: "l-neon-writer" }),
		}),
	]);
	expect((await data("experiments")).filter((row) => row.cohort === "l-neon-writer")).toEqual([]);
	expect(await rows<Record<string, unknown>>(reader, experimentQueries([]).experiments("true"))).toEqual([]);
});

test("one design per A/B sizes each arm by its share, matching the readout's ~685 per arm at 50/50", () => {
	const even = { ...syntheticWriter, arms: syntheticWriter.arms.map((a) => ({ ...a, share: 128 })) };
	expect(targets(even)).toEqual({ A: 686, B: 686 });
	const [down, control] = REVIEW_SHIFT.arms as [Arm, Arm];
	const smaller = { ...down, share: 32 },
		larger = { arm: "up", share: 96, label: "One rung up" };
	const low = targets({ ...REVIEW_SHIFT, arms: [control, smaller] });
	const high = targets({ ...REVIEW_SHIFT, arms: [control, larger] });
	expect(targets({ ...REVIEW_SHIFT, arms: [smaller, larger, control] })).toEqual({
		down: low.down,
		up: high.up,
		nominal: Math.max(low.nominal!, high.nominal!),
	});
	for (const experiment of ENDED_EXPERIMENTS.filter((each) => each.surface === "writer")) {
		const goal = targets(experiment);
		const { control } = experiment;
		const treated = experiment.arms.find((a) => a.arm !== control)!;
		const ratio = treated.share / experiment.arms.find((a) => a.arm === control)!.share;
		expect(Math.abs(goal[treated.arm]! / goal[control]! - ratio)).toBeLessThan(0.01);
	}
});

test("merged PR coverage splits each host's measured PRs from those no session names", async () => {
	const totals = { merged_prs: 5 };
	expect(await data("prCoverage")).toEqual([
		{ host: "(no sessions)", prs: 1, complete_prs: 0, incomplete_prs: 1, sessions: 0, ...totals, merged_pct: 20 },
		{ host: "workstation", prs: 4, complete_prs: 4, incomplete_prs: 0, sessions: 9, ...totals, merged_pct: 80 },
		{ host: "laptop", prs: 1, complete_prs: 0, incomplete_prs: 1, sessions: 1, ...totals, merged_pct: 20 },
	]);
	// The 7-day window holds only PRs 4 and 8.
	expect((await data("prCoverage", { days: "7" })).map(({ host, prs, merged_prs }) => [host, prs, merged_prs])).toEqual(
		[
			["(no sessions)", 1, 2],
			["workstation", 1, 2],
		],
	);
});

test("the Models health tab reads the same experiment cells across every repository", async () => {
	const read = (sql: string) =>
		rows<Record<string, unknown>>(reader, sql, { output_format_json_quote_64bit_integers: "0" });
	const experiments = await read(pages["models/health"].experiments);
	expect(experiments.map((row) => row.cell)).toEqual((await data("experiments")).map((row) => row.cell));
});

test("weekly scores read gating seats and count mature PRs once", async () => {
	const repository = "routing/scores";
	await admit(db, repository);
	await insert(
		db,
		"pulls",
		([1, 3, 4] as const).map((number) => pull({ repository, number, state: "merged", merged_at: iso(landed[number]) })),
	);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 3, fix: 0, incident: "score-3", at: iso(landed[3] + DAY) }),
	]);
	const fields = { repository, model: "score-fixture", score: 6, named_at: "2025-03-04T00:00:00Z" };
	await insert(db, "sessions", [
		session({ repository, harness: "codex", session: "late", start: "2025-02-05T00:00:00Z" }),
	]);
	await insert(db, "review_rounds", [
		round({ ...fields, session: "late", number: 1 }),
		round({ ...fields, session: "missing", number: 3 }),
		round({ ...fields, session: "retry", number: 3 }),
		round({ ...fields, session: "young", number: 4, seat: "second" }),
		round({ ...fields, session: "ignored", number: 1, seat: "shadow" }),
	]);
	const scores = await rows(reader, "SELECT * FROM v_review_scores WHERE model = 'score-fixture' ORDER BY week, seat", {
		output_format_json_quote_64bit_integers: "0",
	});
	expect(scores).toMatchObject([
		{ week: "2025-02-03", seat: "pick", score: 6, rounds: 1, mature_prs: 1, escaped_prs_7d: 0 },
		{ week: "2025-03-03", seat: "pick", score: 6, rounds: 2, mature_prs: 1, escaped_prs_7d: 1 },
		{ week: "2025-03-03", seat: "second", score: 6, rounds: 1, mature_prs: 0, escaped_prs_7d: 0 },
	]);
});

test("only verified, ordered attempts contribute progress, including retries with a reused seat", async () => {
	const pull = { repository: REPOSITORY, repositoryId: repositoryId(REPOSITORY), number: 91 };
	const checkpoint = JSON.stringify({
		round: 2,
		locked: true,
		remaining: 0,
		afkUnlocked: false,
		scores: { pick: 6 },
	});
	const seat = (session: string, seat = "pick") => ({
		session,
		seat,
		harness: "codex",
		round: 1,
		score: 6,
		open_findings: [2],
		open_high_findings: [2],
	});
	const verified = {
		repository_id: pull.repositoryId,
		repository: "former/name",
		number: pull.number,
		head: sha(1),
		base_sha: sha(0),
		run: "codex:old:1",
		outcome: "findings open",
		checkpoint,
		seats: [seat("old")],
		disputes: "[]",
		sender: 1,
	};
	await insert(db, "verified_review_runs", [
		{ ...verified, review_order: 1, review_status: "SC_old" },
		{ ...verified, review_order: 2, review_status: "SC_middle", run: "codex:middle:1", seats: [seat("middle")] },
		{ ...verified, review_order: 3, review_status: "SC_retry", seats: [seat("old"), seat("new", "second")] },
		{ ...verified, review_order: 4, review_status: "SC_wrong", repository_id: pull.repositoryId + 1 },
		{ ...verified, review_order: 5, review_status: "SC_other", number: 92 },
		{ ...verified, review_order: 6, review_status: null },
		{ ...verified, run: "codex:legacy:1", checkpoint: null, review_order: null },
	]);
	const progress = await rows<{ turn: string }>(reader, progressSql(pull));
	expect(progress.map((r) => r.turn)).toEqual(["codex:old:1", "codex:middle:1", "codex:old:1", "codex:new:1"]);
});

test("legacy history with no proof warns once even with no verified attempts", async () => {
	const pull = { repository: REPOSITORY, repositoryId: repositoryId(REPOSITORY), number: 93 };
	await insert(
		db,
		"review_runs",
		["one", "two"].map((run) =>
			reviewRun({
				repository: REPOSITORY,
				number: pull.number,
				run,
				level: "XL",
				review_status: "SC_unverified",
			}),
		),
	);
	const progress = await rows(reader, progressSql(pull));
	expect(progress).toMatchObject([{ run: "skipped" }]);
});

test("historical writer arms and restarted seats retain the first assignment per experiment", async () => {
	expect(
		await rows(reader, `SELECT experiments FROM ui_writer_pulls WHERE repository = '${REPOSITORY}' AND number = 1`),
	).toEqual([{ experiments: { [WRITER_COHORT]: "A" } }]);
	expect(
		await rows(
			reader,
			`SELECT effort, experiments FROM ui_reviewer_pulls WHERE repository = '${REPOSITORY}' AND number = 3 ORDER BY effort`,
		),
	).toEqual([
		{ effort: "high", experiments: { "review-shift-down": "down", breaker: "control", "second-review": "A" } },
		{ effort: "medium", experiments: { "review-shift-down": "down", breaker: "control", "second-review": "A" } },
	]);
});

test("concurrent review draws collapse restarts", async () => {
	const review = {
		...syntheticWriter,
		surface: "reviewer",
		id: "second-review",
	} as const;
	const query = experimentQueries([REVIEW_SHIFT, review]);
	const arms = await rows<Record<string, unknown>>(reader, query.experiments(`repository = '${REPOSITORY}'`), {
		output_format_json_quote_64bit_integers: "0",
	});
	const arm = (cell: string) => arms.find((r) => r.cell === cell);
	expect(arm("arm:review-shift-down:down")).toMatchObject({
		prs: 1,
		rounds: 2,
		findings_per_pr: 4,
		missed_bugs: 1,
		merged_7d: 1,
		escaped_7d: 1,
		per_pr_usd: 1,
		fixed_pct: 100,
	});
	expect(arm("arm:review-shift-down:nominal")).toBeUndefined();
	expect(arm("arm:second-review:A")).toMatchObject({
		prs: 1,
		rounds: 2,
		per_fix_usd: 1,
	});
	expect(arm("arm:second-review:unknown")).toMatchObject({
		prs: 1,
		rounds: 2,
		wrong_approach_prs: 1,
		unique_per_pr: 2,
		missed_bugs: 1,
	});
	// An ended experiment keeps its recorded arms on the dashboard, with no ETA and no undrawn PRs counted against it.
	const shift = (await data("experiments")).filter((r) => r.cohort === "review-shift-down");
	expect(shift).toMatchObject([{ arm: "down", prs: 1, eta_at: null }]);
	expect((await data("cellPulls", { cell: "arm:review-shift-down:down" })).map((x) => x.number)).toEqual([3]);
});

test("reviewer experiment readout includes advising sessions on the PR", async () => {
	const repo = "routing/advise-cost";
	await admit(db, repo);
	await insert(db, "pulls", [
		pull({
			repository: repo,
			number: 10,
			head_sha: sha(10),
			size: "M",
			state: "merged",
			opened_at: iso(NOW - 2 * DAY),
			merged_at: iso(NOW - DAY),
			updated_at: iso(NOW - DAY),
		}),
	]);
	await insert(db, "sessions", [
		session({
			repository: repo,
			session: "rev-10",
			harness: "codex",
			model: SOL.model,
			effort: SOL.effort,
			role: "reviewing",
			pulls: [10],
			cost: 2,
			models: [spend(SOL.model, SOL.effort, 2)],
			experiments: { [DISPUTE_MEDIUM.id]: "B" },
		}),
		session({
			repository: repo,
			session: "adv-10",
			harness: "agy",
			model: null,
			effort: null,
			role: "advising",
			pulls: [10, 11],
			cost: 3,
			models: [spend("gemini-4-neon", "high", 2), spend(OPUS.model, OPUS.effort, 1)],
		}),
	]);
	await insert(db, "review_rounds", [
		round({
			repository: repo,
			number: 10,
			head: sha(10),
			run: "run-10",
			harness: "codex",
			session: "rev-10",
			model: SOL.model,
			effort: SOL.effort,
			seat: "pick",
			round: 1,
			score: 4,
			findings: 1,
		}),
	]);
	const query = experimentQueries([DISPUTE_MEDIUM]);
	const readArm = async () => {
		const arms = await rows<Record<string, unknown>>(reader, query.experiments(`repository = '${repo}'`), {
			output_format_json_quote_64bit_integers: "0",
			use_query_cache: "0",
		});
		return arms.find((r) => r.cell === "arm:dispute-medium:B")!;
	};
	const armB = await readArm();
	expect(armB).toMatchObject({
		prs: 1,
		per_pr_usd: 3.5,
		mean_usd: 3.5,
		spend_usd_complete: true,
	});
	expect(armB.sub_usd_complete).toBeTruthy();
	const known = 2 / 19.42 + 1 / 48.04 + 0.5 / 66.07;
	expect(armB.sub_per_pr_usd).toBeCloseTo(known, 9);

	// Unattributed cost still counts at API prices and leaves the known subscription subtotal intact.
	await insert(db, "sessions", [
		session({ repository: repo, session: "adv-residual", role: "advising", pulls: [10], model: null, cost: 1 }),
	]);
	const partial = await readArm();
	expect(partial).toMatchObject({ per_pr_usd: 4.5, spend_usd_complete: true });
	expect(partial.sub_usd_complete).toBeFalsy();
	expect(partial.sub_per_pr_usd).toBeCloseTo(known, 9);
});
