import { expect, test } from "bun:test";
import { postedFloor } from "@kixel-ai/quest-cli/review/size";
import { reviewedPull } from "@kixel-ai/quest-cli/telemetry/pr-state";
import { parseReviews } from "@kixel-ai/quest-core/reviews";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { PR_STATE, parsePrStateResponse } from "@kixel-ai/quest-protocol/pr-state";
import { exec, insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { ingestServer, OUTAGE_TOKEN, QUERY_TOKEN, QUEST_ID, READER_TOKEN, sha, TOKEN } from "./server";

const server = ingestServer();
const { post, postTwice, select, read } = server;

test("an admitted post requires a push decision, and a refused or failed one writes nothing", async () => {
	const run = {
		repository: "kixel-ai/quest",
		number: 71,
		head: sha(71),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		rounds: [],
		carried: { from: sha(70), reason: "same diff" },
	};
	const body = { repositoryId: QUEST_ID, runs: [run], outcomes: [] };
	const send = (value: unknown) => post(INGEST.reviews.path, value, OUTAGE_TOKEN);
	expect((await send({ ...body, runs: [] })).status).toBe(503);
	expect((await send({ ...body, repositoryId: 1 })).status).toBe(422);
	expect((await send({ ...body, runs: [{ ...run, pushVerified: true }] })).status).toBe(400);
	const response = await send(body);
	expect(response.status).toBe(503);
	expect(response.headers.get("Retry-After")).toBe("60");
	expect((await post(INGEST.reviews.path, body, READER_TOKEN)).status).toBe(422);
	expect(await read("SELECT number FROM v_review_runs WHERE number = 71")).toEqual([]);
	await postTwice(INGEST.reviews.path, body);
	expect(await read("SELECT push_verified FROM v_review_runs WHERE number = 71")).toEqual([{ push_verified: true }]);
});

test("reviews land as runs, rounds, findings, notes, and outcomes", async () => {
	const finding = (title: string, severity = "high") => ({
		path: "src/a.ts",
		start: 3,
		end: 5,
		severity,
		title,
		body: "why",
	});
	const checkpoint = {
		round: 2,
		locked: true,
		remaining: 0,
		afkUnlocked: true,
		scores: { pick: 6 },
		answered: ["codex:r1:1"],
	};
	const run = {
		repository: "kixel-ai/quest",
		number: 7,
		head: sha(7),
		decisions: [{ path: "src/a.ts", start: 3, end: 5, title: "Choose", body: "Which?", seats: ["pick", "second"] }],
		authorAccess: "read",
		changedRules: true,
		changedGithub: false,
		changedCodeowners: true,
		base: { ref: "main", sha: sha(1) },
		risk: { tier: "medium", reason: "touches the CLI", classified: "low", classifier: null, riskFile: "none" },
		outcome: "findings open",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: "r1",
				round: 2,
				score: 6,
				rationale: "one bug",
				findings: [finding("a bug"), finding("carried forward"), finding("still open")],
				notes: [finding("a nit", "low")],
			},
		],
		level: "M",
	};
	const outcome = {
		repository: "kixel-ai/quest",
		number: 7,
		harness: "codex",
		session: "r1",
		round: 2,
		finding: 1,
		outcome: "fixed",
		reason: "fixed in the next head",
	};
	const superseded = {
		...outcome,
		finding: 2,
		outcome: "superseded",
		reason: "Carried to the next round.",
		carriedTo: { harness: "codex", session: "r1", round: 3, finding: 1 },
	};
	expect(
		await postTwice(INGEST.reviews.path, {
			repositoryId: QUEST_ID,
			runs: [
				{ ...run, outcome: "findings accepted", checkpoint, status: "SC_test" },
				{
					repository: run.repository,
					number: run.number,
					head: sha(9),
					base: { ref: "main", sha: sha(2) },
					outcome: "findings accepted",
					status: "SC_test",
					rounds: [],
					carried: { from: run.head, reason: "trivial change" },
				},
			],
			outcomes: [outcome, superseded],
		}),
	).toEqual({
		rows: {
			review_runs: 2,
			verified_review_runs: 2,
			review_rounds: 1,
			review_findings: 4,
			review_round_orders: 0,
			finding_outcomes: 1,
			finding_supersessions: 1,
		},
	});
	for (const table of ["v_review_runs", "verified_review_runs"]) {
		expect(
			await read(
				`SELECT decisions,author_access,changed_rules,changed_github,changed_codeowners FROM ${table} WHERE number = 7 AND carried_from IS NULL`,
			),
		).toEqual([
			{
				decisions: JSON.stringify(run.decisions),
				author_access: "read",
				changed_rules: true,
				changed_github: false,
				changed_codeowners: true,
			},
		]);
	}
	expect(
		await read(
			"SELECT repository_id, run, tier, classified, level, risk_file, host FROM v_review_runs WHERE number = 7 AND carried_from IS NULL",
		),
	).toEqual([
		{
			repository_id: QUEST_ID,
			run: "codex:r1:2",
			tier: "medium",
			classified: "low",
			level: "M",
			risk_file: "none",
			host: "laptop",
		},
	]);
	expect(
		await read(
			"SELECT head, base_sha, carried_from, checkpoint, review_status, push_verified FROM v_review_runs WHERE number = 7 ORDER BY head",
		),
	).toEqual([
		{
			head: run.head,
			base_sha: run.base.sha,
			carried_from: null,
			checkpoint: JSON.stringify(checkpoint),
			review_status: "SC_test",
			push_verified: true,
		},
		{
			head: sha(9),
			base_sha: sha(2),
			carried_from: run.head,
			checkpoint: null,
			review_status: "SC_test",
			push_verified: true,
		},
	]);
	expect(await select("SELECT repository_id, run, findings, notes, score FROM review_rounds FINAL")).toEqual([
		{ repository_id: QUEST_ID, run: "codex:r1:2", findings: 3, notes: 1, score: 6 },
	]);
	expect(
		await select("SELECT note, finding, title, line_start FROM review_findings FINAL ORDER BY note, finding"),
	).toEqual([
		{ note: false, finding: 1, title: "a bug", line_start: 3 },
		{ note: false, finding: 2, title: "carried forward", line_start: 3 },
		{ note: false, finding: 3, title: "still open", line_start: 3 },
		{ note: true, finding: 1, title: "a nit", line_start: 3 },
	]);
	// A late supersession of the fixed finding, as a replay may send, never replaces its verdict.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [],
		outcomes: [{ ...outcome, outcome: "superseded", reason: "An older checkout carried it." }],
	});
	await exec(server.db, "OPTIMIZE TABLE finding_supersessions FINAL");
	const effective = (number: number) =>
		select(`SELECT session, round, finding, outcome FROM v_finding_outcomes WHERE number = ${number}
			ORDER BY session, round, finding`);
	expect(await effective(7)).toEqual([
		{ session: "r1", round: 2, finding: 1, outcome: "fixed" },
		{ session: "r1", round: 2, finding: 2, outcome: "superseded" },
		{ session: "r1", round: 2, finding: 3, outcome: "" },
	]);
	// A carried finding names its carrier as a dispute names its round; a supersession naming none stores null.
	expect(
		await select(
			"SELECT finding, carried_round, carried_finding FROM finding_supersessions FINAL WHERE number = 7 ORDER BY finding",
		),
	).toEqual([
		{ finding: 1, carried_round: null, carried_finding: null },
		{ finding: 2, carried_round: "codex:r1:3", carried_finding: 1 },
	]);
	// Only a supersession has a carrier, so a verdict naming one is refused whole.
	const refused = await post(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [],
		outcomes: [{ ...outcome, carriedTo: superseded.carriedTo }],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("carriedTo is set on an outcome other than superseded");
	expect(
		await select(`SELECT countIf(outcome = 'fixed') AS fixed, countIf(outcome IN ('fixed', 'refuted')) AS judged,
			countIf(outcome = '') AS open FROM v_finding_outcomes WHERE number = 7`),
	).toEqual([{ fixed: 1, judged: 1, open: 1 }]);

	// One person's newer ordered session in a seat replaces their older one's open findings, whichever arrives first;
	// another person's, or a round with no order, replaces nothing.
	const seated = (session: string, order: number | undefined, titles: string[]) => ({
		...run,
		number: 8,
		...(order !== undefined && { order }),
		rounds: [{ ...run.rounds[0], session, round: 1, findings: titles.map((title) => finding(title)), notes: [] }],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("newer", 200, ["kept"])],
		outcomes: [],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("older", 100, ["replaced", "fixed"])],
		outcomes: [{ ...outcome, number: 8, session: "older", round: 1, finding: 2 }],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("unordered", undefined, ["open"])],
		outcomes: [],
	});
	// An acceptance gives no order, so neither the older round repeated later nor an unordered one accepted moves.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("unordered", 400, ["open"]), outcome: "findings accepted" }],
		outcomes: [],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("older", 300, ["replaced", "fixed"]), outcome: "findings accepted" }],
		outcomes: [],
	});
	expect(await read("SELECT DISTINCT checkpoint, review_status FROM v_review_runs WHERE number = 8")).toEqual([
		{ checkpoint: null, review_status: null },
	]);
	expect(await effective(8)).toEqual([
		{ session: "newer", round: 1, finding: 1, outcome: "" },
		{ session: "older", round: 1, finding: 1, outcome: "superseded" },
		{ session: "older", round: 1, finding: 2, outcome: "fixed" },
		{ session: "unordered", round: 1, finding: 1, outcome: "" },
	]);
	const [newer] = await select<Record<string, unknown>>(
		"SELECT * EXCEPT ingested_at FROM review_round_orders FINAL WHERE number = 8 AND session = 'newer'",
	);
	await insert(server.db, "review_round_orders", [{ ...newer, session: "someone", review_order: 400, github_id: 2 }]);
	expect((await effective(8))[0]).toEqual({ session: "newer", round: 1, finding: 1, outcome: "" });
	// The same round replayed through a Worker backfill names the same GitHub user, at the backfill's century-old
	// version, so it reads once and the older round it replaced stays superseded.
	await insert(server.db, "review_round_orders", [{ ...newer, ingested_at: "1930-01-01 00:00:00.000" }]);
	expect(await effective(8)).toEqual([
		{ session: "newer", round: 1, finding: 1, outcome: "" },
		{ session: "older", round: 1, finding: 1, outcome: "superseded" },
		{ session: "older", round: 1, finding: 2, outcome: "fixed" },
		{ session: "unordered", round: 1, finding: 1, outcome: "" },
	]);

	// The advisor can accept an earlier revision after dismissing every finding. No deferral names it.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("resolved", 500, ["dismissed"]), outcome: "findings accepted", status: "SC_resolved" }],
		outcomes: [{ ...outcome, number: 8, session: "resolved", round: 1, outcome: "refuted" }],
	});
	expect(await read("SELECT review_order FROM verified_review_runs FINAL WHERE review_status = 'SC_resolved'")).toEqual(
		[{ review_order: 500 }],
	);
	expect((await effective(8)).find((row) => row.session === "newer")).toMatchObject({ outcome: "superseded" });

	// Quoting advisor advice in --accept doesn't make it an advisor acceptance.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("manual", undefined, ["deferred"]), outcome: "findings accepted", status: "SC_manual" }],
		outcomes: [
			{
				...outcome,
				number: 8,
				session: "manual",
				round: 1,
				outcome: "deferred",
				reason: "Advisor (Accept): benign.",
			},
		],
	});
	expect(
		await read(
			"SELECT review_status, accepted_by FROM v_review_runs WHERE number = 8 AND review_status IS NOT NULL ORDER BY review_status",
		),
	).toEqual([
		{ review_status: "SC_manual", accepted_by: "maintainer" },
		{ review_status: "SC_resolved", accepted_by: "advisor" },
	]);

	// A sender's explicit acceptor wins over the order the fallback infers from.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [
			{
				...seated("explicit-maintainer", 600, ["deferred"]),
				outcome: "findings accepted",
				acceptedBy: "maintainer",
				status: "SC_explicit_maintainer",
			},
			{
				...seated("explicit-advisor", undefined, ["dismissed"]),
				outcome: "findings accepted",
				acceptedBy: "advisor",
				status: "SC_explicit_advisor",
			},
		],
		outcomes: [],
	});
	expect(
		await read(
			"SELECT review_status, accepted_by FROM v_review_runs WHERE review_status LIKE 'SC_explicit_%' ORDER BY review_status",
		),
	).toEqual([
		{ review_status: "SC_explicit_advisor", accepted_by: "advisor" },
		{ review_status: "SC_explicit_maintainer", accepted_by: "maintainer" },
	]);
});

