import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_PR_SPEND_CAP,
	PR_SPEND_CAP,
	effectiveSpendCap,
	prSpendCap,
	spendStatus,
} from "../packages/core/src/core";
import { pullRequestStatus } from "../packages/core/src/github/status";
import { parsePullSpends, pullSpendSql, readPullSpends, spendKey } from "../packages/cli/src/spend";
import { statusLines } from "../packages/cli/src/status";
import { review } from "../packages/cli/src/review";
import { KIXEL, fakes, git, quest, setup as reviewSetup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
import { type Node, page, pr, pull, setup } from "./status-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

test("per-size PR spend caps match the data-backed defaults", () => {
	expect(PR_SPEND_CAP).toEqual({ XS: 15, S: 25, M: 60, L: 100, XL: 150 });
	expect(prSpendCap("XS")).toBe(15);
	expect(prSpendCap("S")).toBe(25);
	expect(prSpendCap("M")).toBe(60);
	expect(prSpendCap("L")).toBe(100);
	expect(prSpendCap("XL")).toBe(150);
	expect(prSpendCap(null)).toBe(DEFAULT_PR_SPEND_CAP);
	expect(prSpendCap(undefined)).toBe(DEFAULT_PR_SPEND_CAP);
});

test("effectiveSpendCap only accepts standalone first-line Spend approved directives", () => {
	expect(effectiveSpendCap(60, [])).toBe(60);
	// Indented code examples, blockquotes, code fences, Maintainer decision, negations, prose, and later lines never match.
	expect(
		effectiveSpendCap(60, [
			"please continue",
			"Maintainer decision: continue spend",
			"Advisor decision: continue",
			"Spend approved: do not continue",
			"Spend approved: continue if needed",
			"    Spend approved: continue",
			"\tSpend approved: $500",
			"   \n    Spend approved: continue",
			"> Spend approved: continue",
			"`Spend approved: continue`",
			"Context first.\nSpend approved: continue",
		]),
	).toBe(60);
	// Affirmative first non-empty line (including bold markup and later-line explanations) grants one tranche each.
	expect(
		effectiveSpendCap(60, [
			"Spend approved: continue\n\nApproved for one more round.",
			"\n**Spend approved:** continue",
		]),
	).toBe(180);
	// Explicit cap raises monotonically and ignores lower or absurd values.
	expect(
		effectiveSpendCap(60, [
			"Spend approved: $40",
			"Spend approved: $125.50\nJustification on line 2.",
			"Spend approved: $99999",
			"Spend approved: continue",
		]),
	).toBe(185.5);
	// Shared spendStatus derives size strictly from PR body with M fallback and consistent rounding.
	expect(spendStatus(24.996, "## Models\n\n- Size: S\n", [])).toEqual({
		usd: 25,
		cap: 25,
		size: "S",
		exceeded: true,
	});
	expect(spendStatus(59.99, "No models section", [])).toEqual({
		usd: 59.99,
		cap: 60,
		size: null,
		exceeded: false,
	});
});

test("pullSpendSql uses v_session_pulls with repository_id matching and fails open only on outages", async () => {
	const sql = pullSpendSql([
		{ repository: "Kixel-AI/Quest", repositoryId: 4242, number: 42 },
		{ repository: "kixel-ai/rind", number: 7 },
	]);
	expect(sql).toContain("FROM v_session_pulls AS s");
	expect(sql).toContain("WHERE s.role != 'coordinating'");
	expect(sql).toContain("s.repository_id = 4242");
	expect(sql).toContain("resolved_repo = 'kixel-ai/rind'");
	expect(() => pullSpendSql([{ repository: "bad repo", number: 1 }])).toThrow();
	expect(() => pullSpendSql([{ repository: "a/b", number: 0 }])).toThrow();
	expect(() => pullSpendSql([{ repository: "a/b", repositoryId: 0, number: 1 }])).toThrow();

	const parsed = parsePullSpends(
		'{"repository_id":4242,"resolved_repo":"kixel-ai/quest","number":42,"spend":71.25}\n',
	);
	expect(parsed).toEqual([{ repositoryId: 4242, repo: "kixel-ai/quest", number: 42, spend: 71.25 }]);
	expect(spendKey("Kixel-AI/Quest", 42)).toBe("kixel-ai/quest#42");

	const env = { QUEST_INGEST_URL: "https://kixel.quest", QUEST_QUERY_TOKEN: "secret" };
	const warnings: string[] = [];
	// Sum rows matching by canonical repositoryId (even under a renamed repo name) plus legacy repository_id=0 rows.
	const ok = await readPullSpends(
		[
			{ repository: "kixel-ai/quest", repositoryId: 4242, number: 42 },
			{ repository: "kixel-ai/quest", repositoryId: 4242, number: 43 },
		],
		{
			env,
			fetch: (async () =>
				new Response(
					'{"repository_id":4242,"resolved_repo":"kixel-ai/old-quest","number":42,"spend":50}\n' +
						'{"repository_id":0,"resolved_repo":"kixel-ai/quest","number":42,"spend":21.25}\n',
					{ status: 200 },
				)) as typeof fetch,
			warn: (m) => warnings.push(m),
		},
	);
	expect(ok.get("kixel-ai/quest#42")).toBe(71.25);
	expect(ok.get("kixel-ai/quest#43")).toBe(0);
	expect(warnings).toEqual([]);

	// Outages (503) fail open with a warning; auth refusals (401) propagate.
	const down = await readPullSpends([{ repository: "kixel-ai/quest", number: 42 }], {
		env,
		fetch: (async () => new Response("down", { status: 503 })) as typeof fetch,
		warn: (m) => warnings.push(m),
	});
	expect(down.size).toBe(0);
	expect(warnings[0]).toContain("skipping spend cap check");

	await expect(
		readPullSpends([{ repository: "kixel-ai/quest", number: 42 }], {
			env,
			fetch: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
			warn: (m) => warnings.push(m),
		}),
	).rejects.toThrow();
});

test("quest status counts only raw top-level verified Spend approved comments without creating a decision signal", async () => {
	const seenTargets: { repository: string; repositoryId: number | null; number: number }[] = [];
	const makeStatus = async (
		usd: number,
		body: string,
		signals: { comments?: Node[]; reviews?: Node[]; reviewThreads?: Node[] } = {},
		permissions: Record<string, string> = { maintainer: "admin", reader: "read" },
	) => {
		const fixture = setup(
			[
				pull({
					body,
					baseRepository: { id: "R_base", databaseId: 777, nameWithOwner: "example/renamed" },
					checks: page([]),
					reviews: page([]),
					threads: page([]),
				}),
			],
			{
				runs: [],
				permissions,
				signals: {
					...(signals.comments ? { comments: page(signals.comments) } : {}),
					...(signals.reviews ? { reviews: page(signals.reviews) } : {}),
					...(signals.reviewThreads ? { reviewThreads: page(signals.reviewThreads) } : {}),
				},
			},
		);
		return pullRequestStatus(pr, {
			...fixture.deps,
			spend: async (targets) => {
				seenTargets.push(...targets);
				return new Map(targets.map((t) => [`${t.repository.toLowerCase()}#${t.number}`, usd]));
			},
		});
	};

	const over = await makeStatus(26.5, "## Models\n\n- Size: S\n");
	expect(over.spend).toEqual({ usd: 26.5, cap: 25, size: "S", exceeded: true });
	expect(statusLines(over)).toContain("spend 26.50/25.00 exceeded (S)");
	expect(seenTargets[0]).toEqual({ repository: "example/renamed", repositoryId: 777, number: 1 });

	// Read-only collaborators, bots, indented code examples, review bodies, and pending inline drafts never raise the cap.
	const ignored = await makeStatus(26.5, "## Models\n\n- Size: S\n", {
		comments: [
			{
				createdAt: "2026-12-16T00:00:00Z",
				body: "Spend approved: continue",
				authorAssociation: "COLLABORATOR",
				author: { __typename: "User", login: "reader" },
			},
			{
				createdAt: "2026-12-16T00:01:00Z",
				body: "Spend approved: continue",
				authorAssociation: "OWNER",
				author: { __typename: "Bot", login: "bot[bot]" },
			},
			{
				createdAt: "2026-12-16T00:02:00Z",
				body: "    Spend approved: continue",
				authorAssociation: "OWNER",
				author: { __typename: "User", login: "maintainer" },
			},
		],
		reviews: [
			{
				id: "R_1",
				submittedAt: "2026-12-16T00:03:00Z",
				body: "Spend approved: continue",
				authorAssociation: "OWNER",
				author: { __typename: "User", login: "maintainer" },
				url: "https://github.com/example/project/pull/1#pullrequestreview-1",
				commit: { oid: "a".repeat(40) },
			},
		],
		reviewThreads: [
			{
				id: "T_1",
				path: "src/a.ts",
				line: 1,
				comments: page([
					{
						createdAt: "2026-12-16T00:04:00Z",
						body: "Spend approved: continue",
						authorAssociation: "OWNER",
						author: { __typename: "User", login: "maintainer" },
					},
				]),
			},
		],
	});
	expect(ignored.spend).toEqual({ usd: 26.5, cap: 25, size: "S", exceeded: true });

	// A verified top-level `Spend approved: continue` comment after the head commit clears exceeded and never creates a decision signal.
	const raised = await makeStatus(26.5, "## Models\n\n- Size: S\n", {
		comments: [
			{
				createdAt: "2026-12-16T00:05:00Z",
				body: "Spend approved: continue\n\nWorth another pass.",
				authorAssociation: "OWNER",
				author: { __typename: "User", login: "maintainer" },
				url: "https://github.com/example/project/pull/1#issuecomment-1",
			},
		],
	});
	expect(raised.spend).toEqual({ usd: 26.5, cap: 50, size: "S", exceeded: false });
	expect(raised.signals).toEqual([]);
	expect(statusLines(raised)).toContain("spend 26.50/50.00 ok (S)");
});

test("quest review enforces spend cap from PR body size regardless of --size, QUEST_USER_ASKED, or AFK unlock", async () => {
	const repo = mkdtempSync(join(tmpdir(), "quest-spend-review-"));
	git(repo, "init", "-b", "main");
	git(repo, "remote", "add", "origin", "https://github.com/kixel-ai/quest.git");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "user.name", "Test");
	writeFileSync(join(repo, "a.txt"), "base\n");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-m", "init");
	git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(repo, "checkout", "-b", "feat/expensive");
	writeFileSync(join(repo, "a.txt"), "changed\n");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-m", "change");

	let spendCalls = 0;
	const baseDeps = {
		models: async () => ({ sizes: ["S" as const], bad: [], implementers: [] }),
		posting: async () => ({ repository: "kixel-ai/quest", repositoryId: 1, number: 99 }),
		author: async () => ({
			login: "kixelated",
			writer: true,
			body: "## Models\n\n- Size: S\n",
			// Prompt comments must never stand in for top-level verified spendComments.
			comments: [{ login: "kixelated", at: "2026-12-16T00:00:00Z", body: "Spend approved: continue" }],
			spendComments: [],
		}),
		spend: async () => {
			spendCalls++;
			return 30;
		},
		queue: () => {},
	};

	// Refuses automated review even when QUEST_USER_ASKED=1, QUEST_AFK_UNLOCK=1, and --size L are all set.
	await expect(
		review(
			{ root: repo, base: "origin/main", fetched: true, size: "L" },
			{ ...baseDeps, env: { ...process.env, QUEST_USER_ASKED: "1", QUEST_AFK_UNLOCK: "1" } },
		),
	).rejects.toThrow(/PR spend \$30\.00 reached the \$25\.00 cap for size S/);
	// Even with 2 seats for size L, spend is checked once via the memoized promise.
	expect(spendCalls).toBe(1);

	// Verified top-level spendComments clear the cap.
	const withApproval = {
		...baseDeps,
		author: async () => ({
			login: "kixelated",
			writer: true,
			body: "## Models\n\n- Size: S\n",
			comments: [],
			spendComments: ["Spend approved: continue"],
		}),
	};
	const outcome = review(
		{ root: repo, base: "origin/main", fetched: true, harness: "codex" },
		{
			...withApproval,
			env: { ...process.env, PATH: "", QUEST_USER_ASKED: undefined },
		},
	);
	await expect(outcome).rejects.not.toThrow(/PR spend/);
});

