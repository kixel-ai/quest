// The Models tab's routing view, seeded and read as the dashboard's restricted reader: writer cells with their lifetime
// cost, later fixes, and mature escapes; reviewer ROI by seat; A/B arms by assignment with their targets and ETAs; and
// PR coverage by host.

import { beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { COHORTS, preStartAdvice } from "../../cli/src/models";
import { pages } from "../dashboards/pages";
import { type QueryId, parameters, queries } from "../dashboards/queries";
import { EXPERIMENTS, experimentQueries, targets } from "../dashboards/routing";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { syntheticWriter } from "./fixture";
import { DAY, admit, breakage, finding, iso, pull, repositoryId, reviewRun, round, session, sha } from "./seed";
import { progressSql } from "../../cli/src/review-progress";

const REPOSITORY = "routing/view";
const NOW = Date.now();
const OPUS = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
const SOL = { harness: "codex", model: "gpt-6.2-sol", effort: "high" };
const landed = { 1: NOW - 29.5 * DAY, 2: NOW - 19 * DAY, 3: NOW - 10 * DAY, 4: NOW - 3 * DAY, 8: NOW - 2 * DAY };
const WRITER_COHORT = syntheticWriter.cohort;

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
		merged(1, { quest: "quest/m1/one.md" }),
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
		writer("w4", 4, 2, { arm: "A", cohort: WRITER_COHORT }),
		// PR 4's iterate fell back past a routed entry after its first writer ran normally.
		writer("w4i", 4, 0, {
			role: "iterating",
			start: iso(NOW - 30 * DAY),
			raw: routed({ passed: [{ ...SOL, reason: "limited" }] }),
		}),
		// PR 6 drew arm B and plan advice, but its entry fell back to Sonnet, which priced nothing; PR 7 drew no advice, and
		// its plan-advice control arm counts it whichever writer ran. PR 9 started today with no assignment on record.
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
		round({ ...pick, number: 3, head: sha(3), session: "rv3b", findings: 3 }),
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
	]);
	const pick = seats.find((row) => row.seat === "pick")!;
	// The superseded finding counts in neither rate nor findings, and the open one apart; PR 3's fix stands alone on its
	// head, so it is no unique catch and PR 3 no shared PR, and the pick's a.ts:10 is, while the second seat's d.ts:7
	// sits beside the pick's d.ts:5.
	expect(pick).toMatchObject({
		prs: 2,
		spend_usd: 4,
		per_pr_usd: 2,
		findings_per_pr: 3.5,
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
	const seeded = experimentQueries([syntheticWriter, ...EXPERIMENTS]);
	const arms = await rows<Record<string, unknown>>(reader, seeded.experiments("true"), {
		output_format_json_quote_64bit_integers: "0",
	});
	const after = Date.now();
	const arm = (cohort: string, name: string) => arms.find((row) => row.cohort === cohort && row.arm === name);
	const design = targets(syntheticWriter);
	// Arm A holds PRs 1 and 4, its target from the cohort's one design.
	expect(arm(WRITER_COHORT, "A")).toMatchObject({ prs: 2, merged_prs: 2, target_prs: design.A, share: 64 });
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
	// Plan advice reads each PR's first recorded draw, never a missing one as control.
	expect(
		arms.filter((row) => row.cohort === "plan-advice-M").map(({ arm, prs, cell }) => ({ arm, prs, cell })),
	).toEqual([
		{ arm: "advised", prs: 1, cell: "arm:plan-advice-M:advised" },
		{ arm: "unknown", prs: 1, cell: "arm:plan-advice-M:unknown" },
	]);
	expect(arm("plan-advice-M", "advised")).toMatchObject({ share: 192 });
	expect(arm("plan-advice-M-25%", "control")).toMatchObject({ prs: 1, share: 192 });
	expect(arm("plan-advice-M-unknown", "advised")).toMatchObject({
		prs: 1,
		share: null,
		target_prs: null,
		eta_at: null,
	});
	expect((await data("cellPulls", { cell: "arm:plan-advice-M-25%:control" })).map((row) => row.number)).toEqual([7]);
	// An ended cohort's arms leave the table.
	await insert(db, "sessions", [
		writer("ended", 10, 1, {
			arm: "B",
			cohort: "l-neon-writer",
			raw: routed({ arm: "B", cohort: "l-neon-writer" }),
		}),
	]);
	expect((await data("experiments")).filter((row) => row.cohort === "l-neon-writer")).toEqual([]);
});

