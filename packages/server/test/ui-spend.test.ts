// The spend and cost panels.

import { expect, test } from "bun:test";
import { exec, insert, rows } from "../src/shared/clickhouse";
import { data, db, servePanels } from "./panels";
import { admit, breakage, DAY, finding, iso, pull, repositoryId, round, session, sha, snapshot } from "./seed";

servePanels();

test("lifetime prices preserve partial PR, quest, model and reviewer shares", async () => {
	const repository = "cost/lifetime";
	const quest = "quest/m0/original.md";
	const fallback = "quest/m0/unmatched.md";
	const model = "partially-priced";
	await insert(db, "pulls", [pull({ repository, number: 1, quest }), pull({ repository, number: 2 })]);
	await insert(db, "sessions", [
		session({ repository, session: "original", pulls: [1], cost: 4 }),
		session({
			repository,
			session: "partial",
			harness: "codex",
			model,
			pulls: [2, 3],
			quest: fallback,
			cost: 6,
			complete: false,
		}),
	]);
	await insert(
		db,
		"breakage_reports",
		[1, 4].map((culprit) => breakage({ repository, culprit, fix_repository: repository, fix: 2 })),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 2, session: "partial", model, findings: 1 }),
		round({ repository, number: 3, session: "partial", model }),
		round({ repository, number: 3, session: "missing", model }),
	]);
	await insert(db, "review_findings", [finding({ repository, number: 2, session: "partial" })]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 2, harness: "codex", session: "partial", round: 1, finding: 1, outcome: "fixed" },
	]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	const prs = (await data("prCost", filter)).rows;
	const quests = (await data("questCost", filter)).rows;
	const original = {
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 1.5,
		fix_usd_complete: false,
		total_usd: 5.5,
		total_usd_complete: false,
	};
	expect(prs.find((r) => r.number === 1)).toMatchObject(original);
	expect(quests.find((r) => r.quest === quest)).toMatchObject(original);
	expect(prs.find((r) => r.number === 2)).toMatchObject({
		spend_usd: 3,
		spend_usd_complete: false,
		fix_usd: 0,
		fix_usd_complete: true,
	});
	expect(quests.find((r) => r.quest === fallback)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		total_usd_complete: false,
	});
	expect((await data("models")).rows.find((r) => r.model === model)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
	});
	const reviews = (await data("reviewers", filter)).rows;
	expect(reviews.find((r) => r.size === "M")).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		per_pr_usd: 3,
		per_fix_usd: 6,
	});
	expect(reviews.find((r) => r.size === null)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		per_fix_usd: null,
	});
});

test("unrecorded spend is a lower bound, reviewers carry their sub-agents, and quiet days plot as zero", async () => {
	const repository = "cost/edges";
	await insert(
		db,
		"pulls",
		[1, 2, 4].map((number) => pull({ repository, number })),
	);
	await insert(db, "sessions", [
		session({ repository, session: "culprit", pulls: [1], cost: 2 }),
		session({ repository, session: "fix", pulls: [4], cost: 1 }),
		session({ repository, session: "reviewer", harness: "codex", role: "reviewing", pulls: [1], cost: 1 }),
		session({ repository, session: "child", harness: "codex", parent: "reviewer", role: "reviewing", cost: 2 }),
		// A reviewer's child working on another PR is not the seat's spend.
		session({ repository, session: "elsewhere", harness: "codex", parent: "reviewer", pulls: [9], cost: 4 }),
		...[3, 1].map((ago) =>
			session({
				repository,
				session: `quiet-${ago}`,
				harness: "quiet",
				cost: 5,
				start: iso(Date.now() - ago * DAY),
			}),
		),
	]);
	// Fix 2 has no sessions on record yet; culprit 3 is known only through fix 4.
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 2 }),
		breakage({ repository, culprit: 3, fix_repository: repository, fix: 4 }),
	]);
	await insert(db, "review_rounds", [round({ repository, number: 1, session: "reviewer" })]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	const prs = (await data("prCost", filter)).rows;
	expect(prs.find((r) => r.number === 1)).toMatchObject({
		spend_usd_complete: true,
		fix_usd: 0,
		fix_usd_complete: false,
	});
	expect(prs.find((r) => r.number === 3)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		fix_usd: 1,
		fix_usd_complete: true,
	});
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ spend_usd: 3, spend_usd_complete: true }),
	]);
	const quiet = await data("breakdown", `${filter}&dimension=harness`);
	expect(quiet.rows.filter((row) => row.series === "quiet").map((row) => row.spend_usd)).toEqual([5, 0, 5]);
});

