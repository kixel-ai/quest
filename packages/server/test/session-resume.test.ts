// A resumed Claude Code session uploads its whole transcript again under a new ID with no routing of its own.
// v_sessions reads its snapshots as one session that keeps the routing, and every view over it counts it once.

import { beforeAll, expect, test } from "bun:test";

import { pages } from "../dashboards/pages";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { admit, breakage, DAY, iso, pull, repositoryId, reviewRun, round, session, sha } from "./seed";

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const ASTRA = "gpt-6.3-astra";
const NEON = "gemini-4-neon";
/** Each of these models' v_subscription_multipliers entry. */
const MULTIPLIER = { [OPUS]: 66.07, [ASTRA]: 45.94 };
const HOUR = DAY / 24;
const NOW = Date.now();

let db: Connection;
let reader: Connection;
beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
});

const read = (sql: string, repository: string) =>
	rows<Record<string, unknown>>(reader, sql, {
		param_repo: repository,
		output_format_json_quote_64bit_integers: "0",
	});

/** One model's part of a session: `cost` dollars and `cache_read` cached tokens. */
const part = (model: string, cost: number, cache_read = 0) => ({
	model,
	effort: "high",
	input: 0,
	cache_write: 0,
	cache_read,
	output: 0,
	cost,
	complete: true,
});

const UNROUTED = { size: null, model: null, effort: null };
const routed = (routing: Record<string, unknown>) => JSON.stringify({ routing: { passed: [], ...routing } });

/** A top-level Claude snapshot started at `start`, ending `hours` later with `tokens` of each kind so far. */
const resumed = (
	repository: string,
	name: string,
	start: number,
	hours: number,
	tokens: number,
	fields: Record<string, unknown> = {},
) =>
	session({
		repository,
		session: name,
		start: iso(start),
		end: iso(start + hours * HOUR),
		input_tokens: tokens,
		cache_write_tokens: tokens,
		cache_read_tokens: tokens,
		output_tokens: tokens,
		...fields,
	});

test("a resume keeps the routing, draws, PRs and role its earlier snapshots recorded", async () => {
	const repository = "resume/metadata";
	const start = NOW - 2 * DAY;
	await insert(db, "sessions", [
		resumed(repository, "z-first", start, 1, 10, {
			pulls: [1],
			model: OPUS,
			effort: "medium",
			arm: "A",
			cohort: "writer-ab",
			experiments: { "writer-ab": "A", breaker: "excluded" },
			rules_version: "0.50.0",
			raw: routed({ planAdvice: true, passed: [{ harness: "codex" }] }),
			cost: 1,
		}),
		// Drew again in the shared experiment, and joined one that had excluded it.
		resumed(repository, "m-second", start, 2, 20, {
			...UNROUTED,
			role: "interactive",
			experiments: { "writer-ab": "B", breaker: "on" },
			rules_version: "0.51.0",
			cost: 2,
		}),
		resumed(repository, "a-last", start, 3, 30, {
			...UNROUTED,
			role: "interactive",
			pulls: [2],
			cost: 3,
			idle_ms: 5,
		}),
	]);
	expect(
		await read(
			`SELECT session, role, roles, size, model, effort, arm, cohort, experiments, rules_version, pulls, snapshots,
				plan_advice, fell_through, cost, raw, idle_ms, tupleElement(timing, 'unknown_ms') AS unknown_ms
			FROM v_sessions WHERE repository = {repo:String}`,
			repository,
		),
	).toEqual([
		{
			session: "a-last",
			role: "implementing",
			roles: ["implementing", "interactive"],
			size: "M",
			model: OPUS,
			effort: "medium",
			arm: "A",
			cohort: "writer-ab",
			experiments: { "writer-ab": "A", breaker: "on" },
			rules_version: "0.51.0",
			pulls: [1, 2],
			snapshots: ["a-last", "m-second", "z-first"],
			plan_advice: [true, "M", "0.50.0"],
			fell_through: true,
			cost: 3,
			raw: "{}",
			idle_ms: 5,
			unknown_ms: 3 * HOUR,
		},
	]);
});