test("a run's calibration fields and disputes read back through /api/query, its own refutation passing it", async () => {
	const finding = {
		path: "src/b.ts",
		start: 2,
		end: 2,
		severity: "medium",
		title: "Races",
		body: "Two writers race.",
	};
	const note = { path: "src/b.ts", start: null, end: null, severity: "low", title: "Name it", body: "Clearer." };
	const dispute = {
		roundId: "codex:cal:1",
		finding: 1,
		path: finding.path,
		start: finding.start,
		end: finding.end,
		title: finding.title,
		body: finding.body,
		writer: null,
		peer: {
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			session: "peer",
			refutation: "A lock holds.",
		},
		ruling: {
			harness: "claude",
			model: "claude-fable-5-2",
			effort: "high",
			session: "tiebreak",
			verdict: "dismiss",
			irreversible: false,
			closed: true,
			reason: "The lock at src/b.ts:1 serializes them.",
		},
	};
	const round = (harness: string, session: string, score: number, findings: unknown[]) => ({
		harness,
		model: harness === "codex" ? "gpt-5" : "claude-opus-5-5",
		effort: "high",
		seat: harness === "codex" ? "pick" : "second",
		session,
		round: 1,
		score,
		rationale: `Scored ${score}.`,
		findings,
		notes: [note],
	});
	// The run passed with its one finding only because its own post refutes it; nothing of it was stored before.
	const run = {
		repository: "kixel-ai/quest",
		number: 9,
		head: sha(9),
		base: { ref: "main", sha: sha(1) },
		risk: { tier: "medium", reason: "touches the CLI", classified: "medium", classifier: null, riskFile: "none" },
		outcome: "passed",
		rounds: [round("codex", "cal", 8, [finding]), round("claude", "cal2", 9, [])],
		level: "M",
		disputes: [dispute],
		rulesVersion: "quest 2.0.0",
	};
	const refuted = {
		repository: "kixel-ai/quest",
		number: 9,
		harness: "codex",
		session: "cal",
		round: 1,
		finding: 1,
		outcome: "refuted",
		reason: dispute.ruling.reason,
	};
	expect(await select("SELECT count() AS n FROM review_runs FINAL WHERE number = 9")).toEqual([{ n: 0 }]);
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run], outcomes: [refuted] });

	expect(await read("SELECT seats.open_findings AS open FROM verified_review_runs WHERE number = 9")).toEqual([
		{ open: [[], []] },
	]);
	const query = async (sql: string) => {
		const response = await fetch(`${server.origin}/api/query?format=json`, {
			method: "POST",
			headers: { Authorization: `Bearer ${QUERY_TOKEN}` },
			body: sql,
		});
		expect(response.status).toBe(200);
		return (await response.text())
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	};
	expect(
		await query("SELECT round_id, raising_model, tiebreaker_model FROM ui_tiebreaker_escapes WHERE number = 9"),
	).toEqual([{ round_id: dispute.roundId, raising_model: "gpt-5", tiebreaker_model: dispute.ruling.model }]);
	const [stored] = await query(
		"SELECT level, rules_version, outcome, disputes FROM review_runs FINAL WHERE number = 9",
	);
	expect<Record<string, unknown>>({ ...stored, disputes: JSON.parse(stored!.disputes as string) }).toEqual({
		level: "M",
		rules_version: "quest 2.0.0",
		outcome: "passed",
		disputes: [dispute],
	});
	expect(
		await query(`SELECT JSONExtractString(d, 'ruling', 'verdict') AS verdict, JSONExtractString(d, 'ruling', 'model') AS model,
			JSONExtractString(d, 'peer', 'refutation') AS refutation
			FROM review_runs FINAL ARRAY JOIN JSONExtractArrayRaw(disputes) AS d WHERE number = 9`),
	).toEqual([{ verdict: "dismiss", model: "claude-fable-5-2", refutation: "A lock holds." }]);
	expect(
		await query(
			"SELECT harness, seat, score, findings, notes FROM review_rounds FINAL WHERE number = 9 ORDER BY harness",
		),
	).toEqual([
		{ harness: "claude", seat: "second", score: 9, findings: 0, notes: 1 },
		{ harness: "codex", seat: "pick", score: 8, findings: 1, notes: 1 },
	]);
	expect(
		await query(`SELECT harness, note, title, body FROM review_findings FINAL WHERE number = 9
			ORDER BY harness, note`),
	).toEqual([
		{ harness: "claude", note: true, title: "Name it", body: "Clearer." },
		{ harness: "codex", note: false, title: "Races", body: "Two writers race." },
		{ harness: "codex", note: true, title: "Name it", body: "Clearer." },
	]);
	expect(await query("SELECT finding, outcome, reason FROM v_finding_outcomes WHERE number = 9")).toEqual([
		{ finding: 1, outcome: "refuted", reason: dispute.ruling.reason },
	]);
	expect(
		await select(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'review_runs' AND name LIKE 'escalation%'",
		),
	).toEqual([]);
});