test("a reviewer session spanning PRs charges each sub-agent once", async () => {
	const repository = "cost/spanning";
	const reviewing = { repository, harness: "codex", parent: "spanning", role: "reviewing" };
	await insert(db, "sessions", [
		session({ repository, session: "spanning", harness: "codex", role: "reviewing", pulls: [1, 2], cost: 3 }),
		// One PR's child splits over that PR's one round; an unscoped child over all three.
		session({ ...reviewing, session: "first", pulls: [1], cost: 4 }),
		session({ ...reviewing, session: "anywhere", cost: 6 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "spanning" }),
		round({ repository, number: 2, session: "spanning" }),
		round({ repository, number: 2, session: "spanning", round: 2 }),
	]);
	const filter = `?repo=${encodeURIComponent(repository)}`;
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ prs: 2, spend_usd: 13, spend_usd_complete: true }),
	]);
});

test("quest spend retains only the unmatched PR shares, windows exclude future runs, and CRLF reverts count", async () => {
	const repository = "example/edges";
	const recorded = "quest/m0/recorded.md";
	const claimed = "quest/m0/claimed.md";
	const ambiguous = ["quest/m0/candidate-a.md", "quest/m0/candidate-b.md"];
	const at = iso(Date.now() - 3600000);
	await insert(db, "sessions", [
		session({ repository, session: "split-quest", quest: recorded, pulls: [1, 2], cost: 8, start: at }),
		session({ repository, session: "same-quest", quest: recorded, pulls: [2], cost: 0 }),
		session({ repository, session: "followup", pulls: [3], cost: 3, complete: false }),
		session({ repository, session: "ambiguous-followup", pulls: [6], cost: 2 }),
		...ambiguous.map((quest) => session({ repository, session: quest, quest, pulls: [5], cost: 1 })),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 2, fix_repository: repository, fix: 3, at }),
		breakage({ repository, culprit: 5, fix_repository: repository, fix: 6, at }),
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 8, at: iso(Date.now() + DAY) }),
		breakage({ repository, culprit: 9, fix_repository: repository, fix: 1, at: iso(Date.now() + DAY) }),
	]);
	const now = Date.now();
	const midnight = Math.floor(now / DAY) * DAY;
	const first = snapshot(repository, 1, midnight, [{ path: claimed }]);
	const last = snapshot(repository, 2, Math.max(now, midnight + 1), [{ path: claimed }, { path: recorded }]);
	await insert(db, "quest_trees", [first.tree, last.tree]);
	await insert(db, "quest_snapshots", [...first.quests, ...last.quests]);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			quest: claimed,
			state: "merged",
			merged_at: at,
			body: "reverts example/edges#9\r\n\r\nDetails",
		}),
	]);
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', repeat('0',40), 1, 1, now64(3) + INTERVAL 1 HOUR, 'future', 'time', 'ms', 1`,
	);
	const query = `?repo=${encodeURIComponent(repository)}`;
	const burndown = await data("burndown", query);
	// The day's last push sets its count.
	expect(burndown.rows[0]?.open_quests).toBe(2);
	expect((await data("culprits", query)).rows[0]?.culprits).toBe(0);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.fixes), 0)).toBe(0);
	const costs = (await data("questCost", query)).rows;
	expect(costs.find((r) => r.quest === claimed)).toMatchObject({ spend_usd: 4, total_usd: 4 });
	for (const quest of ambiguous)
		expect(costs.find((r) => r.quest === quest)).toMatchObject({
			spend_usd: 1,
			spend_usd_complete: true,
			fix_usd: 0,
			fix_usd_complete: false,
			total_usd_complete: false,
		});
	expect(costs.find((r) => r.quest === recorded)).toMatchObject({
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 3,
		fix_usd_complete: false,
		total_usd: 7,
		total_usd_complete: false,
	});
	for (const days of [1, 7, 30]) expect((await data("benchmarks", `${query}&days=${days}`)).rows).toEqual([]);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.reverts), 0)).toBe(1);
});