test("one design per A/B sizes each arm by its share, matching the readout's ~685 per arm at 50/50", () => {
	const even = { cohort: "even", control: "A", arms: { A: 128, B: 128 }, sizes: ["M"], start: "2026-12-01" };
	expect(targets(even)).toEqual({ A: 686, B: 686 });
	for (const experiment of EXPERIMENTS) {
		const goal = targets(experiment);
		const { control } = experiment;
		const treated = Object.keys(experiment.arms).find((a) => a !== control)!;
		const ratio = experiment.arms[treated]! / experiment.arms[control]!;
		expect(Math.abs(goal[treated]! / goal[control]! - ratio)).toBeLessThan(0.01);
	}
});

test("the running A/Bs and their shares are the ones `quest` draws with", () => {
	const writers = EXPERIMENTS.filter((x) => !x.cohort.startsWith("plan-advice-"));
	expect(writers).toEqual(
		COHORTS.map(({ cohort, size, shareB }) => ({
			cohort,
			control: "A",
			arms: { A: 256 - shareB, B: shareB },
			sizes: [size],
			start: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
		})),
	);
	// Plan advice draws a code quest when `sha256('plan-advice:<path>')[0]` falls under its size's advised share.
	const advice = EXPERIMENTS.filter((x) => x.cohort.startsWith("plan-advice-"));
	for (const size of ["XS", "S", "M", "L", "XL"] as const) {
		const experiment = advice.find((x) => x.sizes.includes(size));
		for (let i = 0; i < 512; i++) {
			const path = `quest/m1/draw-${i}.md`;
			const byte = createHash("sha256").update(`plan-advice:${path}`).digest()[0]!;
			expect(preStartAdvice(path, size, "code"), `${size} ${path}`).toBe(
				experiment === undefined ? undefined : byte < experiment.arms.advised!,
			);
		}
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
	expect(
		(await data("prCoverage", { days: "7" })).map(({ host, prs, merged_prs }) => [host, prs, merged_prs]),
	).toEqual([
		["(no sessions)", 1, 2],
		["workstation", 1, 2],
	]);
});

test("the Models tab reads the same cells across every repository", async () => {
	const read = (sql: string) =>
		rows<Record<string, unknown>>(reader, sql, { output_format_json_quote_64bit_integers: "0" });
	const [writers, reviewers, experiments] = await Promise.all([
		read(pages.models.writers),
		read(pages.models.reviewers),
		read(pages.models.experiments),
	]);
	expect(writers).toEqual(await data("writers"));
	expect(reviewers).toEqual(await data("reviewers"));
	expect(experiments.map((row) => row.cell)).toEqual((await data("experiments")).map((row) => row.cell));
});

test("review progress and weekly scores read gating seats and count mature PRs once", async () => {
	await insert(db, "review_runs", [
		reviewRun({
			repository: REPOSITORY,
			number: 1,
			run: "codex:rv1:1",
			level: "XL",
			outcome: "findings open",
		}),
	]);
	await insert(
		db,
		"review_round_orders",
		[17, 23].map((review_order) => ({
			repository: REPOSITORY,
			number: 1,
			harness: "codex",
			session: "rv1",
			round: 1,
			seat: "pick",
			github_id: 1,
			review_order,
		})),
	);
	const progress = await rows(
		reader,
		progressSql({
			repository: REPOSITORY,
			repositoryId: repositoryId(REPOSITORY),
			number: 1,
		}),
	);
	expect(progress).toMatchObject([
		{ run: "17", level: "XL", seat: "pick", turn: "codex:rv1:1", score: 2, findings: 4 },
	]);
	const checkpoint = JSON.stringify({ round: 2, locked: true, remaining: 0, afkUnlocked: true, scores: { pick: 2 } });
	await insert(db, "review_runs", [
		reviewRun({
			repository: REPOSITORY,
			number: 1,
			run: "codex:rv1:1",
			level: "XL",
			outcome: "findings accepted",
			checkpoint,
			review_status: "SC_1",
		}),
		...[2, 3, 4, 5].map((n) =>
			reviewRun({
				repository: REPOSITORY,
				number: n === 5 ? 2 : 1,
				head: sha(n),
				base_sha: sha(10 + n),
				carried_from: sha(n === 4 ? 2 : 1),
				review_status: n === 2 ? "SC_old" : "SC_1",
				outcome: "findings accepted",
			}),
		),
	]);
	expect(
		await rows(reader, progressSql({ repository: REPOSITORY, repositoryId: repositoryId(REPOSITORY), number: 1 })),
	).toMatchObject([
		{ checkpoint, status: "SC_1", carries: [[sha(3), sha(13)]], outcome: "findings accepted", turn: "codex:rv1:1" },
	]);
	await insert(db, "sessions", [
		session({ repository: REPOSITORY, harness: "codex", session: "late", start: "2025-02-05T00:00:00Z" }),
	]);
	await insert(
		db,
		"review_rounds",
		["late", "missing"].map((session) =>
			round({
				repository: REPOSITORY,
				session,
				named_at: "2025-03-04T00:00:00Z",
				score: 6,
			}),
		),
	);
	const sql = await Bun.file(new URL("../scripts/review-scores.sql", import.meta.url)).text();
	const scores = await rows(
		reader,
		sql.replace("WHERE r.seat", `WHERE r.id=${repositoryId(REPOSITORY)} AND r.seat`),
		{ output_format_json_quote_64bit_integers: "0" },
	);
	expect(scores).toMatchObject([
		{ week: "2025-02-03", score: 6, rounds: 1 },
		{ week: "2025-03-03", score: 6, rounds: 1 },
		{ seat: "pick", score: 2, rounds: 1, mature_prs: 1, escaped_prs_7d: 0 },
		{ seat: "pick", score: 8, rounds: 2, mature_prs: 1, escaped_prs_7d: 1 },
		{ seat: "second", score: 8, rounds: 1, mature_prs: 1, escaped_prs_7d: 0 },
	]);
});

test("review progress excludes read-only posts and orders a repeated seat with its new partner", async () => {
	const pull = { repository: REPOSITORY, number: 91 };
	const checkpoint = JSON.stringify({
		round: 2,
		locked: true,
		remaining: 0,
		afkUnlocked: false,
		scores: { pick: 6 },
	});
	const turns = ["old", "middle", "new", "reader", "legacy"];
	await insert(
		db,
		"review_runs",
		["old", "middle", "reader", "legacy"].map((session) =>
			reviewRun({
				...pull,
				run: `codex:${session}:1`,
				checkpoint: session === "legacy" ? null : checkpoint,
				review_status: ["middle", "old"].includes(session) ? session : null,
			}),
		),
	);
	await insert(
		db,
		"review_rounds",
		turns.map((session) =>
			round({
				...pull,
				session,
				seat: session === "new" ? "second" : "pick",
				run: `codex:${session === "new" ? "old" : session}:1`,
			}),
		),
	);
	await insert(
		db,
		"review_round_orders",
		turns
			.slice(0, 3)
			.map((session, i) => ({
				...pull,
				harness: "codex",
				session,
				round: 1,
				seat: i === 2 ? "second" : "pick",
				github_id: 1,
				review_order: i + 1,
			})),
	);
	const progress = await rows<{ turn: string }>(
		reader,
		progressSql({ ...pull, repositoryId: repositoryId(REPOSITORY) }),
	);
	expect(progress.map((r) => r.turn)).toEqual(["codex:middle:1", "codex:old:1", "codex:new:1"]);
});
