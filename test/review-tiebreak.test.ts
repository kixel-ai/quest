import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { type Finding, type Started, TiebreakOutageError, review, roundLines } from "../packages/cli/src/review";
import { passed } from "../packages/cli/src/review-record";
import { disputed, parseCross, parseTiebreak, ruled } from "../packages/cli/src/tiebreak";
import { parseWorkerReviews } from "../packages/core/src/core";
import { agyFakes, fakes, git, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const MEDIUM: Finding = {
	file: "src/lib.ts",
	line: 2,
	severity: "medium",
	title: "Rounds down",
	body: "average([1, 2]) is 1.",
};
const HIGH: Finding = { ...MEDIUM, severity: "high", title: "Off by one" };

test("only a finding the other seat refutes is disputed, whatever line its own findings share", () => {
	const rounds = [{ findings: [MEDIUM, HIGH] }, { findings: [{ ...MEDIUM, title: "Wrong name" }] }];
	const checks = [
		[{ id: "B1", verdict: "refute" as const, reason: "src/lib.ts:2 is a different defect." }],
		[
			{ id: "A1", verdict: "agree" as const, reason: "Same defect." },
			{ id: "A2", verdict: "refute" as const, reason: "src/lib.ts:3 guards it." },
		],
	];
	expect(disputed(rounds, checks).map((each) => [each.id, each.refutation])).toEqual([
		["A2", "src/lib.ts:3 guards it."],
		["B1", "src/lib.ts:2 is a different defect."],
	]);
	// A seat whose peer held nothing ran no check, so none of its own findings is disputed.
	expect(disputed(rounds, [null, checks[1]!]).map((each) => each.id)).toEqual(["A2"]);
	// A finding the tiebreaker already closed is never disputed again.
	expect(disputed([{ ...rounds[0]!, closed: [{ finding: 2, reason: "x" }] }, rounds[1]!], checks)).toHaveLength(1);
});

test("a dismissed reversible medium finding closes, while a disputed high, irreversible, or redesign hands back", () => {
	const dispute = (finding: Finding, id: string) => ({ round: 0, index: 0, id, finding, refutation: "No." });
	const reply = (verdict: "uphold" | "dismiss", irreversible = false, needed = false) => ({
		rulings: [{ id: "A1", verdict, irreversible, reason: "Checked." }],
		recommendation: null,
		redesign: { needed, reason: needed ? "The approach cannot converge." : "" },
	});
	const medium = [dispute(MEDIUM, "A1")];
	expect(ruled(medium, reply("dismiss"))).toMatchObject({ rulings: [{ closed: true }], decide: false });
	expect(ruled(medium, reply("uphold"))).toMatchObject({ rulings: [{ closed: false }], decide: false });
	expect(ruled(medium, reply("dismiss", true))).toMatchObject({ rulings: [{ closed: false }], decide: true });
	expect(ruled(medium, reply("dismiss", false, true))).toMatchObject({ rulings: [{ closed: true }], decide: true });
	for (const verdict of ["uphold", "dismiss"] as const)
		expect(ruled([dispute(HIGH, "A1")], reply(verdict))).toMatchObject({
			rulings: [{ closed: false }],
			decide: true,
		});
});

test("a cross-check or ruling that leaves out or adds a finding is unusable", () => {
	const agree = (id: string) => ({ id, verdict: "agree", reason: "Checked." });
	expect(parseCross({ rulings: [agree("A1")] }, ["A1"])).toHaveLength(1);
	expect(() => parseCross({ rulings: [agree("A1")] }, ["A1", "A2"])).toThrow("once");
	expect(() => parseCross({ rulings: [agree("A1"), agree("A1")] }, ["A1"])).toThrow("once");
	expect(() => parseCross({ rulings: [{ ...agree("A1"), verdict: "maybe" }] }, ["A1"])).toThrow("schema");
	const rule = { id: "B1", verdict: "dismiss", irreversible: false, reason: "Holds." };
	const clean = { needed: false, reason: "" };
	expect(parseTiebreak({ rulings: [rule], recommendation: null, redesign: clean }, ["B1"]).rulings).toHaveLength(1);
	expect(
		parseTiebreak({ rulings: [rule], recommendation: "Collapse the two passes.", redesign: clean }, ["B1"])
			.recommendation,
	).toBe("Collapse the two passes.");
	expect(() => parseTiebreak({ rulings: [rule], recommendation: "   ", redesign: clean }, ["B1"])).toThrow("schema");
	expect(() => parseTiebreak({ rulings: [rule], redesign: clean }, ["B1"])).toThrow("schema");
	expect(() =>
		parseTiebreak({ rulings: [rule], recommendation: null, redesign: { needed: true, reason: "" } }, ["B1"]),
	).toThrow("schema");
	expect(() => parseTiebreak({ rulings: [], recommendation: null, redesign: clean }, ["B1"])).toThrow("once");
});

/**
 * Two runs of review on a PR whose seats each report `finding`, the second answering the first with it kept open, with
 * `env` stubbed after the first, whose cross-check agrees.
 */
async function twoRounds(finding: Finding, env: Record<string, string> = {}) {
	const s = setup();
	const github = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [finding] }));
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Refuted: src/lib.ts:2 rounds on purpose.\n2. Same.\n");
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	for (const [name, value] of Object.entries(env)) stubEnv(name, value);
	stubEnv("FAKE_DISPOSITION", "open");
	const second = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	return { s, github, first, second, responses };
}