fakes(
	"quest review replays an unchanged passing head past cap but blocks fresh rounds even with QUEST_USER_ASKED=1",
	async () => {
		const s = reviewSetup();
		onGitHub(s.repo, [{ number: 7, body: "## Models\n\n- Size: S\n" }]);
		const github = globalThis.fetch;
		const QUERY = "https://query.test";
		let spendUsd = 10;
		let spendReads = 0;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			const url = new URL(input);
			if (url.pathname.startsWith("/ingest/")) return github(new URL(url.pathname, KIXEL), init);
			if (url.origin !== QUERY) return github(input, init);
			const sql = String(init?.body);
			if (sql.includes("FROM v_session_pulls")) {
				spendReads++;
				return new Response(
					`{"repository_id":3001,"resolved_repo":"acme/widget","number":7,"spend":${spendUsd}}\n`,
				);
			}
			return new Response("");
		});
		stubEnv("QUEST_INGEST_URL", QUERY);
		stubEnv("QUEST_QUERY_TOKEN", "reader");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Clean.", findings: [] }));
		try {
			// Round 1 runs under the $25 S cap.
			const first = await quest("--root", s.repo, "review", "--harness", "codex");
			expect(first.code, first.stderr).toBe(0);
			expect(spendReads).toBe(1);

			// Once spend crosses the cap, re-running on the same passing head replays at zero cost without reading spend.
			spendUsd = 30;
			const replay = await quest("--root", s.repo, "review", "--harness", "codex");
			expect(replay.code, replay.stderr).toBe(0);
			expect(spendReads).toBe(1);

			// A new commit needs a fresh model turn and is blocked even with QUEST_USER_ASKED=1 until a Spend approved comment is posted.
			write(s.repo, "b.txt", "more\n");
			git(s.repo, "add", "b.txt");
			git(s.repo, "commit", "-m", "second");
			stubEnv("QUEST_USER_ASKED", "1");
			const blocked = await quest("--root", s.repo, "review", "--harness", "codex");
			expect(blocked.code).toBe(2);
			expect(blocked.stderr).toContain("PR spend $30.00 reached the $25.00 cap for size S");
			expect(blocked.stderr).toContain("investigate and explain why (via `quest query` on `v_session_pulls`");
			expect(spendReads).toBe(2);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	},
);