test("snapshots collapse by tokens whatever a catalog says they cost, and parallel sessions never do", async () => {
	const repository = "resume/collapse";
	const start = NOW - 2 * DAY;
	await insert(db, "sessions", [
		// The resumed turn spent nothing.
		resumed(repository, "idle-1", start, 1, 10, { cost: 4 }),
		resumed(repository, "idle-2", start, 2, 10, { cost: 4 }),
		// A newer catalog priced the same requests lower.
		resumed(repository, "repriced-1", start + 1, 1, 10, { cost: 4 }),
		resumed(repository, "repriced-2", start + 1, 2, 20, { cost: 3 }),
		// An older catalog could not price the later snapshot, so what the earlier one knew bounds it.
		resumed(repository, "unpriced-1", start + 2, 1, 10, { cost: 4 }),
		resumed(repository, "unpriced-2", start + 2, 2, 20, { cost: 0, complete: false }),
		// Costs grow, but one token count falls, which no longer transcript does.
		resumed(repository, "parallel-1", start + 3, 1, 10, { cost: 1 }),
		resumed(repository, "parallel-2", start + 3, 2, 20, { cost: 2, cache_read_tokens: 9 }),
		// They ended together, so neither resumed the other.
		resumed(repository, "together-1", start + 4, 1, 10, { cost: 1 }),
		resumed(repository, "together-2", start + 4, 1, 20, { cost: 2 }),
	]);
	expect(
		await read(
			"SELECT session, cost, complete, length(snapshots) AS n FROM v_sessions WHERE repository = {repo:String} ORDER BY session",
			repository,
		),
	).toEqual([
		{ session: "idle-2", cost: 4, complete: true, n: 2 },
		{ session: "parallel-1", cost: 1, complete: true, n: 1 },
		{ session: "parallel-2", cost: 2, complete: true, n: 1 },
		{ session: "repriced-2", cost: 3, complete: true, n: 2 },
		{ session: "together-1", cost: 1, complete: true, n: 1 },
		{ session: "together-2", cost: 2, complete: true, n: 1 },
		{ session: "unpriced-2", cost: 4, complete: false, n: 2 },
	]);
});

test("parallel Claude sessions starting in the same millisecond each contribute spend, savings and time", async () => {
	const repository = "resume/parallel";
	const start = NOW - 2 * HOUR;
	await admit(db, repository);
	const parallel = (name: string, lineage: string, number: number, hours: number, tokens: number) =>
		resumed(repository, name, start, hours, tokens, {
			resume_lineage: lineage,
			pulls: [number],
			cost: number,
			model: "resume-lineage-model",
			models: [{ ...part(OPUS, number, tokens), input: tokens, cache_write: tokens, output: tokens }],
		});
	await insert(db, "sessions", [
		parallel("parallel-a", "a", 1, 0.5, 1_000_000),
		parallel("parallel-b", "b", 2, 1, 2_000_000),
	]);

	const where = "WHERE repository = {repo:String}";
	expect(await read(`SELECT session, snapshots FROM v_sessions ${where} ORDER BY session`, repository)).toEqual([
		{ session: "parallel-a", snapshots: ["parallel-a"] },
		{ session: "parallel-b", snapshots: ["parallel-b"] },
	]);
	expect(await read(`SELECT session, cost FROM v_writer_spend ${where} ORDER BY session`, repository)).toEqual([
		{ session: "parallel-a", cost: 1 },
		{ session: "parallel-b", cost: 2 },
	]);
	expect(await read(`SELECT session, number, cost FROM v_session_pulls ${where} ORDER BY number`, repository)).toEqual([
		{ session: "parallel-a", number: 1, cost: 1 },
		{ session: "parallel-b", number: 2, cost: 2 },
	]);
	expect(
		await read(
			`SELECT cache_read_tokens, estimated_savings_usd FROM ui_prompt_cache ${where} AND days = 1`,
			repository,
		),
	).toEqual([{ cache_read_tokens: 3_000_000, estimated_savings_usd: expect.closeTo(11.4) }]);
	expect(
		await read(
			"SELECT recent_sessions, recent_p50 FROM v_model_durations WHERE model = 'resume-lineage-model'",
			repository,
		),
	).toEqual([{ recent_sessions: 2, recent_p50: 0.75 * HOUR }]);
});