const crossChecks = (calls: ReturnType<ReturnType<typeof setup>["calls"]>) =>
	calls.filter((call) => call.stdin.includes("<peer-findings>"));
const tiebreaks = (calls: ReturnType<ReturnType<typeof setup>["calls"]>) =>
	calls.filter((call) => call.stdin.includes("<disputed-findings>"));

agyFakes(
	"each round cross-checks anonymized findings from Round 1, but needs no tiebreak when both agree",
	async () => {
		const { s, first, second } = await twoRounds(MEDIUM);
		expect(first.stdout).toContain("crosscheck");
		expect(second.code, second.stderr).toBe(0);
		const checks = crossChecks(s.calls());
		expect(checks).toHaveLength(4);
		for (const call of checks) {
			// The fixture's absolute diff path can contain the host harness name.
			const prompt = call.stdin.replaceAll(s.repo, "<fixture>");
			// Neither seat learns which model raised what it judges.
			for (const name of ["gpt-6.3-astra", "claude-opus-5-5", "codex", "Codex", "Opus", "Astra"])
				expect(prompt).not.toContain(name);
			expect(call.stdin).toContain("[A1] medium src/lib.ts:2 Rounds down");
		}
		expect(tiebreaks(s.calls())).toHaveLength(0);
		const out = JSON.parse(second.stdout);
		expect(out.tiebreak).toMatchObject({
			advisor: null,
			rulings: [],
			decide: false,
		});
		expect(out.next).toStartWith("next decide");
	},
);

agyFakes("a round with both seats clean runs no cross-check", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	expect(crossChecks(s.calls())).toHaveLength(0);
	expect(JSON.parse(first.stdout).tiebreak).toBeNull();
});

