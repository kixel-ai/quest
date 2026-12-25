import { afterEach, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PostedRound, Size } from "@kixel-ai/quest-core";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { passed } from "../src/review/record";
import { review } from "../src/review/review";
import { sessionFile } from "../src/review/state";
import type { Round } from "../src/review/types";
import { agyFakes, asked, FINDING, fakes, git, quest, setup, without, write } from "./review-fakes";
import { codexReset, moveBase, onGitHub } from "./review-shared";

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
	const review = s
		.calls()
		.filter((call) => call.argv[0] === "exec")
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
			"- Size: M",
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
			const run = {
				authorAccess: "write",
				changedCodeowners: false,
				changedGithub: false,
				changedRules: false,
				repository: "acme/widget",
				number: 7,
				base: { ref: "main", sha: base },
				rulesVersion: "dev",
				level: "M",
			};
			// The body's `## Models` record sizes the PR M (level M: Astra medium and Opus high).
			const seat = {
				harness: "codex",
				model: "gpt-6.3-astra",
				effort: "medium",
				seat: "pick",
				session: "thread-1",
			};
			const claudeSession: string = writes.posts[0]!.runs[0]!.rounds[1]!.session;
			const opus = {
				harness: "claude",
				model: "claude-opus-5-6",
				effort: "high",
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
							...run,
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
			expect(writes.posts[1]).toEqual({
				repositoryId: 3001,
				runs: [
					{
						...run,
						head: kept,
						outcome: "findings open",
						order: 2,
						status: "SC_2",
						rounds: secondRounds,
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
						...run,
						head: kept,
						outcome: "findings accepted",
						acceptedBy: "maintainer",
						status: "SC_3",
						rounds: secondRounds,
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
	expect(next.rounds.map((r) => r.round)).toEqual([1]);
	// The earlier PR's open findings left with its sessions, so the remainder passes on its own reviewer's word.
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
	// Each PR here draws no exploration shift, so its level is its size and risk's.
	const pull = (number: number) => ({ repository: "acme/widget", repositoryId: 1, number });
	expect(await at("L", 7)).toBe("L");
	// The same PR never asks the forge, and one that replaced an unmerged PR continues its state.
	expect(asked).toEqual([]);
	expect(await at("S", 8)).toBe("L");
	expect(asked).toEqual([7]);
	// PR 8 merged, so a PR on the same head, which a squash merge leaves the base without, starts over.
	merged.add(8);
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
	expect(next.rounds.map((r) => r.round)).toEqual([1]);
	// A head the saved state cannot carry over to needs no forge lookup of its PR.
	asked.length = 0;
	git(s.repo, "reset", "-q", "--hard", "origin/main");
	write(s.repo, "src/lib.ts", "export const x = 6;\n");
	git(s.repo, "commit", "-qam", "unrelated");
	expect(await at("S", 13)).toBe("S");
	expect(asked).toEqual([]);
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

fakes("a writer's XS or S PR passes on Claude alone, every round, until it touches a guarded path", async () => {
	const s = setup();
	const { posts, statuses } = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 10, rationale: "Ready.", findings: [] }));
	const run = async (size: Size) => {
		const result = await quest("--root", s.repo, "review", "--size", size, "--json");
		expect(result.code, result.stderr).toBe(0);
		const { rounds, next } = JSON.parse(result.stdout) as { rounds: Round[]; next: string };
		expect(next).toStartWith("next done: ");
		expect(statuses.at(-1)).toMatchObject({ sha: git(s.repo, "rev-parse", "HEAD"), state: "success" });
		return rounds.map((r) => [r.reviewer, r.effort, r.seat, r.unchanged]);
	};
	const commit = (path: string) => {
		write(s.repo, path, `change ${git(s.repo, "rev-parse", "HEAD")}\n`);
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "edit");
	};
	const alone = ["claude", "medium", undefined, false];
	try {
		expect(await run("XS")).toEqual([alone]);
		expect(posts.at(-1)!.runs[0]).toMatchObject({ level: "XS", outcome: "passed", rounds: [{ seat: "pick" }] });
		// A changed diff is read again after a clean round, and an unchanged one is not.
		commit("src/lib.ts");
		expect(await run("XS")).toEqual([alone]);
		expect(await run("XS")).toEqual([["claude", "medium", undefined, true]]);
		commit("src/other.ts");
		expect(await run("S")).toEqual([alone]);
		for (const path of [".github/workflows/a.yml", ".github/CODEOWNERS"]) {
			commit(path);
			expect(await run("S"), path).toEqual([alone, ["codex", "medium", "second", false]]);
			git(s.repo, "rm", "-q", path);
			git(s.repo, "commit", "-qm", "drop");
		}
		expect(await run("S")).toEqual([alone]);

		// Codex takes the lone seat when Claude cannot run.
		commit("src/lib.ts");
		stubEnv("FAKE_FAILS", "claude");
		stubEnv("FAKE_LOGGED_OUT", "1");
		expect(await run("S")).toEqual([["codex", "medium", undefined, false]]);
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"a finding on a stale dependent outside the diff holds the head while the clean second seat is skipped",
	async () => {
		const s = setup();
		const { statuses } = onGitHub(s.repo, [{ number: 7, body: "" }]);
		const reply = (...findings: object[]) => JSON.stringify({ reviewed: true, score: 6, rationale: "Read.", findings });
		const run = async (...args: string[]) => {
			const result = await quest("--root", s.repo, "review", "--json", ...args);
			expect(result.code, result.stderr).toBe(0);
			return (JSON.parse(result.stdout) as { rounds: Round[] }).rounds;
		};
		const stale = { ...FINDING, file: "src/caller.ts", line: 1, title: "Caller keeps the old contract" };
		try {
			stubEnv("FAKE_REPLY", reply());
			expect(await run()).toHaveLength(2);
			write(s.repo, "src/lib.ts", "export const x = 3;\n");
			git(s.repo, "commit", "-qam", "edit");
			stubEnv("FAKE_CODEX_REPLY", reply(stale));
			expect(await run()).toMatchObject([{ reviewer: "codex", findings: [stale] }]);
			expect(statuses.at(-1)!.state).toBe("failure");
			// Fixing the caller adds a file Claude has not read.
			write(s.repo, "src/caller.ts", "import { x } from './lib';\n");
			git(s.repo, "add", "-A");
			git(s.repo, "commit", "-qm", "fix the caller");
			write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
			stubEnv("FAKE_CODEX_REPLY", reply());
			expect(await run("--responses", join(s.repo, ".tmp/responses.md"))).toMatchObject([
				{ reviewer: "codex", earlier: { findings: [{ title: stale.title, disposition: "fixed" }] } },
				{ reviewer: "claude", findings: [] },
			]);
			expect(statuses.at(-1)!.state).toBe("success");
		} finally {
			unstubAllGlobals();
		}
	},
);