test("a Claude resume merges only within its lineage and start alongside a fork and legacy snapshots", async () => {
	const repository = "resume/lineage";
	const start = NOW - 2 * DAY;
	const lineage = { resume_lineage: "original" };
	await insert(db, "sessions", [
		resumed(repository, "explicit-first", start, 1, 10, { ...lineage, pulls: [1], experiments: { writer: "A" } }),
		resumed(repository, "explicit-last", start, 3, 30, {
			...lineage,
			role: "interactive",
			pulls: [2],
			experiments: { writer: "B" },
		}),
		// A fork can copy the lineage, but token-max starts it at its own first request.
		resumed(repository, "fork", start + 1, 4, 40, lineage),
		// Together these histories would shrink from 50 to 30. Each on its own is cumulative.
		resumed(repository, "legacy-first", start, 2, 50),
		resumed(repository, "legacy-last", start, 4, 60),
	]);
	const where = "WHERE repository = {repo:String}";
	expect(
		await read(
			`SELECT session, resume_lineage, snapshots, input_tokens FROM v_sessions ${where} ORDER BY session`,
			repository,
		),
	).toEqual([
		{
			session: "explicit-last",
			resume_lineage: "original",
			snapshots: ["explicit-first", "explicit-last"],
			input_tokens: 30,
		},
		{ session: "fork", resume_lineage: "original", snapshots: ["fork"], input_tokens: 40 },
		{ session: "legacy-last", resume_lineage: "", snapshots: ["legacy-first", "legacy-last"], input_tokens: 60 },
	]);
	expect(
		await read(`SELECT pulls, roles, experiments FROM v_sessions ${where} AND session = 'explicit-last'`, repository),
	).toEqual([{ pulls: [1, 2], roles: ["implementing", "interactive"], experiments: { writer: "A" } }]);
});

test("a resume across the lineage upgrade and a repository rename counts once and keeps its gates", async () => {
	const [was, now] = ["resume/was-named", "resume/now-named"];
	const repository_id = repositoryId(was);
	const start = NOW - 2 * HOUR;
	await insert(db, "repository_names", [
		{ repository_id, name: was, at: "2000-01-01T00:00:00Z", source: "seed" },
		{ repository_id, name: now, at: iso(start + 0.75 * HOUR), source: "seed" },
	]);
	await insert(db, "app_repositories", [
		{ repository_id, installation: 1, admitted: true, at: "2000-01-01T00:00:00Z" },
	]);
	await insert(db, "sessions", [
		resumed(was, "unknown-first", start, 0.5, 10, { repository_id, pulls: [1], cost: 1 }),
		resumed(now, "known-second", start, 1, 20, { repository_id, resume_lineage: "u", pulls: [1], cost: 2 }),
		resumed(now, "known-third", start, 1.5, 30, { repository_id, resume_lineage: "u", pulls: [2], cost: 3 }),
		// Another repository of the same start is no part of it, whatever its tokens.
		resumed("resume/elsewhere", "elsewhere", start, 2, 40, { cost: 4 }),
	]);
	expect(
		await read(
			"SELECT session, repository, snapshots, pulls, cost FROM v_sessions WHERE repository_id = {repo:UInt64} ORDER BY session",
			String(repository_id),
		),
	).toEqual([
		{
			session: "known-third",
			repository: now,
			snapshots: ["known-second", "known-third", "unknown-first"],
			pulls: [1, 2],
			cost: 3,
		},
	]);
	expect(
		await read("SELECT session, cost FROM v_sessions WHERE repository = {repo:String}", "resume/elsewhere"),
	).toEqual([{ session: "elsewhere", cost: 4 }]);

	const gate = (event_id: string, repository: string) => ({
		host: "workstation",
		start: iso(start + 1000),
		end: iso(start + 3000),
		event_id,
		context: "session",
		harness: "claude",
		session: "unknown-first",
		repository,
		command: "just renamed",
		exit: 0,
		cancelled: false,
	});
	// It ran under the name the repository had then, and one of its gates in another repository.
	await insert(db, "host_gate_runs", [gate("renamed", was), gate("foreign", "resume/elsewhere")]);
	expect(
		await read("SELECT event_id, pulls FROM v_host_gate_runs WHERE command = 'just renamed' ORDER BY event_id", was),
	).toEqual([
		{ event_id: "foreign", pulls: [] },
		{ event_id: "renamed", pulls: [1, 2] },
	]);
	expect(
		await read(
			"SELECT number, count() AS n FROM ui_pr_timeline WHERE repository = {repo:String} AND kind = 'gate' GROUP BY number ORDER BY number",
			now,
		),
	).toEqual([
		{ number: 1, n: 1 },
		{ number: 2, n: 1 },
	]);
});