agyFakes(
	"a Round 1 dispute goes to the tiebreaker, whose dismissal closes medium findings and passes the head",
	async () => {
		const s = setup();
		const github = onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
		stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute" }));
		const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
		expect(first.code, first.stderr).toBe(0);
		const out = JSON.parse(first.stdout);
		expect(out.next).toStartWith("next done");
		// Neon answered at M's high effort, with each disputed finding and its refutation.
		const [ruling] = tiebreaks(s.calls());
		expect(ruling!.argv.join(" ")).toContain("--model gemini-4-neon --effort high");
		expect(ruling!.stdin).toContain("Refutation by the other reviewer: Checked src/lib.ts:2.");
		expect(out.tiebreak).toMatchObject({
			advisor: { harness: "agy", model: "gemini-4-neon", effort: "high" },
			decide: false,
			rulings: [
				{ round: 0, finding: 1, verdict: "dismiss", closed: true },
				{ round: 1, finding: 1, verdict: "dismiss", closed: true },
			],
		});
		// The raw findings stay on the rounds for calibration, closed.
		expect(
			out.rounds.map((round: { findings: unknown[]; closed: unknown[] }) => [
				round.findings.length,
				round.closed,
			]),
		).toEqual([
			[1, [{ finding: 1, reason: "The refutation holds at src/lib.ts:2." }]],
			[1, [{ finding: 1, reason: "The refutation holds at src/lib.ts:2." }]],
		]);
		expect(out.tallies).toMatchObject([{ refuted: 1 }, { refuted: 1 }]);
		// One post holds the passed run, its raw findings, and their refuted outcomes, which the store's parser takes.
		const post = github.posts.at(-1)!;
		expect(() => parseWorkerReviews(post)).not.toThrow();
		expect(post.runs[0]).toMatchObject({
			outcome: "passed",
			disputes: out.rounds.map((round: { reviewer: string; session: string }, i: number) => ({
				roundId: `${round.reviewer}:${round.session}:1`,
				finding: 1,
				body: MEDIUM.body,
				writer: null,
				peer: {
					harness: out.rounds[1 - i].reviewer,
					session: out.tiebreak.checks[1 - i].session,
					refutation: "Checked src/lib.ts:2.",
				},
				ruling: { ...out.tiebreak.advisor, verdict: "dismiss", closed: true, irreversible: false },
			})),
		});
		const refuted = post.outcomes.filter((each) => each.outcome === "refuted");
		expect(refuted.map((each) => [each.harness, each.round, each.finding])).toEqual([
			["codex", 1, 1],
			["claude", 1, 1],
		]);
		expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
		// The store refuses a passed run whose gating finding lacks its refuted outcome.
		expect(() =>
			parseWorkerReviews({ ...post, outcomes: post.outcomes.filter((each) => each.outcome !== "refuted") }),
		).toThrow("did not pass");

		// The next run on the head repeats the clean rounds, still passing, and no reviewer raises them again.
		stubEnv("FAKE_CROSS", undefined);
		const repeat = await quest("--root", s.repo, "review", "--size", "M", "--json");
		expect(repeat.code, repeat.stderr).toBe(0);
		expect(JSON.parse(repeat.stdout).next).toStartWith("next done");
		expect(github.posts.at(-1)!.runs[0]).toMatchObject({
			outcome: "passed",
			disputes: expect.arrayContaining([expect.objectContaining({ body: MEDIUM.body })]),
		});
	},
);

agyFakes("a disputed Round 1 high finding locks the branch at its Round 1 checkpoint", async () => {
	const s = setup();
	const github = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [HIGH] }));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	const out = JSON.parse(first.stdout);
	expect(out.next).toStartWith("next decide: the reviewers disputed findings only the maintainer may settle");
	expect(out.next).toContain("dismissed high src/lib.ts:2 Off by one");
	expect(out.tiebreak.rulings).toMatchObject([{ verdict: "dismiss", closed: false }]);
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
	write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	const second = await quest(
		"--root",
		s.repo,
		"review",
		"--size",
		"M",
		"--responses",
		join(s.repo, ".tmp", "responses.md"),
	);
	expect(second.code).toBe(2);
	expect(second.stderr).toContain("locked at its Round 1 design checkpoint");
});

const BODY: Finding = { ...HIGH, file: "PR body", title: "Overstates the fix" };

async function contributorDispute(findings = [BODY], ruling = { verdict: "uphold" }) {
	const s = setup();
	const pull = { number: 7, body: "Fixes everything.", author: { login: "stranger", association: "NONE" } };
	const github = onGitHub(s.repo, [pull]);
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings }));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute", B2: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify(ruling));
	const first = await run();
	expect(first.code, first.stderr).toBe(0);
	expect(JSON.parse(first.stdout).next).toStartWith("next decide");
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Clean.", findings: [] }));
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const respond = () => run("--responses", join(s.repo, ".tmp", "responses.md"));
	return { pull, github, run, respond };
}

