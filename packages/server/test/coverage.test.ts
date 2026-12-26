// v_pr_review_coverage: a landed PR's passing review matches its queue-tested head before GitHub's head, so a branch
// the queue moved on landing still reads as reviewed.

import { beforeAll, expect, test } from "bun:test";
import { merges } from "../dashboards/outcomes";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { admit, breakage, DAY, iso, pull, repositoryId, reviewRun, sha } from "./seed";

const repository = "example/coverage";
let db: Connection;
let reader: Connection;

beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
	await admit(db, repository);
	const at = iso(Date.now() - 3_600_000);
	const merged = { repository, state: "merged", merged_at: at, closed_at: at, updated_at: at };
	await insert(db, "pulls", [
		// 1: GitHub merged the reviewed head as is.
		pull({ ...merged, number: 1, head_sha: sha(11) }),
		// 2: the queue tested and landed head 21, then GitHub saw the branch at 22; the review named 21.
		pull({ ...merged, number: 2, head_sha: sha(22) }),
		// 3: closed after the queue landed its head itself.
		pull({ repository, number: 3, state: "closed", head_sha: sha(31), closed_at: at, updated_at: at }),
		// 4: merged at 42 with reviews only on its earlier head 41.
		pull({ ...merged, number: 4, head_sha: sha(42) }),
		// 5: merged with no passing review at all.
		pull({ ...merged, number: 5, head_sha: sha(51) }),
	]);
	const landing = (number: number, candidate: string, ago: number) => ({
		repository,
		repository_id: repositoryId(repository),
		base: "main",
		number,
		candidate,
		at: iso(Date.now() - ago),
	});
	await insert(db, "queue_landings", [
		// An older landing of PR 2 a requeue superseded; the latest one is the tested head.
		landing(2, sha(20), 7_200_000),
		landing(2, sha(21), 3_600_000),
		landing(3, sha(31), 3_600_000),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(11), tier: "low" }),
		reviewRun({ repository, number: 2, head: sha(21), tier: "high" }),
		// A passing run on the head GitHub saw ranks below the tested head's.
		reviewRun({ repository, number: 2, head: sha(22), tier: "low" }),
		reviewRun({ repository, number: 3, head: sha(31), tier: "medium", outcome: "findings accepted" }),
		reviewRun({ repository, number: 4, head: sha(41), tier: "high" }),
		// Open findings on the landed head are no coverage.
		reviewRun({ repository, number: 4, head: sha(42), tier: "high", outcome: "findings open" }),
		reviewRun({ repository, number: 5, head: sha(51), tier: "high", outcome: "findings open" }),
	]);
});

test("a landed PR's passing review matches its tested head first, then GitHub's head, else an earlier head", async () => {
	expect(
		await rows(
			reader,
			`SELECT number, head_sha, tested_head, matched, reviewed_head, tier FROM v_pr_review_coverage
			WHERE repository = {repository:String} ORDER BY number`,
			{ param_repository: repository },
		),
	).toEqual([
		{ number: 1, head_sha: sha(11), tested_head: null, matched: "head", reviewed_head: sha(11), tier: "low" },
		{ number: 2, head_sha: sha(22), tested_head: sha(21), matched: "tested", reviewed_head: sha(21), tier: "high" },
		{
			number: 3,
			head_sha: sha(31),
			tested_head: sha(31),
			matched: "tested",
			reviewed_head: sha(31),
			tier: "medium",
		},
		{ number: 4, head_sha: sha(42), tested_head: null, matched: "earlier", reviewed_head: null, tier: null },
		{ number: 5, head_sha: sha(51), tested_head: null, matched: "none", reviewed_head: null, tier: null },
	]);
});

test("the culprit dashboard counts a queue-moved PR under its tested head's tier", async () => {
	expect(
		await rows(
			reader,
			`SELECT risk_tier, toUInt32(merged) AS merged FROM ui_culprits WHERE repository = {repository:String} AND days = 1
			ORDER BY risk_tier NULLS LAST`,
			{ param_repository: repository },
		),
	).toEqual([
		{ risk_tier: "high", merged: 1 },
		{ risk_tier: "low", merged: 1 },
		{ risk_tier: "medium", merged: 1 },
		{ risk_tier: null, merged: 2 },
	]);
});