test("diverged resumes each count, and what they copied folds into only the last", async () => {
	const repository = "resume/forks";
	const start = NOW - 2 * DAY;
	const lineage = { resume_lineage: "forked" };
	await insert(db, "sessions", [
		resumed(repository, "base-1", start, 1, 10, { ...lineage, pulls: [1] }),
		resumed(repository, "base-2", start, 2, 20, { ...lineage, pulls: [2] }),
		resumed(repository, "fork-a", start, 3, 40, { ...lineage, pulls: [3] }),
		// It went another way: more output than the fork above, less of the rest.
		resumed(repository, "fork-b", start, 4, 30, { ...lineage, output_tokens: 50, pulls: [4] }),
		// Only a shared lineage says that two ending together are one, whichever sorts first.
		resumed(repository, "same-z", start + 1, 1, 10, { resume_lineage: "same" }),
		resumed(repository, "same-a", start + 1, 1, 20, { resume_lineage: "same" }),
		resumed(repository, "twin-a", start + 2, 1, 10, { resume_lineage: "twin" }),
		resumed(repository, "twin-b", start + 2, 1, 10, { resume_lineage: "twin" }),
		// A known lineage never folds into an unknown one.
		resumed(repository, "known", start + 3, 1, 10, { resume_lineage: "known" }),
		resumed(repository, "unknown", start + 3, 2, 20),
	]);
	expect(
		await read(
			"SELECT session, snapshots, pulls FROM v_sessions WHERE repository = {repo:String} ORDER BY session",
			repository,
		),
	).toEqual([
		{ session: "fork-a", snapshots: ["fork-a"], pulls: [3] },
		{ session: "fork-b", snapshots: ["base-1", "base-2", "fork-b"], pulls: [1, 2, 4] },
		{ session: "known", snapshots: ["known"], pulls: [] },
		{ session: "same-a", snapshots: ["same-a", "same-z"], pulls: [] },
		{ session: "twin-b", snapshots: ["twin-a", "twin-b"], pulls: [] },
		{ session: "unknown", snapshots: ["unknown"], pulls: [] },
	]);
});

test("v_sessions folds random snapshots as an independent model of resumes does", async () => {
	const repository = "resume/model";
	const start = NOW - 3 * DAY;
	// A fixed linear congruential sequence, so a failure repeats.
	let state = 7;
	const pick = (n: number) => {
		state = (state * 48271) % 2147483647;
		return state % n;
	};
	const all = Array.from({ length: 400 }, (_, i) => ({
		id: `s${String(i).padStart(3, "0")}`,
		group: i >> 2,
		lineage: ["", "", "p", "q"][pick(4)]!,
		end: 1 + pick(4),
		tokens: [1 + pick(3), 1 + pick(3)] as const,
	}));
	type Copy = (typeof all)[number];
	const key = (x: Copy) => [x.end, ...x.tokens, x.id].map((part) => String(part).padStart(4, "0")).join();
	const continues = (from: Copy, to: Copy) =>
		from !== to &&
		from.group === to.group &&
		to.tokens.every((n, i) => n >= from.tokens[i]!) &&
		(from.lineage !== "" && from.lineage === to.lineage
			? key(to) > key(from)
			: from.lineage === "" && to.end > from.end);
	// Follow each snapshot step by step to one that nothing continues.
	const last = (from: Copy): Copy => {
		const next = all.filter((to) => continues(from, to)).sort((a, b) => (key(a) < key(b) ? 1 : -1));
		return next.length === 0 ? from : last(next[0]!);
	};
	const expected: Record<string, string[]> = {};
	for (const each of all) {
		const { id } = last(each);
		expected[id] = [...(expected[id] ?? []), each.id];
	}
	await insert(
		db,
		"sessions",
		all.map((each) =>
			resumed(repository, each.id, start + each.group, each.end, each.tokens[0], {
				resume_lineage: each.lineage,
				output_tokens: each.tokens[1],
			}),
		),
	);
	const got = await read("SELECT session, snapshots FROM v_sessions WHERE repository = {repo:String}", repository);
	expect(Object.fromEntries(got.map(({ session, snapshots }) => [session, snapshots]))).toEqual(expected);
	// Both outcomes are common enough here to mean something.
	expect(got.length).toBeGreaterThan(100);
	expect(got.length).toBeLessThan(300);
});