test("a run that did not need its second reviewer names it", async () => {
	const seat = { harness: "codex", model: "gpt-6.3-astra", effort: "medium", seat: "pick", session: "lone" };
	const round = { ...seat, round: 3, score: 9, rationale: "Read it.", findings: [] };
	const opus = { harness: "claude", model: "claude-opus-5-6", effort: "high" };
	const run = {
		repository: "kixel-ai/quest",
		number: 77,
		head: sha(77),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		level: "M",
		disputes: [],
		rounds: [round],
		unneeded: opus,
		rulesVersion: "quest 2.0.0",
	};
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run], outcomes: [] });
	const [stored] = await select<{ unneeded: string }>("SELECT unneeded FROM review_runs FINAL WHERE number = 77");
	expect(JSON.parse(stored!.unneeded)).toEqual(opus);
	// A run that seated its second reviewer cannot say it left that one out.
	const both = { ...run, rounds: [round, { ...round, ...opus, seat: "second" }] };
	expect(() => parseReviews({ repositoryId: QUEST_ID, runs: [both], outcomes: [] })).toThrow(
		"unneeded is set though the second seat ran",
	);
});

test("a carried run lands with no rounds, naming the head it carries, and one with no risk tier with its risk columns empty", async () => {
	const run = {
		repository: "kixel-ai/quest",
		number: 10,
		head: sha(11),
		base: { ref: "main", sha: sha(1) },
		risk: {
			tier: "high",
			reason: `carried from ${sha(10)}`,
			classified: "high",
			classifier: null,
			riskFile: "none",
		},
		outcome: "passed",
		rounds: [],
		rulesVersion: "quest 2.0.0",
		carried: { from: sha(10), reason: "fix a typo" },
	};
	const untiered = {
		repository: "kixel-ai/quest",
		number: 12,
		head: sha(12),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: "r12",
				round: 1,
				score: 9,
				rationale: "ready",
				findings: [],
			},
		],
	};
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run, untiered], outcomes: [] });
	expect(
		await select("SELECT head, outcome, tier, carried_from, carry_reason FROM review_runs FINAL WHERE number = 10"),
	).toEqual([{ head: sha(11), outcome: "passed", tier: "high", carried_from: sha(10), carry_reason: "fix a typo" }]);
	expect(await select("SELECT count() AS n FROM review_rounds FINAL WHERE number = 10")).toEqual([{ n: 0 }]);
	expect(
		await select(
			"SELECT tier, classified, risk_reason, risk_file, classifier_session FROM review_runs FINAL WHERE number = 12",
		),
	).toEqual([{ tier: "", classified: "", risk_reason: "", risk_file: null, classifier_session: null }]);
});

