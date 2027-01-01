// What a round of `quest review` needs to count, and what the branch's later rounds carry from it.

import { afterEach, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PostedRound } from "@kixel-ai/quest-core/reviews";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { sessionFile } from "../src/review/state";
import type { Round } from "../src/review/types";
import { accept, FINDING, fakes, git, quest, reviewed, setup, UNRECORDED, write } from "./review-fakes";
import { moveBase, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("an unread seat cannot complete a review or save a round", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	const run = () => quest("--root", s.repo, "review", "--harness", "claude");
	try {
		for (const [result, code, diagnostic] of [
			[{ api_error_status: 403, result: "Permission denied" }, 3, "HTTP 403: Permission denied"],
			[{ result: "API Error: 403 permission_denied" }, 3, "HTTP 403"],
			[{ result: "Content policy violation" }, 3, "provider refused"],
			[{ result: "Unknown slash command: /code-review" }, 1, "slash command"],
			[{ result: "  " }, 1, "no review output"],
		] as const) {
			stubEnv("FAKE_REVIEW_RESULT", JSON.stringify(result));
			const failed = await run();
			// A provider that refuses the model or the content gave no verdict; a reply that is no review is a failure.
			expect(failed.code, failed.stderr).toBe(code);
			expect(failed.stderr).toContain(diagnostic);
		}
		for (const [api_error_status, result] of [
			[403, "Failed to authenticate. API Error: 403 OAuth token has been revoked"],
			[429, "All credentials for model opus are cooling down"],
		] as const) {
			stubEnv("FAKE_REVIEW_RESULT", JSON.stringify({ api_error_status, result }));
			const outage = await run();
			expect(outage.code, outage.stderr).toBe(3);
			expect(outage.stderr).toContain(api_error_status === 403 ? "claude auth login" : "usage limit");
		}
		expect(s.calls().some(({ argv }) => argv.includes("--resume"))).toBe(false);
		stubEnv("FAKE_REVIEW_RESULT", undefined);
		for (const [verdict, code, reason] of [
			[{ reviewed: false, score: 9 }, 3, "reviewed=false"],
			[{ reviewed: true, score: 0 }, 1, "score=0 with no findings above low"],
			[
				{ reviewed: true, score: 0, findings: [{ ...FINDING, severity: "low" }] },
				1,
				"score=0 with no findings above low",
			],
		] as const) {
			stubEnv("FAKE_REPLY", JSON.stringify({ rationale: "Unread.", findings: [], ...verdict }));
			const failed = await run();
			expect(failed.code, failed.stderr).toBe(code);
			expect(failed.stderr).toContain("claude claude-opus-5-6 findings turn");
			expect(failed.stderr).toContain(reason);
			expect(failed.stdout).not.toContain("next done");
		}
		expect(existsSync(sessionFile(join(s.repo, ".git"), "feature"))).toBe(false);
		expect(writes.statuses).toEqual([]);
		expect(writes.posts).toEqual([]);
		stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 0, rationale: "Broken.", findings: [FINDING] }));
		const broken = await run();
		expect(broken.code, broken.stderr).toBe(0);
		expect(broken.stdout).toContain("next respond");
		expect(writes.posts[0]?.runs[0]?.rounds[0]).toMatchObject({ score: 0, findings: [{ title: FINDING.title }] });
	} finally {
		unstubAllGlobals();
	}
});

fakes("an explicit decline seats Astra on a single seat and reports the skip in text and JSON", async () => {
	const s = setup(null);
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot\n review." }));
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: true, score: 9, rationale: "Ready.", findings: [] }));
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--size", "S", "--new", ...args);
	const result = await run("--json");
	expect(result.code, result.stderr).toBe(UNRECORDED);
	const { rounds, skipped } = JSON.parse(result.stdout);
	expect(rounds.map((round: Round) => round.model)).toEqual(["gpt-6.3-astra"]);
	expect(skipped).toEqual([
		expect.objectContaining({
			harness: "claude",
			model: "claude-opus-5-6",
			reason: "reviewed=false",
			detail: "Cannot review.",
		}),
	]);
	const text = await run();
	expect(text.stdout).toContain("skipped claude claude-opus-5-6 high reviewed=false (Cannot review.)");
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Backup declined." }));
	const failed = await run();
	expect(failed.code, failed.stderr).toBe(3);
	expect(failed.stderr).toContain("Cannot review.");
	expect(failed.stderr).toContain("Backup declined.");
});

