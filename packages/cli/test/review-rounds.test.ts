import { afterEach, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "@kixel-ai/quest-core/doc";
import { type PostedRound, parseReviews } from "@kixel-ai/quest-core/reviews";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { passed } from "../src/review/record";
import { review } from "../src/review/review";
import { sessionFile } from "../src/review/state";
import type { ReviewFloor, Round, Tally } from "../src/review/types";
import { asked, FINDING, fakes, git, quest, reviewed, setup, write } from "./review-fakes";
import { codexReset, moveBase, onGitHub, reviewersOf } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("an unread seat cannot complete a review or save a round", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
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

fakes("an explicit decline seats Astra on a single seat and reports the skip in text and JSON", async () => {
	const s = setup(null);
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot\n review." }));
	stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: true, score: 9, rationale: "Ready.", findings: [] }));
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--size", "S", "--new", ...args);
	const result = await run("--json");
	expect(result.code, result.stderr).toBe(0);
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
	expect(text.stdout).toContain("skipped claude claude-opus-5-6 medium reviewed=false (Cannot review.)");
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
	const writes = onGitHub(repo, [{ number: 11, body: "Fix.", author: { login: "stranger", association: "NONE" } }]);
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
		expect(fresh.code, fresh.stderr).toBe(0);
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
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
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
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	moveBase(s.repo, (dir) => write(dir, "src/AGENTS.md", "BASE-SRC new rule\n"));

	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "Refuted: see src/lib.ts:1.\n");
	const round = await quest("--root", s.repo, "review", "--responses", responses);
	expect(round.code).toBe(0);
	expect(round.stdout).toContain("round 1\n");
	const review = reviewed(s.calls(), "claude").at(-1)!;
	expect(review.instructions).toContain("BASE-SRC new rule");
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
		const pull = { number: 11, body };
		const writes = onGitHub(s.repo, [pull]);
		try {
			const first = await quest("--root", s.repo, "review");
			expect(first.stderr).toBe("");
			expect(first.code).toBe(0);
			expect(first.stdout).toContain("record https://github.com/acme/widget/pull/11\n");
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
				number: 11,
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
			expect(secondOut.record).toEqual({ url: "https://github.com/acme/widget/pull/11" });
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
				number: 11,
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
						unneeded: astra,
						rounds: secondRounds,
					},
				],
				outcomes: [
					{
						repository: "acme/widget",
						number: 11,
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

fakes("a level L seat that cannot run is an outage that stops the other seat", async () => {
	const s = setup();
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
	const { posts, statuses } = onGitHub(s.repo, [{ number: 11, body: "" }]);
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

fakes("a finding on a stale dependent outside the diff holds the head while the second seat is skipped", async () => {
	const s = setup();
	const { statuses } = onGitHub(s.repo, [{ number: 11, body: "" }]);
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
		stubEnv("FAKE_REPLY", reply(stale));
		expect(await run()).toMatchObject([{ reviewer: "claude", findings: [stale] }]);
		expect(statuses.at(-1)!.state).toBe("failure");
		// Fixing the caller adds a file Codex has not read.
		write(s.repo, "src/caller.ts", "import { x } from './lib';\n");
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "fix the caller");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
		stubEnv("FAKE_REPLY", reply());
		expect(await run("--responses", join(s.repo, ".tmp/responses.md"))).toMatchObject([
			{ reviewer: "claude", earlier: { findings: [{ title: stale.title, disposition: "fixed" }] } },
			{ reviewer: "codex", findings: [] },
		]);
		expect(statuses.at(-1)!.state).toBe("success");
	} finally {
		unstubAllGlobals();
	}
});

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
		identify: async () => ({ repository: "acme/widget", repositoryId: 1, number: 11 }),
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
		identify: async () => ({ repository: "acme/widget", repositoryId: 1, number: 11 }),
	};
	expect((await review({ root: s.repo, size: "S", fresh: true }, deps)).level).toBe("S");
});