test("a non-writer cannot replace the verified run or its moved-head carry", async () => {
	const repository = "kixel-ai/quest";
	const number = 72;
	const base = { ref: "main", sha: sha(1) };
	const checkpoint = {
		round: 4,
		locked: true,
		remaining: 0,
		afkUnlocked: false,
		scores: { pick: 6 },
		answered: ["codex:earlier:1"],
	};
	const round = {
		harness: "codex",
		model: "gpt-5",
		effort: "high",
		seat: "pick",
		session: "verified",
		round: 1,
		score: 6,
		rationale: "blocking",
		findings: [{ path: "a", start: 1, end: 1, title: "bug", severity: "high" }],
	};
	const upload = (status: string, score: number) => {
		const fields = { repository, number, base, status, outcome: "findings accepted" };
		return {
			repositoryId: QUEST_ID,
			outcomes: [],
			runs: [
				{
					...fields,
					head: sha(72),
					level: status === "SC_reader" ? "XL" : "M",
					checkpoint,
					rounds: [{ ...round, score }],
				},
				{ ...fields, head: sha(73), rounds: [], carried: { from: sha(72), reason: "same diff" } },
			],
		};
	};
	const verified = () =>
		read(`SELECT head, review_status, seats.score AS scores, seats.open_high_findings AS highs,
		toUInt32(review_order) AS ord FROM verified_review_runs WHERE repository_id = ${QUEST_ID} AND number = 72 ORDER BY head, outcome DESC`);
	expect((await server.post(INGEST.reviews.path, upload("SC_reader", 1), READER_TOKEN)).status).toBe(422);
	expect(await verified()).toEqual([]);
	const original = {
		repositoryId: QUEST_ID,
		outcomes: [],
		runs: [
			{
				repository,
				number,
				base,
				head: sha(72),
				level: "L",
				outcome: "findings open",
				order: 55,
				rounds: [round, { ...round, session: "shadow", seat: "shadow" }],
			},
		],
	};
	await postTwice(INGEST.reviews.path, original);
	const attempts = async () => {
		const request = { pulls: [{ repositoryId: QUEST_ID, number }] };
		const answer = await fetch(`${server.origin}${PR_STATE.path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(request),
		});
		const response = parsePrStateResponse(await answer.json(), request);
		return response.progress[0]!.attempts;
	};
	const finding = {
		turn: "codex:verified:1",
		finding: 1,
		severity: "high" as const,
		file: "a",
		line: 1,
		title: "bug",
		body: "",
		open: true,
		outcome: null,
		reason: null,
		carriedTo: null,
	};
	const seat = { id: "codex:verified:1", seat: "pick" as const, score: 6, open: true };
	expect(await attempts()).toEqual([
		{ level: "L", handBack: false, ordered: true, seats: [{ ...seat, findings: [finding] }] },
	]);
	const outcome = { repository, number, harness: "codex", session: "verified", round: 1, finding: 1 };
	const carriedTo = { harness: "codex", session: "verified", round: 2, finding: 3 };
	const post = (fields: object) =>
		postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [], outcomes: [{ ...outcome, ...fields }] });
	await post({ outcome: "superseded", reason: "Still holds.", carriedTo });
	expect((await attempts())[0]!.seats[0]!.findings).toEqual([
		{ ...finding, outcome: "superseded", reason: "Still holds.", carriedTo: "codex:verified:2#3" },
	]);
	await post({ outcome: "refuted", reason: "Guarded." });
	expect((await attempts())[0]!.seats[0]!.findings).toEqual([{ ...finding, outcome: "refuted", reason: "Guarded." }]);
	await postTwice(INGEST.reviews.path, upload("SC_writer", 6));
	const expected = [
		{ head: sha(72), review_status: null, scores: [6], highs: [[1]], ord: 55 },
		{ head: sha(72), review_status: "SC_writer", scores: [6], highs: [[1]], ord: null },
		{ head: sha(73), review_status: "SC_writer", scores: [], highs: [], ord: null },
	];
	expect(await verified()).toEqual(expected);
	expect((await server.post(INGEST.reviews.path, upload("SC_reader", 1), READER_TOKEN)).status).toBe(422);
	expect(await read("SELECT DISTINCT push_verified, review_status FROM v_review_runs WHERE number = 72")).toEqual([
		{ push_verified: true, review_status: "SC_writer" },
	]);
	expect(await verified()).toEqual(expected);
	// The highest level a writer reviewed the PR at, by its ID whatever its name, and never a reader's.
	const warnings: string[] = [];
	const level = async (pull: { repositoryId: number; number: number }, token = TOKEN) => {
		const env = { QUEST_INGEST_URL: server.origin, QUEST_INGEST_TOKEN: token };
		return postedFloor(await reviewedPull(pull, { env, fetch, warn: (line) => warnings.push(line) })).level;
	};
	expect(await level({ repositoryId: QUEST_ID, number })).toBe("L");
	expect(await level({ repositoryId: QUEST_ID, number: 7200 })).toBeNull();
	expect(warnings).toEqual([]);
	// A repository Kixel Quest does not serve, and one the token's holder cannot push to.
	expect(await level({ repositoryId: 1, number })).toBeNull();
	expect(await level({ repositoryId: QUEST_ID, number }, READER_TOKEN)).toBeNull();
	expect(warnings).toEqual(Array(2).fill(expect.stringContaining("HTTP 403")));
	await postTwice(INGEST.reviews.path, upload("SC_retry", 6));
	expect(await attempts()).toHaveLength(3);
});