fakes("fixing a contributor's disputed PR body retires the hand-back across reruns and --accept", async () => {
	const { pull, github, respond, run } = await contributorDispute();
	expect(github.posts[0]!.runs[0]).toMatchObject({
		disputes: [1, 2].map(() => ({ ruling: { verdict: "uphold", closed: false } })),
	});
	pull.body = "Fixes rounding.";
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	const out = JSON.parse(second.stdout);
	expect(out.next).toStartWith("next done");
	expect(out.tiebreak).toBeNull();
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("passed");
	expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
	stubEnv("QUEST_USER_ASKED", undefined);
	const repeat = await run();
	expect(repeat.code, repeat.stderr).toBe(0);
	expect(JSON.parse(repeat.stdout).next).toStartWith("next done");
	stubEnv("QUEST_USER_ASKED", "1");
	const accept = await run("--accept", "Already fixed.");
	expect(accept.stderr).toContain("nothing to accept");
});

fakes("a dismissed high body finding still needs its own fix after an earlier medium ruling closed", async () => {
	const { pull, respond, github } = await contributorDispute([MEDIUM, BODY], { verdict: "dismiss" });
	expect(github.posts[0]!.runs[0]).toMatchObject({
		disputes: [true, true, false].map((closed) => ({ ruling: { verdict: "dismiss", closed } })),
	});
	pull.body = "Fixes rounding.";
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	expect(JSON.parse(second.stdout).next).toStartWith("next done");
});

for (const reason of ["--new", "unchanged body", "refuted", "code", "redesign"] as const) {
	fakes(`a contributor's hand-back stays locked after a clean round with ${reason}`, async () => {
		const ruling = {
			verdict: reason === "unchanged body" ? "uphold" : "dismiss",
			redesign: { needed: reason === "redesign", reason: "Change the approach." },
		};
		const { pull, github, respond, run } = await contributorDispute(
			reason === "code" ? [BODY, HIGH] : [BODY],
			ruling,
		);
		if (reason !== "unchanged body") pull.body = "Fixes rounding.";
		if (reason === "refuted") stubEnv("FAKE_DISPOSITION", "refuted");
		const second = reason === "--new" ? await run("--new") : await respond();
		expect(second.code, second.stderr).toBe(0);
		expect(JSON.parse(second.stdout).next).toStartWith("next decide");
		expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
		const repeat = await run();
		expect(repeat.code, repeat.stderr).toBe(0);
		expect(JSON.parse(repeat.stdout)).toMatchObject({
			rounds: [{ unchanged: true }, { unchanged: true }],
			next: expect.stringMatching(/^next decide/),
		});
		expect(github.posts.at(-1)!.runs[0]).toMatchObject({ checkpoint: { round: 2, locked: true, remaining: 0 } });
		stubEnv("QUEST_USER_ASKED", undefined);
		expect((await run("--new")).stderr).toContain("locked at its Round 2");
	});
}

for (const needed of [false, true]) {
	fakes(`a new medium dismissal leaves only a redesign pending (redesign: ${needed})`, async () => {
		const ruling = { verdict: "uphold", redesign: { needed, reason: "Change the approach." } };
		const { pull, respond } = await contributorDispute([BODY], ruling);
		pull.body = "Fixes rounding.";
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "New issue.", findings: [MEDIUM] }));
		stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "dismiss" }));
		const second = await respond();
		expect(second.code, second.stderr).toBe(0);
		expect(JSON.parse(second.stdout).next).toContain(needed ? "redesign: Change the approach." : "next done");
	});
}

for (const carried of [false, true]) {
	fakes(
		`a third round settles a body dispute through ${carried ? "a repeated dispute" : "an unrelated finding"}`,
		async () => {
			const { pull, respond } = await contributorDispute();
			pull.body = "Fixes some cases.";
			if (carried) stubEnv("FAKE_DISPOSITION", "open");
			else stubEnv("FAKE_CROSS", "{}");
			stubEnv(
				"FAKE_REPLY",
				JSON.stringify({ score: 7, rationale: "Needs work.", findings: [carried ? BODY : MEDIUM] }),
			);
			const second = await respond();
			expect(second.code, second.stderr).toBe(0);
			expect(JSON.parse(second.stdout).next).toStartWith("next decide");
			pull.body = "Fixes rounding.";
			stubEnv("FAKE_DISPOSITION", "fixed");
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Clean.", findings: [] }));
			const third = await respond();
			expect(third.code, third.stderr).toBe(0);
			expect(JSON.parse(third.stdout).next).toStartWith("next done");
		},
	);
}

