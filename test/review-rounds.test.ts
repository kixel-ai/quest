import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect } from "bun:test";

import { ALWAYS_HIGH, type HighPath, type Size } from "../packages/core/src/core";
import { type Round, review, savedReview, sessionFile } from "../packages/cli/src/review";
import { passed } from "../packages/cli/src/review-record";
import { FINDING, at, asked, fakes, git, quest, setup, write } from "./review-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";
import { codexReset, OVERRIDDEN, onGitHub, riskFile, classifying, reviewersOf, moveBase } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("a finding carried forward then fixed has an outcome on both posted rounds and counts once", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	try {
		const first = await quest("--root", repo, "review");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_DISPOSITION", "open");
		const second = await quest("--root", repo, "review", "--responses", responses);
		expect(second.code, second.stderr).toBe(0);
		// Each seat's finding is carried forward, superseding its posted copy.
		expect(posts[1]?.outcomes).toMatchObject([
			{ harness: "codex", round: 1, finding: 1, outcome: "superseded" },
			{ harness: "claude", round: 1, finding: 1, outcome: "superseded" },
		]);
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const third = await quest("--root", repo, "review", "--responses", responses, "--json");
		expect(third.code, third.stderr).toBe(0);
		expect(posts[2]?.outcomes).toMatchObject([
			{ harness: "codex", round: 2, finding: 1, outcome: "fixed" },
			{ harness: "claude", round: 2, finding: 1, outcome: "fixed" },
		]);
		expect(JSON.parse(third.stdout).tallies).toMatchObject([
			{ reviewer: "codex", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
			{ reviewer: "claude", findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("--new supersedes both posted seats even when only the pick runs again", async () => {
	const { repo } = setup();
	const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
	try {
		const first = await quest("--root", repo, "review", "--size", "M");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const fresh = await quest("--root", repo, "review", "--new", "--harness", "claude", "--json");
		expect(fresh.code, fresh.stderr).toBe(0);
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
			[{ number: 7, rounds: [{ harness: "claude", seat: "pick", round: 1, findings: [] }] }],
		]);
		expect(posts[1]!.runs[0]!.rounds).toHaveLength(1);
		expect(posts[1]!.outcomes).toMatchObject(
			posts[0]!.runs[0]!.rounds.map(({ harness, session, round }) => ({
				harness,
				session,
				round,
				finding: 1,
				outcome: "superseded",
			})),
		);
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
	// The cross-check's turn comes after the seat's own.
	const [review, followUp] = s
		.calls()
		.filter((call) => call.argv[0] === "exec" && !call.stdin.includes("<peer-findings>"))
		.slice(-2);
	expect(review.argv[1]).toBe("review");
	expect(review.argv.find((arg) => arg.startsWith("developer_instructions="))).toContain("BASE-SRC new rule");
	expect(review.stdin).toContain("Refuted: see src/lib.ts:1.");
	// The new session is told the findings the responses answer, and settles them in its report.
	expect(review.stdin).toContain("1. high src/lib.ts:2 Off by one");
	expect(followUp.stdin).toContain("1. high src/lib.ts:2 Off by one");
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
			"- Implementer: Claude Code, claude-opus-5-5, high effort",
		].join("\r\n");
		const pull = { number: 7, body };
		const writes = onGitHub(s.repo, [pull]);
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
		try {
			const first = await quest("--root", s.repo, "review");
			expect(first.stderr).toBe(OVERRIDDEN);
			expect(first.code).toBe(0);
			expect(first.stdout).toContain("record https://github.com/acme/widget/pull/7\n");
			const head = git(s.repo, "rev-parse", "HEAD");
			const base = git(s.repo, "rev-parse", "origin/main");
			// Haiku classifies each head in a session of its own, which the run names.
			const classifierNow = () => {
				const classifier = at(s.calls(), "low").at(-1)!;
				const session = classifier.argv[classifier.argv.indexOf("--session-id") + 1];
				return { harness: "claude", model: "claude-haiku-5-5", effort: "low", session };
			};
			// The head carries a status saying it has not passed, which the land gate reads.
			expect(writes.statuses).toEqual([
				{
					sha: head,
					state: "failure",
					context: "quest review",
					description: "Risk medium, risk file none: findings open",
					target_url: `https://github.com/acme/widget/compare/${base}...${head}`,
				},
			]);
			const run = (classifier = classifierNow()) => ({
				repository: "acme/widget",
				number: 7,
				base: { ref: "main", sha: base },
				risk: {
					tier: "medium",
					reason: "It changes what the library returns.",
					classified: "medium",
					classifier,
					riskFile: "none",
				},
				rulesVersion: "dev",
			});
			// The body's `## Models` record sizes the PR S (level S on medium: Sol high and Opus medium).
			const seat = {
				harness: "codex",
				model: "gpt-6.2-sol",
				effort: "high",
				seat: "pick",
				session: "thread-1",
			};
			const claudeSession: string = writes.posts[0]!.runs[0]!.rounds[1]!.session;
			const opus = {
				harness: "claude",
				model: "claude-opus-5-5",
				effort: "medium",
				seat: "second",
				session: claudeSession,
			};
			const raised = {
				round: 1,
				score: 8,
				rationale: "Lands once the off-by-one is fixed.",
				findings: [{ path: "src/lib.ts", start: 2, end: 2, severity: "high", title: "Off by one" }],
			};
			expect(writes.posts).toEqual([
				{
					runs: [
						{
							...run(),
							head,
							outcome: "findings open",
							// Both GitHub IDs refer to the interim status the run set before posting.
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
			write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
			stubEnv("FAKE_DISPOSITION", "refuted");
			stubEnv(
				"FAKE_REPLY",
				JSON.stringify({
					score: 9,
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
				score: 9,
				rationale: "Fixes #3.",
				findings: [{ path: "src/lib.ts", start: null, end: null, severity: "high", title: "Still off" }],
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
				runs: [
					{ ...run(), head: kept, outcome: "findings open", order: 2, status: "SC_2", rounds: secondRounds },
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
			const github = globalThis.fetch;
			stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
				const path = new URL(input).pathname;
				if (path.includes("/statuses/")) return new Response('{"message":"Not Found"}', { status: 404 });
				const response = await github(input, init);
				if (path !== "/repos/acme/widget") return response;
				return new Response(
					JSON.stringify({ ...((await response.json()) as object), permissions: { push: false } }),
				);
			});
			const unpushed = await asked("--root", s.repo, "review", "--accept", "Fine.");
			expect(unpushed.code).toBe(1);
			expect(unpushed.stdout).toContain("\nnext stop: an acceptance counts only once a maintainer's token sets");
			expect(writes.posts).toHaveLength(2);
			// Nor does the branch remember its findings as accepted, which a later reviewer would then omit.
			expect(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")).not.toContain('"accepted"');
			stubGlobal("fetch", github);
			const accepted = await asked("--root", s.repo, "review", "--accept", "  It pings  no one. ");
			expect(accepted.code, accepted.stderr).toBe(0);
			expect(s.calls()).toHaveLength(calls);
			expect(accepted.stdout).toContain(
				"\naccepted round 2 of this head, for the maintainer's reason; no reviewer ran\n",
			);
			expect(accepted.stdout).toMatch(
				/\nnext done: the maintainer accepted the findings left open on this head\n$/,
			);
			expect(writes.statuses.at(-1)).toMatchObject({
				sha: kept,
				state: "success",
				description: "Risk medium, risk file none: findings accepted",
			});
			// The accepted round is posted again as the run's, its finding left to later work for the maintainer's reason.
			expect(writes.posts[2]).toEqual({
				runs: [{ ...run(), head: kept, outcome: "findings accepted", status: "SC_3", rounds: secondRounds }],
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

fakes("a change to a path held high is high without a model, even a file moved out of it", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `src/` - customers' averages run on it"])));
	// XS high is level S: Sol high and Opus medium.
	const tiny = await quest("--root", s.repo, "review", "--size", "XS");
	expect(tiny.code, tiny.stderr).toBe(0);
	const reason = "it changes src/lib.ts, which is always high: customers' averages run on it";
	expect(tiny.stdout).toContain(`\nrisk high ${reason}\nclassified high paths ${reason}\n`);
	expect(tiny.stdout).toContain("\nlevel S\n");
	expect(reviewersOf(tiny.stdout)).toEqual([
		"reviewer codex gpt-6.2-sol high",
		"reviewer claude claude-opus-5-5 medium second",
	]);
	expect(classifying(s.calls())).toEqual([]);

	// A rename out of a path held high counts.
	const t = setup();
	const base = moveBase(t.repo, (dir) => {
		write(dir, "RISK.md", riskFile(["- `docs/` - the published manual"]));
		write(dir, "docs/guide.md", "Guide.\n");
	});
	git(t.repo, "fetch", "-q", "origin");
	git(t.repo, "merge", "-q", "--no-edit", "origin/main");
	git(t.repo, "mv", "docs/guide.md", "guide.md");
	git(t.repo, "commit", "-qm", "move the guide");
	const moved = await quest("--root", t.repo, "review");
	expect(moved.code, moved.stderr).toBe(0);
	expect(moved.stdout).toContain(`base ${base} origin/main\n`);
	expect(moved.stdout).toContain(
		"\nrisk high it changes docs/guide.md, which is always high: the published manual\n",
	);
});

fakes("a level L seat that cannot run, with no fallback, is an outage that stops the other seat", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `src/` - customers' averages run on it"])));
	try {
		stubEnv("FAKE_FAILS", "gpt-6.2-sol");
		stubEnv("FAKE_LIMITED", "reset");
		const sol = await quest("--root", s.repo, "review");
		expect(sol.stderr).toBe(
			`error: too few level L reviewers could run: gpt-6.2-sol xhigh (codex hit its usage limit; resets ${codexReset})\n`,
		);
		expect(sol.code).toBe(3);
		// Opus is at its limit as the second while Sol's turn hangs: Sol is stopped, and the run fails.
		stubEnv("FAKE_FAILS", "claude-opus-5-5");
		const pid = join(s.bin, "..", "sol.pid");
		const ready = join(s.bin, "..", "sol-ready");
		execFileSync("mkfifo", [ready, `${ready}.waiting`]);
		stubEnv("FAKE_HANG", pid);
		stubEnv("FAKE_HANG_CODEX", ready);
		const opus = await quest("--root", s.repo, "review", "--new");
		expect(opus.stderr).toContain("error: too few level L reviewers could run: claude-opus-5-5 high (");
		expect(opus.code).toBe(3);
		expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow(/ESRCH/);

		// If Sol cannot publish its marker, the review must fail and stop the waiting Claude.
		stubEnv("FAKE_HANG", join(s.bin, "..", "missing", "sol.pid"));
		const failed = await quest("--root", s.repo, "review", "--new");
		expect(failed.code, failed.stderr).toBe(1);
		expect(failed.stderr).toContain("codex failed");
	} finally {
		unstubAllGlobals();
	}
});

fakes("a branch's level holds for its work, and a later PR from a branch of the same name starts over", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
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
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual([
		"reviewer codex gpt-6.2-sol xhigh",
		"reviewer claude claude-opus-5-5 medium second",
	]);
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	// --harness codex settles Sol's pick, and no --harness reaches Opus's second seat.
	const alone = await quest(
		"--root",
		s.repo,
		"review",
		"--size",
		"M",
		"--harness",
		"codex",
		"--responses",
		responses,
	);
	expect(alone.code).toBe(2);
	expect(alone.stderr).toContain(
		"claude (second) still has findings to settle on this branch; settle them in a run of the level's reviewers, without --harness, with --responses, or pass --new to drop them",
	);
});

fakes(
	"level XL seats Sol and Opus, numbering findings across seats, and a smaller later head stays at XL",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		try {
			const first = await quest("--root", s.repo, "review", "--size", "L");
			expect(first.code, first.stderr).toBe(0);
			expect(reviewersOf(first.stdout)).toEqual([
				"reviewer codex gpt-6.2-sol xhigh",
				"reviewer claude claude-opus-5-5 xhigh second",
			]);
			// Each seat's finding numbers after the seats before it.
			for (const n of [1, 2]) expect(first.stdout).toContain(`\n${n}. high src/lib.ts:2 Off by one\n`);
			expect(writes.posts.at(-1)!.runs[0]!.rounds.map((round) => [round.harness, round.seat])).toEqual([
				["codex", "pick"],
				["claude", "second"],
			]);
			// A later head sized M is still level XL, which never lowers, so Opus settles its finding by its number.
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
			expect(reviewersOf(settled.stdout)).toEqual([
				"reviewer codex gpt-6.2-sol xhigh",
				"reviewer claude claude-opus-5-5 xhigh second",
			]);
			expect(settled.stdout).toContain("\n2. fixed high src/lib.ts:2 Off by one\n");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("too few models left to fill level XL's seats is an outage, which --harness runs past", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	// Without Codex, Opus alone cannot fill two seats.
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest("--root", s.repo, "review", "--size", "L");
	expect(out.stderr).toContain(
		"error: too few level XL reviewers could run: gpt-6.2-sol xhigh (codex is not logged in",
	);
	expect(out.code).toBe(3);
	// --harness runs one reviewer alone, which a person may pass while too few can run.
	stubEnv("FAKE_FAILS", "claude");
	const alone = await quest("--root", s.repo, "review", "--size", "L", "--harness", "codex", "--new");
	expect(alone.code, alone.stderr).toBe(0);
	expect(reviewersOf(alone.stdout)).toEqual(["reviewer codex gpt-6.2-sol xhigh"]);
});

fakes("a quarter of PRs each review a rung down or up, the same every round, under the level's floor", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	// acme/widget#5 draws a rung down.
	onGitHub(s.repo, [{ number: 5, body: "" }]);
	try {
		// XS high is level S, moved down to XS: Sol medium and Opus medium.
		const first = await quest("--root", s.repo, "review", "--size", "XS");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("\nlevel XS\nexplored -1\n");
		const seats = ["reviewer codex gpt-6.2-sol medium", "reviewer claude claude-opus-5-5 medium second"];
		expect(reviewersOf(first.stdout)).toEqual(seats);
		// The next round, on a later head, draws the same.
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
		const responses = join(s.repo, ".tmp", "responses.md");
		const again = await quest("--root", s.repo, "review", "--size", "XS", "--json", "--responses", responses);
		expect(again.code, again.stderr).toBe(0);
		const later = JSON.parse(again.stdout);
		expect([later.level, later.explored]).toEqual(["XS", -1]);
		expect(
			later.rounds.map(
				(r: Round) => `reviewer ${r.reviewer} ${r.model} ${r.effort}${r.seat ? ` ${r.seat}` : ""}`,
			),
		).toEqual(seats);
		// A larger size moves down from its own level, and the floor then holds it whatever a later run's size.
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const large = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(large.code, large.stderr).toBe(0);
		expect(large.stdout).toContain("\nlevel L\nexplored -1\n");
		const held = await quest("--root", s.repo, "review", "--size", "XS", "--new");
		expect(held.code, held.stderr).toBe(0);
		expect(held.stdout).toContain("\nlevel L held\nexplored -1\n");
	} finally {
		unstubAllGlobals();
	}

	// The draw holds within XS..XL, and a branch with no PR draws none.
	const deps = (number?: number) => ({
		env: process.env,
		queue: () => {},
		posting: async () => (number === undefined ? null : { repository: "acme/widget", repositoryId: 1, number }),
	});
	const restart = (x: number) => {
		git(s.repo, "reset", "-q", "--hard", "origin/main");
		write(s.repo, "src/lib.ts", `export const x = ${x};\n`);
		git(s.repo, "commit", "-qam", "remainder");
	};
	const at = async (tier: string, size: Size, number?: number) => {
		stubEnv("FAKE_RISK", JSON.stringify({ tier, reason: "It changes what the library returns." }));
		const { level, explored } = await review({ root: s.repo, size, fresh: true }, deps(number));
		return [level, explored];
	};
	// acme/widget#14 draws a rung down, #16 and #21 a rung up, and #11 neither.
	restart(10);
	expect(await at("low", "XS", 14)).toEqual(["XS", -1]);
	restart(11);
	expect(await at("high", "XL", 16)).toEqual(["XL", 1]);
	restart(12);
	expect(await at("medium", "M", 21)).toEqual(["L", 1]);
	restart(13);
	expect(await at("medium", "M", 11)).toEqual(["M", 0]);
	restart(14);
	expect(await at("medium", "M")).toEqual(["M", 0]);
});

fakes("accepting a level XL head's findings refuses a lower level's rounds", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	try {
		// XS high is level S, which seats Sol and Opus like every level, so only its level shows it never reviewed at XL.
		const one = await quest("--root", s.repo, "review", "--size", "XS");
		expect(one.code, one.stderr).toBe(0);
		const refused = await asked("--root", s.repo, "review", "--size", "L", "--accept", "Fine.");
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level S");
		const same = await asked("--root", s.repo, "review", "--size", "XS", "--accept", "Fine.");
		expect(same.code, same.stderr).toBe(0);
		expect(reviewersOf(same.stdout)).toEqual([
			"reviewer codex gpt-6.2-sol high",
			"reviewer claude claude-opus-5-5 medium second",
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("the classifier sets the tier from the diff and the base's risk file, once per head", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `billing/**/*.ts` - charges customers"])));
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "Only a constant\nchanges." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const first = await quest("--root", s.repo, "review");
	expect(first.code, first.stderr).toBe(0);
	const [call, ...more] = classifying(s.calls());
	expect(more).toEqual([]);
	const session = call!.argv[call!.argv.indexOf("--session-id") + 1];
	expect(first.stdout).toContain(
		[
			"risk medium Only a constant changes.",
			"classified medium model Only a constant changes.",
			`classifier claude claude-haiku-5-5 low ${session}`,
			"usage classify input 40 cached 0 output 3",
			"level M",
			"",
		].join("\n"),
	);
	// One read-only turn with its own instructions, never the repository's, that replies in the schema.
	expect(call!.argv[call!.argv.indexOf("--effort") + 1]).toBe("low");
	expect(call!.argv).toContain("dontAsk");
	const schema = JSON.parse(call!.argv[call!.argv.indexOf("--json-schema") + 1]!);
	expect(schema.required).toEqual(["tier", "reason"]);
	const instructions = call!.instructions;
	expect(instructions).toContain("You set a pull request's risk tier from its change alone");
	expect(instructions).not.toContain("BASE-ROOT rule");
	// The prompt holds the base's risk file and the whole diff, by its merge base.
	expect(call!.stdin).toContain("CUSTOMER-PROSE");
	expect(call!.stdin).toContain("-export const x = 1;\n+export const x = 2;");
	expect(call!.stdin).toContain(`\`git diff --stat --patch ${git(s.repo, "merge-base", "HEAD", "origin/main")}..`);
	// The reviewer judges no tier, so it is never told the classifier's.
	for (const turn of at(s.calls(), "high")) expect(turn.stdin).not.toContain("Only a constant");

	// The same head and risk file reuse the tier, so no model runs again.
	const again = await quest("--root", s.repo, "review");
	expect(again.code, again.stderr).toBe(0);
	expect(again.stdout).toContain(`classifier claude claude-haiku-5-5 low ${session}\nlevel M\n\nreviewer`);
	expect(classifying(s.calls())).toHaveLength(1);
	// --new classifies again.
	expect((await quest("--root", s.repo, "review", "--new")).code).toBe(0);
	expect(classifying(s.calls())).toHaveLength(2);
});

fakes("a base with no risk file classifies a change removing plans", async () => {
	const s = setup();
	moveBase(s.repo, (dir) => write(dir, "quest/m0/plan.md", "# [S] A plan\n\n## Goal\n\nDone.\n"));
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "low", reason: "Only a plan goes." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	git(s.repo, "checkout", "-qb", "plans", "origin/main");
	git(s.repo, "rm", "-q", "quest/m0/plan.md");
	git(s.repo, "commit", "-qm", "plan done");
	const removed = await quest("--root", s.repo, "review");
	expect(removed.code, removed.stderr).toBe(0);
	expect(removed.stdout).toContain("risk low Only a plan goes.\nclassified low model Only a plan goes.\n");
	const [call, ...more] = classifying(s.calls());
	expect(more).toEqual([]);
	expect(call!.stdin).toContain("The repository has no risk file");

	// A change to the built-in defaults classifies the same head again.
	const [held] = ALWAYS_HIGH as HighPath[];
	const reason = held!.reason;
	held!.reason = "a changed reason";
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
	} finally {
		held!.reason = reason;
	}
	expect(classifying(s.calls())).toHaveLength(2);
});

fakes("a change adding to plans is at least medium, where one removing them is not", async () => {
	const s = setup();
	const plan = "# [S] A plan\n\n## Goal\n\nDone.\n\n## Plan\n\nSteps.\n";
	moveBase(s.repo, (dir) => {
		write(dir, "RISK.md", `${riskFile([])}\n## Low\n\n- \`**\` - anything\n`);
		write(dir, "quest/m0/plan.md", plan);
	});
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It plans more work." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const classified = async (change: () => void) => {
		git(s.repo, "checkout", "-qB", "plans", "origin/main");
		change();
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "plans");
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		const call = classifying(s.calls()).at(-1)!;
		const schema = JSON.parse(call.argv[call.argv.indexOf("--json-schema") + 1]!);
		return { tiers: schema.properties.tier.enum, prompt: call.stdin };
	};

	// A new quest, and a line added to one, each hold the tier at medium or above.
	for (const change of [
		() => write(s.repo, "quest/m0/follow-up.md", "# [XS] More work\n\n## Goal\n\nMore.\n"),
		() => write(s.repo, "quest/m0/plan.md", plan.replace("Steps.", "Steps.\nAnd more steps.")),
	]) {
		const added = await classified(change);
		expect(added.tiers).toEqual(["medium", "high"]);
		expect(added.prompt).toContain("It adds to plans under `quest/`");
	}
	// A move adds the plan at its new path.
	const moved = await classified(() => git(s.repo, "mv", "quest/m0/plan.md", "quest/m0/moved.md"));
	expect(moved.prompt).toContain("so its tier is medium or high: `quest/m0/moved.md`.");

	// Cutting a plan's lines keeps every tier.
	const cut = await classified(() => write(s.repo, "quest/m0/plan.md", plan.replace("\n## Plan\n\nSteps.\n", "")));
	expect(cut.tiers).toEqual(["low", "medium", "high"]);
	expect(cut.prompt).not.toContain("It adds to plans");
});

/**
 * A clone whose base allows any change at low and holds a root `AGENTS.md` and
 * `docs/a.md`, plus a review of one commit `change` makes on the base.
 */
function instructionsRepo() {
	const s = setup();
	moveBase(s.repo, (dir) => {
		write(dir, "RISK.md", `${riskFile([])}\n## Low\n\n- \`**\` - anything\n`);
		write(dir, "AGENTS.md", "# Agents\n\nBe careful.\n");
		write(dir, "docs/a.md", "# Docs\n");
	});
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It steers agents." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const classified = async (change: () => void) => {
		git(s.repo, "checkout", "-qB", "instructions", "origin/main");
		change();
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "instructions");
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		const call = classifying(s.calls()).at(-1);
		if (!call) return { stdout: result.stdout };
		const schema = JSON.parse(call.argv[call.argv.indexOf("--json-schema") + 1]!);
		return { tiers: schema.properties.tier.enum, prompt: call.stdin, stdout: result.stdout };
	};
	return { s, classified };
}

// Each case reviews once in its own test, since a test running every review in a row outlasts bun's timeout on a busy host.
const INSTRUCTION_CHANGES: [string, (repo: string) => void, string][] = [
	["an edit", (repo) => write(repo, "AGENTS.md", "# Agents\n\nBe brave.\n"), "AGENTS.md"],
	["a deletion", (repo) => git(repo, "rm", "-q", "AGENTS.md"), "AGENTS.md"],
	["a rename out", (repo) => git(repo, "mv", "AGENTS.md", "docs/agents.md"), "AGENTS.md"],
	[
		"a rename in",
		(repo) => {
			mkdirSync(join(repo, ".claude", "rules"), { recursive: true });
			git(repo, "mv", "docs/a.md", ".claude/rules/a.md");
		},
		".claude/rules/a.md",
	],
];
for (const [name, change, path] of INSTRUCTION_CHANGES) {
	fakes(`${name} of agent instructions holds the tier at medium or above`, async () => {
		const { s, classified } = instructionsRepo();
		const touched = await classified(() => change(s.repo));
		expect(touched.tiers).toEqual(["medium", "high"]);
		expect(touched.prompt).toContain(`It changes agent instructions, which agents load in later sessions`);
		expect(touched.prompt).toContain(`so its tier is medium or high: \`${path}\`.`);
	});
}

fakes("a change to ordinary docs keeps every tier", async () => {
	const { s, classified } = instructionsRepo();
	const docs = await classified(() => write(s.repo, "docs/a.md", "# Docs\n\nMore.\n"));
	expect(docs.tiers).toEqual(["low", "medium", "high"]);
	expect(docs.prompt).not.toContain("agent instructions");
});

fakes("a change to agent instructions and a path held high is high, with no classifier", async () => {
	const { s, classified } = instructionsRepo();
	const high = await classified(() => {
		write(s.repo, "AGENTS.md", "# Agents\n\nBe brave.\n");
		write(s.repo, ".github/workflows/ci.yml", "on: push\n");
	});
	expect(classifying(s.calls())).toHaveLength(0);
	expect(high.stdout).toContain("risk high it changes .github/workflows/ci.yml");
});

/** A branch reviewed to its Round 3 design checkpoint, with helpers to run further rounds and refused turns. */
async function atCheckpoint() {
	const s = setup();
	const { repo } = s;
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
	// Refused before the classifier or any reviewer runs.
	const refused = async (run: typeof quest, ...args: string[]) => {
		const before = s.calls().length;
		const result = await run("--root", repo, "review", ...args);
		expect(result.code).toBe(2);
		expect(s.calls()).toHaveLength(before);
		return result.stderr;
	};
	expect((await quest("--root", repo, "review")).code).toBe(0);
	expect((await round(quest)).next).toMatch(/^next respond: /);
	expect(await round(quest)).toMatchObject({ round: 3, next: expect.stringMatching(/^next decide: /) });
	return { repo, responses, round, refused };
}

fakes("a Round 3 checkpoint locks the branch whatever the flags", async () => {
	const { responses, refused } = await atCheckpoint();
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 3 design checkpoint");
	await refused(quest, "--responses", responses, "--size", "L");
	await refused(quest, "--new");
	await refused(quest, "--accept", "Fine.");
});

fakes("the user's pick at a checkpoint unlocks only the next window of two rounds", async () => {
	const { responses, round, refused } = await atCheckpoint();
	// Refused turns leave the branch where it was, so the pick still continues it.
	await refused(quest, "--new");
	await refused(quest, "--accept", "Fine.");
	// Leaving the attestation set slides nothing past Round 5.
	expect(await round(asked)).toMatchObject({ round: 4, next: expect.stringMatching(/^next respond: /) });
	expect(await round(asked)).toMatchObject({ round: 5, next: expect.stringMatching(/^next decide: /) });
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 5 design checkpoint");
	expect(await round(asked)).toMatchObject({ round: 6, next: expect.stringMatching(/^next respond: /) });
	expect((await round(asked)).next).toMatch(/^next decide: /);
});

fakes("an attested --new at a checkpoint starts the sessions, and so the checkpoint, over", async () => {
	const { repo, round } = await atCheckpoint();
	const fresh = await asked("--root", repo, "review", "--new", "--json");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(JSON.parse(fresh.stdout)).toMatchObject({
		rounds: [{ round: 1 }, { round: 1 }],
		next: expect.stringMatching(/^next respond: /),
	});
	expect((await round(quest)).round).toBe(2);
});

fakes("an acceptance needs the user's attestation, and a clean Round 3 never locks", async () => {
	const s = setup();
	const { repo } = s;
	onGitHub(repo, [{ number: 7, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	try {
		const first = await quest("--root", repo, "review");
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
			rounds: [{ round: 3 }, { round: 3 }],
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
		await run();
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

fakes("an acceptance no status attests leaves the checkpoint locked", async () => {
	const s = setup();
	const { repo } = s;
	const github = onGitHub(repo, [{ number: 7, body: "" }]);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n");
	stubEnv("FAKE_DISPOSITION", "open");
	try {
		for (const args of [[], ["--responses", responses], ["--responses", responses]])
			expect((await quest("--root", repo, "review", ...args)).code).toBe(0);
		const fetching = globalThis.fetch;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
			init?.method === "POST" &&
			new URL(input).pathname.includes("/statuses/") &&
			String(init.body).includes('"success"')
				? new Response('{"message":"Resource not accessible by integration"}', { status: 403 })
				: fetching(input, init),
		);
		const before = github.posts.length;
		const unattested = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(unattested.code).toBe(1);
		// The post stored the accepted rounds before GitHub refused the success status.
		expect(github.posts.length).toBe(before + 1);
		stubGlobal("fetch", fetching);
		expect((await quest("--root", repo, "review", "--responses", responses)).code).toBe(2);
	} finally {
		unstubAllGlobals();
	}
});
