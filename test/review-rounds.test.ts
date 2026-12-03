import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "bun:test";

import { ALWAYS_HIGH, type HighPath, REFERENCE_LINE, type Size } from "../packages/core/src/core";
import { type Round, review, savedLanded, savedRounds, sessionFile } from "../packages/cli/src/review";
import { passed } from "../packages/cli/src/review-record";
import { tempDir } from "./fixture";
import {
	FINDING,
	type Call,
	at,
	effortOf,
	agyFakes,
	grokFakes,
	caseInsensitive,
	fakes,
	git,
	quest,
	setup,
	write,
} from "./review-fakes";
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
		expect(posts[1]?.outcomes).toMatchObject([{ round: 1, finding: 1, outcome: "superseded" }]);
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
		const third = await quest("--root", repo, "review", "--responses", responses, "--json");
		expect(third.code, third.stderr).toBe(0);
		expect(posts[2]?.outcomes).toMatchObject([{ round: 2, finding: 1, outcome: "fixed" }]);
		expect(JSON.parse(third.stdout).tallies).toMatchObject([
			{ findings: { high: 1, medium: 0, low: 0 }, fixed: 1 },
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

fakes("a base that moved on keeps the session, which checks only what changed", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	moveBase(s.repo, (dir) => write(dir, "notes.md", "new\n"));
	git(s.repo, "merge", "-q", "--no-edit", "origin/main");
	const round = await quest("--root", s.repo, "review");
	expect(round.stdout).toContain("round 2\n");
	expect(s.calls().at(-1)!.argv.slice(0, 2)).toEqual(["exec", "resume"]);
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
	const [review, followUp] = at(s.calls(), "xhigh").slice(-2);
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
			});
			// The body's `## Models` record sizes the PR S (level S on medium: Sol xhigh).
			const seat = {
				harness: "codex",
				model: "gpt-6.2-sol",
				effort: "xhigh",
				seat: "pick",
				session: "thread-1",
			};
			expect(writes.posts).toEqual([
				{
					runs: [
						{
							...run(),
							head,
							outcome: "findings open",
							// The id GitHub gave the failing status the run set first.
							order: 1,
							rounds: [
								{
									...seat,
									round: 1,
									score: 8,
									rationale: "Lands once the off-by-one is fixed.",
									findings: [
										{ path: "src/lib.ts", start: 2, end: 2, severity: "high", title: "Off by one" },
									],
								},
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
			expect(JSON.parse(second.stdout).record).toEqual({ url: "https://github.com/acme/widget/pull/7" });
			const kept = git(s.repo, "rev-parse", "HEAD");
			const secondRound = {
				...seat,
				round: 2,
				score: 9,
				rationale: "Fixes #3.",
				findings: [{ path: "src/lib.ts", start: null, end: null, severity: "high", title: "Still off" }],
			};
			expect(writes.posts[1]).toEqual({
				runs: [{ ...run(), head: kept, outcome: "findings open", order: 2, rounds: [secondRound] }],
				outcomes: [
					{
						repository: "acme/widget",
						number: 7,
						harness: "codex",
						session: "thread-1",
						round: 1,
						finding: 1,
						outcome: "refuted",
						reason: "Checked against the head.",
					},
				],
			});

			// The maintainer accepts the finding the reviewer keeps: no reviewer runs, and the head passes.
			const refused = await quest(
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
			const unpushed = await quest("--root", s.repo, "review", "--accept", "Fine.");
			expect(unpushed.code).toBe(1);
			expect(unpushed.stdout).toContain("\nnext stop: an acceptance counts only once a maintainer's token sets");
			expect(writes.posts).toHaveLength(2);
			// Nor does the branch remember its findings as accepted, which a later reviewer would then omit.
			expect(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")).not.toContain('"accepted"');
			stubGlobal("fetch", github);
			const accepted = await quest("--root", s.repo, "review", "--accept", "  It pings  no one. ");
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
				runs: [{ ...run(), head: kept, outcome: "findings accepted", rounds: [secondRound] }],
				outcomes: [
					{
						repository: "acme/widget",
						number: 7,
						harness: "codex",
						session: "thread-1",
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

agyFakes(
	"a change to a path held high is high without a model, even a file moved out of it",
	async () => {
		const s = setup();
		moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `src/` - customers' averages run on it"])));
		// XS high is level S: one seat, Sol xhigh, rather than adding Opus on a tiny diff.
		const tiny = await quest("--root", s.repo, "review", "--size", "XS");
		expect(tiny.code, tiny.stderr).toBe(0);
		const reason = "it changes src/lib.ts, which is always high: customers' averages run on it";
		expect(tiny.stdout).toContain(`\nrisk high ${reason}\nclassified high paths ${reason}\n`);
		expect(tiny.stdout).toContain("\nlevel S\n");
		expect(reviewersOf(tiny.stdout)).toEqual(["reviewer codex gpt-6.2-sol xhigh"]);
		// M high is level L: Sol, then Opus second.
		const listed = await quest("--root", s.repo, "review", "--new");
		expect(listed.code, listed.stderr).toBe(0);
		expect(reviewersOf(listed.stdout)).toEqual([
			"reviewer codex gpt-6.2-sol xhigh",
			"reviewer claude claude-opus-5-5 high second",
		]);
		// L high is level XL: Astra, Opus, and Neon.
		const large = await quest("--root", s.repo, "review", "--new", "--size", "L");
		expect(large.code, large.stderr).toBe(0);
		expect(reviewersOf(large.stdout)).toEqual([
			"reviewer codex gpt-6.2-astra high",
			"reviewer claude claude-opus-5-5 high second",
			"reviewer agy gemini-4-neon medium third",
		]);
		// XL high is level XXL, the ceiling: Astra xhigh, Fable high, and Neon high.
		const huge = await quest("--root", s.repo, "review", "--new", "--size", "XL");
		expect(huge.code, huge.stderr).toBe(0);
		expect(reviewersOf(huge.stdout)).toEqual([
			"reviewer codex gpt-6.2-astra xhigh",
			"reviewer claude claude-fable-5-2 high second",
			"reviewer agy gemini-4-neon high third",
		]);
		// The branch never reviews lower again, whatever the size says.
		const smaller = await quest("--root", s.repo, "review", "--new", "--size", "XS");
		expect(smaller.code, smaller.stderr).toBe(0);
		expect(smaller.stdout).toContain("\nlevel XXL held\n");
		expect(reviewersOf(smaller.stdout)).toEqual(reviewersOf(huge.stdout));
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
	},
	20_000,
);

agyFakes(
	"a high head's seat that cannot run passes to Neon, and too few left to fill its seats is an outage",
	async () => {
		const s = setup();
		moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `src/` - customers' averages run on it"])));
		try {
			// Sol is at its limit, so Opus takes the first seat and Neon the second.
			stubEnv("FAKE_FAILS", "gpt-6.2-sol");
			stubEnv("FAKE_LIMITED", "reset");
			const sol = await quest("--root", s.repo, "review");
			expect(sol.code, sol.stderr).toBe(0);
			expect(sol.stdout).toContain(`\nskipped codex gpt-6.2-sol xhigh usage limit, resets ${codexReset}\n`);
			expect(reviewersOf(sol.stdout)).toEqual([
				"reviewer claude claude-opus-5-5 high",
				"reviewer agy gemini-4-neon high second",
			]);
			// Opus is at its limit as the second while Sol's turn hangs: Sol is stopped, then runs again beside Neon.
			stubEnv("FAKE_FAILS", "claude-opus-5-5");
			const pid = join(s.bin, "..", "sol.pid");
			const ready = join(s.bin, "..", "sol-ready");
			execFileSync("mkfifo", [ready, `${ready}.waiting`]);
			stubEnv("FAKE_HANG", pid);
			stubEnv("FAKE_HANG_CODEX", ready);
			const before = s.calls().length;
			const opusOut = await quest("--root", s.repo, "review", "--new");
			expect(opusOut.code, opusOut.stderr).toBe(0);
			expect(reviewersOf(opusOut.stdout)).toEqual([
				"reviewer codex gpt-6.2-sol xhigh",
				"reviewer agy gemini-4-neon high second",
			]);
			const calls = s.calls().slice(before);
			const solTurns = at(calls, "xhigh").map((c) => c.argv[1]);
			expect(solTurns).toEqual(["review", "review", "resume"]);
			const firstPid = Number(readFileSync(pid, "utf8"));
			expect(() => process.kill(firstPid, 0)).toThrow(/ESRCH/);
			// Opus ran one attempt, its review turn and the findings turn that hit the limit.
			const opus = at(calls, "high").filter((c) => c.argv[c.argv.indexOf("--model") + 1] === "claude-opus-5-5");
			expect(opus).toHaveLength(2);

			// If Sol cannot publish its marker, the review must fail and stop the waiting Claude.
			stubEnv("FAKE_HANG", join(s.bin, "..", "missing", "sol.pid"));
			const failed = await quest("--root", s.repo, "review", "--new");
			expect(failed.code, failed.stderr).toBe(1);
			expect(failed.stderr).toContain("codex failed");

			// With Sol and Neon both at their limits, Opus alone cannot fill level L's two seats.
			stubEnv("FAKE_HANG", undefined);
			stubEnv("FAKE_HANG_CODEX", undefined);
			stubEnv("FAKE_FAILS", "gpt-6.2-sol,agy");
			const out = await quest("--root", s.repo, "review", "--new");
			expect(out.stderr).toBe(
				`error: too few level L reviewers could run: gpt-6.2-sol xhigh (codex hit its usage limit; resets ${codexReset}), gemini-4-neon high (agy hit its usage limit; resets 2030-03-17T17:46:40Z)\n`,
			);
			expect(out.code).toBe(3);
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("a branch's level holds for its work, and a later PR from a branch of the same name starts over", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const deps = (number: number) => ({
		env: process.env,
		queue: () => {},
		posting: async () => ({ repository: "acme/widget", number }),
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
	expect(await at("S", 9)).toBe("S");
	expect(await at("XS", 9)).toBe("S");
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
					posting: async () => ({ repository: "acme/widget", number }),
					merged: merge,
				},
			)
		).level;
	const common = join(s.repo, ".git");
	const pull = (number: number) => ({ repository: "acme/widget", number });
	expect(await at("L", 7)).toBe("L");
	// The same PR never asks the forge, and one that replaced an unmerged PR continues its state.
	expect(asked).toEqual([]);
	expect(await at("S", 8)).toBe("L");
	expect(asked).toEqual([7]);
	const head = git(s.repo, "rev-parse", "HEAD");
	expect(
		savedRounds(
			s.repo,
			common,
			"feature",
			head,
			await savedLanded(s.repo, common, "feature", head, pull(9), merge),
		),
	).not.toBeNull();
	// PR 8 merged, so a PR on the same head, which a squash merge leaves the base without, starts over.
	merged.add(8);
	expect(await savedLanded(s.repo, common, "feature", head, pull(8), merge)).toBe(false);
	const landed = await savedLanded(s.repo, common, "feature", head, pull(9), merge);
	expect(landed).toBe(true);
	expect(savedRounds(s.repo, common, "feature", head, landed)).toBeNull();
	// A reused branch with no PR yet is not the merged PR either, so its state starts over too.
	expect(await savedLanded(s.repo, common, "feature", head, undefined, merge)).toBe(true);
	const next = await review(
		{ root: s.repo, size: "S" },
		{
			env: process.env,
			queue: () => {},
			posting: async () => pull(9),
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
	expect(await at("S", 10)).toBe("S");
	expect(asked).toEqual([]);
});

fakes("an advisor's lookup of a merged PR follows any round's head, not only the last", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes what the library returns." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const pull = { repository: "acme/widget", number: 7 };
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
	expect(await savedLanded(s.repo, common, "feature", head, { ...pull, number: 9 }, async () => true)).toBe(true);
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
						...(number !== undefined && { identify: async () => ({ repository: "acme/widget", number }) }),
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
					...(number !== undefined && { identify: async () => ({ repository: "acme/widget", number }) }),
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
		identify: async () => ({ repository: "acme/widget", number: 7 }),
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
		identify: async () => ({ repository: "acme/widget", number: 7 }),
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

agyFakes("a Neon refused an action twice passes its XL seat to Sol", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	stubEnv("FAKE_DENY", "always");
	const out = await quest("--root", s.repo, "review", "--size", "L");
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout).toContain("\nskipped agy gemini-4-neon medium denied\n");
	expect(reviewersOf(out.stdout)).toEqual([
		"reviewer codex gpt-6.2-astra high",
		"reviewer claude claude-opus-5-5 high second",
		"reviewer codex gpt-6.2-sol xhigh third",
	]);
});

/** The agy turns a run made, leaving out its status checks. */
const neonTurns = (calls: Call[]) => calls.filter((call) => call.argv.includes("gemini-4-neon"));

agyFakes(
	"level XL seats Neon third, numbering its findings after the others', and a smaller later head stays at XL",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		try {
			const first = await quest("--root", s.repo, "review", "--size", "L");
			expect(first.code, first.stderr).toBe(0);
			expect(reviewersOf(first.stdout)).toEqual([
				"reviewer codex gpt-6.2-astra high",
				"reviewer claude claude-opus-5-5 high second",
				"reviewer agy gemini-4-neon medium third",
			]);
			// Each seat's finding numbers after the seats before it.
			for (const n of [1, 2, 3]) expect(first.stdout).toContain(`\n${n}. high src/lib.ts:2 Off by one\n`);
			expect(writes.posts.at(-1)!.runs[0]!.rounds.map((round) => [round.harness, round.seat])).toEqual([
				["codex", "pick"],
				["claude", "second"],
				["agy", "third"],
			]);
			// The review turn reads the prompt alone, from the head's export and its own copy of the diff; the report
			// turn resumes it with the schema.
			const mergeBase = git(s.repo, "merge-base", "HEAD", "origin/main");
			const reviewed = git(s.repo, "rev-parse", "HEAD");
			const [review, report, ...more] = neonTurns(s.calls());
			expect(more).toEqual([]);
			expect(review!.argv).not.toContain("--json-schema");
			expect(review!.argv).not.toContain("--conversation");
			expect(review!.argv[review!.argv.indexOf("--effort") + 1]).toBe("medium");
			expect(review!.workspace!["head/src/lib.ts"]).toBe("export const x = 2;\n");
			expect(review!.workspace!["diff-1.diff"]).toContain("+export const x = 2;");
			expect(review!.stdin).toContain(
				`The change's diff is in the file named above that holds \`git diff ${mergeBase}..${reviewed}\``,
			);
			expect(review!.stdin).not.toContain("change.patch");
			expect(report!.argv[report!.argv.indexOf("--conversation") + 1]).toBe("conversation-review");
			expect(report!.argv).toContain("--json-schema");
			// It reads the same export, so a line it checks against the head is never a denied read.
			expect(report!.workspace!["head/src/lib.ts"]).toBe("export const x = 2;\n");

			// A later head sized M is still level XL, which never lowers, so Neon settles its finding by its number.
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "fix");
			write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n3. Fixed.\n");
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
			const before = s.calls().length;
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
				"reviewer codex gpt-6.2-astra high",
				"reviewer claude claude-opus-5-5 high second",
				"reviewer agy gemini-4-neon medium third",
			]);
			expect(settled.stdout).toContain("\n3. fixed high src/lib.ts:2 Off by one\n");
			const [later, ...rest] = neonTurns(s.calls().slice(before));
			expect(rest).toEqual([]);
			expect(later!.argv[later!.argv.indexOf("--conversation") + 1]).toBe("conversation-review");
			expect(later!.stdin).toContain("3. high src/lib.ts:2 Off by one");
			expect(later!.stdin).toContain("3. Fixed.");
			const head = git(s.repo, "rev-parse", "HEAD");
			expect(later!.stdin).toContain(
				`The diff from ${reviewed} to ${head} is in the file named above that holds \`git diff ${reviewed} ${head}\``,
			);
			expect(later!.workspace!["diff-2.diff"]).toContain("+export const x = 4;");
		} finally {
			unstubAllGlobals();
		}
	},
	20_000,
);

agyFakes(
	"a Neon that cannot run passes its XL seat to Sol, and too few left to fill the seats is an outage",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		stubEnv("FAKE_FAILS", "agy");
		stubEnv("FAKE_LOGGED_OUT", "1");
		const sol = await quest("--root", s.repo, "review", "--size", "L");
		expect(sol.code, sol.stderr).toBe(0);
		expect(sol.stdout).toContain("\nskipped agy gemini-4-neon medium logged out\n");
		expect(reviewersOf(sol.stdout)).toEqual([
			"reviewer codex gpt-6.2-astra high",
			"reviewer claude claude-opus-5-5 high second",
			"reviewer codex gpt-6.2-sol xhigh third",
		]);
		// Neon failed its check before any seat took a turn, so Astra and Opus reviewed once each.
		for (const model of ["gpt-6.2-astra", "claude-opus-5-5"])
			expect(s.calls().filter((c) => effortOf(c) !== null && c.argv.includes(model))).toHaveLength(2);
		// Without Codex as well, Opus and Fable cannot fill three seats.
		stubEnv("FAKE_FAILS", "agy,codex");
		const out = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(out.stderr).toContain(
			"error: too few level XL reviewers could run: gpt-6.2-astra high and gpt-6.2-sol xhigh (codex is not logged in",
		);
		expect(out.stderr).toContain("), gemini-4-neon medium (agy is not logged in; run `agy`)\n");
		expect(out.code).toBe(3);
		// An agy whose read rules miss a `file://` URI is never run, whatever its login.
		stubEnv("FAKE_FAILS", "codex");
		stubEnv("FAKE_AGY_VERSION", "1.5.17");
		const before = s.calls().length;
		const old = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(old.stderr).toContain(
			"gemini-4-neon medium (quest needs agy 1.5.18 or later, whose read rules also bind `file://` URIs, and `agy --version` printed 1.5.17; upgrade agy)",
		);
		expect(old.code).toBe(3);
		expect(neonTurns(s.calls().slice(before))).toEqual([]);
		stubEnv("FAKE_AGY_VERSION", undefined);
		stubEnv("FAKE_LOGGED_OUT", undefined);
		// --harness runs one reviewer alone, which a person may pass while too few can run.
		const alone = await quest("--root", s.repo, "review", "--size", "L", "--harness", "codex", "--new");
		expect(alone.code, alone.stderr).toBe(0);
		expect(reviewersOf(alone.stdout)).toEqual(["reviewer codex gpt-6.2-astra high"]);
	},
);

agyFakes("with Opus at its usage limit, XL's next model in order, Sol, fills its seat", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	stubEnv("FAKE_FAILS", "claude-opus-5-5");
	stubEnv("FAKE_LIMITED", "reset");
	const out = await quest("--root", s.repo, "review", "--size", "L");
	expect(out.code, out.stderr).toBe(0);
	expect(reviewersOf(out.stdout)).toEqual([
		"reviewer codex gpt-6.2-astra high",
		"reviewer agy gemini-4-neon medium second",
		"reviewer codex gpt-6.2-sol xhigh third",
	]);
	expect(out.stdout).toMatch(/\nskipped claude claude-opus-5-5 high usage limit[^\n]*\n/);
	// Fable, last on the list, is never tried.
	expect(out.stdout).not.toContain("claude-fable-5-2");
});

agyFakes("a quarter of PRs move the level's first model last, the same one every round", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	// acme/widget#5 draws the exploring arm; a branch with no PR yet draws none.
	onGitHub(s.repo, [{ number: 5, body: "" }]);
	try {
		const first = await quest("--root", s.repo, "review", "--size", "L", "--json");
		expect(first.code, first.stderr).toBe(0);
		const { rounds, explored } = JSON.parse(first.stdout);
		expect(explored).toEqual({ harness: "codex", model: "gpt-6.2-astra", effort: "high" });
		expect(rounds.map((r: Round) => `${r.reviewer} ${r.model} ${r.effort} ${r.seat ?? "pick"}`)).toEqual([
			"claude claude-opus-5-5 high pick",
			"agy gemini-4-neon medium second",
			"codex gpt-6.2-sol xhigh third",
		]);
		// The next automatic round, on a later head, draws the same arm and seats.
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n3. Fixed.\n");
		const responses = join(s.repo, ".tmp", "responses.md");
		const again = await quest("--root", s.repo, "review", "--size", "L", "--json", "--responses", responses);
		expect(again.code, again.stderr).toBe(0);
		const later = JSON.parse(again.stdout);
		expect(later.explored).toEqual(explored);
		expect(later.rounds.map((r: Round) => `${r.reviewer} ${r.model} ${r.seat ?? "pick"}`)).toEqual(
			rounds.map((r: Round) => `${r.reviewer} ${r.model} ${r.seat ?? "pick"}`),
		);
		// A named reviewer is not moved.
		const named = await quest("--root", s.repo, "review", "--size", "L", "--effort", "xhigh", "--new");
		expect(named.code, named.stderr).toBe(0);
		expect(named.stdout).not.toContain("\nexplored ");
		expect(reviewersOf(named.stdout)[0]).toBe("reviewer codex gpt-6.2-astra xhigh");
	} finally {
		unstubAllGlobals();
	}
});

test.if(process.platform !== "win32" && caseInsensitive)(
	"Neon passes its seat on where agy cannot be confined, as on a case-insensitive volume",
	async () => {
		const s = setup();
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
		const out = await quest("--root", s.repo, "review", "--size", "L");
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toContain("\nskipped agy gemini-4-neon medium not supported\n");
	},
);

agyFakes("a Neon turn agy ended on a denied read resumes once, told why, rather than failing the seat", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	stubEnv("FAKE_DENY", "1");
	const out = await quest("--root", s.repo, "review", "--size", "L");
	expect(out.code, out.stderr).toBe(0);
	expect(reviewersOf(out.stdout)).toContain("reviewer agy gemini-4-neon medium third");
	const [denied, retried, report, ...more] = neonTurns(s.calls());
	expect(more).toEqual([]);
	expect(denied!.argv).not.toContain("--conversation");
	expect(retried!.argv[retried!.argv.indexOf("--conversation") + 1]).toBe("conversation-review");
	expect(retried!.argv).not.toContain("--json-schema");
	expect(retried!.stdin).toContain("Your last turn ended when you tried an action this session refuses");
	expect(retried!.stdin).toContain("The change's diff is in the file named above");
	expect(report!.argv).toContain("--json-schema");
	// The denied attempt's tokens count in the round as the retry's do.
	expect(out.stdout).toContain(
		"usage review input 100 cached 0 output 5\nusage review input 500 cached 0 output 60\nusage findings",
	);
});

agyFakes("accepting a level XL head's findings needs its third seat's round", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	try {
		// M high is level L, which seats Sol and Opus alone.
		const two = await quest("--root", s.repo, "review", "--size", "M");
		expect(two.code, two.stderr).toBe(0);
		const lone = await quest("--root", s.repo, "review", "--size", "L", "--accept", "Fine.");
		expect(lone.code).toBe(2);
		expect(lone.stderr).toContain("a head at level XL needs its third reviewer's round");
		const three = await quest("--root", s.repo, "review", "--size", "L", "--new");
		expect(three.code, three.stderr).toBe(0);
		const accepted = await quest("--root", s.repo, "review", "--size", "L", "--accept", "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(reviewersOf(accepted.stdout)).toHaveLength(3);
	} finally {
		unstubAllGlobals();
	}
});

agyFakes("an agy reviewer's session is queued with its tokens, which token-max cannot read", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, [{ number: 8, body: null }]);
	const state = tempDir();
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("QUEST_FORGE", "github");
	mkdirSync(join(state, "quest", "records"), { recursive: true });
	writeFileSync(join(state, "quest", "records", "sender.pid"), String(process.pid));
	const pending = join(state, "quest", "records", "pending");
	const queued = () =>
		readdirSync(pending)
			.map((name) => JSON.parse(readFileSync(join(pending, name), "utf8")))
			.filter((each) => each.harness === "agy");
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	try {
		expect((await quest("--root", s.repo, "review", "--size", "L")).code).toBe(0);
		const [agy, ...more] = queued();
		expect(more).toEqual([]);
		expect(agy).toMatchObject({
			session: "conversation-review",
			reviewed: { pull: "https://github.com/acme/widget/pull/8", role: "reviewing" },
			// The review turn's and the report turn's.
			untracked: { model: "gemini-4-neon", effort: "medium", input: 1700, cached: 500, output: 90 },
		});
		// A later round adds its turn to the session's total.
		rmSync(pending, { recursive: true });
		write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n3. Refuted.\n");
		stubEnv("FAKE_DISPOSITION", "refuted");
		const later = await quest(
			"--root",
			s.repo,
			"review",
			"--size",
			"L",
			"--responses",
			join(s.repo, ".tmp", "responses.md"),
		);
		expect(later.code, later.stderr).toBe(0);
		expect(queued()[0].untracked).toMatchObject({ input: 2900, cached: 1000, output: 120 });
	} finally {
		unstubAllGlobals();
	}
});

/** The grok turns a run made, leaving out its status checks. */
const grokTurns = (calls: Call[]) => calls.filter((call) => call.argv.includes("grok-4.7"));

/** A grok turn's deny rules. */
const denials = (call: Call) => call.argv.filter((_, i) => call.argv[i - 1] === "--deny");

grokFakes("level XXS seats Grok first, read-only in its session's own directory, and resumes it there", async () => {
	const s = setup();
	// A shell's key never reaches grok, where it would bill the API account in place of the stored login.
	stubEnv("XAI_API_KEY", "xai-shell");
	// XS low is level XXS.
	const first = await quest("--root", s.repo, "review", "--size", "XS");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual(["reviewer grok grok-4.7 medium"]);
	const [review, report, ...more] = grokTurns(s.calls());
	expect(more).toEqual([]);
	const session = review!.argv[review!.argv.indexOf("--session-id") + 1]!;
	expect(first.stdout).toContain(`\nsession ${session}\n`);
	expect(basename(review!.cwd)).toBe(`grok-${session}`);
	expect(report!.cwd).toBe(review!.cwd);
	// Made again for each turn, and removed once it ends.
	expect(existsSync(review!.cwd)).toBe(false);
	const checkout = realpathSync(s.repo);
	for (const call of [review!, report!]) {
		expect(call.argv).toEqual(
			expect.arrayContaining(["--sandbox", "strict", "--permission-mode", "dontAsk", "--no-memory"]),
		);
		expect(call.argv[call.argv.indexOf("--tools") + 1]).toBe("read_file");
		expect(call.argv[call.argv.indexOf("--reasoning-effort") + 1]).toBe("medium");
		const denied = denials(call);
		expect(denied).toEqual(expect.arrayContaining(["Bash", "Edit", "Write", "WebFetch", "WebSearch", "MCPTool"]));
		// Grok matches a rule against the path as written, so the home directory's paths and `..` are denied as such.
		expect(denied).toEqual(expect.arrayContaining(["Read(~/.grok/**)", "Read(**/../**)", "Read(../**)"]));
		// Every read outside the turn's directory is denied, the checkout's included, and none inside it.
		const outside = denied.flatMap((rule) => /^Read\((.*)\/\*\*\)$/.exec(rule)?.slice(1) ?? []);
		expect(outside.some((path) => checkout.startsWith(`${path}/`))).toBe(true);
		expect(outside.some((path) => `${call.cwd}/`.startsWith(`${path}/`))).toBe(false);
		// The base's instructions, never the head's, and none of the user's Claude Code or Cursor configuration.
		const rules = call.argv[call.argv.indexOf("--rules") + 1]!;
		expect(rules).toContain("BASE-ROOT rule");
		expect(rules).not.toContain("HEAD-ROOT rule");
		expect(call.env).toMatchObject({ GROK_CLAUDE_HOOKS_ENABLED: "0", GROK_CURSOR_MCPS_ENABLED: "0" });
		expect(call.env.XAI_API_KEY).toBeUndefined();
		// It reads an export of the head and the change's diff, which the prompt names by absolute path.
		expect(call.workspace).toMatchObject({ "head/src/lib.ts": "export const x = 2;\n" });
		expect(call.workspace!["diff-1.diff"]).toContain("+export const x = 2;");
		expect(call.stdin).toContain(`\`${call.cwd}/head\``);
		expect(call.argv.at(-2)).toBe("--prompt-file");
	}
	expect(review!.argv).not.toContain("--json-schema");
	expect(report!.argv[report!.argv.indexOf("--resume") + 1]).toBe(session);
	expect(report!.argv).toContain("--json-schema");
	// Input counts both cache buckets.
	expect(first.stdout).toContain(
		"usage review input 500 cached 100 output 60\nusage findings input 700 cached 500 output 30\n",
	);

	// A later round resumes the session from the same directory, with the diff since the last head.
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	const before = s.calls().length;
	const later = await quest(
		"--root",
		s.repo,
		"review",
		"--size",
		"XS",
		"--responses",
		join(s.repo, ".tmp", "responses.md"),
	);
	expect(later.code, later.stderr).toBe(0);
	const [resumed, ...rest] = grokTurns(s.calls().slice(before));
	expect(rest).toEqual([]);
	expect(resumed!.argv[resumed!.argv.indexOf("--resume") + 1]).toBe(session);
	expect(resumed!.cwd).toBe(review!.cwd);
	expect(resumed!.workspace!["diff-2.diff"]).toContain("+export const x = 3;");

	// A round under another agent directory, where grok cannot find the session, starts a new one that still settles
	// the open finding.
	const elsewhere = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), `quest-place-${process.pid}`);
	mkdirSync(elsewhere, { mode: 0o700 });
	try {
		stubEnv("XDG_RUNTIME_DIR", elsewhere);
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "again");
		const moved = s.calls().length;
		const away = await quest(
			"--root",
			s.repo,
			"review",
			"--size",
			"XS",
			"--responses",
			join(s.repo, ".tmp", "responses.md"),
		);
		expect(away.code, away.stderr).toBe(0);
		const [opened] = grokTurns(s.calls().slice(moved));
		expect(opened!.argv).not.toContain("--resume");
		expect(opened!.argv[opened!.argv.indexOf("--session-id") + 1]).not.toBe(session);
		expect(opened!.cwd.startsWith(`${realpathSync(elsewhere)}/`)).toBe(true);
		expect(opened!.stdin).toContain("Off by one");
	} finally {
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

grokFakes("a passing Grok round repeats where its agent directory cannot be made, creating nothing", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands.", findings: [] }));
	const first = await quest("--root", s.repo, "review", "--size", "XS");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual(["reviewer grok grok-4.7 medium"]);
	// As a runtime directory logout removed, under a parent this user cannot write.
	const locked = tempDir();
	chmodSync(locked, 0o500);
	try {
		stubEnv("XDG_RUNTIME_DIR", join(locked, "gone"));
		const before = s.calls().length;
		const again = await quest("--root", s.repo, "review", "--size", "XS");
		expect(again.code, again.stderr).toBe(0);
		expect(reviewersOf(again.stdout)).toEqual(["reviewer grok grok-4.7 medium"]);
		expect(grokTurns(s.calls().slice(before))).toEqual([]);
		expect(existsSync(join(locked, "gone"))).toBe(false);
	} finally {
		chmodSync(locked, 0o700);
	}
});

grokFakes("a Grok that cannot run passes its XXS seat to Sol, then Opus, recording why", async () => {
	const s = setup();
	const run = async (reason: string, reviewer = "reviewer codex gpt-6.2-sol medium") => {
		const out = await quest("--root", s.repo, "review", "--size", "XS", "--new");
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toContain(`\nskipped grok grok-4.7 medium ${reason}\n`);
		expect(reviewersOf(out.stdout)).toEqual([reviewer]);
		return out;
	};
	stubEnv("FAKE_FAILS", "grok");
	stubEnv("FAKE_LIMITED", "1");
	await run("usage limit, resets unknown");
	stubEnv("FAKE_LIMITED", undefined);
	// A shell's key does not stand in for the login.
	stubEnv("XAI_API_KEY", "xai-shell");
	stubEnv("FAKE_LOGGED_OUT", "1");
	await run("logged out");
	stubEnv("FAKE_LOGGED_OUT", undefined);
	stubEnv("FAKE_REJECTED", "1");
	await run("login rejected");
	stubEnv("FAKE_REJECTED", undefined);
	// Grok only warns when its sandbox cannot apply, and goes on unconfined, which quest refuses.
	stubEnv("FAKE_UNCONFINED", "1");
	await run("not supported");
	stubEnv("FAKE_UNCONFINED", undefined);
	stubEnv("FAKE_FAILS", undefined);
	// More paths beside the agent directory than a command line's deny rules hold, as beside a crowded /tmp: twice
	// the system's limit in rules, each path named twice.
	const runtime = process.env.XDG_RUNTIME_DIR;
	const crowded = join(runtime ?? tmpdir(), `quest-crowded-${process.pid}`);
	mkdirSync(join(crowded, "agent"), { recursive: true, mode: 0o700 });
	try {
		const limit = Number(execFileSync("getconf", ["ARG_MAX"], { encoding: "utf8" }));
		const name = "x".repeat(200);
		for (let i = 0; i < limit / (crowded.length + name.length); i++)
			writeFileSync(join(crowded, `${name}-${i}`), "");
		stubEnv("XDG_RUNTIME_DIR", join(crowded, "agent"));
		await run("not supported");
	} finally {
		rmSync(crowded, { recursive: true, force: true });
		stubEnv("XDG_RUNTIME_DIR", runtime);
	}
	stubEnv("FAKE_FAILS", "grok");
	// With no grok installed and Sol at its limit, Opus reviews. Only the fakes and git are on PATH, so no grok install
	// outside the fakes is found either.
	rmSync(join(s.bin, "grok"));
	const only = join(s.bin, "..", "git-only");
	mkdirSync(only);
	symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(only, "git"));
	stubEnv("PATH", `${s.bin}:${only}`);
	stubEnv("FAKE_FAILS", "gpt-6.2-sol");
	stubEnv("FAKE_LIMITED", "reset");
	const opus = await run("not installed", "reviewer claude claude-opus-5-5 medium");
	expect(opus.stdout).toMatch(/\nskipped codex gpt-6.2-sol medium usage limit[^\n]*\n/);
});

grokFakes("an exploring XXS PR starts on Sol, leaving Grok last", async () => {
	const s = setup();
	// acme/widget#5 draws the exploring arm.
	onGitHub(s.repo, [{ number: 5, body: "" }]);
	try {
		const out = await quest("--root", s.repo, "review", "--size", "XS", "--json");
		expect(out.code, out.stderr).toBe(0);
		const { rounds, explored } = JSON.parse(out.stdout);
		expect(explored).toEqual({ harness: "grok", model: "grok-4.7", effort: "medium" });
		expect(rounds.map((r: Round) => `${r.reviewer} ${r.model} ${r.effort}`)).toEqual(["codex gpt-6.2-sol medium"]);
		expect(grokTurns(s.calls())).toEqual([]);
	} finally {
		unstubAllGlobals();
	}
});

grokFakes("a grok reviewer's session is queued with its tokens, which token-max cannot read", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, [{ number: 8, body: null }]);
	const state = tempDir();
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("QUEST_FORGE", "github");
	mkdirSync(join(state, "quest", "records"), { recursive: true });
	writeFileSync(join(state, "quest", "records", "sender.pid"), String(process.pid));
	const pending = join(state, "quest", "records", "pending");
	const queued = () =>
		readdirSync(pending)
			.map((name) => JSON.parse(readFileSync(join(pending, name), "utf8")))
			.filter((each) => each.harness === "grok");
	try {
		const first = await quest("--root", s.repo, "review", "--size", "XS");
		expect(first.code, first.stderr).toBe(0);
		const [grok, ...more] = queued();
		expect(more).toEqual([]);
		expect(grok).toMatchObject({
			session: grokTurns(s.calls())[0]!.argv[grokTurns(s.calls())[0]!.argv.indexOf("--session-id") + 1],
			reviewed: { pull: "https://github.com/acme/widget/pull/8", role: "reviewing" },
			// The review turn's and the report turn's.
			untracked: { model: "grok-4.7", effort: "medium", input: 1200, cached: 600, output: 90 },
		});
		// A later round adds its turn to the session's total.
		rmSync(pending, { recursive: true });
		write(s.repo, ".tmp/responses.md", "1. Refuted.\n");
		stubEnv("FAKE_DISPOSITION", "refuted");
		const later = await quest(
			"--root",
			s.repo,
			"review",
			"--size",
			"XS",
			"--responses",
			join(s.repo, ".tmp", "responses.md"),
		);
		expect(later.code, later.stderr).toBe(0);
		expect(queued()[0].untracked).toMatchObject({ input: 1900, cached: 1100, output: 120 });
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"the classifier sets the tier from the diff and the base's risk file, once per head",
	async () => {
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
		expect(call!.stdin).toContain(
			`\`git diff --stat --patch ${git(s.repo, "merge-base", "HEAD", "origin/main")}..`,
		);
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
	},
	20_000,
);

fakes("a base risk file still listing the retired ## Automatic classes is reviewed, granting nothing", async () => {
	const s = setup();
	moveBase(s.repo, (dir) =>
		write(dir, "RISK.md", `${riskFile([])}\n## Automatic\n\n- \`code\` (\`src/**\`) - only code\n- not a class\n`),
	);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "low", reason: "Only code." }));
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toContain("\nrisk low Only code.\n");
	const call = classifying(s.calls()).at(-1)!;
	expect(Object.keys(JSON.parse(call.argv[call.argv.indexOf("--json-schema") + 1]!).properties).sort()).toEqual([
		"reason",
		"tier",
	]);
});