fakes("Codex attests in the turn that sees the diff and an unread replacement cannot overwrite a pass", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	const run = () => quest("--root", s.repo, "review", "--new");
	const clean = { score: 9, rationale: "Ready.", recommendation: null, findings: [] };
	stubEnv("FAKE_REPLY", JSON.stringify(clean));
	try {
		const passed = await run();
		expect(passed.code, passed.stderr).toBe(0);
		const head = git(s.repo, "rev-parse", "HEAD");
		const turns = s.calls().filter(({ argv }) => argv[0] === "exec");
		expect(turns).toHaveLength(1);
		expect(turns[0]!.argv).toContain("--output-schema");
		expect(turns[0]!.stdin).toContain(`..${head}`);
		expect(turns[0]!.stdin).toContain("change.patch");
		expect(turns[0]!.stdin).toContain("Set `reviewed` to true only if");
		expect(writes.statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
		const file = sessionFile(join(s.repo, ".git"), "feature");
		const saved = readFileSync(file, "utf8");
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "new head");
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ ...clean, reviewed: false, rationale: "Private reply." }));
		const failed = await quest("--root", s.repo, "review", "--new");
		expect(failed.code, failed.stderr).toBe(3);
		expect(failed.stderr).toContain(
			"codex gpt-6.3-astra findings turn: no completed verdict (reviewed=false): Private reply.",
		);
		// The local error quotes the reviewer, but nothing it posts to the forge does.
		expect(JSON.stringify(writes)).not.toContain("Private reply.");
		expect(readFileSync(file, "utf8")).toBe(saved);
		expect(writes.posts).toHaveLength(1);
		expect(writes.statuses.map(({ state }) => state)).toEqual(["success"]);
		expect(s.calls().some(({ argv }) => argv[1] === "resume")).toBe(false);
	} finally {
		unstubAllGlobals();
	}
});

fakes("Codex distinguishes missing and invalid confirmation and an empty zero without repairing them", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", "   ");
	stubEnv("FAKE_REPAIR", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	const empty = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(empty.code).toBe(1);
	expect(empty.stderr).toContain("codex gpt-6.3-astra findings turn: no review output");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Ready.", findings: [] }));
	for (const [fields, reason] of [
		[{}, "missing reviewed"],
		[{ reviewed: "false", findings: null }, "invalid reviewed"],
		[{ reviewed: true, score: 0 }, "score=0 with no findings above low"],
	] as const) {
		const rationale = "I did not independently read and verify the requested head.";
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ score: 9, rationale, findings: [], ...fields }));
		const failed = await quest("--root", s.repo, "review");
		expect(failed.code).toBe(1);
		// The reviewer's own rationale usually names why it could not review, so the error quotes it.
		expect(failed.stderr).toContain(
			`codex gpt-6.3-astra findings turn: no completed verdict (${reason}): ${rationale}`,
		);
	}
	expect(s.calls().some(({ argv }) => argv[1] === "resume")).toBe(false);
});

fakes("a clean lone seat cannot certify a contributor's head", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 11, body: "Fix.", author: { login: "stranger", association: "NONE" } }]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Looks good.", findings: [] }));
		const lone = await quest("--root", repo, "review", "--size", "M", "--harness", "claude");
		expect(lone.code, lone.stderr).toBe(UNRECORDED);
		expect(writes.statuses).toEqual([]);
		expect(writes.posts).toEqual([]);
		expect(lone.stdout).toContain("without --harness");
		const full = await quest("--root", repo, "review", "--size", "M");
		expect(full.code, full.stderr).toBe(0);
		const retry = await quest("--root", repo, "review", "--size", "M", "--harness", "claude");
		expect(retry.code, retry.stderr).toBe(UNRECORDED);
		expect(writes.statuses.map(({ state }) => state)).toEqual(["success"]);
		expect(writes.statuses.at(-1)?.description).toContain("security clear");
	} finally {
		unstubAllGlobals();
	}
});

