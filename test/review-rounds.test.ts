import { afterEach, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { passed } from "../packages/cli/src/review/record";
import { review } from "../packages/cli/src/review/review";
import { savedReview, sessionFile } from "../packages/cli/src/review/state";
import type { Round, Started } from "../packages/cli/src/review/types";
import { type PostedRound, parseReviews, type Size } from "../packages/core/src";
import { afk, agyFakes, asked, FINDING, fakes, git, quest, setup, without, write } from "./review-fakes";
import { codexReset, moveBase, onGitHub, reviewersOf } from "./review-shared";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
});

fakes("an unread seat cannot complete a review or save a round", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	const run = () => quest("--root", s.repo, "review", "--harness", "claude");
	try {
		for (const [result, diagnostic] of [
			[{ api_error_status: 403, result: "Permission denied" }, "403"],
			[{ result: "API Error: 403 permission_denied" }, "403"],
			[{ result: "Content policy violation" }, "provider refused"],
			[{ result: "Unknown slash command: /code-review" }, "slash command"],
			[{ result: "  " }, "no review output"],
		] as const) {
			stubEnv("FAKE_REVIEW_RESULT", JSON.stringify(result));
			const failed = await run();
			expect(failed.code, failed.stderr).toBe(1);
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
		for (const [verdict, reason] of [
			[{ reviewed: false, score: 9 }, "reviewed=false"],
			[{ reviewed: true, score: 0 }, "score=0 with no findings"],
		] as const) {
			stubEnv("FAKE_REPLY", JSON.stringify({ ...verdict, rationale: "Unread.", findings: [] }));
			const failed = await run();
			expect(failed.code, failed.stderr).toBe(1);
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

agyFakes("an explicit decline seats Neon and reports the skip in text and JSON", async () => {
	const s = setup(null);
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot\n review." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Ready.", findings: [] }));
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--new", ...args);
	const result = await run("--json");
	expect(result.code, result.stderr).toBe(0);
	const { rounds, skipped } = JSON.parse(result.stdout);
	expect(rounds.map((round: Round) => round.model)).toEqual(["gemini-4-neon", "claude-opus-5-6"]);
	expect(rounds.map((round: Round) => round.seat)).toEqual([undefined, "second"]);
	expect(skipped).toEqual([
		expect.objectContaining({
			harness: "codex",
			model: "gpt-6.3-astra",
			reason: "reviewed=false",
			detail: "Cannot review.",
		}),
	]);
	const text = await run();
	expect(text.stdout).toContain("skipped codex gpt-6.3-astra medium reviewed=false (Cannot review.)");
	stubEnv("FAKE_AGY_REPLY", JSON.stringify({ reviewed: false, rationale: "Backup declined." }));
	const failed = await run();
	expect(failed.code, failed.stderr).toBe(3);
	expect(failed.stderr).toContain("Cannot review.");
	expect(failed.stderr).toContain("Backup declined.");
});

fakes("Codex attests in the turn that sees the diff and an unread replacement cannot overwrite a pass", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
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
		const failed = await quest("--root", s.repo, "review", "--new", "--exclude-model", "gemini-4-neon");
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
		[{ reviewed: true, score: 0 }, "score=0 with no findings"],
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
	const writes = onGitHub(repo, [{ number: 7, body: "Fix.", author: { login: "stranger", association: "NONE" } }]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Looks good.", findings: [] }));
		const lone = await quest("--root", repo, "review", "--size", "M", "--harness", "claude");
		expect(lone.code, lone.stderr).toBe(0);
		expect(writes.statuses).toEqual([]);
		expect(writes.posts).toEqual([]);
		expect(lone.stdout).toContain("without --harness");
		const full = await quest("--root", repo, "review", "--size", "M");
		expect(full.code, full.stderr).toBe(0);
		const retry = await quest("--root", repo, "review", "--size", "M", "--harness", "claude");
		expect(retry.code, retry.stderr).toBe(0);
		expect(writes.statuses.map(({ state }) => state)).toEqual(["success"]);
		expect(writes.statuses.at(-1)?.description).toContain("security clear");
	} finally {
		unstubAllGlobals();
	}
});