fakes(
	"a base with no risk file classifies a change removing plans, and holds workflows high",
	async () => {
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

		// Adding a plan is at least medium, as under a risk file.
		git(s.repo, "checkout", "-qB", "plans", "origin/main");
		write(s.repo, "quest/m0/new.md", "# [S] New\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "new plan");
		stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It adds a plan." }));
		const added = await quest("--root", s.repo, "review");
		expect(added.code, added.stderr).toBe(0);
		expect(added.stdout).toContain("\nrisk medium It adds a plan.\n");
		const adding = classifying(s.calls())[2]!;
		expect(adding.stdin).toContain("It adds to plans under `quest/`");

		// A workflow is high by its path, with no model.
		for (const path of [".github/workflows/ci.yml", ".github/actions/setup/action.yml"]) {
			git(s.repo, "checkout", "-qB", "ci", "origin/main");
			write(s.repo, path, "on: push\n");
			write(s.repo, "quest/m0/plan.md", "# [S] A plan\n");
			git(s.repo, "add", ".");
			git(s.repo, "commit", "-qm", "ci");
			const ci = await quest("--root", s.repo, "review");
			expect(ci.code, ci.stderr).toBe(0);
			expect(ci.stdout).toContain(`\nrisk high it changes ${path}, which is always high: `);
		}
		expect(classifying(s.calls())).toHaveLength(3);
	},
	30_000,
);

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
