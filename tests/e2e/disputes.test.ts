// The dispute views, and the advisor and tiebreaker rulings they settle.

import { expect, test } from "bun:test";
import { query } from "@kixel-ai/quest-cli/telemetry/query";
import { type PostedRuling, parseReviews } from "@kixel-ai/quest-core/reviews";
import { reviews } from "@kixel-ai/quest-server/endpoints/reviews";
import { exec, insert } from "@kixel-ai/quest-server/shared/clickhouse";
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

import { db, origin, read, serveStore, TOKEN } from "./store";

serveStore();

const dispute = (roundId: string, path: string, ruling: Partial<PostedRuling>, finding = 1) => ({
	roundId,
	finding,
	path,
	start: 1,
	end: 1,
	title: `Bug in ${path}`,
	body: "It breaks.",
	writer: null,
	peer: { harness: "claude", model: "peer-model", effort: "high", session: "peer", refutation: "It holds." },
	ruling: {
		harness: "claude",
		model: "tiebreak-model",
		effort: "high",
		session: "tiebreak",
		verdict: "dismiss",
		irreversible: false,
		reason: "The peer is right.",
		...ruling,
	},
});

test("ui_tiebreaker_escapes joins only closed dismissals to later escapes in the same PR across a rename, with 7-day maturity", async () => {
	const id = repositoryId("tie/new");
	const now = Date.now();
	await insert(db, "repository_names", [
		{ repository_id: id, name: "tie/old", at: "2000-01-01T00:00:00Z", source: "seed" },
		{ repository_id: id, name: "tie/new", at: iso(now - 30 * DAY), source: "repository.renamed" },
	]);
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: true, at: "2000-01-01T00:00:00Z" },
	]);
	// PR 1's run and round were posted under the old name before writers sent IDs.
	const old = { repository: "tie/old", repository_id: 0, named_at: iso(now - 40 * DAY) };
	await insert(db, "review_rounds", [
		round({ ...old, number: 1, harness: "codex", session: "tie-a", model: "raiser", seat: "pick" }),
		round({
			repository: "tie/new",
			number: 2,
			harness: "codex",
			session: "tie-b",
			model: "raiser",
			seat: "second",
		}),
		round({ repository: "tie/new", number: 3, harness: "codex", session: "tie-c", model: "raiser", seat: "pick" }),
		round({ repository: "tie/new", number: 4, harness: "codex", session: "tie-d", model: "raiser", seat: "pick" }),
		round({ repository: "tie/new", number: 5, harness: "codex", session: "tie-e", model: "raiser", seat: "pick" }),
	]);
	await insert(db, "review_runs", [
		reviewRun({
			...old,
			number: 1,
			head: sha(1),
			disputes: JSON.stringify([
				// The reversible medium finding closed. The reversible high one went back to the maintainer.
				dispute("codex:tie-a:1", "src/a.ts", { closed: true }),
				dispute("codex:tie-a:1", "src/high.ts", { closed: false }, 2),
			]),
		}),
		reviewRun({
			repository: "tie/new",
			number: 2,
			head: sha(2),
			disputes: JSON.stringify([dispute("codex:tie-b:1", "src/b.ts", { closed: true })]),
		}),
		// Upheld findings are no dismissal.
		reviewRun({
			repository: "tie/new",
			number: 3,
			head: sha(3),
			disputes: JSON.stringify([dispute("codex:tie-c:1", "src/c.ts", { verdict: "uphold", closed: false })]),
		}),
		// No bug was ever found in PR 4.
		reviewRun({
			repository: "tie/new",
			number: 4,
			head: sha(4),
			disputes: JSON.stringify([
				dispute("codex:tie-d:1", "src/d.ts", { closed: true }),
				dispute("codex:tie-d:1", "src/unknown.ts", {}, 2),
			]),
		}),
		// An irreversible finding stays the maintainer's to close, whatever the tiebreaker rules.
		reviewRun({
			repository: "tie/new",
			number: 5,
			head: sha(5),
			disputes: JSON.stringify([dispute("codex:tie-e:1", "src/e.ts", { irreversible: true, closed: false })]),
		}),
	]);
	await insert(db, "pulls", [
		pull({ repository: "tie/new", number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 3, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 4, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 5, state: "merged", merged_at: iso(now - 20 * DAY) }),
	]);
	await insert(db, "breakage_reports", [
		// Within 7 days of PR 1's landing.
		breakage({
			repository: "tie/new",
			fix_repository: "tie/new",
			culprit: 1,
			fix: 10,
			found: "check",
			at: iso(now - 15 * DAY),
		}),
		// After PR 2's 7-day window: a candidate, but no 7-day escape.
		breakage({
			repository: "tie/new",
			fix_repository: "tie/new",
			culprit: 2,
			fix: 11,
			found: "person",
			at: iso(now - 5 * DAY),
		}),
		// Before PR 2 landed: no escape at all.
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 2, fix: 12, at: iso(now - 25 * DAY) }),
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 3, fix: 13, at: iso(now - 15 * DAY) }),
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 5, fix: 15, at: iso(now - 15 * DAY) }),
	]);
	expect(
		await read(`SELECT repository, number, seat, raising_model, peer_model, tiebreaker_model, path, mature, escaped_7d,
			found, fix_url, toBool(found_at IS NULL) AS clean FROM ui_tiebreaker_escapes WHERE startsWith(repository, 'tie/')
			ORDER BY number, found_at`),
	).toEqual([
		{
			repository: "tie/new",
			number: 1,
			seat: "pick",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/a.ts",
			mature: true,
			escaped_7d: true,
			found: "check",
			fix_url: "https://github.com/tie/new/pull/10",
			clean: false,
		},
		{
			repository: "tie/new",
			number: 2,
			seat: "second",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/b.ts",
			mature: true,
			escaped_7d: false,
			found: "person",
			fix_url: "https://github.com/tie/new/pull/11",
			clean: false,
		},
		{
			repository: "tie/new",
			number: 4,
			seat: "pick",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/d.ts",
			mature: true,
			escaped_7d: false,
			found: null,
			fix_url: null,
			clean: true,
		},
	]);
});