fakes("a finding carried forward then fixed has an outcome on both posted rounds and counts once", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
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
		// Codex carries each seat's finding forward, superseding its posted copy and crediting Claude's to Claude.
		const [{ harness, session, round, findings }] = posts[1]!.runs[0]!.rounds as [PostedRound];
		expect(posts[1]!.outcomes).toMatchObject(
			["codex", "claude"].map((raiser, i) => ({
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
			{ harness: "codex", round: 2, finding: 1, outcome: "fixed" },
			{ harness: "codex", round: 2, finding: 2, outcome: "fixed" },
		]);
		expect(JSON.parse(third.stdout).tallies).toMatchObject([
			{ reviewer: "codex", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
			{ reviewer: "claude", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("--new with a lone clean seat defers superseding both posted seats until a full review", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	try {
		const first = await quest("--root", repo, "review", "--size", "M");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const fresh = await quest("--root", repo, "review", "--new", "--harness", "claude", "--json");
		expect(fresh.code, fresh.stderr).toBe(0);
		expect(posts).toHaveLength(1);
		const full = await quest("--root", repo, "review", "--size", "M");
		expect(full.code, full.stderr).toBe(0);
		expect(posts.map(({ runs }) => runs)).toMatchObject([
			[
				{
					number: 7,
					rounds: [
						{ harness: "codex", seat: "pick", round: 1, findings: [{ title: FINDING.title }] },
						{ harness: "claude", seat: "second", round: 1, findings: [{ title: FINDING.title }] },
					],
				},
			],
			[
				{
					number: 7,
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
			expect.objectContaining({ reviewer: "codex", findings: { high: 0, medium: 0, low: 0 }, fixed: 0 }),
		);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a base that moved on keeps the review track, which checks only what changed in a fresh turn", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	moveBase(s.repo, (dir) => write(dir, "notes.md", "new\n"));
	git(s.repo, "merge", "-q", "--no-edit", "origin/main");
	write(s.repo, "src/lib.ts", "export const average = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;\n");
	git(s.repo, "add", "src/lib.ts");
	git(s.repo, "commit", "-q", "-m", "Follow up after base merge");
	const round = await quest("--root", s.repo, "review");
	expect(round.stdout).toContain("round 2\n");
	const codex = s.calls().filter((call) => call.argv[0] === "exec");
	expect(codex.at(-1)!.argv.slice(0, 2)).toEqual(["exec", "--json"]);
	expect(codex.at(-1)!.argv).toContain("--output-schema");
});

fakes("a change to the applicable instructions starts a new session that weighs the responses", async () => {
	const s = setup();
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	moveBase(s.repo, (dir) => write(dir, "src/AGENTS.md", "BASE-SRC new rule\n"));

	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "Refuted: see src/lib.ts:1.\n");
	const round = await quest("--root", s.repo, "review", "--responses", responses);
	expect(round.code).toBe(0);
	expect(round.stdout).toContain("round 1\n");
	// The turn that judges comes after the seat's own.
	const review = s
		.calls()
		.filter((call) => call.argv[0] === "exec" && !call.stdin.includes("<peer-findings>"))
		.at(-1)!;
	expect(review.argv).toContain("--output-schema");
	expect(review.argv.find((arg) => arg.startsWith("developer_instructions="))).toContain("BASE-SRC new rule");
	expect(review.stdin).toContain("Refuted: see src/lib.ts:1.");
	// The new session is told the findings the responses answer, and settles them in its report.
	expect(review.stdin).toContain("1. high src/lib.ts:2 Off by one");
	expect(review.stdin).toContain("Settle each in `earlier`");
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
			"- Size: S",
			"- Implementer: Claude Code, claude-opus-5-6, high effort",
		].join("\r\n");
		const pull = { number: 7, body };
		const writes = onGitHub(s.repo, [pull]);
		try {
			const first = await quest("--root", s.repo, "review");
			expect(first.stderr).toBe("");
			expect(first.code).toBe(0);
			expect(first.stdout).toContain("record https://github.com/acme/widget/pull/7\n");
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
			const run = (round: number) => ({
				authorAccess: "write",
				changedCodeowners: false,
				changedGithub: false,
				changedRules: false,
				checkpoint: {
					round,
					locked: false,
					remaining: round === 2 ? 2 : 0,
					afkUnlocked: false,
					scores: { pick: 8, second: 8 },
				},
				repository: "acme/widget",
				number: 7,
				base: { ref: "main", sha: base },
				rulesVersion: "dev",
				level: "S",
			});
			// The body's `## Models` record sizes the PR S (level S: Astra low and Opus medium).
			const seat = {
				harness: "codex",
				model: "gpt-6.3-astra",
				effort: "low",
				seat: "pick",
				session: "thread-1",
			};
			const claudeSession: string = writes.posts[0]!.runs[0]!.rounds[1]!.session;
			const opus = {
				harness: "claude",
				model: "claude-opus-5-6",
				effort: "medium",
				seat: "second",
				session: claudeSession,
			};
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
							...run(1),
							disputes: [],
							head,
							outcome: "findings open",
							// Both GitHub IDs refer to the status the run set before posting.
							order: 1,
							status: "SC_1",
							rounds: [
								{ ...seat, ...raised },
								{ ...opus, ...raised },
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
			stubEnv("FAKE_REFUTATIONS", JSON.stringify({ 1: "See the guard.", 2: "See the test." }));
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
			expect(secondOut.record).toEqual({ url: "https://github.com/acme/widget/pull/7" });
			const secondSession: string = secondOut.rounds[0].session;
			expect(secondSession).toMatch(/^thread-[0-9a-f]+$/);
			expect(secondSession).not.toBe("thread-1");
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
			// Each seat starts a fresh session on the next head.
			const secondClaude: string = secondOut.rounds[1].session;
			const secondRounds = [
				{ ...seat, ...again, session: secondSession },
				{ ...opus, ...again, session: secondClaude },
			];
			const refuted = (harness: string, session: string) => ({
				repository: "acme/widget",
				number: 7,
				harness,
				session,
				round: 1,
				finding: 1,
				outcome: "refuted",
				reason: "Checked against the head.",
			});
			const disputes = [seat, opus].map(({ harness, session }, i) => ({
				roundId: `${harness}:${session}:1`,
				finding: 1,
				path: FINDING.file,
				start: FINDING.line,
				end: FINDING.line,
				title: FINDING.title,
				body: FINDING.body,
				writer: {
					refutation: i === 0 ? "See the guard." : "See the test.",
					reviewerReply: "Checked against the head.",
				},
				peer: null,
				ruling: null,
			}));
			expect(writes.posts[1]).toEqual({
				repositoryId: 3001,
				runs: [
					{
						...run(2),
						head: kept,
						outcome: "findings open",
						order: 2,
						status: "SC_2",
						rounds: secondRounds,
						disputes,
					},
				],
				outcomes: [refuted("codex", "thread-1"), refuted("claude", claudeSession)],
			});

			// The maintainer accepts the finding the reviewer keeps: no reviewer runs, and the head passes.
			const refused = await asked(
				"--root",
				s.repo,
				"review",
				"--accept",
				"Kept.",
				"--responses",
				join(s.repo, ".tmp", "responses.md"),
			);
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
			const unpushed = await asked("--root", s.repo, "review", "--accept", "Fine.");
			expect(unpushed.code).toBe(1);
			expect(unpushed.stdout).toContain("\nnext stop: an acceptance counts only once a maintainer's token sets");
			expect(writes.posts).toHaveLength(2);
			// Nor does the branch remember its findings as accepted, which a later reviewer would then omit.
			expect(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")).not.toContain('"accepted"');
			writes.pushAccess["acme/widget"] = true;
			stubGlobal("fetch", github);
			const accepted = await asked("--root", s.repo, "review", "--accept", "  It pings  no one. ");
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
						...run(2),
						head: kept,
						outcome: "findings accepted",
						acceptedBy: "maintainer",
						status: "SC_3",
						rounds: secondRounds,
						disputes,
					},
				],
				outcomes: [
					["codex", secondSession],
					["claude", secondClaude],
				].map(([harness, session]) => ({
					repository: "acme/widget",
					number: 7,
					harness,
					session,
					round: 2,
					finding: 1,
					outcome: "deferred",
					reason: "It pings no one.",
				})),
			});
			// No run edits the body.
			expect(writes).toHaveLength(0);
			expect(pull.body).toBe(body);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a level L seat that cannot run, without the backup, is an outage that stops the other seat", async () => {
	const s = setup();
	without(s, "agy");
	try {
		stubEnv("FAKE_FAILS", "gpt-6.3-astra");
		stubEnv("FAKE_LIMITED", "reset");
		const astra = await quest("--root", s.repo, "review", "--size", "L");
		expect(astra.stderr).toContain(
			`error: too few level L reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets ${codexReset})`,
		);
		expect(astra.code).toBe(3);
		// Opus is at its limit as the second while Sol's turn hangs: Sol is stopped, and the run fails.
		stubEnv("FAKE_FAILS", "claude-opus-5-6");
		const pid = join(s.bin, "..", "sol.pid");
		const ready = join(s.bin, "..", "sol-ready");
		execFileSync("mkfifo", [ready]);
		stubEnv("FAKE_HANG", pid);
		stubEnv("FAKE_HANG_CODEX", ready);
		const opus = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(opus.stderr).toContain("error: too few level L reviewers could run: claude-opus-5-6 high (");
		expect(opus.code).toBe(3);
		expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow(/ESRCH/);

		// If Sol cannot publish its marker, the review must fail and stop the waiting Claude.
		stubEnv("FAKE_HANG", join(s.bin, "..", "missing", "sol.pid"));
		const failed = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(failed.code, failed.stderr).toBe(1);
		expect(failed.stderr).toContain("codex failed");
	} finally {
		unstubAllGlobals();
	}
});

fakes("a branch's level holds for its work, and a later PR from a branch of the same name starts over", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const deps = (number: number) => ({
		env: process.env,
		queue: () => {},
		posting: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
	});
	const at = async (size: Size, number: number) =>
		(await review({ root: s.repo, size, fresh: true }, deps(number))).level;
	// A remainder PR reuses the branch's name, starting over from the base.
	const restart = (x: number) => {
		git(s.repo, "reset", "-q", "--hard", "origin/main");
		write(s.repo, "src/lib.ts", `export const x = ${x};\n`);
		git(s.repo, "commit", "-qam", "remainder");
	};
	expect(await at("L", 7)).toBe("L");
	// The same PR never reviews lower, nor does one that replaced it with the same commits.
	expect(await at("S", 7)).toBe("L");
	expect(await at("S", 8)).toBe("L");
	restart(3);
	expect(await at("S", 12)).toBe("S");
	expect(await at("XS", 12)).toBe("S");
	// A remainder PR drops the reviewers of the one before it, open findings included, rather than asking it to settle
	// them.
	stubEnv("FAKE_REPLY", undefined);
	restart(4);
	expect((await review({ root: s.repo, size: "L" }, deps(10))).rounds.map((r) => r.findings.length)).toEqual([1, 1]);
	restart(5);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const next = await review({ root: s.repo, size: "S" }, deps(11));
	expect(next.level).toBe("S");
	expect(next.rounds.map((r) => r.round)).toEqual([1, 1]);
	// The earlier PR's open findings left with its sessions, so the remainder passes on its own reviewers' word.
	expect(passed(next)).toBe(true);
});

fakes("a merged PR's review state belongs to no other PR, though the next head descends from it", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const merged = new Set<number>();
	const asked: number[] = [];
	const merge = async (pull: { number: number }) => {
		asked.push(pull.number);
		return merged.has(pull.number);
	};
	const at = async (size: Size, number: number) =>
		(
			await review(
				{ root: s.repo, size },
				{
					env: process.env,
					queue: () => {},
					posting: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
					merged: merge,
				},
			)
		).level;
	const common = join(s.repo, ".git");
	// Each PR here draws no exploration shift, so its level is its size and risk's.
	const pull = (number: number) => ({ repository: "acme/widget", repositoryId: 1, number });
	expect(await at("L", 7)).toBe("L");
	// The same PR never asks the forge, and one that replaced an unmerged PR continues its state.
	expect(asked).toEqual([]);
	expect(await at("S", 8)).toBe("L");
	expect(asked).toEqual([7]);
	const head = git(s.repo, "rev-parse", "HEAD");
	const base = git(s.repo, "rev-parse", "origin/main");
	const rounds = async (on: { repository: string; number: number } | undefined) =>
		(await savedReview(s.repo, common, "feature", head, base, on, merge)).rounds;
	expect(await rounds(pull(12))).not.toBeNull();
	// PR 8 merged, so a PR on the same head, which a squash merge leaves the base without, starts over.
	merged.add(8);
	expect(await rounds(pull(8))).not.toBeNull();
	expect(await rounds(pull(12))).toBeNull();
	// A reused branch with no PR yet is not the merged PR either, so its state starts over too.
	expect(await rounds(undefined)).toBeNull();
	const next = await review(
		{ root: s.repo, size: "S" },
		{
			env: process.env,
			queue: () => {},
			posting: async () => pull(12),
			merged: merge,
		},
	);
	expect(next.level).toBe("S");
	expect(next.rounds.map((r) => r.round)).toEqual([1, 1]);
	// A head the saved state cannot carry over to needs no forge lookup of its PR.
	asked.length = 0;
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 6;\n");
	git(s.repo, "commit", "-qam", "unrelated");
	expect(await at("S", 13)).toBe("S");
	expect(asked).toEqual([]);
});

fakes("an advisor's lookup of a merged PR follows any round's head, not only the last", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const pull = { repository: "acme/widget", repositoryId: 1, number: 7 };
	const run = () =>
		review({ root: s.repo, size: "S" }, { env: process.env, queue: () => {}, posting: async () => pull });
	await run();
	const first = git(s.repo, "rev-parse", "HEAD");
	write(s.repo, "src/lib.ts", "export const x = 8;\n");
	git(s.repo, "commit", "-qam", "second");
	await run();
	// A new PR on the branch's name that descends from the first reviewed head only.
	git(s.repo, "reset", "-q", "--hard", first);
	write(s.repo, "src/lib.ts", "export const x = 9;\n");
	git(s.repo, "commit", "-qam", "remainder");
	const head = git(s.repo, "rev-parse", "HEAD");
	const common = join(s.repo, ".git");
	const base = git(s.repo, "rev-parse", "origin/main");
	const saved = await savedReview(s.repo, common, "feature", head, base, { ...pull, number: 9 }, async () => true);
	expect(saved.rounds).toBeNull();
});

fakes(
	"before its PR opens, a branch keeps its level, and a later PR once the base holds its head starts over",
	async () => {
		const s = setup();
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		// A checkout's own build names its PR through `identify`; with none, no PR is open yet.
		const at = async (size: Size, number?: number) =>
			(
				await review(
					{ root: s.repo, size, fresh: true },
					{
						env: process.env,
						queue: () => {},
						...(number !== undefined && {
							identify: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
						}),
					},
				)
			).level;
		const rebase = (x: number) => {
			git(s.repo, "reset", "-q", "--hard", "origin/main");
			write(s.repo, "src/lib.ts", `export const x = ${x};\n`);
			git(s.repo, "commit", "-qam", "rebased");
		};
		expect(await at("L")).toBe("L");
		// Until a run names its PR, the branch is the work, rebased or not.
		rebase(3);
		expect(await at("S")).toBe("L");
		// The PR then opened claims it, and keeps it across a rebase.
		expect(await at("S", 7)).toBe("L");
		rebase(4);
		expect(await at("S", 7)).toBe("L");
		// Once that PR landed, as a merge keeping its head, a later PR from the branch's name starts over though its head
		// descends from the one reviewed.
		git(s.repo, "push", "-q", "origin", "HEAD:main");
		write(s.repo, "src/lib.ts", "export const x = 5;\n");
		git(s.repo, "commit", "-qam", "remainder");
		expect(await at("S", 8)).toBe("S");
	},
);

fakes("a PR claims the branch's state from before it opened only when its head continues it", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const at = async (size: Size, number?: number) =>
		(
			await review(
				{ root: s.repo, size, fresh: true },
				{
					env: process.env,
					queue: () => {},
					...(number !== undefined && {
						identify: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
					}),
				},
			)
		).level;
	expect(await at("L")).toBe("L");
	// The branch is rebased, or its name reused for unrelated work, before a PR opens: only its author can say which.
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 9;\n");
	git(s.repo, "commit", "-qam", "rebased");
	const deps = {
		env: process.env,
		queue: () => {},
		identify: async () => ({ repository: "acme/widget", repositoryId: 1, number: 7 }),
	};
	await expect(review({ root: s.repo, size: "S" }, deps)).rejects.toThrow(
		"the branch's review from before its PR opened is not one this head continues; pass --responses to continue it, or --new to start over",
	);
	// --responses continues it, holding its level.
	expect((await review({ root: s.repo, size: "S", responses: "Nothing was open.\n" }, deps)).level).toBe("L");
});

fakes("--new starts over from a branch's review the PR's head does not continue", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	expect((await review({ root: s.repo, size: "L" }, { env: process.env, queue: () => {} })).level).toBe("L");
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 9;\n");
	git(s.repo, "commit", "-qam", "unrelated");
	const deps = {
		env: process.env,
		queue: () => {},
		identify: async () => ({ repository: "acme/widget", repositoryId: 1, number: 7 }),
	};
	expect((await review({ root: s.repo, size: "S", fresh: true }, deps)).level).toBe("S");
});

fakes("a second seat's open findings send a --harness run back to a run of the level's reviewers", async () => {
	const s = setup();
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual([
		"reviewer codex gpt-6.3-astra medium",
		"reviewer claude claude-opus-5-6 high second",
	]);
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	// --harness codex settles Sol's pick, and no --harness reaches Opus's second seat.
	const alone = await quest("--root", s.repo, "review", "--size", "M", "--harness", "codex", "--responses", responses);
	expect(alone.code).toBe(2);
	expect(alone.stderr).toContain(
		"claude (second) still has findings to settle on this branch; settle them in a run of the level's reviewers, without --harness, with --responses, or pass --new to drop them",
	);
});

fakes(
	"level XL seats Astra and Opus, numbering findings across seats, and a smaller later head stays at XL",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
		try {
			const first = await quest("--root", s.repo, "review", "--size", "XL");
			expect(first.code, first.stderr).toBe(0);
			expect(reviewersOf(first.stdout)).toEqual([
				"reviewer codex gpt-6.3-astra high",
				"reviewer claude claude-opus-5-6 high second",
			]);
			// Each seat's finding numbers after the seats before it.
			for (const n of [1, 2]) expect(first.stdout).toContain(`\n${n}. high src/lib.ts:2 Off by one\n`);
			expect(writes.posts.at(-1)!.runs[0]!.rounds.map((round) => [round.harness, round.seat])).toEqual([
				["codex", "pick"],
				["claude", "second"],
			]);
			// A later head sized M is still level XL, which never lowers, so Codex settles Opus's finding by its number.
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "fix");
			write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
			const settled = await quest(
				"--root",
				s.repo,
				"review",
				"--size",
				"M",
				"--responses",
				join(s.repo, ".tmp", "responses.md"),
			);
			expect(settled.code, settled.stderr).toBe(0);
			expect(settled.stdout).toContain("\nlevel XL held\n");
			expect(reviewersOf(settled.stdout)).toEqual(["reviewer codex gpt-6.3-astra high"]);
			expect(settled.stdout).toContain("\n2. fixed high src/lib.ts:2 Off by one (raised by claude second)\n");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("too few models left to fill level XL's seats is an outage, which --harness runs past", async () => {
	const s = setup();
	without(s, "agy");
	// Without Codex or Neon, Opus alone cannot fill two seats.
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest("--root", s.repo, "review", "--size", "XL");
	expect(out.stderr).toContain(
		"error: too few level XL reviewers could run: gpt-6.3-astra high (codex is not logged in",
	);
	expect(out.code).toBe(3);
	// --harness runs one reviewer alone, which cannot certify the head.
	stubEnv("FAKE_FAILS", "claude");
	const alone = await quest("--root", s.repo, "review", "--size", "XL", "--harness", "codex", "--new");
	expect(alone.code, alone.stderr).toBe(0);
	expect(reviewersOf(alone.stdout)).toEqual(["reviewer codex gpt-6.3-astra high"]);
});

fakes("every PR reviews at its size, the same every round, under the level's floor", async () => {
	const s = setup();
	// The ended pilots drew acme/widget#5 a rung down.
	onGitHub(s.repo, [{ number: 5, body: "" }]);
	try {
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				score: 6,
				rationale: "Needs work.",
				findings: [FINDING],
			}),
		);
		const first = await quest("--root", s.repo, "review", "--size", "S");
		stubEnv("FAKE_REPLY", undefined);
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("\nlevel S\n\n");
		const seats = ["reviewer codex gpt-6.3-astra low", "reviewer claude claude-opus-5-6 medium second"];
		expect(reviewersOf(first.stdout)).toEqual(seats);
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
		const responses = join(s.repo, ".tmp", "responses.md");
		const again = await quest("--root", s.repo, "review", "--size", "S", "--json", "--responses", responses);
		expect(again.code, again.stderr).toBe(0);
		const later = JSON.parse(again.stdout);
		expect(later.level).toBe("S");
		expect(
			later.rounds.map((r: Round) => `reviewer ${r.reviewer} ${r.model} ${r.effort}${r.seat ? ` ${r.seat}` : ""}`),
		).toEqual(seats);
		// The floor holds a larger size's level whatever a later run's size.
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const large = await quest("--root", s.repo, "review", "--size", "XL", "--new");
		expect(large.code, large.stderr).toBe(0);
		expect(large.stdout).toContain("\nlevel XL\n\n");
		const held = await quest("--root", s.repo, "review", "--size", "XS", "--new");
		expect(held.code, held.stderr).toBe(0);
		expect(held.stdout).toContain("\nlevel XL held\n\n");
	} finally {
		unstubAllGlobals();
	}
});