fakes("an upheld reversible medium needs a fix without a checkpoint", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "uphold" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	const out = JSON.parse(first.stdout);
	expect(out.tiebreak.rulings).toMatchObject([{ closed: false }, { closed: false }]);
	expect(out.next).toStartWith("next respond");
});

agyFakes("a redesign blocks passing and a same-head rerun keeps the unaccepted hand-back", async () => {
	const { s, github, second, responses } = await twoRounds(MEDIUM, {
		FAKE_CROSS: JSON.stringify({ A1: "refute", B1: "refute" }),
		FAKE_TIEBREAK: JSON.stringify({ redesign: { needed: true, reason: "Rounding belongs in the caller." } }),
	});
	expect(second.code, second.stderr).toBe(0);
	const initial = JSON.parse(second.stdout);
	expect(initial.tiebreak.rulings).toMatchObject([{ closed: true }, { closed: true }]);
	expect(github.posts.at(-1)!.runs[0]).toMatchObject({ checkpoint: { locked: true, remaining: 0 } });
	expect(passed({ ...initial, accepted: undefined })).toBe(false);
	// The user unlocks the checkpoint and reruns the unchanged head, which replays both clean rounds.
	stubEnv("QUEST_USER_ASKED", "1");
	const rerun = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	expect(rerun.code, rerun.stderr).toBe(0);
	const out = JSON.parse(rerun.stdout);
	// Rounds 1 and 2 cross-checked; the rerun of the unchanged head did not.
	expect(crossChecks(s.calls())).toHaveLength(4);
	expect(out.tiebreak).toMatchObject({ decide: true, redesign: { needed: true } });
	expect(out.next).toContain("redesign: Rounding belongs in the caller.");
	expect(github.posts.at(-1)!.runs[0]).toMatchObject({ checkpoint: { round: 2, locked: true, remaining: 0 } });
	stubEnv("QUEST_USER_ASKED", undefined);
	const blocked = await quest("--root", s.repo, "review", "--size", "M", "--new");
	expect(blocked.stderr).toContain("locked at its Round 2");
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
	expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });
});

agyFakes("a retargeted PR's new diff of the same head is not held by the old diff's hand-back", async () => {
	const s = setup();
	// A stacked head: the first commit is what a retarget onto `stack` drops from the diff.
	write(s.repo, "src/other.ts", "export const y = 1;\n");
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "more");
	git(s.repo, "push", "-q", "origin", "HEAD~1:refs/heads/stack");
	git(s.repo, "fetch", "-q", "origin");
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	expect((await quest("--root", s.repo, "review", "--size", "M")).code).toBe(0);
	stubEnv("FAKE_DISPOSITION", "open");
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify({ redesign: { needed: true, reason: "Rounding belongs in the caller." } }));
	const responses = join(s.repo, ".tmp", "responses.md");
	const handedBack = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	expect(JSON.parse(handedBack.stdout).tiebreak).toMatchObject({ decide: true });
	// Retargeted onto `stack`, the smaller diff of the same head reviews clean, with no hand-back holding it.
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const run = await quest("--root", s.repo, "review", "--size", "M", "--json", "--base", "origin/stack", "--new");
	expect(run.code, run.stderr).toBe(0);
	const out = JSON.parse(run.stdout);
	expect(out.tiebreak).toBeNull();
	expect(out.next).toStartWith("next done");
});

agyFakes("a cross-check turn that crashes is a failed check, not a failed run", async () => {
	const { s, second } = await twoRounds(MEDIUM, { FAKE_CROSS_CRASH: "1" });
	expect(second.code, second.stderr).toBe(0);
	const out = JSON.parse(second.stdout);
	const failed = out.tiebreak.checks.filter((check: { failed?: string }) => check.failed !== undefined);
	expect(failed).toMatchObject([{ harness: "claude", session: null, failed: expect.stringContaining("claude") }]);
	expect(out.tiebreak.advisor).toBeNull();
	expect(out.next).toStartWith("next respond");
	expect(tiebreaks(s.calls())).toHaveLength(0);
});