test("a reviewer's rounds, decisions and gates under an ID it had before a resume keep their session", async () => {
	const repository = "resume/reviewer";
	await admit(db, repository);
	const start = NOW - 2 * HOUR;
	const multiplier = MULTIPLIER[OPUS]!;
	const reviewing = { role: "reviewing", pulls: [1], host: "resume-reviewer" };
	await insert(db, "pulls", [pull({ repository, number: 1, head_sha: sha(1) })]);
	const priced = (cost: number) => ({ cost, models: [part(OPUS, cost)] });
	await insert(db, "sessions", [
		resumed(repository, "review-1", start, 0.5, 10, { ...reviewing, ...priced(multiplier) }),
		resumed(repository, "review-2", start, 1, 20, { ...reviewing, ...priced(4 * multiplier) }),
		// It names the ID its parent had then.
		session({
			...{ repository, ...reviewing, ...priced(2 * multiplier) },
			...{ session: "review-helper", parent: "review-1", start: iso(start), end: iso(start + HOUR / 4) },
		}),
	]);
	const seat = { repository, harness: "claude", model: OPUS, score: 7 };
	await insert(db, "review_rounds", [
		round({ ...seat, session: "review-1", findings: 2 }),
		round({ ...seat, session: "review-2", round: 2, findings: 1 }),
	]);
	const where = "WHERE repository = {repo:String}";
	// Both rounds share its one spend.
	expect(
		await read(
			`SELECT rounds, cost, sub_cost, sub_cost_complete, incomplete_rounds, (started_at IS NOT NULL)::Bool AS started
			FROM ui_reviewer_pulls ${where}`,
			repository,
		),
	).toEqual([
		{
			rounds: 2,
			cost: expect.closeTo(6 * multiplier, 6),
			sub_cost: expect.closeTo(6, 6),
			sub_cost_complete: true,
			incomplete_rounds: 0,
			started: true,
		},
	]);
	expect(await read(`SELECT review_session_ms, review_active_ms FROM ui_pr_lifecycle ${where}`, repository)).toEqual([
		{ review_session_ms: HOUR, review_active_ms: HOUR },
	]);
	const [event] = await read(
		`SELECT detail FROM ui_pr_timeline ${where} AND kind = 'session' AND startsWith(detail, 'review-2')`,
		repository,
	);
	expect(event!.detail).toContain("pick round 1 , score 7, 2 findings; pick round 2 , score 7, 1 findings");

	await insert(db, "decisions", [
		{
			...{
				repository,
				harness: "claude",
				session: "review-1",
				surfaced: false,
				ordinal: 0,
				at: iso(NOW),
				title: "Pick",
			},
			...{ role: "reviewing", model: OPUS, effort: "high", category: "scope" },
			...{ prompts: 0, waiting: 0, rules_version: "1" },
		},
	]);
	expect(
		await read(
			"SELECT sessions, decisions FROM ui_host_coverage WHERE host = {repo:String} AND days = 1",
			"resume-reviewer",
		),
	).toEqual([{ sessions: 2, decisions: 1 }]);

	const wait = { host: "resume-reviewer", harness: "claude", session: "review-1" };
	const at = { start: iso(start + 1000), end: iso(start + 3_601_000) };
	await insert(db, "host_gate_runs", [
		{ ...wait, ...at, event_id: "reviewer-gate", context: "session", command: "just resumed", cpu_ms: 1e12 },
	]);
	await insert(db, "host_admit_waits", [{ ...wait, ...at, event_id: "reviewer-wait", wait_reason: "resumed" }]);
	const { cpu, waits } = pages["system/fleet"];
	expect(await rows<Record<string, unknown>>(reader, cpu)).toContainEqual(
		expect.objectContaining({ h: "resume-reviewer", r: repository, c: "just resumed" }),
	);
	expect(await rows<Record<string, unknown>>(reader, waits)).toContainEqual(
		expect.objectContaining({ h: "resume-reviewer", r: repository, y: "resumed" }),
	);
});