test("a landed PR reads once however many times the queue landed it", async () => {
	expect(
		await rows(
			reader,
			`SELECT number, toUInt32(count()) AS n FROM v_landed WHERE repository = {repository:String} GROUP BY number ORDER BY number`,
			{
				param_repository: repository,
			},
		),
	).toEqual([1, 2, 3, 4, 5].map((number) => ({ number, n: 1 })));
});

test("merge outcomes prefer tested picks, retain prior holds and count each mature PR once", async () => {
	const repository_id = repositoryId(repository);
	const landed = Date.now() - 10 * DAY;
	const at = iso(landed);
	const common = { repository, repository_id };
	await insert(
		db,
		"pulls",
		[6, 7, 8, 9].map((number) =>
			pull({
				...common,
				number,
				head_sha: sha(number),
				state: "merged",
				merged_at: at,
				head_ref: number === 9 ? "feature" : "quest-plan/test",
			}),
		),
	);
	await insert(db, "queue_landings", [{ ...common, number: 6, base: "main", candidate: sha(60), at }]);
	const pick = (number: number, head: number, mode = "manual") => ({
		...common,
		number,
		head: sha(head),
		mode,
		at,
	});
	await insert(db, "merge_picks", [
		pick(2, 20),
		pick(2, 21, "auto_merge"),
		pick(2, 22),
		pick(4, 41),
		pick(6, 6),
		pick(7, 7),
		pick(9, 90),
	]);
	await insert(db, "review_runs", [
		reviewRun({
			repository,
			number: 2,
			head: sha(20),
			decisions: "[{}]",
			checkpoint: '{"locked":true}',
			changed_rules: true,
			outcome: "findings accepted",
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(21),
			run: "current",
			author_access: "read",
			changed_github: true,
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(22),
			run: "moved",
			changed_codeowners: true,
		}),
		reviewRun({
			repository,
			number: 6,
			head: sha(60),
			checkpoint: '{"locked":false}',
		}),
		// A trivial edit landed as head 9 without another review after head 90.
		reviewRun({
			repository,
			number: 9,
			head: sha(90),
			author_access: "read",
			changed_rules: true,
			outcome: "findings accepted",
		}),
	]);
	await insert(db, "pull_events", [
		{
			repository,
			number: 2,
			delivery: "old",
			head_sha: sha(20),
			at,
			waiting: 1,
			afk_unsure: 1,
		},
	]);
	await insert(
		db,
		"breakage_reports",
		[
			[6, 0],
			[6, DAY],
			// Past the clock skew allowed before a landing, with no landing of its fix after it.
			[7, -6 * 60_000],
			[7, 7 * DAY + 1],
			[8, 7 * DAY],
		].map(([culprit, offset], i) =>
			breakage({
				...common,
				fix_repository: repository,
				fix_repository_id: repository_id,
				culprit,
				fix: 100 + i,
				at: iso(landed + offset!),
			}),
		),
	);
	const result = await rows(
		reader,
		`SELECT number,mode,reasons,mature_7d,escaped_7d FROM v_merge_outcomes WHERE repository='${repository}' ORDER BY number`,
	);
	expect(result).toHaveLength(9);
	expect(result[8]).toMatchObject({ number: 9, mode: "unknown", reasons: ["non-writer", "--accept"] });
	expect(result[1]).toEqual({
		number: 2,
		mode: "auto_merge",
		reasons: ["AFK (unsure)", "Waiting", "decisions", "checkpoint", "non-writer", "CODEOWNERS", "--accept"],
		mature_7d: false,
		escaped_7d: false,
	});
	expect(result[2]).toMatchObject({ reasons: ["--accept"] });
	expect(result[3]).toMatchObject({ mode: "unknown" });
	expect(result[5]).toMatchObject({
		mode: "manual",
		reasons: ["quest-plan"],
		escaped_7d: true,
	});
	expect(result[6]).toMatchObject({ escaped_7d: false });
	expect(result[7]).toMatchObject({ escaped_7d: true });
	const report = await rows(reader, merges("30", `repository='${repository}'`), {
		output_format_json_quote_64bit_integers: "0",
	});
	expect(report.filter((x) => x.mode === "manual")).toContainEqual({
		mode: "manual",
		reason: "All PRs",
		prs: 2,
		mature_prs: 2,
		escaped_prs: 1,
		escape_pct: 50,
	});
	expect(report.find((x) => x.mode === "auto_merge" && x.reason === "Any exclusion")).toMatchObject({
		prs: 1,
		mature_prs: 0,
		escape_pct: null,
	});
});