fakes("a finding carried forward then fixed has an outcome on both posted rounds and counts once", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 11, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	try {
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				score: 6,
				rationale: "Needs work.",
				findings: [FINDING],
			}),
		);
		const first = await quest("--root", repo, "review");
		stubEnv("FAKE_REPLY", undefined);
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_DISPOSITION", "open");
		const second = await quest("--root", repo, "review", "--responses", responses);
		expect(second.code, second.stderr).toBe(0);
		// Claude carries each seat's finding forward, superseding its posted copy and crediting Codex's to Codex.
		const [{ harness, session, round, findings }] = posts[1]!.runs[0]!.rounds as [PostedRound];
		expect(posts[1]!.outcomes).toMatchObject(
			["claude", "codex"].map((raiser, i) => ({
				harness: raiser,
				round: 1,
				finding: 1,
				outcome: "superseded",
				carriedTo: { harness, session, round, finding: i + 1 },
			})),
		);
		expect(findings).toHaveLength(2);
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const third = await quest("--root", repo, "review", "--responses", responses, "--json");
		expect(third.code, third.stderr).toBe(0);
		expect(posts[2]?.outcomes).toMatchObject([
			{ harness: "claude", round: 2, finding: 1, outcome: "fixed" },
			{ harness: "claude", round: 2, finding: 2, outcome: "fixed" },
		]);
		expect(JSON.parse(third.stdout).tallies).toMatchObject([
			{ reviewer: "claude", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
			{ reviewer: "codex", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("--new with a lone clean seat defers superseding both posted seats until a full review", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 11, body: "" }]);
	try {
		const first = await quest("--root", repo, "review", "--size", "M");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const fresh = await quest("--root", repo, "review", "--new", "--harness", "codex", "--json");
		expect(fresh.code, fresh.stderr).toBe(UNRECORDED);
		expect(posts).toHaveLength(1);
		const full = await quest("--root", repo, "review", "--size", "M");
		expect(full.code, full.stderr).toBe(0);
		expect(posts.map(({ runs }) => runs)).toMatchObject([
			[
				{
					number: 11,
					rounds: [
						{ harness: "claude", seat: "pick", round: 1, findings: [{ title: FINDING.title }] },
						{ harness: "codex", seat: "second", round: 1, findings: [{ title: FINDING.title }] },
					],
				},
			],
			[
				{
					number: 11,
					rounds: [
						{ seat: "pick", findings: [] },
						{ seat: "second", findings: [] },
					],
				},
			],
		]);

		expect(posts[1]!.outcomes).toMatchObject(
			posts[0]!.runs[0]!.rounds.map(({ harness, session, round }) => ({
				harness,
				session,
				round,
				finding: 1,
				outcome: "superseded",
			})),
		);
		for (const outcome of posts[1]!.outcomes) expect(outcome).not.toHaveProperty("carriedTo");
		expect(JSON.parse(fresh.stdout).tallies).toContainEqual(
			expect.objectContaining({ reviewer: "claude", findings: { high: 0, medium: 0, low: 0 }, fixed: 0 }),
		);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a base that moved on keeps the review track, which checks only what changed in a fresh turn", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	moveBase(s.repo, (dir) => write(dir, "notes.md", "new\n"));
	git(s.repo, "merge", "-q", "--no-edit", "origin/main");
	write(s.repo, "src/lib.ts", "export const average = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;\n");
	git(s.repo, "add", "src/lib.ts");
	git(s.repo, "commit", "-q", "-m", "Follow up after base merge");
	const round = await quest("--root", s.repo, "review");
	expect(round.stdout).toContain("round 2\n");
	const { argv, stdin } = reviewed(s.calls(), "claude").at(-1)!;
	expect(argv).not.toContain("--resume");
	expect(argv).toContain("--json-schema");
	expect(stdin).toContain("Check only what changed since");
});

fakes("a change to the applicable instructions starts a new session that weighs the responses", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(UNRECORDED);
	moveBase(s.repo, (dir) => write(dir, "src/AGENTS.md", "BASE-SRC new rule\n"));

	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "Refuted: see src/lib.ts:1.\n");
	const round = await quest("--root", s.repo, "review", "--responses", responses);
	expect(round.code).toBe(UNRECORDED);
	expect(round.stdout).toContain("round 1\n");
	const review = reviewed(s.calls(), "claude").at(-1)!;
	expect(review.stdin).toContain("BASE-SRC new rule");
	expect(review.stdin).toContain("Refuted: see src/lib.ts:1.");
	// The new session is told the findings the responses answer, and settles them in its report.
	expect(review.stdin).toContain("1. high src/lib.ts:2 Off by one");
	expect(s.calls().some(({ stdin }) => stdin.includes("Settle each in `earlier`"))).toBe(true);
});

