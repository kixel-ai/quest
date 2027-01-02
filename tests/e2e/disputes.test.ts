// The remaining dispute view (`ui_tiebreaker_escapes`) and advisor-accepted review upload handling.

import { expect, test } from "bun:test";
import { type PostedRuling, parseReviews } from "@kixel-ai/quest-core/reviews";
import { reviews } from "@kixel-ai/quest-server/endpoints/reviews";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { admit, breakage, DAY, iso, pull, repositoryId, reviewRun, round, sha } from "@kixel-ai/quest-server/test/seed";

import { db, read, serveStore } from "./store";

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

test("advisor-accepted runs preserve review_order and are not marked as manual exclusions in v_merge_outcomes", async () => {
	const repository = "rule/advisor";
	await admit(db, repository);
	const repoId = repositoryId(repository);
	const sender = { person: "dev", host: "test", githubId: 42 };
	const uploaded = reviews(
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
					status: "SC_advisor",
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
							],
							notes: [],
						},
					],
					disputes: [],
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
			],
		}),
		sender,
		"2026-12-16 00:00:00.000",
		{ [repository]: repoId },
	);
	for (const [table, list] of Object.entries(uploaded)) if (list.length > 0) await insert(db, table, list);
	expect(await read(`SELECT review_order FROM review_round_orders FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
	expect(await read(`SELECT review_order FROM verified_review_runs FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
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
});