test("subscription-effective cost views apply $200/mo multipliers and leave unlisted models null", async () => {
	const repo = "sub/cost";
	await admit(db, repo);
	const now = Date.now();
	const when = iso(now - DAY);
	await insert(db, "sessions", [
		session({
			repository: repo,
			harness: "claude",
			session: "sub-opus",
			role: "implementing",
			size: "M",
			model: "claude-opus-5-5",
			effort: "high",
			pulls: [1],
			cost: 66.07,
			models: [
				{
					model: "claude-opus-5-5",
					effort: "high",
					input: 1000,
					cache_write: 0,
					cache_read: 1_000_000,
					output: 100,
					cost: 66.07,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
		session({
			repository: repo,
			harness: "codex",
			session: "sub-astra",
			role: "reviewing",
			size: "M",
			model: "gpt-6.3-astra",
			effort: "medium",
			pulls: [1],
			cost: 45.94,
			models: [
				{
					model: "gpt-6.3-astra",
					effort: "medium",
					input: 1000,
					cache_write: 0,
					cache_read: 1_000_000,
					output: 100,
					cost: 45.94,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
		session({
			repository: repo,
			harness: "codex",
			session: "sub-unlisted",
			role: "reviewing",
			size: "M",
			model: "unlisted-model",
			effort: "low",
			pulls: [1],
			cost: 3,
			models: [
				{
					model: "unlisted-model",
					effort: "low",
					input: 100,
					cache_write: 0,
					cache_read: 0,
					output: 10,
					cost: 3,
					complete: true,
				},
			],
			start: when,
			end: when,
		}),
	]);
	await insert(db, "review_rounds", [
		round({
			repository: repo,
			number: 1,
			harness: "codex",
			session: "sub-astra",
			model: "gpt-6.3-astra",
			effort: "medium",
			findings: 2,
		}),
		round({
			repository: repo,
			number: 1,
			harness: "codex",
			session: "sub-unlisted",
			model: "unlisted-model",
			effort: "low",
			findings: 1,
		}),
	]);
	await insert(
		db,
		"review_findings",
		[1, 2].map((n) => finding({ repository: repo, number: 1, session: "sub-astra", finding: n })),
	);
	await insert(db, "finding_outcomes", [
		{ repository: repo, number: 1, harness: "codex", session: "sub-astra", round: 1, finding: 1, outcome: "fixed" },
		{ repository: repo, number: 1, harness: "codex", session: "sub-astra", round: 1, finding: 2, outcome: "fixed" },
	]);

	// ui_spend and pulse: $66.07 / 66.07 ($1) + $45.94 / 45.94 ($1) = $2; unlisted-model ($3 API) stays out of sub_spend_usd.
	const pulse = (await data("pulse", `repo=${encodeURIComponent(repo)}&days=7`)).rows[0]!;
	expect(pulse.spend_usd).toBeCloseTo(115.01, 2);
	expect(pulse.sub_spend_usd).toBeCloseTo(2, 2);

	// ui_models: Astra and Opus divide by their $200 multipliers; unlisted yields null and sorts after mapped models.
	const modelRows = (await data("models")).rows;
	const astraModel = modelRows.find((r) => r.role === "reviewing" && r.model === "gpt-6.3-astra" && r.size === "M")!;
	expect(astraModel.sub_spend_usd).toBeCloseTo(1, 2);
	const unlistedModel = modelRows.find((r) => r.model === "unlisted-model")!;
	expect(unlistedModel.sub_spend_usd).toBeNull();

	// ui_reviewer_pulls: sub_spend_usd ($1), sub_per_pr_usd ($1), sub_per_fix_usd ($0.50 over 2 fixed findings); unlisted is null.
	const revRows = (await data("reviewers", `repo=${encodeURIComponent(repo)}`)).rows;
	const astraRev = revRows.find((r) => r.model === "gpt-6.3-astra")!;
	expect(astraRev.spend_usd).toBeCloseTo(45.94, 2);
	expect(astraRev.sub_spend_usd).toBeCloseTo(1, 2);
	expect(astraRev.sub_per_pr_usd).toBeCloseTo(1, 2);
	expect(astraRev.sub_per_fix_usd).toBeCloseTo(0.5, 2);
	const unlistedRev = revRows.find((r) => r.model === "unlisted-model")!;
	expect(unlistedRev.sub_spend_usd).toBeNull();
	expect(unlistedRev.sub_per_pr_usd).toBeNull();

	// ui_prompt_cache prices gpt-6.3-astra cache reads at $7.6/1M.
	const cache = await rows<{
		model: string;
		estimated_savings_usd: number;
		unpriced_cache_read_tokens: string;
	}>(
		db,
		`SELECT model, estimated_savings_usd, unpriced_cache_read_tokens FROM ui_prompt_cache
		 WHERE days = 7 AND repository = '${repo}' AND model = 'gpt-6.3-astra'`,
	);
	expect(cache).toHaveLength(1);
	expect(cache[0]!.estimated_savings_usd).toBeCloseTo(7.6, 2);
	expect(Number(cache[0]!.unpriced_cache_read_tokens)).toBe(0);
});

test("weekly outcomes resolve renames, exclude unanswered prompts and split model spend across ended PRs", async () => {
	const repository = "weekly/old";
	const current = "weekly/current";
	const repository_id = repositoryId(repository);
	const at = iso(Date.now() - 3600000);
	await admit(db, repository);
	await insert(db, "repository_names", [
		{
			repository_id,
			name: current,
			at: iso(Date.now() - 1800000),
			source: "seed",
		},
	]);
	await insert(
		db,
		"decisions",
		["agreed", "agreed", "other-option", "override", null, null].map((answer, ordinal) => ({
			repository,
			at,
			ordinal,
			answer,
			surfaced: ordinal !== 5,
			category: ordinal === 5 ? "local-choice" : "scope",
			role: "planning",
			harness: "codex",
			session: "weekly",
			model: "astra",
			effort: "medium",
			rules_version: "v1",
		})),
	);
	// A resumed session repeats its parent's dialog, whose two questions each count once.
	const copy = (session: string, ordinal: number) => ({
		repository,
		at,
		ordinal,
		answer: ordinal === 6 ? "agreed" : "override",
		surfaced: true,
		category: "takeover",
		role: "planning",
		harness: "codex",
		session,
		model: "astra",
		effort: "medium",
		rules_version: "v1",
		dialog_id: "resumed",
	});
	await insert(db, "decisions", [copy("weekly", 6), copy("weekly", 7), copy("resumed", 6), copy("resumed", 7)]);
	const filter = `repo=${current}&days=7`;
	const decisions = (await data("decisions", filter)).rows;
	expect(decisions.find((x) => x.category === "scope")).toMatchObject({
		surfaced: 5,
		answered: 4,
		agreement_pct: 50,
		alternate_pct: 25,
		override_pct: 25,
	});
	expect(decisions.find((x) => x.category === "takeover")).toMatchObject({
		surfaced: 2,
		answered: 2,
		agreement_pct: 50,
	});
	const total = decisions.find((x) => x.all_categories);
	expect(total?.unasked_pct).toBeCloseTo(100 / 8);
	expect(decisions.find((x) => x.category === "local-choice")?.agreement_pct).toBeNull();

	await insert(
		db,
		"pulls",
		[1, 2, 3, 4].map((number) =>
			pull({
				repository,
				number,
				state: number === 4 ? "open" : "closed",
				updated_at: at,
			}),
		),
	);
	await insert(db, "queue_landings", [
		{
			repository,
			repository_id,
			number: 1,
			base: "main",
			candidate: sha(1),
			at,
		},
	]);
	const part = {
		effort: "high",
		input: 1,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		complete: true,
	};
	await insert(db, "sessions", [
		session({
			repository,
			session: "weekly",
			role: "planning",
			pulls: [1, 2],
			cost: 116.01,
			models: [
				{ ...part, model: "claude-opus-5-5", cost: 66.07 },
				{ ...part, model: "gpt-6.3-astra", cost: 45.94 },
			],
		}),
	]);
	const spend = (await data("wasted", filter)).rows;
	expect(spend).toHaveLength(4);
	const all = spend.find((x) => x.all_models);
	expect(all).toMatchObject({
		closed_prs: 2,
		merged_prs: 1,
		wasted_complete: false,
		merged_complete: true,
		sub_merged_complete: false,
	});
	expect(all?.wasted_usd).toBeCloseTo(58.005, 3);
	expect(all?.merged_per_pr_usd).toBeCloseTo(58.005, 3);
	expect(all?.sub_wasted_usd).toBeCloseTo(1);
	expect(spend.find((x) => x.model === "gpt-6.3-astra")).toMatchObject({
		wasted_usd: 22.97,
		sub_merged_per_pr_usd: 0.5,
		sub_wasted_complete: true,
	});
	expect(spend.find((x) => !x.all_models && x.model === null)?.sub_wasted_usd).toBeNull();
});