fakes(
	"each run posts its rounds and the outcomes it settled to Kixel Quest, leaving the PR body as written",
	async () => {
		const s = setup();
		const body = [
			"Fixes averaging.",
			"",
			"## Models",
			"",
			"- Size: M",
			"- Implementer: Claude Code, claude-opus-5-6, high effort",
		].join("\r\n");
		const pull = { number: 3, body };
		const writes = onGitHub(s.repo, [pull]);
		try {
			const first = await quest("--root", s.repo, "review");
			expect(first.stderr).toBe("");
			expect(first.code).toBe(0);
			expect(first.stdout).toContain("record https://github.com/acme/widget/pull/3\n");
			const head = git(s.repo, "rev-parse", "HEAD");
			const base = git(s.repo, "rev-parse", "origin/main");
			// The head carries a status saying it has not passed, which the land gate reads.
			expect(writes.statuses).toEqual([
				{
					sha: head,
					state: "failure",
					context: "quest review",
					description: "Review: findings open",
					target_url: `https://github.com/acme/widget/compare/${base}...${head}`,
				},
			]);
			const run = {
				authorAccess: "write",
				changedCodeowners: false,
				changedGithub: false,
				changedRules: false,
				repository: "acme/widget",
				number: 3,
				base: { ref: "main", sha: base },
				rulesVersion: "dev",
				level: "M",
			};
			// The body's `## Models` record sizes the PR M (level M: Opus high and Astra medium).
			const claudeSession: string = writes.posts[0]!.runs[0]!.rounds[0]!.session;
			const opus = {
				harness: "claude",
				model: "claude-opus-5-6",
				effort: "high",
				seat: "pick",
				session: claudeSession,
			};
			const astra = { harness: "codex", model: "gpt-6.3-astra", effort: "medium" };
			const raised = {
				round: 1,
				score: 8,
				rationale: "Lands once the off-by-one is fixed.",
				findings: [{ path: "src/lib.ts", start: 2, end: 2, severity: "high", title: "Off by one", body: FINDING.body }],
				notes: [],
			};
			expect(writes.posts).toEqual([
				{
					repositoryId: 3001,
					runs: [
						{
							...run,
							head,
							outcome: "findings open",
							// Both GitHub IDs refer to the status the run set before posting.
							order: 1,
							status: "SC_1",
							rounds: [
								{ ...opus, ...raised },
								{ ...astra, seat: "second", session: "thread-1", ...raised },
							],
						},
					],
					outcomes: [],
				},
			]);

			// The next round settles that finding from the responses, naming it by the round that raised it.
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "fix");
			write(s.repo, ".tmp/responses.md", "1. See the guard.\n2. See the test.\n");
			stubEnv("FAKE_DISPOSITION", "refuted");
			stubEnv(
				"FAKE_REPLY",
				JSON.stringify({
					score: 8,
					rationale: "Fixes #3.",
					recommendation: null,
					findings: [{ ...FINDING, line: null, title: "Still off" }],
				}),
			);
			const second = await quest(
				"--root",
				s.repo,
				"review",
				"--responses",
				join(s.repo, ".tmp", "responses.md"),
				"--json",
			);
			expect(second.code, second.stderr).toBe(0);
			const secondOut = JSON.parse(second.stdout);
			expect(secondOut.record).toEqual({ url: "https://github.com/acme/widget/pull/3" });
			const secondSession: string = secondOut.rounds[0].session;
			// Each round starts a fresh session.
			expect(secondSession).not.toBe(claudeSession);
			const kept = git(s.repo, "rev-parse", "HEAD");
			const again = {
				round: 2,
				score: 8,
				rationale: "Fixes #3.",
				findings: [
					{
						path: "src/lib.ts",
						start: null,
						end: null,
						severity: "high",
						title: "Still off",
						body: FINDING.body,
					},
				],
				notes: [],
			};
			// Opus settles Astra's finding too, so Astra does not run again.
			const secondRounds = [{ ...opus, ...again, session: secondSession }];
			const refuted = (harness: string, session: string) => ({
				repository: "acme/widget",
				number: 3,
				harness,
				session,
				round: 1,
				finding: 1,
				outcome: "refuted",
				reason: "Checked against the head.",
			});
			expect(writes.posts[1]).toEqual({
				repositoryId: 3001,
				runs: [
					{
						...run,
						head: kept,
						outcome: "findings open",
						order: 2,
						status: "SC_2",
						unneeded: astra,
						rounds: secondRounds,
					},
				],
				outcomes: [refuted("claude", claudeSession), refuted("codex", "thread-1")],
			});

			// The maintainer accepts the finding the reviewer keeps: no reviewer runs, and the head passes.
			const responses = join(s.repo, ".tmp", "responses.md");
			const refused = await accept(s.repo, "Kept.", "--responses", responses);
			expect(refused.code).toBe(2);
			const calls = s.calls().length;
			// A token that cannot push records no acceptance, so nothing is posted and the run fails.
			writes.pushAccess["acme/widget"] = false;
			const github = globalThis.fetch;
			stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
				const path = new URL(input).pathname;
				if (path.includes("/statuses/")) return new Response('{"message":"Not Found"}', { status: 404 });
				return github(input, init);
			});
			const unpushed = await accept(s.repo, "Fine.");
			expect(unpushed.code).toBe(1);
			expect(unpushed.stdout).toContain("\nnext stop: an acceptance counts only once a maintainer's token sets");
			expect(writes.posts).toHaveLength(2);
			// Nor does the branch remember its findings as accepted, which a later reviewer would then omit.
			expect(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")).not.toContain('"accepted"');
			writes.pushAccess["acme/widget"] = true;
			stubGlobal("fetch", github);
			const accepted = await accept(s.repo, "  It pings  no one. ");
			expect(accepted.code, accepted.stderr).toBe(0);
			expect(s.calls()).toHaveLength(calls);
			expect(accepted.stdout).toContain(
				"\naccepted round 2 of this head, for the maintainer's reason; no reviewer ran\n",
			);
			expect(accepted.stdout).toMatch(/\nnext done: the maintainer accepted the findings left open on this head\n$/);
			expect(writes.statuses.at(-1)).toMatchObject({
				sha: kept,
				state: "success",
				description: "Review: findings accepted",
			});
			// The accepted round is posted again as the run's, its finding left to later work for the maintainer's reason.
			expect(writes.posts[2]).toEqual({
				repositoryId: 3001,
				runs: [
					{
						...run,
						head: kept,
						outcome: "findings accepted",
						acceptedBy: "maintainer",
						status: "SC_3",
						order: 3,
						unneeded: astra,
						rounds: secondRounds,
					},
				],
				outcomes: [
					{
						repository: "acme/widget",
						number: 3,
						harness: "claude",
						session: secondSession,
						round: 2,
						finding: 1,
						outcome: "deferred",
						reason: "It pings no one.",
					},
				],
			});
			// No run edits the body.
			expect(writes).toHaveLength(0);
			expect(pull.body).toBe(body);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("--size can size an ad hoc PR or raise a quest, but cannot lower an earlier review", async () => {
	const s = setup();
	const pull = { number: 11, body: "", branch: "feature" };
	const writes = onGitHub(s.repo, [pull]);
	const run = (size: string) => quest("--root", s.repo, "review", "--size", size, "--new");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	try {
		expect((await run("XS")).stdout).toStartWith("size XS --size\n");
		expect((await run("L")).stdout).toStartWith("size L --size\n");
		const lower = await run("XS");
		expect(lower.code).toBe(3);
		expect(lower.stderr).toContain("--size XS is below the review floor L from prior review level");
		expect(writes.statuses).toHaveLength(2);

		git(s.repo, "checkout", "-q", "main");
		write(s.repo, "quest/m0/small.md", "# [S] Small\n\n## Goal\n\nDo it.\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "plan");
		git(s.repo, "push", "-q", "origin", "main");
		pull.number = 12;
		pull.branch = "quest/m0/small";
		git(s.repo, "checkout", "-qb", pull.branch);
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "implement");
		pull.body = "## Models\n\n- Size: L";
		expect((await run("S")).stderr).toContain("floor L from ## Models");
		pull.body = "";
		const raised = await run("XL");
		expect(raised.code, raised.stderr).toBe(0);
		expect(raised.stdout).toStartWith("size XL --size\n");
		expect(raised.stdout).toContain("\nlevel XL\n");
	} finally {
		unstubAllGlobals();
	}
});

fakes("an agent needs explicit user direction to discard local findings, even before a PR opens", async () => {
	const s = setup("CODEX_THREAD_ID");
	const run = () => quest("--root", s.repo, "review", "--new");
	stubEnv("QUEST_USER_ASKED", undefined);
	expect((await run()).code).toBe(UNRECORDED);
	const calls = s.calls().length;
	const blocked = await run();
	expect(blocked.code).toBe(3);
	expect(blocked.stderr).toContain("--responses");
	expect(blocked.stderr).toContain("QUEST_USER_ASKED=1");
	expect(s.calls()).toHaveLength(calls);
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	expect((await run()).code).toBe(UNRECORDED);
	stubEnv("QUEST_USER_ASKED", undefined);
	expect((await run()).code).toBe(UNRECORDED);
});