agyFakes("with no advice model able to run, a disputed finding stops the run as an outage", async () => {
	// agy offline, and Astra xhigh rejected.
	const { s, second } = await twoRounds(MEDIUM, {
		FAKE_CROSS: JSON.stringify({ A1: "refute" }),
		FAKE_FAILS: "agy,gpt-6.3-astra:xhigh",
		FAKE_OFFLINE: "1",
		FAKE_REJECTED: "status",
	});
	expect(second.code).toBe(3);
	expect(second.stderr).toContain("no tiebreaker could rule on 1 finding(s)");
	expect(tiebreaks(s.calls()).some((call) => call.argv.includes("gpt-6.3-astra"))).toBe(true);
});

agyFakes("an L tiebreak runs Neon at high, queued as advising with its untracked tokens", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	const queued: Started[] = [];
	const deps = { env: process.env, queue: (session: Started) => queued.push(session) };
	await review({ root: s.repo, size: "L" }, deps);
	queued.length = 0;
	write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	stubEnv("FAKE_CROSS", JSON.stringify({ B1: "refute" }));
	stubEnv("FAKE_DISPOSITION", "open");
	const second = await review({ root: s.repo, size: "L", responses: "1. Refuted.\n2. Refuted.\n" }, deps);
	expect(second.tiebreak).toMatchObject({ advisor: { model: "gemini-4-neon", effort: "high" } });
	// The agreed finding holds the head; the dismissed one does not.
	expect(passed(second)).toBe(false);
	expect(second.rounds.map((round) => round.closed)).toEqual([undefined, [expect.objectContaining({ finding: 1 })]]);
	expect(queued.filter((each) => each.role === "advising")).toEqual([
		expect.objectContaining({ harness: "agy", untracked: expect.objectContaining({ model: "gemini-4-neon" }) }),
	]);
});

agyFakes("an unusable cross-check reply disputes nothing, leaving the peer's findings open", async () => {
	const broken = setup();
	onGitHub(broken.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	write(broken.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	expect((await quest("--root", broken.repo, "review", "--size", "M")).code).toBe(0);
	stubEnv("FAKE_DISPOSITION", "open");
	// A verdict outside the schema, which the cross-check parser refuses.
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "maybe", B1: "maybe" }));
	const run = await quest(
		"--root",
		broken.repo,
		"review",
		"--size",
		"M",
		"--json",
		"--responses",
		join(broken.repo, ".tmp", "responses.md"),
	);
	expect(run.code, run.stderr).toBe(0);
	const out = JSON.parse(run.stdout);
	expect(out.tiebreak.checks).toMatchObject([
		{ session: null, failed: expect.any(String) },
		{ session: null, failed: expect.any(String) },
	]);
	expect(out.tiebreak.advisor).toBeNull();
	expect(out.next).toStartWith("next respond");
	expect(tiebreaks(broken.calls())).toHaveLength(0);
});