test("scores and first rounds date a round from its resumed session, not from its upload", async () => {
	const repository = "resume/dated";
	await admit(db, repository);
	const start = NOW - 21 * DAY;
	const reviewing = { role: "reviewing", pulls: [1] };
	await insert(db, "sessions", [
		resumed(repository, "dated-1", start, 1, 10, reviewing),
		resumed(repository, "dated-2", start, 2, 20, reviewing),
		resumed(repository, "later", start + DAY, 1, 10, reviewing),
	]);
	await insert(db, "pulls", [pull({ repository, number: 1, head_sha: sha(1) })]);
	const seat = { repository, harness: "claude", model: "dated-model" };
	await insert(db, "review_rounds", [
		round({ ...seat, session: "dated-1", findings: 3 }),
		round({ ...seat, session: "later", findings: 9 }),
	]);
	const day = (at: number) => iso(at).replace("T", " ").replace("Z", "");
	expect(
		await read(
			"SELECT review_started_at, review_ended_at, review_session_ms FROM ui_pr_lifecycle WHERE repository = {repo:String}",
			repository,
		),
	).toEqual([
		{
			review_started_at: day(start),
			review_ended_at: day(start + DAY + HOUR),
			review_session_ms: 3 * HOUR,
		},
	]);
	expect(
		await read(
			"SELECT DISTINCT week < toDate(now() - INTERVAL 10 DAY) AS dated FROM v_review_scores WHERE model = 'dated-model'",
			repository,
		),
	).toEqual([{ dated: 1 }]);
	expect(
		await read(
			"SELECT rounds, first_round_findings FROM v_pr_rounds WHERE id = {repo:UInt64}",
			String(repositoryId(repository)),
		),
	).toEqual([{ rounds: 2, first_round_findings: 3 }]);
});

test("every view over sessions counts a resumed one once, under what it did before the resume", async () => {
	const repository = "resume/views";
	const start = NOW - 2 * HOUR;
	await admit(db, repository);
	await insert(db, "pulls", [
		pull({ repository, number: 1, head_sha: sha(1), size: "M", state: "merged", merged_at: iso(NOW - HOUR / 60) }),
	]);
	const million = 1_000_000;
	await insert(db, "sessions", [
		resumed(repository, "wrote", start, 0.5, million, {
			model: "resume-model",
			pulls: [1],
			rules_version: "0.50.0",
			models: [part(OPUS, 1, million)],
			cost: 1,
			raw: routed({ planAdvice: false }),
		}),
		// Resumed to merge what it wrote.
		resumed(repository, "merged", start, 1, 2 * million, {
			...UNROUTED,
			role: "merging",
			pulls: [1],
			models: [part(OPUS, 2, 2 * million)],
			cost: 2,
		}),
	]);
	await insert(db, "host_gate_runs", [
		{
			host: "workstation",
			start: iso(start + 1000),
			end: iso(start + 3000),
			admitted: iso(start + 2000),
			event_id: "resume-gate",
			context: "session",
			harness: "claude",
			session: "wrote",
			repository,
			command: "just check",
			exit: 0,
			cancelled: false,
		},
	]);
	const where = "WHERE repository = {repo:String}";
	expect(
		await read(
			`SELECT model, cache_read_tokens, estimated_savings_usd FROM ui_prompt_cache ${where} AND days = 1`,
			repository,
		),
	).toEqual([{ model: OPUS, cache_read_tokens: 2 * million, estimated_savings_usd: 7.6 }]);
	expect(
		await read("SELECT recent_sessions, recent_p50 FROM v_model_durations WHERE model = 'resume-model'", repository),
	).toEqual([{ recent_sessions: 1, recent_p50: HOUR }]);
	expect(
		await read(
			`SELECT number, model, size, plan_advice, started_at, total_cost FROM ui_writer_pulls ${where}`,
			repository,
		),
	).toEqual([
		{
			number: 1,
			model: OPUS,
			size: "M",
			plan_advice: false,
			started_at: iso(start).replace("T", " ").replace("Z", ""),
			total_cost: 2,
		},
	]);
	expect(await read(`SELECT session, cost FROM v_writer_spend ${where}`, repository)).toEqual([
		{ session: "merged", cost: 2 },
	]);
	expect(await read(`SELECT sessions, input_tokens FROM v_pr_benchmark ${where}`, repository)).toEqual([
		{ sessions: 1, input_tokens: 2 * million },
	]);
	expect(await read(`SELECT claimed_at FROM ui_pr_lifecycle ${where}`, repository)).toEqual([
		{ claimed_at: iso(start).replace("T", " ").replace("Z", "") },
	]);
	// The gate it ran under its first ID stays on its timeline.
	expect(await read(`SELECT kind, status, duration_ms FROM ui_pr_timeline ${where} ORDER BY kind`, repository)).toEqual(
		[
			{ kind: "gate", status: "exit 0", duration_ms: 2000 },
			{ kind: "session", status: "merging", duration_ms: HOUR },
		],
	);
	expect(await read(`SELECT rules_version, merged_prs, spend_usd FROM ui_rules_deltas ${where}`, repository)).toEqual([
		{ rules_version: "0.50.0", merged_prs: 1, spend_usd: 2 },
	]);
});