fakes("a second seat's open findings send a --harness run back to a run of the level's reviewers", async () => {
	const s = setup();
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual([
		"reviewer claude claude-opus-5-6 high",
		"reviewer codex gpt-6.3-astra medium second",
	]);
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	// --harness claude settles Opus's pick, and no --harness reaches Astra's second seat.
	const alone = await quest("--root", s.repo, "review", "--size", "M", "--harness", "claude", "--responses", responses);
	expect(alone.code).toBe(2);
	expect(alone.stderr).toContain(
		"codex (second) still has findings to settle on this branch; settle them in a run of the level's reviewers, without --harness, with --responses, or pass --new to drop them",
	);
});

fakes(
	"level XL seats Opus and Astra, numbering findings across seats, and a smaller later head stays at XL",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
		try {
			const first = await quest("--root", s.repo, "review", "--size", "XL");
			expect(first.code, first.stderr).toBe(0);
			expect(reviewersOf(first.stdout)).toEqual([
				"reviewer claude claude-opus-5-6 high",
				"reviewer codex gpt-6.3-astra high second",
			]);
			// Each seat's finding numbers after the seats before it.
			for (const n of [1, 2]) expect(first.stdout).toContain(`\n${n}. high src/lib.ts:2 Off by one\n`);
			expect(writes.posts.at(-1)!.runs[0]!.rounds.map((round) => [round.harness, round.seat])).toEqual([
				["claude", "pick"],
				["codex", "second"],
			]);
			// A later head sized M is still level XL, which never lowers, so Opus settles Astra's finding by its number.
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
			// Astra raised a finding, yet Opus settles it, so Astra does not read the fix.
			expect(reviewersOf(settled.stdout)).toEqual(["reviewer claude claude-opus-5-6 high"]);
			expect(settled.stdout).toContain("\nnot needed codex gpt-6.3-astra high second (");
			expect(settled.stdout).toContain("\n2. fixed high src/lib.ts:2 Off by one (raised by codex second)\n");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("too few models left to fill level XL's seats is an outage, which --harness runs past", async () => {
	const s = setup();
	// Without Codex, Opus alone cannot fill two seats.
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
		const seats = ["reviewer claude claude-opus-5-6 medium"];
		expect(reviewersOf(first.stdout)).toEqual(seats);
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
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
	onGitHub(s.repo, [{ number: 11, body: "" }]);
	try {
		// The lower level shows the head was never reviewed at XL.
		const one = await quest("--root", s.repo, "review", "--size", "S");
		expect(one.code, one.stderr).toBe(0);
		const refused = await asked("--root", s.repo, "review", "--size", "XL", "--accept", "Fine.");
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level S");
		const same = await asked("--root", s.repo, "review", "--size", "S", "--accept", "Fine.");
		expect(same.code, same.stderr).toBe(0);
		expect(reviewersOf(same.stdout)).toEqual(["reviewer claude claude-opus-5-6 medium"]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("open findings escalate once they stall, with no lock, until a writer comments", async () => {
	const { repo } = setup();
	const github = onGitHub(repo, [{ number: 11, body: "" }]);
	try {
		expect((await quest("--root", repo, "review")).code).toBe(0);
		write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n2. The fix is in src/lib.ts.\n");
		stubEnv("FAKE_DISPOSITION", "open");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [] }));
		for (const round of [2, 3, 4, 5, 6, 7]) {
			// The maintainer answers after round 4, so rounds 5 and 6 carry the findings twice again.
			if (round === 5)
				github.comments.push({
					body: "Keep going.",
					user: { login: "acme", type: "User" },
					author_association: "OWNER",
					created_at: new Date().toISOString(),
				});
			const stalled = [3, 4, 6, 7].includes(round);
			const result = await quest(
				...["--root", repo, "review", "--json", "--responses", join(repo, ".tmp", "responses.md")],
			);
			expect(result.code, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({
				rounds: [{ round, findings: [{}, {}] }],
				unneeded: { harness: "codex" },
				stalled,
				stallReason: stalled ? expect.stringContaining("stayed open") : null,
				next: expect.stringMatching(stalled ? /^next escalate: .*ask the maintainer/ : /^next respond: /),
			});
		}
		expect(github.statuses.every(({ state }) => state === "failure")).toBe(true);
		// An acceptance answers the stall too.
		const accepted = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		const after = await quest(
			...["--root", repo, "review", "--json", "--responses", join(repo, ".tmp", "responses.md")],
		);
		expect(after.code, after.stderr).toBe(0);
		expect(JSON.parse(after.stdout)).toMatchObject({ stalled: false, rounds: [{ findings: [{}, {}] }] });
	} finally {
		unstubAllGlobals();
	}
});

fakes("an acceptance needs the user's attestation", async () => {
	const s = setup();
	const { repo } = s;
	onGitHub(repo, [{ number: 11, body: "" }]);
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
			rounds: [{ reviewer: "claude", round: 3 }],
			unneeded: { harness: "codex" },
			next: expect.stringMatching(/^next done: /),
		});
		write(repo, "src/more.ts", "export const more = 1;\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "more");
		expect((await quest("--root", repo, "review")).code).toBe(0);
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"a passing writer review replays across diff-identical rebases and merges onto unrelated base commits",
	async () => {
		const s = setup();
		const { repo } = s;
		const { posts } = onGitHub(repo, [{ number: 11, body: "" }]);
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
	onGitHub(repo, [{ number: 11, body: "Contributor fix.", author: { login: "stranger", association: "NONE" } }]);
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

/** Review `repo` as acme/widget's PR `number`, by a writer unless told, and what the run seated and recorded. */
const pilot = async (
	repo: string,
	number: number,
	options: { size?: Size; fresh?: boolean; harness?: "claude"; accept?: string } = {},
	{ writer = true, floor }: { writer?: boolean; floor?: ReviewFloor } = {},
) => {
	const arms: unknown[] = [];
	const reviewed = await review(
		{ root: repo, ...options },
		{
			env: process.env,
			queue: ({ routing }) => arms.push(routing?.experiments),
			posting: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
			author: async () => ({ login: "acme", body: "", writer }),
			...(floor && { floor: async () => floor }),
		},
	);
	return { reviewed, seats: reviewed.rounds.map(({ reviewer }) => reviewer), arms };
};
const ARM_A = { "review-m-single-opus": "A" };
const ARM_B = { "review-m-single-opus": "B" };

fakes("the single-seat pilot seats Opus alone on its arm's M PRs, and records every enrolled round", async () => {
	stubEnv("FAKE_REPLY", PASSING);
	const { repo } = setup(null);
	// PR 1 draws the control and PR 7 the treatment.
	const control = await pilot(repo, 1);
	expect(control).toMatchObject({ seats: ["claude", "codex"], arms: [ARM_A, ARM_A] });

	const other = setup(null);
	const treated = await pilot(other.repo, 7);
	expect(treated).toMatchObject({ seats: ["claude"], arms: [ARM_B] });
	expect(treated.reviewed.partial).toBeUndefined();
	const [review] = reviewed(other.calls(), "claude");
	expect(review!.stdin.startsWith("/code-review high ")).toBe(true);
	commit(other.repo, "export const x = 10;\n");
	expect(await pilot(other.repo, 7)).toMatchObject({ seats: ["claude"], arms: [ARM_B] });
	// A resize leaves the pilot and seats the level's two.
	expect((await pilot(other.repo, 7, { size: "L" })).seats).toEqual(["claude", "codex"]);
});

fakes("the single-seat pilot enrolls no contributor, guarded, docs-only, or resized PR", async () => {
	stubEnv("FAKE_REPLY", JSON.stringify({ ...JSON.parse(PASSING), securityPass: "clear" }));
	const none = [undefined, undefined];
	expect(await pilot(setup(null).repo, 7, {}, { writer: false })).toMatchObject({
		seats: ["claude", "codex"],
		arms: none,
	});
	expect(await pilot(setup(null).repo, 7, { size: "L" })).toMatchObject({ seats: ["claude", "codex"], arms: none });
	expect(await pilot(setup(null).repo, 7, { size: "S" })).toMatchObject({ seats: ["claude"], arms: [undefined] });

	const guarded = setup(null);
	write(guarded.repo, ".github/workflows/ci.yml", "on: push\n");
	git(guarded.repo, "add", ".");
	git(guarded.repo, "commit", "-qm", "workflow");
	expect(await pilot(guarded.repo, 7)).toMatchObject({ seats: ["claude", "codex"], arms: none });

	const docs = setup(null);
	git(docs.repo, "reset", "-q", "--hard", "origin/main");
	write(docs.repo, "notes.md", "Notes.\n");
	git(docs.repo, "add", ".");
	git(docs.repo, "commit", "-qm", "docs");
	expect(await pilot(docs.repo, 1)).toMatchObject({ seats: ["claude"], arms: [undefined] });
});

fakes("a PR two seats reviewed on any host keeps both in the single-seat arm", async () => {
	stubEnv("FAKE_REPLY", PASSING);
	const elsewhere = { floor: { level: "M", twoSeats: true } } as const;
	const both = { seats: ["claude", "codex"], arms: [ARM_B, ARM_B] };
	const { repo } = setup(null);
	expect(await pilot(repo, 7, {}, elsewhere)).toMatchObject(both);
	// The host's own state remembers it, even through --new.
	expect(await pilot(repo, 7, { fresh: true })).toMatchObject(both);
	const single = { floor: { level: "M", twoSeats: false } } as const;
	expect(await pilot(setup(null).repo, 7, { size: "S" }, single)).toMatchObject({ seats: ["claude"], arms: [ARM_B] });
});

fakes("the single-seat arm falls back to Astra, and accepts its one reviewer's findings", async () => {
	stubEnv("QUEST_USER_ASKED", "1");
	const { repo } = setup(null);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Fix it.", findings: [FINDING] }));
	expect((await pilot(repo, 7)).seats).toEqual(["claude"]);
	const { reviewed: accepted } = await pilot(repo, 7, { accept: "Known." });
	expect(accepted.accepted).toBe("Known.");
	// The control's head needs its second reviewer, so a lone run's findings are not accepted.
	const lone = setup(null).repo;
	await pilot(lone, 1, { harness: "claude" });
	await expect(pilot(lone, 1, { accept: "Known." })).rejects.toThrow("needs its second reviewer's round");

	const out = setup(null).repo;
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("FAKE_FAILS", "claude");
	expect((await pilot(out, 7)).seats).toEqual(["codex"]);
});

const PASSING = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });

function commit(repo: string, text: string) {
	write(repo, "src/lib.ts", text);
	git(repo, "commit", "-qam", "edit");
}

fakes("a later round passes a writer PR's head without the second seat until a new session needs it", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 11, body: "" }]);
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown };
	};
	const ran = ({ rounds }: { rounds: Round[] }) => rounds.map((each) => [each.reviewer, each.unchanged]);
	const both = [
		["claude", false],
		["codex", false],
	];
	const astra = { harness: "codex", model: "gpt-6.3-astra", effort: "medium" };
	const codexCalls = () => s.calls().filter((call) => call.argv[0] === "exec").length;
	const change = () => commit(repo, `// edit ${s.calls().length}\n`);
	stubEnv("FAKE_REPLY", PASSING);
	try {
		expect(await run()).toMatchObject({ rounds: [{ reviewer: "claude" }, { reviewer: "codex" }], unneeded: null });
		for (const size of ["M", "XS", "S"]) {
			change();
			const before = codexCalls();
			const later = await run("--size", size);
			expect(ran(later)).toEqual([["claude", false]]);
			expect(later.unneeded).toEqual({ ...astra, seat: "second" });
			expect(codexCalls()).toBe(before);
			const head = git(repo, "rev-parse", "HEAD");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const post = posts.at(-1)!;
			expect(() => parseReviews(post)).not.toThrow();
			expect(post.runs[0]).toMatchObject({ head, outcome: "passed", unneeded: astra, rounds: [{ harness: "claude" }] });
		}
		const plain = await quest("--root", repo, "review", "--size", "S");
		expect(plain.stdout).toContain(
			"\nnot needed codex gpt-6.3-astra medium second (it reviewed these files in an earlier round, the change has touched no new file since, and the first reviewer settles any finding it left open)\n",
		);

		// Claude alone holds the head on its own finding, then passes the fix.
		change();
		stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }));
		expect(ran(await run())).toEqual([["claude", false]]);
		expect(statuses.at(-1)?.state).toBe("failure");
		stubEnv("FAKE_REPLY", PASSING);
		change();
		write(repo, ".tmp/responses.md", "1. Fixed.\n");
		expect(ran(await run("--responses", join(repo, ".tmp/responses.md")))).toEqual([["claude", false]]);
		expect(statuses.at(-1)?.state).toBe("success");

		// XL seats Codex at another effort, which reads the whole change, and --new drops its round.
		change();
		expect(ran(await run("--size", "XL"))).toEqual(both);
		change();
		expect(ran(await run("--new"))).toEqual(both);
	} finally {
		unstubAllGlobals();
	}
});