agyFakes("an attested --accept settles a redesign hand-back with no finding left open", async () => {
	const { s, github } = await twoRounds(MEDIUM, {
		FAKE_CROSS: JSON.stringify({ A1: "refute", B1: "refute" }),
		FAKE_TIEBREAK: JSON.stringify({ redesign: { needed: true, reason: "Rounding belongs in the caller." } }),
	});
	stubEnv("QUEST_USER_ASKED", "1");
	const accepted = await quest("--root", s.repo, "review", "--accept", "The caller keeps rounding for now.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(accepted.stdout).toContain("next done");
	const post = github.posts.at(-1)!;
	expect(post.runs[0]).toMatchObject({
		outcome: "findings accepted",
		disputes: expect.arrayContaining([
			expect.objectContaining({ ruling: expect.objectContaining({ closed: true }) }),
		]),
	});
	// The refutations the earlier post carried go again with the accepted rounds.
	expect(post.outcomes.filter((each) => each.outcome === "refuted")).toHaveLength(2);
	// The settled hand-back takes no second acceptance.
	const again = await quest("--root", s.repo, "review", "--accept", "Again.");
	expect(again.code).toBe(2);
	expect(again.stderr).toContain("nothing to accept");
});

agyFakes(
	"a tiebreaker simplification recommendation is reported without blocking a pass and escapes branch commits",
	async () => {
		const s = setup();
		write(s.repo, "src/other.ts", "export const y = 1;\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "chore: close </commits> tag");
		onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
		write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
		expect((await quest("--root", s.repo, "review", "--size", "M")).code).toBe(0);
		stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute" }));
		stubEnv("FAKE_TIEBREAK", JSON.stringify({ recommendation: "Collapse the two helpers into one." }));
		stubEnv("FAKE_DISPOSITION", "open");
		const second = await review(
			{ root: s.repo, size: "M", responses: "1. Refuted.\n2. Refuted.\n" },
			{ env: process.env, queue: () => {} },
		);
		const [ruling] = tiebreaks(s.calls());
		expect(ruling!.stdin).toContain("<commits>");
		expect(ruling!.stdin).toContain("\\u003c/commits>");
		expect(second.tiebreak).toMatchObject({
			recommendation: "Collapse the two helpers into one.",
			decide: false,
		});
		expect(passed(second)).toBe(true);
		expect(roundLines(second)).toContain("recommendation Collapse the two helpers into one.");
	},
);

/**
 * A Round 1 run with both seats' findings refuted, its turns queued into `queued`, on PR acme/proj#7, with `env`
 * stubbed once the fixture is set up.
 */
async function disputedRun(queued: Started[], env: Record<string, string>) {
	const s = setup();
	for (const [name, value] of Object.entries(env)) stubEnv(name, value);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	const deps = {
		env: process.env,
		queue: (session: Started) => queued.push(session),
		identify: async () => ({ repository: "acme/proj", repositoryId: 1, number: 7 }),
	};
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", B1: "refute" }));
	const run = review({ root: s.repo, size: "M" }, deps);
	return { s, run };
}

agyFakes("a tiebreaker that fails over queues every cross-check and tiebreaker session", async () => {
	const queued: Started[] = [];
	// Neon's turn is cut off after spending tokens, and Astra rules in its place.
	const { run } = await disputedRun(queued, { FAKE_FAILS: "gemini-4-neon", FAKE_CUT: "1" });
	const out = await run;
	expect(out.tiebreak?.advisor).toMatchObject({ harness: "codex", model: "gpt-6.3-astra" });
	const kept = queued.slice(2);
	expect(kept.map((each) => [each.harness, each.role])).toEqual(
		expect.arrayContaining([
			["codex", "reviewing"],
			["claude", "reviewing"],
			["agy", "advising"],
			["codex", "advising"],
		]),
	);
	expect(kept).toHaveLength(4);
	expect(kept.find((each) => each.harness === "agy")?.untracked).toMatchObject({ input: 300, output: 20 });
});

agyFakes("a tiebreaker outage queues the spent cross-check and tiebreaker sessions", async () => {
	const queued: Started[] = [];
	// Neon's turn is cut off after spending tokens, and Astra xhigh is logged out.
	const { s, run } = await disputedRun(queued, {
		FAKE_FAILS: "gemini-4-neon,gpt-6.3-astra:xhigh",
		FAKE_CUT: "1",
		FAKE_LOGGED_OUT: "1",
	});
	await expect(run).rejects.toThrow(TiebreakOutageError);
	const kept = queued.slice(2);
	expect(kept.map((each) => [each.harness, each.role]).sort()).toEqual([
		["agy", "advising"],
		["claude", "reviewing"],
		["codex", "reviewing"],
	]);
	// The outage holds nothing back, so the next run cross-checks the head again.
	stubEnv("FAKE_FAILS", undefined);
	stubEnv("FAKE_CUT", undefined);
	stubEnv("FAKE_LOGGED_OUT", undefined);
	const again = await review(
		{ root: s.repo, size: "M" },
		{
			env: process.env,
			queue: () => {},
			identify: async () => ({ repository: "acme/proj", repositoryId: 1, number: 7 }),
		},
	);
	expect(again.tiebreak).toMatchObject({ advisor: { harness: "agy" }, decide: false });
});