test("a resumed iterate's sub-agent still runs within its parent's time and is no writer of its own", async () => {
	const repository = "resume/nested";
	const start = NOW - 2 * HOUR;
	await admit(db, repository);
	await insert(db, "pulls", [pull({ repository, number: 1, head_sha: sha(1) })]);
	const iterated = { role: "iterating", pulls: [1] };
	await insert(db, "sessions", [
		resumed(repository, "before", start, 0.5, 10, { ...iterated, model: OPUS }),
		resumed(repository, "after", start, 1, 20, { ...UNROUTED, role: "merging", pulls: [1] }),
		// It names the ID its parent had then.
		session({
			...{ repository, ...iterated, ...UNROUTED },
			session: "helper",
			parent: "before",
			models: [part(SONNET, 1)],
			start: iso(start),
			end: iso(start + HOUR / 4),
		}),
	]);
	await insert(db, "breakage_reports", [breakage({ repository, culprit: 1, fix_repository: repository, fix: 2 })]);
	expect(await read("SELECT iterate_ms FROM ui_pr_lifecycle WHERE repository = {repo:String}", repository)).toEqual([
		{ iterate_ms: HOUR },
	]);
	expect(
		await read(
			"SELECT arrayMap(w -> tupleElement(w, 'model'), session_writers) AS models FROM v_escaped_bugs WHERE culprit_repository = {repo:String}",
			repository,
		),
	).toEqual([{ models: [OPUS] }]);
});

test("a round pays for its sub-agents at any depth, each model at its own multiplier, and shadows take no share", async () => {
	const repository = "resume/reviews";
	await admit(db, repository);
	const review = (name: string, model: string, cost: number, fields: Record<string, unknown> = {}) =>
		session({
			repository,
			session: name,
			role: "reviewing",
			pulls: [1],
			model,
			models: [part(model, cost)],
			cost,
			...fields,
		});
	const [opus, astra] = [MULTIPLIER[OPUS]!, MULTIPLIER[ASTRA]!];
	await insert(db, "sessions", [
		review("root", OPUS, opus),
		review("child", ASTRA, 2 * astra, { parent: "root" }),
		review("grandchild", OPUS, 4 * opus, { parent: "child" }),
		// One outside any PR, three levels down.
		review("deepest", ASTRA, 8 * astra, { parent: "grandchild", pulls: [] }),
		review("mixed", OPUS, opus, { pulls: [2] }),
		review("unlisted", "unlisted-model", 3, { parent: "mixed", pulls: [2] }),
	]);
	const seat = { repository, harness: "claude", model: OPUS };
	await insert(db, "review_rounds", [
		round({ ...seat, session: "root", round: 1 }),
		// The same session's shadow round must not take half its cost with it.
		round({ ...seat, session: "root", round: 2, seat: "shadow" }),
		round({ ...seat, session: "mixed", number: 2 }),
	]);
	const pulls = await read(
		`SELECT number, rounds, cost, sub_cost, sub_cost_complete, incomplete_rounds FROM ui_reviewer_pulls
		WHERE repository = {repo:String} ORDER BY number`,
		repository,
	);
	expect(pulls).toEqual([
		{
			number: 1,
			rounds: 1,
			cost: expect.closeTo(5 * opus + 10 * astra, 6),
			sub_cost: expect.closeTo(15, 6),
			sub_cost_complete: true,
			incomplete_rounds: 0,
		},
		// The known part stands, marked partial.
		{
			number: 2,
			rounds: 1,
			cost: expect.closeTo(opus + 3, 6),
			sub_cost: expect.closeTo(1, 6),
			sub_cost_complete: false,
			incomplete_rounds: 0,
		},
	]);
});