fakes("Claude repeats its clean round beside a new Codex session without holding it up", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", PASSING);
	const run = async (size: string) => {
		const result = await quest("--root", s.repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		const { rounds } = JSON.parse(result.stdout) as { rounds: Round[] };
		return rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	expect(await run("M")).toEqual([
		["claude", false],
		["codex", false],
	]);
	// XL runs Codex at another effort, and Opus at the same one.
	expect(await run("XL")).toEqual([
		["claude", true],
		["codex", false],
	]);
});

fakes("a head Codex was not needed on keeps passing across retries, merges, and rebases", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", PASSING);
	const run = async (size: string) => {
		const result = await quest("--root", repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; next: string; unneeded: unknown };
	};
	try {
		await run("M");
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "one\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		commit(repo, "// later\n");
		const source = git(repo, "rev-parse", "HEAD");
		await run("M");
		const calls = s.calls().length;
		const replayed = async (size: string) => {
			const { rounds, next, unneeded } = await run(size);
			const head = git(repo, "rev-parse", "HEAD");
			expect(s.calls()).toHaveLength(calls);
			expect(rounds).toHaveLength(1);
			expect(rounds).toMatchObject([{ reviewer: "claude", head: source, unchanged: true }]);
			expect(unneeded).toMatchObject({ harness: "codex", seat: "second" });
			expect(next).toStartWith("next done: ");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const runs = posts.at(-1)!.runs;
			if (head !== source)
				expect(runs[0]).toMatchObject({ head, outcome: "passed", rounds: [], carried: { from: source } });
			expect(runs).toHaveLength(head === source ? 1 : 2);
			expect(runs.at(-1)).toMatchObject({ head: source, outcome: "passed", unneeded: { harness: "codex" } });
			expect(runs.at(-1)!.rounds.map((round) => round.harness)).toEqual(["claude"]);
		};
		for (const size of ["M", "XS", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "two\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		for (const size of ["S", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "three\n"));
		git(repo, "rebase", "-q", "origin/main");
		await replayed("S");
		// A rise to XL seats Codex at another effort, which reads the head.
		expect((await run("XL")).rounds).toMatchObject([
			{ reviewer: "claude", unchanged: false },
			{ reviewer: "codex", unchanged: false },
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a lone Claude round is no Round 1, and never lets an acceptance skip Codex", async () => {
	const { repo } = setup();
	const { statuses } = onGitHub(repo, [{ number: 11, body: "" }]);
	const claude = (...args: string[]) => quest("--root", repo, "review", "--size", "M", "--harness", "claude", ...args);
	const full = async () => {
		const result = await quest("--root", repo, "review", "--size", "M", "--json");
		expect(result.code, result.stderr).toBe(0);
		return (JSON.parse(result.stdout) as { rounds: Round[] }).rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	stubEnv("FAKE_REPLY", PASSING);
	try {
		// Codex reads the branch however many rounds Claude ran alone.
		expect((await claude()).stdout).toContain("next stop: run quest review without --harness");
		commit(repo, "// solo\n");
		expect((await claude()).code).toBe(0);
		expect(statuses).toHaveLength(0);
		expect(await full()).toEqual([
			["claude", true],
			["codex", false],
		]);
		expect(statuses.at(-1)).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });

		commit(repo, "// findings\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		expect((await claude()).code).toBe(0);
		const accepted = await asked("--root", repo, "review", "--size", "M", "--accept", "Fine.");
		expect(accepted.code).toBe(2);
		expect(accepted.stderr).toContain("needs its second reviewer's round before its findings are accepted");
		expect(statuses.at(-1)).not.toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"protected paths and changed base rules require Codex even after a clean M round, as does a new file",
	async () => {
		const { repo } = setup();
		onGitHub(repo, [{ number: 11, body: "" }]);
		stubEnv("FAKE_REPLY", PASSING);
		const reviewers = async () => {
			const result = await quest("--root", repo, "review", "--size", "M", "--json");
			expect(result.code, result.stderr).toBe(0);
			return JSON.parse(result.stdout).rounds.length;
		};
		const LIB = "src/lib.ts";
		try {
			expect(await reviewers()).toBe(2);
			for (const [path, seats, before] of [
				// Both seats were clean, yet the changed diff still runs one.
				[LIB, 1],
				["new", 2],
				["new", 1],
				// Moving the base brings in a file the change does not touch.
				[LIB, 1, () => moveBase(repo, (dir) => write(dir, "unrelated.txt", "x\n"))],
				[LIB, 2, () => moveBase(repo, (dir) => write(dir, "REVIEW.md", "Check this.\n"))],
				[".github/actions/a/action.yml", 2],
				[LIB, 2],
				[".github/workflows/a.yml", 2, () => git(repo, "rm", "-q", ".github/actions/a/action.yml")],
				["CODEOWNERS", 2, () => git(repo, "rm", "-q", ".github/workflows/a.yml")],
				[LIB, 2],
				[LIB, 1, () => git(repo, "rm", "-q", "CODEOWNERS")],
			] as [string, number, (() => void)?][]) {
				before?.();
				if (git(repo, "rev-list", "--count", "HEAD..origin/main") !== "0")
					git(repo, "merge", "-q", "--no-edit", "origin/main");
				write(repo, path, `change ${git(repo, "rev-parse", "HEAD")}\n`);
				git(repo, "add", "-A");
				git(repo, "commit", "-qm", "edit");
				expect(await reviewers(), path).toBe(seats);
			}
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a second seat with findings sits out while the first carries and settles them, until a new file", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 11, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown; tallies: Tally[] };
	};
	const by = { raised: { reviewer: "codex", seat: "second" } };
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv(
		"FAKE_CODEX_REPLY",
		JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }),
	);
	try {
		expect((await run()).rounds).toMatchObject([{ findings: [] }, { reviewer: "codex", findings: [{}] }]);
		stubEnv("FAKE_CODEX_REPLY", undefined);

		// Claude carries Codex's finding twice, which stays the only one open.
		stubEnv("FAKE_DISPOSITION", "open");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [] }));
		write(repo, ".tmp/responses.md", "1. Fixed.\n");
		for (const text of ["// two\n", "// three\n"]) {
			commit(repo, text);
			const carried = await run("--responses", responses);
			expect(carried.rounds).toMatchObject([
				{ reviewer: "claude", findings: [{ carries: 1, ...by }], earlier: { findings: [{ number: 1, ...by }] } },
			]);
			expect(carried.rounds[0]!.earlier!.findings).toHaveLength(1);
			expect(carried.unneeded).toMatchObject({ harness: "codex", seat: "second" });
			expect(statuses.at(-1)!.state).toBe("failure");
		}

		// An acceptance needs no round of the seat that sat out.
		const saved = readFileSync(sessionFile(join(repo, ".git"), "feature"), "utf8");
		const accepted = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(statuses.at(-1)).toMatchObject({ state: "success", description: "Review: findings accepted" });
		expect(posts.at(-1)!.runs[0]).toMatchObject({ rounds: [{ harness: "claude" }], unneeded: { harness: "codex" } });
		writeFileSync(sessionFile(join(repo, ".git"), "feature"), saved);

		stubEnv("FAKE_REPLY", PASSING);
		stubEnv("FAKE_DISPOSITION", "fixed");
		commit(repo, "// four\n");
		const fixed = await run("--responses", responses);
		expect(fixed.rounds).toMatchObject([{ reviewer: "claude", findings: [] }]);
		expect(fixed.tallies.find(({ reviewer }) => reviewer === "codex")).toMatchObject({
			rounds: 1,
			findings: { high: 1 },
			fixed: 1,
		});

		// A clean repeat and a new file reopen nothing, and the file brings Codex back.
		expect((await run()).rounds).toMatchObject([{ reviewer: "claude", unchanged: true }]);
		write(repo, "src/more.ts", "export const more = 1;\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "more");
		const back = await run();
		expect(back.unneeded).toBeNull();
		expect(back.rounds).toMatchObject([
			{ reviewer: "claude", findings: [], earlier: { findings: [] } },
			{ reviewer: "codex", round: 2, findings: [], earlier: { findings: [] } },
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a guarded PR's second seat runs every round, findings or none", async () => {
	const { repo } = setup();
	onGitHub(repo, [{ number: 11, body: "" }]);
	write(repo, ".github/workflows/a.yml", "name: a\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "workflow");
	write(repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	try {
		const first = await quest("--root", repo, "review");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_REPLY", PASSING);
		for (const args of [["--responses", join(repo, ".tmp", "responses.md")], []]) {
			commit(repo, `// ${args.length}\n`);
			const later = await quest("--root", repo, "review", ...args);
			expect(later.code, later.stderr).toBe(0);
			expect(reviewersOf(later.stdout)).toHaveLength(2);
		}
	} finally {
		unstubAllGlobals();
	}
});

fakes("a PR of quests or Markdown alone seats Opus at its level's effort, unless it steers agents", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 11, body: "" }]);
	const opus = "reviewer claude claude-opus-5-6 high";
	const both = [opus, "reviewer codex gpt-6.3-astra medium second"];
	const run = async (path: string, ...args: string[]) => {
		git(repo, "reset", "-q", "--hard", "origin/main");
		for (const each of ["docs/guide.md", path]) write(repo, each, "# [L] New\n\n## Goal\n\nNew.\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", path);
		const result = await quest("--root", repo, "review", "--new", ...args);
		expect(result.code, result.stderr).toBe(0);
		return reviewersOf(result.stdout);
	};
	try {
		expect(await run("docs/OTHER.MD")).toEqual([opus]);
		// The lone seat is all its level needs, to accept or to pass.
		const accepted = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		stubEnv("FAKE_REPLY", PASSING);
		for (const path of ["AGENTS.md", "docs/REVIEW.md", ".claude/skills/a/notes.md", "src/lib.ts"])
			expect(await run(path), path).toEqual(both);
		expect(await run(".github/workflows/a.md")).toEqual(both);
		// A plan still lifts the level, and Astra covers an Opus that cannot run.
		expect(await run("quest/m0/new.md")).toEqual([opus]);
		expect(posts.at(-1)!.runs[0]).toMatchObject({ level: "L", outcome: "passed", rounds: [{ seat: "pick" }] });
		stubEnv("FAKE_FAILS", "claude");
		stubEnv("FAKE_LOGGED_OUT", "1");
		expect(await run("docs/more.md")).toEqual(["reviewer codex gpt-6.3-astra medium"]);
	} finally {
		unstubAllGlobals();
	}
});