/** `hits` of `n` as a percentage and its 95% Wilson interval, computed apart from the view's SQL. */
function wilson(hits: number, n: number) {
	const z = 1.96;
	const p = hits / n;
	const center = p + (z * z) / (2 * n);
	const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	const scale = 100 / (1 + (z * z) / n);
	return { pct: 100 * p, low: (center - spread) * scale, high: (center + spread) * scale };
}

test("v_dispute_rulings settles each dispute once by tiebreaker or attested acceptance, and quest query reports seat win rates", async () => {
	const repository = "rule/a";
	await admit(db, repository);
	const now = Date.now();
	const at = (minutes: number) => iso(now - DAY + minutes * 60_000);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, harness: "codex", session: "rl-a", model: "rule-a", seat: "pick" }),
		round({
			repository,
			number: 2,
			harness: "claude",
			session: "rl-b",
			model: "rule-b",
			seat: "second",
			head: sha(2),
			run: "claude:rl-b:1",
			findings: 3,
			named_at: at(4),
		}),
		round({ repository, number: 3, harness: "codex", session: "rl-c", model: "rule-a", seat: "pick" }),
	]);
	const pr1 = [
		dispute("codex:rl-a:1", "src/up.ts", { verdict: "uphold", closed: false }),
		dispute("codex:rl-a:1", "src/closed.ts", { closed: true }, 2),
	];
	const pr2 = [
		dispute("claude:rl-b:1", "src/high.ts", { closed: false }),
		// Only a writer refuted it, so no tiebreaker ruled.
		{ ...dispute("claude:rl-b:1", "src/writer.ts", {}, 2), peer: null, ruling: null },
		// Handed back, then fixed: the acceptance reposts it with the seat's history but defers only finding 1.
		dispute("claude:rl-b:1", "src/fixed.ts", { closed: false }, 3),
	];
	// An acceptance reposts its head's first round under the same run key, as rows.ts derives it, replacing the run.
	await insert(db, "review_runs", [
		// An earlier head's run still holds the uphold, so its ruling time survives the replacement.
		reviewRun({
			repository,
			number: 1,
			head: sha(11),
			run: "codex:rl-a:1",
			outcome: "findings open",
			disputes: JSON.stringify([pr1[0]]),
			named_at: at(0),
			ingested_at: "1926-01-01T00:00:00Z",
		}),
		reviewRun({
			repository,
			number: 1,
			head: sha(1),
			run: "codex:rl-a:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr1),
			ingested_at: at(1),
		}),
		// The acceptance reposts PR 1's settled disputes, which count once and stay the tiebreaker's.
		reviewRun({
			repository,
			number: 1,
			head: sha(1),
			run: "codex:rl-a:1",
			outcome: "findings accepted",
			review_status: "SC_rl1",
			disputes: JSON.stringify(pr1),
			ingested_at: at(2),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			run: "claude:rl-b:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr2),
			ingested_at: at(3),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			run: "claude:rl-b:1",
			outcome: "findings accepted",
			review_status: "SC_rl2",
			disputes: JSON.stringify(pr2),
			ingested_at: at(4),
		}),
		// Handed back, and never accepted.
		reviewRun({
			repository,
			number: 3,
			head: sha(3),
			outcome: "findings open",
			disputes: JSON.stringify([dispute("codex:rl-c:1", "src/wait.ts", { irreversible: true, closed: false })]),
			ingested_at: at(5),
		}),
	]);
	const id = repositoryId(repository);
	await insert(db, "review_findings", [
		finding({ repository, number: 2, harness: "claude", session: "rl-b", finding: 1 }),
		finding({ repository, number: 2, harness: "claude", session: "rl-b", finding: 3 }),
	]);
	const outcome = (n: number, value: string) => ({
		repository,
		repository_id: id,
		number: 2,
		harness: "claude",
		session: "rl-b",
		named_at: at(4),
		round: 1,
		finding: n,
		outcome: value,
		reason: "",
	});
	await insert(db, "finding_outcomes", [outcome(1, "deferred"), outcome(3, "fixed")]);
	const spent = (model: string, cost: number) => ({
		model,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete: true,
	});
	await insert(db, "sessions", [
		session({
			repository,
			session: "rl-w1",
			pulls: [1, 2],
			model: "writer-a",
			cost: 6,
			models: [spent("writer-a", 6)],
		}),
		session({
			repository,
			session: "rl-w2",
			role: "iterating",
			pulls: [1],
			model: "writer-b",
			cost: 2,
			models: [spent("writer-b", 2)],
		}),
		// The session's top-level model spent little: most of its cost fell back to another model, which outspends rl-w4.
		session({
			repository,
			session: "rl-w3",
			pulls: [3],
			model: "writer-c",
			cost: 10,
			models: [spent("writer-c", 1), spent("writer-fallback", 9)],
		}),
		session({
			repository,
			session: "rl-w4",
			pulls: [3],
			model: "writer-d",
			cost: 5,
			models: [spent("writer-d", 5)],
		}),
		session({ repository, session: "rl-r", role: "reviewing", pulls: [1], model: "not-a-writer", cost: 50 }),
		session({ repository, session: "rl-x", role: "interactive", pulls: [1], model: "not-a-writer", cost: 50 }),
	]);
	expect(
		await read(`SELECT number, path, ruled_by, sided_with, ruled_at, round_harness, round_session, round_number, seat,
			raising_model, peer_model, tiebreaker_model, tiebreaker_verdict, tiebreaker_closed, irreversible, writer_model
			FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY number, finding`),
	).toEqual([
		{
			number: 1,
			path: "src/up.ts",
			ruled_by: "tiebreaker",
			sided_with: "reviewer",
			ruled_at: at(0).replace("T", " ").replace("Z", ""),
			round_harness: "codex",
			round_session: "rl-a",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "uphold",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 1,
			path: "src/closed.ts",
			ruled_by: "tiebreaker",
			sided_with: "refuter",
			// The acceptance replaced the only run that held it, so its ruling time is unknown, never the epoch.
			ruled_at: null,
			round_harness: "codex",
			round_session: "rl-a",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: true,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 2,
			path: "src/high.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "claude",
			round_session: "rl-b",
			round_number: 1,
			seat: "second",
			raising_model: "rule-b",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 2,
			path: "src/fixed.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "claude",
			round_session: "rl-b",
			round_number: 1,
			seat: "second",
			raising_model: "rule-b",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 3,
			path: "src/wait.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "codex",
			round_session: "rl-c",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: true,
			writer_model: "writer-fallback",
		},
	]);
	// Both views name the same writer from per-model spend.
	expect(
		await read(`SELECT number, model FROM ui_writer_pulls WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, model: "writer-a" },
		{ number: 2, model: "writer-a" },
		{ number: 3, model: "writer-fallback" },
	]);

	const env = { QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	const rates = (
		await query(
			`SELECT seat, raising_model, rulings, reviewer_wins, refuter_wins, tiebreaker_rulings, maintainer_rulings,
				reviewer_win_pct, reviewer_win_low_pct, reviewer_win_high_pct
				FROM v_dispute_win_rates WHERE raising_model IN ('rule-a', 'rule-b') ORDER BY seat`,
			"json",
			{ env, fetch },
		)
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, number | string>);
	expect(
		rates.map(({ reviewer_win_pct: _, reviewer_win_low_pct: __, reviewer_win_high_pct: ___, ...counts }) => counts),
	).toEqual([
		{
			seat: "pick",
			raising_model: "rule-a",
			rulings: 2,
			reviewer_wins: 1,
			refuter_wins: 1,
			tiebreaker_rulings: 2,
			maintainer_rulings: 0,
		},
	]);
	for (const [row, expected] of [[rates[0]!, wilson(1, 2)]] as const) {
		expect(row.reviewer_win_pct as number).toBeCloseTo(expected.pct, 6);
		expect(row.reviewer_win_low_pct as number).toBeCloseTo(expected.low, 6);
		expect(row.reviewer_win_high_pct as number).toBeCloseTo(expected.high, 6);
	}
	expect(rates[0]!.reviewer_win_low_pct as number).toBeCloseTo(9.45, 2);
});

test("v_dispute_rulings follows an upheld finding into the rounds that carried it, and counts only acceptances that stored their status", async () => {
	const repository = "rule/c";
	await admit(db, repository);
	const id = repositoryId(repository);
	const now = Date.now();
	const at = (minutes: number) => iso(now - DAY + minutes * 60_000);
	const former = "rule/former";
	const seat = { repository, harness: "codex", model: "rule-c", seat: "pick" };
	await insert(db, "review_rounds", [
		round({
			...seat,
			repository: former,
			repository_id: id,
			number: 1,
			session: "rc-a",
			round: 1,
		}),
		round({ ...seat, number: 1, session: "rc-a", round: 2 }),
		round({ ...seat, number: 1, session: "rc-a", round: 3 }),
		round({ ...seat, number: 2, session: "rc-b", round: 1 }),
	]);
	const pr1 = [
		// Carried into round 2 as its finding 2, then into round 3 as its finding 1, which the acceptance defers.
		dispute("codex:rc-a:1", "src/carried.ts", { verdict: "uphold", closed: false }),
		// Dropped by a later round, so nothing carried it to the acceptance.
		dispute("codex:rc-a:1", "src/dropped.ts", { verdict: "uphold", irreversible: true, closed: false }, 2),
	];
	const pr2 = [dispute("codex:rc-b:1", "src/unattested.ts", { closed: false })];
	await insert(db, "review_runs", [
		reviewRun({
			repository: former,
			repository_id: id,
			number: 1,
			head: sha(1),
			run: "codex:rc-a:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr1),
			ingested_at: at(0),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			outcome: "findings open",
			disputes: JSON.stringify(pr2),
			ingested_at: at(3),
		}),
		// A replacement PR reposts the same dispute.
		reviewRun({
			repository,
			number: 3,
			head: sha(3),
			run: "codex:rc-b:1",
			outcome: "findings accepted",
			disputes: JSON.stringify(pr2),
			ingested_at: at(4),
		}),
	]);
	const key = (number: number, session: string, round: number, finding: number) => ({
		repository,
		number,
		harness: "codex",
		session,
		round,
		finding,
	});
	// The moved acceptance stores only the latest round, with the status on its carry.
	const accepted = (number: number, session: string, round: number) => ({
		repository,
		number,
		head: sha(number),
		base: { ref: "main", sha: sha(0) },
		outcome: "findings accepted" as const,
		rounds: [
			{
				harness: "codex" as const,
				session,
				round,
				model: "rule-c",
				effort: "high" as const,
				seat: "pick" as const,
				score: 6,
				rationale: "open",
				findings: [
					{
						path: "a",
						start: null,
						end: null,
						title: "a",
						severity: "high" as const,
						body: "b",
					},
				],
			},
		],
	});
	const moved = accepted(1, "rc-a", 3);
	const uploads = [
		reviews(
			{
				runs: [
					moved,
					{
						...moved,
						head: sha(4),
						rounds: [],
						carried: { from: moved.head, reason: "same diff" },
						status: "SC_moved",
					},
				],
				outcomes: [{ ...key(1, "rc-a", 3, 1), outcome: "deferred", reason: "ok" }],
			},
			{ person: "dev", host: "test", githubId: 1 },
			at(5),
			{ repositories: { [repository]: id } },
		),
		reviews(
			{
				runs: [{ ...accepted(2, "another", 1), status: "SC_other" }, accepted(2, "rc-b", 1)],
				outcomes: [{ ...key(2, "rc-b", 1, 1), outcome: "deferred", reason: "ok" }],
			},
			{ person: "dev", host: "test", githubId: 1 },
			at(5),
			{ repositories: { [repository]: id } },
		),
	];
	for (const upload of uploads)
		for (const [table, values] of Object.entries(upload))
			if (values.length)
				await insert(
					db,
					table,
					values.map((row) => ({ ...row, ingested_at: "1926-01-02T00:00:00Z" })),
				);
	await insert(db, "finding_outcomes", [
		{
			...key(1, "rc-a", 3, 1),
			repository_id: id,
			named_at: at(6),
			outcome: "fixed",
			reason: "fixed later",
		},
	]);
	await exec(db, "OPTIMIZE TABLE finding_outcomes FINAL");
	await insert(db, "finding_supersessions", [
		{
			...key(1, "rc-a", 1, 1),
			repository: former,
			reason: "",
			carried_round: "codex:rc-a:2",
			carried_finding: 2,
		},
		{
			...key(1, "rc-a", 2, 2),
			reason: "",
			carried_round: "codex:rc-a:3",
			carried_finding: 1,
		},
		{
			...key(1, "rc-a", 1, 2),
			repository: former,
			reason: "A new review session dropped this finding.",
			carried_round: null,
			carried_finding: null,
		},
	]);
	const time = (minutes: number) => at(minutes).replace("T", " ").replace("Z", "");
	expect(
		await read(`SELECT number, path, ruled_by, sided_with, ruled_at, round_number, seat
			FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY number, finding`),
	).toEqual([
		{
			number: 1,
			path: "src/carried.ts",
			ruled_by: "maintainer",
			sided_with: "refuter",
			ruled_at: time(5),
			round_number: 1,
			seat: "pick",
		},
		{
			number: 1,
			path: "src/dropped.ts",
			ruled_by: "tiebreaker",
			sided_with: "reviewer",
			ruled_at: time(0),
			round_number: 1,
			seat: "pick",
		},
		{
			number: 2,
			path: "src/unattested.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_number: 1,
			seat: "pick",
		},
	]);
	// A fresh uphold in the middle of the same chain takes the single acceptance.
	await insert(db, "review_findings", [finding({ ...key(1, "rc-a", 2, 2), severity: "high" })]);
	await insert(db, "review_runs", [
		reviewRun({
			repository,
			number: 1,
			run: "codex:rc-a:2",
			outcome: "findings open",
			disputes: JSON.stringify([dispute("codex:rc-a:2", "src/carried.ts", { verdict: "uphold", closed: false }, 2)]),
			ingested_at: at(2),
		}),
	]);
	expect(
		await read(`SELECT round_number, ruled_by, sided_with, ruled_at FROM v_dispute_rulings
		WHERE repository = '${repository}' AND path = 'src/carried.ts' ORDER BY round_number`),
	).toEqual([
		{ round_number: 1, ruled_by: "superseded", sided_with: null, ruled_at: null },
		{ round_number: 2, ruled_by: "maintainer", sided_with: "refuter", ruled_at: time(5) },
	]);
	expect(
		await read(
			"SELECT rulings, reviewer_wins, maintainer_rulings FROM v_dispute_win_rates WHERE raising_model = 'rule-c'",
		),
	).toEqual([{ rulings: 2, reviewer_wins: 1, maintainer_rulings: 1 }]);
});

test("v_dispute_rulings counts only the last dispute even without a deferral", async () => {
	const repository = "rule/repeated";
	await admit(db, repository);
	const seat = { repository, number: 1, harness: "codex", session: "repeated", model: "repeated", seat: "pick" };
	await insert(
		db,
		"review_rounds",
		[1, 2, 3].map((n) => round({ ...seat, round: n, findings: 2 })),
	);
	const uphold = { verdict: "uphold", closed: false } as const;
	await insert(
		db,
		"review_runs",
		[1, 3].map((n) => {
			const run = `codex:repeated:${n}`;
			return reviewRun({
				repository,
				number: 1,
				run,
				head: sha(n),
				outcome: "findings open",
				disputes: JSON.stringify([
					dispute(run, "a", uphold),
					dispute(run, "b", n === 1 ? uphold : { closed: true }, 2),
				]),
			});
		}),
	);
	await insert(
		db,
		"finding_supersessions",
		[1, 2].flatMap((round) =>
			[1, 2].map((finding) => ({
				repository,
				number: 1,
				harness: seat.harness,
				session: seat.session,
				round,
				finding,
				reason: "",
				carried_round: `codex:repeated:${round + 1}`,
				carried_finding: finding,
			})),
		),
	);
	expect(
		await read(`SELECT round_number, finding, ruled_by, sided_with, isNull(ruled_at) AS no_time
		FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY round_number, finding`),
	).toEqual([
		{ round_number: 1, finding: 1, ruled_by: "superseded", sided_with: null, no_time: 1 },
		{ round_number: 1, finding: 2, ruled_by: "superseded", sided_with: null, no_time: 1 },
		{ round_number: 3, finding: 1, ruled_by: "tiebreaker", sided_with: "reviewer", no_time: 0 },
		{ round_number: 3, finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", no_time: 0 },
	]);
	expect(
		await read("SELECT rulings, reviewer_wins, refuter_wins FROM v_dispute_win_rates WHERE raising_model = 'repeated'"),
	).toEqual([{ rulings: 2, reviewer_wins: 1, refuter_wins: 1 }]);
});

test("advisor-accepted runs preserve review_order and report ruled_by = advisor separately from maintainer", async () => {
	const repository = "rule/advisor";
	await admit(db, repository);
	const repoId = repositoryId(repository);
	const sender = { person: "dev", host: "test", githubId: 42 };
	const advisorUpload = (status: string, namedAt: string) =>
		reviews(
			parseReviews({
				repositoryId: repoId,
				runs: [
					{
						repository,
						number: 1,
						head: sha(1),
						base: { ref: "main", sha: sha(0) },
						outcome: "findings accepted",
						acceptedBy: "advisor",
						order: 777,
						status,
						rounds: [
							{
								harness: "codex",
								model: "adv-model",
								effort: "high",
								seat: "pick",
								session: "adv-s1",
								round: 1,
								score: 7,
								rationale: "Minor issue.",
								findings: [
									{
										path: "src/a.ts",
										start: 1,
										end: 1,
										severity: "medium",
										title: "Minor issue",
										body: "Details.",
									},
									{
										path: "src/a.ts",
										start: 5,
										end: 5,
										severity: "medium",
										title: "False alarm",
										body: "Details.",
									},
								],
								notes: [],
							},
						],
						disputes: [
							{
								roundId: "codex:adv-s1:1",
								finding: 1,
								path: "src/a.ts",
								start: 1,
								end: 1,
								title: "Minor issue",
								body: "Details.",
								writer: null,
								peer: {
									harness: "claude",
									model: "claude-opus-5-5",
									effort: "high",
									session: "adv-p1",
									refutation: "Benign.",
								},
								ruling: {
									harness: "agy",
									model: "gemini-4-neon",
									effort: "high",
									session: "adv-t1",
									verdict: "uphold",
									irreversible: false,
									closed: false,
									reason: "Real but worth deferring.",
								},
							},
							{
								roundId: "codex:adv-s1:1",
								finding: 2,
								path: "src/a.ts",
								start: 5,
								end: 5,
								title: "False alarm",
								body: "Details.",
								writer: null,
								peer: {
									harness: "claude",
									model: "claude-opus-5-5",
									effort: "high",
									session: "adv-p1",
									refutation: "Not reachable.",
								},
								ruling: {
									harness: "agy",
									model: "gemini-4-neon",
									effort: "high",
									session: "adv-t1",
									verdict: "dismiss",
									irreversible: false,
									closed: true,
									reason: "Refutation holds.",
								},
							},
						],
					},
				],
				outcomes: [
					{
						repository,
						number: 1,
						harness: "codex",
						session: "adv-s1",
						round: 1,
						finding: 1,
						outcome: "deferred",
						reason: "Advisor (Accept): benign trade-off.",
					},
					{
						repository,
						number: 1,
						harness: "codex",
						session: "adv-s1",
						round: 1,
						finding: 2,
						outcome: "refuted",
						reason: "Refutation holds.",
					},
				],
			}),
			sender,
			namedAt,
			{ repositories: { [repository]: repoId }, writers: new Set([repoId]) },
		);
	const uploaded = advisorUpload("SC_advisor", "2026-12-16 00:00:00.000");
	for (const [table, list] of Object.entries(uploaded)) if (list.length > 0) await insert(db, table, list);
	expect(await read(`SELECT review_order FROM review_round_orders FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
	expect(await read(`SELECT review_order FROM verified_review_runs FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY finding`,
		),
	).toEqual([
		{ finding: 1, ruled_by: "advisor", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
		{ finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
	]);
	// Replaying the same advisor-accepted head later replaces `review_runs.named_at`, but `ruled_at` stays at the first ruling time.
	const replayed = advisorUpload("SC_advisor_replay", "2026-12-16 01:30:00.000");
	for (const [table, list] of Object.entries(replayed)) if (list.length > 0) await insert(db, table, list);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY finding`,
		),
	).toEqual([
		{ finding: 1, ruled_by: "advisor", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
		{ finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
	]);
	expect(
		await read(
			"SELECT rulings, refuter_wins, tiebreaker_rulings, maintainer_rulings, advisor_rulings FROM v_dispute_win_rates WHERE raising_model = 'adv-model'",
		),
	).toEqual([{ rulings: 2, refuter_wins: 2, tiebreaker_rulings: 1, maintainer_rulings: 0, advisor_rulings: 1 }]);
	// Advisor-accepted PRs must not be marked as manual `--accept` exclusions in v_merge_outcomes.
	await insert(db, "pulls", [
		pull({
			repository,
			repository_id: repoId,
			number: 1,
			head_ref: "feature",
			state: "merged",
			merged_at: "2026-12-16 01:00:00.000",
			head_sha: sha(1),
		}),
	]);
	expect(await read(`SELECT reasons FROM v_merge_outcomes WHERE repository = '${repository}' AND number = 1`)).toEqual([
		{ reasons: [] },
	]);
	// A maintainer `--accept`-only upload still omits `tiebroken_at` so replays do not invent a tiebreak timestamp.
	const manualAccept = reviews(
		parseReviews({
			repositoryId: repoId,
			runs: [
				{
					repository,
					number: 2,
					head: sha(2),
					base: { ref: "main", sha: sha(0) },
					outcome: "findings accepted",
					acceptedBy: "maintainer",
					status: "SC_manual",
					rounds: [
						{
							harness: "codex",
							model: "adv-model",
							effort: "high",
							seat: "pick",
							session: "man-s1",
							round: 1,
							score: 7,
							rationale: "False alarm.",
							findings: [
								{
									path: "src/b.ts",
									start: 1,
									end: 1,
									severity: "medium",
									title: "Dismissed before manual accept",
									body: "Details.",
								},
							],
							notes: [],
						},
					],
					disputes: [
						{
							roundId: "codex:man-s1:1",
							finding: 1,
							path: "src/b.ts",
							start: 1,
							end: 1,
							title: "Dismissed before manual accept",
							body: "Details.",
							writer: null,
							peer: {
								harness: "claude",
								model: "claude-opus-5-5",
								effort: "high",
								session: "man-p1",
								refutation: "Not reachable.",
							},
							ruling: {
								harness: "agy",
								model: "gemini-4-neon",
								effort: "high",
								session: "man-t1",
								verdict: "dismiss",
								irreversible: false,
								closed: true,
								reason: "Refutation holds.",
							},
						},
					],
				},
			],
			outcomes: [],
		}),
		sender,
		"2026-12-16 02:00:00.000",
		{ repositories: { [repository]: repoId }, writers: new Set([repoId]) },
	);
	for (const [table, list] of Object.entries(manualAccept)) if (list.length > 0) await insert(db, table, list);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' AND number = 2`,
		),
	).toEqual([{ finding: 1, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: null }]);
});