test("a seat's first round counts once across restarts and harness fallbacks", async () => {
	const repository = "resume/rounds";
	const start = NOW - 10 * DAY;
	await admit(db, repository);
	await insert(db, "pulls", [
		pull({ repository, number: 1, head_sha: sha(1), size: "M", state: "merged", merged_at: iso(NOW - 8 * DAY) }),
	]);
	const at = (hours: number) => ({ start: iso(start + hours * HOUR), end: iso(start + (hours + 0.5) * HOUR) });
	const reviewing = { repository, role: "reviewing", pulls: [1], model: null };
	await insert(db, "sessions", [
		session({ repository, session: "author", pulls: [1], model: "first-round-model", ...at(0) }),
		session({ ...reviewing, session: "claude-pick", ...at(1) }),
		session({ ...reviewing, harness: "codex", session: "codex-pick", ...at(2) }),
		session({ ...reviewing, harness: "codex", session: "codex-second", ...at(1) }),
		session({ ...reviewing, harness: "codex", session: "codex-again", ...at(3) }),
	]);
	const each = { repository, number: 1 };
	await insert(db, "review_runs", [reviewRun(each)]);
	await insert(db, "review_rounds", [
		// The pick fell back from Claude to Codex after a round.
		round({ ...each, harness: "claude", session: "claude-pick", findings: 3 }),
		round({ ...each, session: "codex-pick", findings: 5 }),
		// The second seat restarted in a fresh session.
		round({ ...each, session: "codex-second", seat: "second", findings: 2 }),
		round({ ...each, session: "codex-second", seat: "second", round: 2, findings: 7 }),
		round({ ...each, session: "codex-again", seat: "second", findings: 11 }),
		round({ ...each, session: "codex-again", seat: "shadow", round: 2, findings: 13 }),
	]);
	expect(
		await read("SELECT rounds, first_round_findings FROM ui_writer_pulls WHERE repository = {repo:String}", repository),
	).toEqual([{ rounds: 5, first_round_findings: 5 }]);
	expect(
		await read(
			"SELECT rounds_per_pull, first_round_findings_per_pull FROM v_model_cells WHERE model = 'first-round-model'",
			repository,
		),
	).toEqual([{ rounds_per_pull: 5, first_round_findings_per_pull: 5 }]);
});

test("a PR two models wrote counts once, for the one that wrote most", async () => {
	const repository = "resume/culprits";
	await admit(db, repository);
	const at = iso(NOW - HOUR);
	await insert(db, "pulls", [
		pull({ repository, number: 1, head_sha: sha(1), state: "merged", merged_at: at }),
		pull({ repository, number: 2, head_sha: sha(2), state: "merged", merged_at: at }),
	]);
	const wrote = { repository, pulls: [1] };
	await insert(db, "sessions", [
		session({ ...wrote, session: "most", model: OPUS, models: [part(OPUS, 5)], cost: 5 }),
		session({
			...wrote,
			session: "less",
			harness: "codex",
			role: "iterating",
			model: ASTRA,
			models: [part(ASTRA, 1)],
			cost: 1,
		}),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 2, at: iso(NOW - HOUR / 2) }),
	]);
	expect(
		await read(
			"SELECT model, merged, culprit_count FROM ui_culprits WHERE repository = {repo:String} AND days = 1 ORDER BY model NULLS LAST",
			repository,
		),
	).toEqual([
		{ model: OPUS, merged: 1, culprit_count: 1 },
		// No session names PR 2's writer.
		{ model: null, merged: 1, culprit_count: 0 },
	]);
});

test("cache savings price a model alike on every harness", async () => {
	const repository = "resume/cache";
	await admit(db, repository);
	const million = 1_000_000;
	const cached = (name: string, harness: string, model: string) =>
		session({ repository, session: name, harness, models: [part(model, 1, million)], cost: 1 });
	await insert(db, "sessions", [
		cached("neon", "agy", NEON),
		cached("agy-sonnet", "agy", SONNET),
		cached("fable", "claude", "claude-fable-5-1"),
		cached("unknown", "agy", "unlisted-model"),
	]);
	expect(
		await read(
			`SELECT harness, model, estimated_savings_usd, unpriced_cache_read_tokens FROM ui_prompt_cache
			WHERE repository = {repo:String} AND days = 7 ORDER BY model`,
			repository,
		),
	).toEqual([
		{ harness: "claude", model: "claude-fable-5-1", estimated_savings_usd: 9.75, unpriced_cache_read_tokens: 0 },
		{ harness: "agy", model: SONNET, estimated_savings_usd: 1.9, unpriced_cache_read_tokens: 0 },
		{ harness: "agy", model: NEON, estimated_savings_usd: 2.85, unpriced_cache_read_tokens: 0 },
		{ harness: "agy", model: "unlisted-model", estimated_savings_usd: null, unpriced_cache_read_tokens: million },
	]);
});