fakes("accepting a level XL head's findings refuses a lower level's rounds", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	try {
		// Level S seats Sol and Opus like every level, so only its level shows it never reviewed at XL.
		const one = await quest("--root", s.repo, "review", "--size", "S");
		expect(one.code, one.stderr).toBe(0);
		const refused = await asked("--root", s.repo, "review", "--size", "XL", "--accept", "Fine.");
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level S");
		const same = await asked("--root", s.repo, "review", "--size", "S", "--accept", "Fine.");
		expect(same.code, same.stderr).toBe(0);
		expect(reviewersOf(same.stdout)).toEqual([
			"reviewer codex gpt-6.3-astra low",
			"reviewer claude claude-opus-5-6 medium second",
		]);
	} finally {
		unstubAllGlobals();
	}
});

/** A plan branch reviewed to its Round 3 design checkpoint, with helpers to run further rounds and refused turns. */
async function atCheckpoint() {
	const s = setup();
	const { repo } = s;
	// Plan branches lock at Round 3 directly (implementation writer PRs run the checkpoint advisor at Round 3).
	git(repo, "branch", "-m", "quest-plan/test");
	onGitHub(repo, [{ number: 7, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	stubEnv("FAKE_DISPOSITION", "open");
	const round = async (run: typeof quest, ...args: string[]) => {
		const result = await run("--root", repo, "review", "--responses", responses, "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		const { rounds, next } = JSON.parse(result.stdout);
		return { round: rounds[0].round as number, next: next as string };
	};
	// Refused before any reviewer runs.
	const refused = async (run: typeof quest, ...args: string[]) => {
		const before = s.calls().length;
		const result = await run("--root", repo, "review", ...args);
		expect(result.code).toBe(2);
		expect(s.calls()).toHaveLength(before);
		return result.stderr;
	};
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
	expect((await quest("--root", repo, "review")).code).toBe(0);
	stubEnv("FAKE_REPLY", undefined);
	expect((await round(quest)).next).toMatch(/^next respond: /);
	expect(await round(quest)).toMatchObject({ round: 3, next: expect.stringMatching(/^next decide: /) });
	return { repo, responses, round, refused };
}

fakes("a Round 3 checkpoint locks the branch and the user's pick unlocks only the next two rounds", async () => {
	const { responses, round, refused } = await atCheckpoint();
	// Refused turns leave the branch where it was, so the pick still continues it.
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 3 design checkpoint");
	await refused(quest, "--responses", responses, "--size", "L");
	await refused(quest, "--new");
	await refused(quest, "--accept", "Fine.");
	// Leaving the attestation set slides nothing past Round 5.
	expect(await round(asked)).toMatchObject({ round: 4, next: expect.stringMatching(/^next respond: /) });
	expect(await round(asked)).toMatchObject({ round: 5, next: expect.stringMatching(/^next decide: /) });
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 5 design checkpoint");
	expect(await round(asked)).toMatchObject({ round: 6, next: expect.stringMatching(/^next respond: /) });
	expect((await round(asked)).next).toMatch(/^next decide: /);
});

fakes("an attested --new at a checkpoint restarts only the sessions", async () => {
	const { repo, round } = await atCheckpoint();
	const fresh = await asked("--root", repo, "review", "--new", "--json");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(JSON.parse(fresh.stdout)).toMatchObject({
		rounds: [{ round: 1 }, { round: 1 }],
		next: expect.stringMatching(/^next respond: /),
	});
	expect((await round(quest)).round).toBe(2);
});

fakes("an AFK unlock runs the next two rounds once, never --accept, until the user's own unlock", async () => {
	const { responses, round, refused } = await atCheckpoint();
	expect(await refused(quest, "--responses", responses)).toContain("QUEST_AFK_UNLOCK=1, once");
	// Refused before it spends the unlock.
	expect(await refused(afk, "--accept", "Fine.")).toContain("--accept needs the user's explicit pick");
	expect(await round(afk)).toMatchObject({ round: 4, next: expect.stringMatching(/^next respond: /) });
	// Leaving it set slides nothing past Round 5, and the branch takes no second AFK unlock.
	expect(await round(afk)).toMatchObject({ round: 5, next: expect.stringMatching(/^next decide: /) });
	expect(await refused(afk, "--responses", responses)).toContain("QUEST_AFK_UNLOCK=1 already unlocked it once");
	await refused(afk, "--new");
	// The user's unlock gives the next lock an AFK unlock again.
	expect(await round(asked)).toMatchObject({ round: 6, next: expect.stringMatching(/^next respond: /) });
	expect((await round(quest)).next).toMatch(/^next decide: /);
	expect((await round(afk)).round).toBe(8);
});

fakes("an AFK --new preserves the checkpoint, yet the branch takes no second AFK unlock", async () => {
	const { repo, round, refused } = await atCheckpoint();
	const fresh = await afk("--root", repo, "review", "--new", "--json");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(JSON.parse(fresh.stdout)).toMatchObject({
		rounds: [{ round: 1 }, { round: 1 }],
	});
	expect(await round(quest)).toMatchObject({
		round: 2,
		next: expect.stringMatching(/^next decide: /),
	});
	expect(await refused(afk, "--new")).toContain("QUEST_AFK_UNLOCK=1 already unlocked it once");
});

fakes("an acceptance needs the user's attestation, and a clean Round 3 never locks", async () => {
	const s = setup();
	const { repo } = s;
	onGitHub(repo, [{ number: 7, body: "" }]);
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
		const before = s.calls().length;
		const unasked = await quest("--root", repo, "review", "--accept", "Fine.");
		expect(unasked.code).toBe(2);
		expect(unasked.stderr).toContain("--accept needs the user's explicit pick");
		expect(s.calls()).toHaveLength(before);
		stubEnv("FAKE_DISPOSITION", "open");
		expect((await quest("--root", repo, "review", "--responses", responses)).code).toBe(0);
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const clean = await quest("--root", repo, "review", "--responses", responses, "--json");
		expect(clean.code, clean.stderr).toBe(0);
		expect(JSON.parse(clean.stdout)).toMatchObject({
			// Claude left nothing open on this very head, so its round repeats.
			rounds: [{ round: 3 }, { round: 2, unchanged: true }],
			next: expect.stringMatching(/^next done: /),
		});
		// Unlocked, a later round needs no attestation.
		write(repo, "src/more.ts", "export const more = 1;\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "more");
		expect((await quest("--root", repo, "review")).code).toBe(0);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a reviewer's new session gains no rounds past the branch's checkpoint", async () => {
	const s = setup();
	const { repo } = s;
	git(repo, "branch", "-m", "quest-plan/test");
	onGitHub(repo, [{ number: 7, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	stubEnv("FAKE_DISPOSITION", "open");
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; next: string };
	};
	try {
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				score: 6,
				rationale: "Needs work.",
				findings: [FINDING],
			}),
		);
		await run();
		stubEnv("FAKE_REPLY", undefined);
		expect((await run("--responses", responses)).next).toMatch(/^next respond: /);
		// New base instructions start every seat's session over at its Round 1, yet this is the branch's third round.
		moveBase(repo, (dir) => write(dir, "AGENTS.md", "BASE-ROOT rule, revised\n"));
		const third = await run("--responses", responses);
		expect(third.rounds.map((round) => round.round)).toEqual(third.rounds.map(() => 1));
		expect(third.next).toMatch(/^next decide: /);
		expect((await quest("--root", repo, "review", "--responses", responses)).code).toBe(2);
	} finally {
		unstubAllGlobals();
	}
});

fakes("acceptance cannot attach a remote lock to older local rounds", async () => {
	const { repo } = setup();
	const github = onGitHub(repo, [{ number: 7, body: "" }]);
	try {
		expect((await quest("--root", repo, "review")).code).toBe(0);
		const fetching = globalThis.fetch;
		stubEnv("QUEST_INGEST_URL", "https://query.test");
		stubEnv("QUEST_QUERY_TOKEN", "reader");
		stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
			new URL(input).origin !== "https://query.test"
				? fetching(input, init)
				: new Response(
						JSON.stringify({
							run: "remote",
							level: "S",
							outcome: "findings open",
							seat: "pick",
							turn: "codex:remote:2",
							score: 7,
							findings: 1,
							high: [],
							rulings: [],
							open: [1],
							told: [],
							settled: [],
							checkpoint: JSON.stringify({
								round: 2,
								locked: true,
								remaining: 0,
								afkUnlocked: false,
								scores: { pick: 7 },
							}),
						}),
					),
		);
		const result = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(result.stderr).toContain("different reviewer turns");
		expect(github.posts).toHaveLength(1);
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"a passing writer review replays across diff-identical rebases and merges onto unrelated base commits",
	async () => {
		const s = setup();
		const { repo } = s;
		const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
		const source = git(repo, "rev-parse", "HEAD");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		try {
			const first = await quest("--root", repo, "review", "--json");
			expect(first.code, first.stderr).toBe(0);
			const callsAfterFirst = s.calls().length;
			expect(callsAfterFirst).toBeGreaterThan(0);

			// Advance origin/main with an unrelated file and rebase cleanly: the PR diff is identical.
			moveBase(repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
			git(repo, "fetch", "origin");
			git(repo, "rebase", "origin/main");
			const rebasedHead = git(repo, "rev-parse", "HEAD");
			const replay = await quest("--root", repo, "review", "--json");
			expect(replay.code, replay.stderr).toBe(0);
			const parsed = JSON.parse(replay.stdout) as { rounds: Round[]; next: string };
			expect(parsed.rounds.length).toBeGreaterThan(0);
			expect(parsed.rounds.every((r) => r.unchanged && r.head === source)).toBe(true);
			expect(posts[1]?.runs[0]).toMatchObject({
				head: rebasedHead,
				outcome: "passed",
				rounds: [],
				carried: { from: source },
			});
			expect(posts[1]?.runs[0]).not.toHaveProperty("order");
			expect(posts[1]?.runs[1]).not.toHaveProperty("order");
			expect(posts[1]?.runs[1]).toMatchObject({
				head: source,
				rounds: posts[0]!.runs[0]!.rounds,
			});
			expect(parsed.next).toMatch(/^next done: /);
			expect(s.calls()).toHaveLength(callsAfterFirst);

			// Merging another unrelated base commit also keeps the PR diff identical and replays without running reviewers.
			moveBase(repo, (dir) => write(dir, "unrelated-2.txt", "main moved again\n"));
			git(repo, "merge", "-q", "--no-edit", "origin/main");
			const mergedHead = git(repo, "rev-parse", "HEAD");
			const mergedReplay = await quest("--root", repo, "review");
			expect(mergedReplay.code, mergedReplay.stderr).toBe(0);
			expect(posts[2]?.runs[0]).toMatchObject({
				head: mergedHead,
				outcome: "passed",
				rounds: [],
				carried: { from: source },
			});
			expect(mergedReplay.stdout).toContain(`reviewed ${source} and found nothing; no reviewer ran`);
			expect(s.calls()).toHaveLength(callsAfterFirst);

			// A rebase onto a base commit that edits AGENTS.md invalidates the replay and runs reviewers.
			moveBase(repo, (dir) => write(dir, "AGENTS.md", "BASE-ROOT rule changed\n"));
			git(repo, "fetch", "origin");
			git(repo, "rebase", "origin/main");
			const afterRules = await quest("--root", repo, "review", "--json");
			expect(afterRules.code, afterRules.stderr).toBe(0);
			expect(s.calls().length).toBeGreaterThan(callsAfterFirst);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a contributor PR does not replay across a diff-identical rebase", async () => {
	const s = setup();
	const { repo } = s;
	onGitHub(repo, [{ number: 7, body: "Contributor fix.", author: { login: "stranger", association: "NONE" } }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		const callsAfterFirst = s.calls().length;
		expect(callsAfterFirst).toBeGreaterThan(0);

		moveBase(repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
		git(repo, "fetch", "origin");
		git(repo, "rebase", "origin/main");
		const afterRebase = await quest("--root", repo, "review", "--json");
		expect(afterRebase.code, afterRebase.stderr).toBe(0);
		const parsed = JSON.parse(afterRebase.stdout) as { rounds: Round[] };
		expect(parsed.rounds.some((r) => !r.unchanged)).toBe(true);
		expect(s.calls().length).toBeGreaterThan(callsAfterFirst);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a later Claude round skips the whole-change draw", async () => {
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Ready.", findings: [] }));
	const s = setup(null);
	const queued: Started[] = [];
	const run = () =>
		review(
			{ root: s.repo, size: "XL" },
			{
				env: process.env,
				queue: (session) => queued.push(session),
				posting: async () => ({
					repository: "acme/widget",
					repositoryId: 1,
					number: 1,
				}),
			},
		);
	await run();
	write(s.repo, "src/lib.ts", "export const x = 10;\n");
	git(s.repo, "commit", "-qam", "update");
	await run();
	expect(queued.filter((q) => q.harness === "claude").map((q) => q.routing?.experiments)).toEqual([
		{ "claude-ask": "A" },
		undefined,
	]);
});

const PASSING = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });

function commit(repo: string, text: string) {
	write(repo, "src/lib.ts", text);
	git(repo, "commit", "-qam", "edit");
}

agyFakes("a clean later Codex round passes a writer PR's head without starting Claude", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown };
	};
	const ran = ({ rounds }: { rounds: Round[] }) => rounds.map((each) => [each.reviewer, each.unchanged]);
	const both = [
		["codex", false],
		["claude", false],
	];
	const opus = { harness: "claude", model: "claude-opus-5-6", effort: "high" };
	const claudeCalls = () => s.calls().filter((call) => call.argv.includes("claude-opus-5-6")).length;
	const change = () => commit(repo, `// edit ${s.calls().length}\n`);
	stubEnv("FAKE_REPLY", PASSING);
	try {
		expect(await run()).toMatchObject({ rounds: [{ reviewer: "codex" }, { reviewer: "claude" }], unneeded: null });
		for (const size of ["M", "XS", "S"]) {
			change();
			const before = claudeCalls();
			const later = await run("--size", size);
			expect(ran(later)).toEqual([["codex", false]]);
			expect(later.unneeded).toEqual({ ...opus, seat: "second" });
			expect(claudeCalls()).toBe(before);
			const head = git(repo, "rev-parse", "HEAD");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const post = posts.at(-1)!;
			expect(() => parseReviews(post)).not.toThrow();
			expect(post.runs[0]).toMatchObject({ head, outcome: "passed", unneeded: opus, rounds: [{ harness: "codex" }] });
		}
		const plain = await quest("--root", repo, "review", "--size", "S");
		expect(plain.stdout).toContain("\nnot needed claude claude-opus-5-6 high second (codex left no finding open)\n");

		// One open finding brings Claude in, and only it settling the finding again leaves Claude out.
		change();
		stubEnv(
			"FAKE_CODEX_REPLY",
			JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }),
		);
		expect(ran(await run("--size", "S"))).toEqual(both);
		expect(statuses.at(-1)?.state).toBe("failure");
		stubEnv("FAKE_CODEX_REPLY", undefined);
		change();
		write(repo, ".tmp/responses.md", "1. Fixed.\n");
		expect(ran(await run("--size", "S", "--responses", join(repo, ".tmp/responses.md")))).toEqual([["codex", false]]);
		expect(statuses.at(-1)?.state).toBe("success");

		// A clean Neon round in Codex's place still runs Claude.
		change();
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot review." }));
		expect(ran(await run("--size", "S"))).toEqual([
			["agy", false],
			["claude", false],
		]);
		stubEnv("FAKE_CODEX_REPLY", undefined);
		// So does a round that starts a new session: a new Codex seat's, --new's, or a level's with another effort.
		for (const args of [
			["--size", "S"],
			["--new", "--size", "S"],
			["--size", "XL"],
		]) {
			change();
			expect(ran(await run(...args))).toEqual(both);
		}
		// Rounds Codex ran alone in a session that never reviewed beside Claude are no Round 1.
		change();
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot review." }));
		expect((await run("--new", "--size", "S")).rounds[0]!.reviewer).toBe("agy");
		stubEnv("FAKE_CODEX_REPLY", undefined);
		change();
		await run("--size", "S", "--harness", "codex");
		change();
		expect(ran(await run("--size", "S"))).toEqual(both);
	} finally {
		unstubAllGlobals();
	}
});

agyFakes("a backup beside a new Codex session repeats its clean round without holding Codex up", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_FAILS", "claude");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const run = async (size: string) => {
		const result = await quest("--root", s.repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		const { rounds } = JSON.parse(result.stdout) as { rounds: Round[] };
		return rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	expect(await run("S")).toEqual([
		["codex", false],
		["agy", false],
	]);
	// M runs Codex at another effort, and Neon at the same one.
	expect(await run("M")).toEqual([
		["codex", false],
		["agy", true],
	]);
});

agyFakes("a clean later Codex round passes without the backup that last filled Claude's seat", async () => {
	const s = setup();
	const { repo } = s;
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_FAILS", "claude");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", "--size", "M", ...args);
		expect(result.code, result.stderr).toBe(0);
		const { rounds, unneeded } = JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown };
		return { ran: rounds.map((each) => [each.reviewer, each.unchanged]), unneeded };
	};
	const rebase = (text: string) => {
		moveBase(repo, (dir) => write(dir, "unrelated.txt", text));
		git(repo, "rebase", "-q", "origin/main");
	};
	const neon = { harness: "agy", model: "gemini-4-neon", effort: "medium", seat: "second" };
	expect((await run()).ran).toEqual([
		["codex", false],
		["agy", false],
	]);
	// The head Neon did review replays its round, on the same diff too.
	const replay = {
		ran: [
			["codex", true],
			["agy", true],
		],
		unneeded: null,
	};
	expect(await run()).toEqual(replay);
	rebase("one\n");
	expect(await run()).toEqual(replay);
	commit(repo, "// edit\n");
	const before = s.calls().length;
	expect(await run()).toEqual({ ran: [["codex", false]], unneeded: neon });
	expect(
		s
			.calls()
			.slice(before)
			.some((call) => call.argv.includes("claude-opus-5-6")),
	).toBe(false);
	expect(await run()).toEqual({ ran: [["codex", true]], unneeded: neon });
	rebase("two\n");
	expect(await run()).toEqual({ ran: [["codex", true]], unneeded: neon });
	// A finding Codex leaves open brings the second seat back, Claude first.
	commit(repo, "// another\n");
	stubEnv(
		"FAKE_CODEX_REPLY",
		JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }),
	);
	stubEnv("FAKE_LOGGED_OUT", undefined);
	expect((await run()).ran).toEqual([
		["codex", false],
		["claude", false],
	]);
});

fakes("a head Claude was not needed on keeps passing across retries, merges, and rebases", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASSING);
	const run = async (size: string) => {
		const result = await quest("--root", repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; next: string; unneeded: unknown };
	};
	try {
		await run("XS");
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "one\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		commit(repo, "// later\n");
		const source = git(repo, "rev-parse", "HEAD");
		await run("XS");
		const calls = s.calls().length;
		const replayed = async (size: string) => {
			const { rounds, next, unneeded } = await run(size);
			const head = git(repo, "rev-parse", "HEAD");
			expect(s.calls()).toHaveLength(calls);
			expect(rounds).toHaveLength(1);
			expect(rounds).toMatchObject([{ reviewer: "codex", head: source, unchanged: true }]);
			expect(unneeded).toMatchObject({ harness: "claude", seat: "second" });
			expect(next).toStartWith("next done: ");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const runs = posts.at(-1)!.runs;
			if (head !== source)
				expect(runs[0]).toMatchObject({ head, outcome: "passed", rounds: [], carried: { from: source } });
			expect(runs).toHaveLength(head === source ? 1 : 2);
			expect(runs.at(-1)).toMatchObject({ head: source, outcome: "passed", unneeded: { harness: "claude" } });
			expect(runs.at(-1)!.rounds.map((round) => round.harness)).toEqual(["codex"]);
		};
		for (const size of ["XS", "S", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "two\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		for (const size of ["S", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "three\n"));
		git(repo, "rebase", "-q", "origin/main");
		await replayed("S");
		// A rise to M starts new sessions, in which both reviewers read the same diff.
		expect((await run("M")).rounds).toMatchObject([{ unchanged: false }, { unchanged: false }]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a lone Codex round is no Round 1, and never lets an acceptance skip Claude", async () => {
	const { repo } = setup();
	const { statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	const codex = (...args: string[]) => quest("--root", repo, "review", "--size", "S", "--harness", "codex", ...args);
	const full = async () => {
		const result = await quest("--root", repo, "review", "--size", "S", "--json");
		expect(result.code, result.stderr).toBe(0);
		return (JSON.parse(result.stdout) as { rounds: Round[] }).rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	stubEnv("FAKE_REPLY", PASSING);
	try {
		// Claude reads the branch however many rounds Codex ran alone.
		expect((await codex()).stdout).toContain("next stop: run quest review without --harness");
		commit(repo, "// solo\n");
		expect((await codex()).code).toBe(0);
		expect(statuses).toHaveLength(0);
		expect(await full()).toEqual([
			["codex", true],
			["claude", false],
		]);
		expect(statuses.at(-1)).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });

		commit(repo, "// findings\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		expect((await codex()).code).toBe(0);
		const accepted = await asked("--root", repo, "review", "--size", "S", "--accept", "Fine.");
		expect(accepted.code).toBe(2);
		expect(accepted.stderr).toContain("needs its second reviewer's round before its findings are accepted");
		expect(statuses.at(-1)).not.toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });
	} finally {
		unstubAllGlobals();
	}
});

fakes("protected paths and changed base rules require Claude even after a clean M round", async () => {
	const { repo } = setup();
	onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASSING);
	const reviewers = async () => {
		const result = await quest("--root", repo, "review", "--size", "M", "--json");
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout).rounds.length;
	};
	try {
		expect(await reviewers()).toBe(2);
		for (const path of ["one", "two", ".github/actions/a/action.yml", ".github/workflows/a.yml"]) {
			if (path.includes("workflows")) git(repo, "rm", ".github/actions/a/action.yml");
			if (path === "two") moveBase(repo, (dir) => write(dir, "REVIEW.md", "Check this.\n"));
			write(repo, path, "change\n");
			git(repo, "add", "-A");
			git(repo, "commit", "-qm", "edit");
			expect(await reviewers()).toBe(path === "one" ? 1 : 2);
		}
	} finally {
		unstubAllGlobals();
	}
});
