import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { parseReviews } from "@kixel-ai/quest-core";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import {
	parseDispute,
	parseJudgments,
	parseTiebreak,
	ruled,
	ruledDisputes,
	THIRD_VERDICTS,
	verdictsFor,
} from "../src/review/tiebreak";
import type { Finding } from "../src/review/types";
import { agyFakes, type Call, git, judges, quest, setup, write } from "./review-fakes";
import { onGitHub } from "./review-shared";
import {
	APPROACHES,
	HIGH,
	judgings,
	MEDIUM,
	PULL,
	raises,
	SECURITY,
	threeRounds,
	tiebreaks,
} from "./review-tiebreak-helpers";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

test("dismissed non-security findings close regardless of severity, while drop or Security pass hands back", () => {
	const dispute = (finding: Finding, id: string) => ({ round: 0, index: 0, id, finding, refutation: "No." });
	const reply = (
		rulingVerdict: "uphold" | "dismiss",
		adviceVerdict: "keep" | "revise" | "accept" | "drop" = "keep",
		irreversible = false,
	) => ({
		rulings: [{ id: "A1", verdict: rulingVerdict, irreversible, reason: "Checked." }],
		approaches: APPROACHES,
		recommendation: "Keep current",
		verdict: adviceVerdict,
		rationale: "Fits the goal.",
		steps: ["Apply verdict."],
	});
	const medium = [dispute(MEDIUM, "A1")];
	expect(ruled(medium, reply("dismiss", "keep"))).toMatchObject({ rulings: [{ closed: true }], decide: false });
	expect(ruled(medium, reply("uphold", "keep"))).toMatchObject({ rulings: [{ closed: false }], decide: false });
	expect(ruled(medium, reply("dismiss", "revise"))).toMatchObject({ rulings: [{ closed: true }], decide: false });
	expect(ruled(medium, reply("dismiss", "accept"))).toMatchObject({ rulings: [{ closed: true }], decide: false });
	expect(ruled(medium, reply("dismiss", "drop"))).toMatchObject({ rulings: [{ closed: true }], decide: true });
	// High and irreversible non-security findings close on dismiss without locking for the maintainer.
	expect(ruled(medium, reply("dismiss", "keep", true))).toMatchObject({ rulings: [{ closed: true }], decide: false });
	expect(ruled([dispute(HIGH, "A1")], reply("dismiss", "keep"))).toMatchObject({
		rulings: [{ closed: true }],
		decide: false,
	});
	// A disputed Security pass finding never closes and always hands back to the maintainer.
	for (const verdict of ["uphold", "dismiss"] as const)
		expect(ruled([dispute(SECURITY, "A1")], reply(verdict, "keep"))).toMatchObject({
			rulings: [{ closed: false }],
			decide: true,
		});
	// Manual branches (`quest-plan/*` / `quest-import/*`) hand back on any non-`keep` verdict.
	expect(ruled(medium, reply("dismiss", "keep"), true)).toMatchObject({ decide: false });
	for (const v of ["revise", "accept", "drop"] as const)
		expect(ruled(medium, reply("dismiss", v), true)).toMatchObject({ decide: true });
	// Contributor PRs hand back on `accept` (never auto-accepting).
	expect(ruled(medium, reply("dismiss", "revise"), false, true)).toMatchObject({ decide: false });
	expect(ruled(medium, reply("dismiss", "accept"), false, true)).toMatchObject({ decide: true });
});

test("a judgment or ruling that leaves out or adds a finding is unusable", () => {
	const agree = (id: string) => ({ id, verdict: "agree", reason: "Checked." });
	expect(parseJudgments({ rulings: [agree("A1")] }, ["A1"])).toHaveLength(1);
	expect(() => parseJudgments({ rulings: [agree("A1")] }, ["A1", "A2"])).toThrow("once");
	expect(() => parseJudgments({ rulings: [agree("A1"), agree("A1")] }, ["A1"])).toThrow("once");
	expect(() => parseJudgments({ rulings: [{ ...agree("A1"), verdict: "maybe" }] }, ["A1"])).toThrow("schema");
	const rule = { id: "B1", verdict: "dismiss", irreversible: false, reason: "Holds." };
	const base = {
		rulings: [rule],
		approaches: APPROACHES,
		recommendation: "Simplify",
		verdict: "revise",
		rationale: "Collapsing helpers removes duplicate logic.",
		steps: ["Merge helper A and B."],
	};
	expect(parseTiebreak(base, ["B1"]).rulings).toHaveLength(1);
	expect(parseTiebreak(base, ["B1"]).recommendation).toBe("Simplify");
	expect(() => parseTiebreak({ ...base, recommendation: "Unknown" }, ["B1"])).toThrow("did not compare");
	expect(() => parseTiebreak({ ...base, approaches: [APPROACHES[0]] }, ["B1"])).toThrow("schema");
	expect(() => parseTiebreak({ ...base, verdict: "maybe" }, ["B1"])).toThrow("schema");
	expect(() => parseTiebreak({ ...base, rationale: "   " }, ["B1"])).toThrow("schema");
	expect(() => parseTiebreak({ ...base, rulings: [] }, ["B1"])).toThrow("once");
	// A third failure and a stall take only their own verdicts, and `continue` names its test.
	expect(() => parseTiebreak(base, ["B1"], THIRD_VERDICTS)).toThrow("schema");
	expect(() => parseTiebreak({ ...base, verdict: "split" }, ["B1"])).toThrow("schema");
	expect(parseTiebreak({ ...base, verdict: "split", test: null }, ["B1"], THIRD_VERDICTS).verdict).toBe("split");
	expect(parseTiebreak({ ...base, verdict: "drop", test: null }, ["B1"], THIRD_VERDICTS).verdict).toBe("drop");
	expect(() => parseTiebreak({ ...base, verdict: "continue", test: null }, ["B1"], THIRD_VERDICTS)).toThrow(
		"behavior test",
	);
	// Accepting defers every open finding, so no advisor may while a dispute goes unruled.
	expect(verdictsFor("stall", false)).toContain("accept");
	expect(() => parseTiebreak({ ...base, verdict: "accept" }, ["B1"], verdictsFor("stall", true))).toThrow("schema");
	expect(parseDispute({ rulings: [rule] }, ["B1"])).toHaveLength(1);
	expect(() => parseDispute({ rulings: [] }, ["B1"])).toThrow("once");
	expect(() => parseDispute({ rulings: [{ ...rule, verdict: "maybe" }] }, ["B1"])).toThrow("schema");
	const dispute = { round: 0, index: 0, id: "B1", finding: MEDIUM, refutation: "No." };
	expect(
		ruledDisputes([dispute], [{ id: "B1", verdict: "dismiss", irreversible: false, reason: "Holds." }]),
	).toMatchObject({
		rulings: [{ closed: true }],
		decide: false,
	});
	expect(
		ruledDisputes(
			[{ ...dispute, finding: SECURITY }],
			[{ id: "B1", verdict: "dismiss", irreversible: true, reason: "Holds." }],
		),
	).toMatchObject({
		rulings: [{ closed: false }],
		decide: true,
	});
});

agyFakes("Claude is told of the finding Codex just settled as refuted, so it does not raise it again", async () => {
	const s = setup();
	stubEnv("FAKE_CODEX_REPLY", raises([HIGH]));
	stubEnv("FAKE_REPLY", raises([MEDIUM]));
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
	expect((await run()).code).toBe(0);
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. The caller rounds.\n");
	const reason = "The caller rounds at src/lib.ts:1.";
	stubEnv(
		"FAKE_CODEX_REPLY",
		JSON.stringify({
			reviewed: true,
			score: 6,
			rationale: "One holds.",
			findings: [{ ...HIGH, carries: 1 }],
			earlier: [
				{ finding: 1, disposition: "open", refutation: null, reason: "Still there." },
				{ finding: 2, disposition: "refuted", refutation: "The caller rounds.", reason },
			],
		}),
	);
	stubEnv("FAKE_REPLY", raises([]));
	const before = s.calls().length;
	const later = await run("--responses", join(s.repo, ".tmp", "responses.md"));
	expect(later.code, later.stderr).toBe(0);
	const claude = s
		.calls()
		.slice(before)
		.find((call) => call.argv.includes("claude-opus-5-6"))!;
	expect(claude.stdin).toContain(`- refuted src/lib.ts:2 ${MEDIUM.title}: ${reason}`);
});

agyFakes("Claude judges Codex's anonymized findings after its own review, in the same session", async () => {
	const s = setup();
	const codexOnly = { ...HIGH, title: "Codex alone found this" };
	stubEnv("FAKE_CODEX_REPLY", raises([MEDIUM, codexOnly]));
	stubEnv("FAKE_REPLY", raises([]));
	stubEnv("FAKE_CROSS", JSON.stringify({ A2: "refute" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	const claude = s.calls().filter((call) => call.argv.includes("claude-opus-5-6"));
	expect(claude).toHaveLength(2);
	const [reviewing, judging] = claude as [Call, Call];
	// It forms its own findings before it hears of Codex's.
	expect(reviewing.stdin).not.toContain(codexOnly.title);
	expect(reviewing.stdin).not.toContain("peer-findings");
	expect(judging.argv[judging.argv.indexOf("--resume") + 1]).toBe(
		reviewing.argv[reviewing.argv.indexOf("--session-id") + 1],
	);
	expect(judging.stdin).toContain("[A1] medium src/lib.ts:2 Rounds down");
	expect(judging.stdin).toContain("[A2] high src/lib.ts:2 Codex alone found this");
	// The fixture's absolute diff path can contain the host harness name.
	const prompt = judging.stdin.replaceAll(s.repo, "<fixture>").replaceAll(codexOnly.title, "<title>");
	for (const name of ["gpt-6.3-astra", "claude-opus-5-6", "codex", "Codex", "Opus", "Astra"])
		expect(prompt).not.toContain(name);
	const out = JSON.parse(first.stdout);
	expect(out.tiebreak).toMatchObject({
		judged: { harness: "claude", session: out.rounds[1].session, agreed: 1, refuted: 1 },
		advisor: { harness: "agy" },
		rulings: [{ round: 0, finding: 2, closed: true }],
	});
	// Only the finding it refutes reaches the tiebreaker.
	const [ruling] = tiebreaks(s.calls());
	expect(ruling!.stdin).toContain("[A2] high");
	expect(ruling!.stdin).not.toContain("[A1]");
	expect(out.next).toStartWith("next respond");
});

agyFakes("a reviewer that reviews in one turn is resumed once to judge", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: PULL, body: "" }]);
	stubEnv("FAKE_CODEX_REPLY", raises([MEDIUM]));
	stubEnv("FAKE_REPLY", raises([]));
	expect((await quest("--root", s.repo, "review", "--size", "M")).code).toBe(0);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	stubEnv("FAKE_CODEX_REPLY", raises([{ ...MEDIUM, title: "Rounds up" }], 8));
	const before = s.calls().length;
	const args = ["--size", "M", "--json", "--responses", join(s.repo, ".tmp", "responses.md")];
	const second = await quest("--root", s.repo, "review", ...args);
	expect(second.code, second.stderr).toBe(0);
	const [, reviewing, judging, ...rest] = s
		.calls()
		.slice(before)
		.filter((call) => !call.argv.includes("status")) as [Call, Call, Call];
	expect(rest).toEqual([]);
	expect(reviewing.stdin).toStartWith("The branch is now at ");
	expect(reviewing.stdin).not.toContain("Rounds up");
	expect(judges(judging)).toBe(true);
	expect(judging.argv).toContain("--resume");
	expect(judging.stdin).toContain("[A1] medium src/lib.ts:2 Rounds up");
	const out = JSON.parse(second.stdout);
	expect(out.rounds[1].usage.map((each: { turn: string }) => each.turn)).toEqual(["findings", "judgment"]);
	expect(out.tiebreak.judged).toMatchObject({ agreed: 1, refuted: 0 });
});

agyFakes("an open Claude finding holds the head until Codex settles it, and stays credited to Claude", async () => {
	const s = setup();
	const github = onGitHub(s.repo, [{ number: PULL, body: "" }]);
	stubEnv("FAKE_CODEX_REPLY", raises([]));
	stubEnv("FAKE_REPLY", raises([MEDIUM]));
	const run = async (...args: string[]) => {
		const result = await quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout);
	};
	const first = await run();
	expect(first.next).toStartWith("next respond");
	expect(first.tiebreak).toBeNull();
	const unanswered = await quest("--root", s.repo, "review", "--size", "M");
	expect(unanswered.stderr).toContain("pass --responses");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	const responses = ["--responses", join(s.repo, ".tmp", "responses.md")];

	// Codex keeps it open, which starts Claude, told it is held and asked nothing about it before its own review.
	stubEnv("FAKE_DISPOSITION", "open");
	stubEnv("FAKE_REPLY", raises([]));
	const before = s.calls().length;
	const second = await run(...responses);
	expect(second.next).toStartWith("next respond");
	const raised = { reviewer: "claude", seat: "second" };
	expect(second.rounds).toMatchObject([
		{ reviewer: "codex", findings: [{ title: MEDIUM.title, carries: 1, raised }] },
		{ reviewer: "claude", findings: [] },
	]);
	const own = s
		.calls()
		.slice(before)
		.find((call) => call.stdin.includes("<own-findings>"))!;
	expect(own.argv).toContain("claude-opus-5-6");
	expect(own.stdin).toContain("- src/lib.ts:2 Rounds down");
	expect(judgings(s.calls())).toHaveLength(0);
	expect(second.tallies).toMatchObject([
		{ reviewer: "codex", findings: { medium: 0 } },
		{ reviewer: "claude", findings: { medium: 1 }, fixed: 0 },
	]);
	// The server credits it through this link.
	expect(github.posts.at(-1)!.outcomes).toMatchObject([
		{ harness: "claude", finding: 1, outcome: "superseded", carriedTo: { harness: "codex", round: 2, finding: 1 } },
	]);
	expect(github.statuses.at(-1)).toMatchObject({ state: "failure" });

	// Codex settling it passes the head without Claude.
	stubEnv("FAKE_DISPOSITION", "fixed");
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	const third = await run(...responses);
	expect(third).toMatchObject({ rounds: [{ reviewer: "codex" }], unneeded: { harness: "claude" } });
	expect(third.next).toStartWith("next done");
	expect(third.tallies).toMatchObject([{ fixed: 0 }, { reviewer: "claude", fixed: 1 }]);
	expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
});

agyFakes("a round Codex leaves clean gives Claude nothing to judge", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	expect(judgings(s.calls())).toHaveLength(0);
	expect(JSON.parse(first.stdout).tiebreak).toBeNull();
});

agyFakes(
	"a Round 1 dispute goes to the tiebreaker, whose dismissal closes medium findings and passes the head",
	async () => {
		const s = setup();
		const github = onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_CODEX_REPLY", raises([MEDIUM]));
		stubEnv("FAKE_REPLY", raises([]));
		stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
		const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
		expect(first.code, first.stderr).toBe(0);
		const out = JSON.parse(first.stdout);
		expect(out.next).toStartWith("next done");
		// Neon answered at medium effort with a focused ruling-only prompt (no commits or whole-PR advice).
		const [ruling] = tiebreaks(s.calls());
		expect(ruling!.argv.join(" ")).toContain("--model gemini-4-neon --effort medium");
		expect(ruling!.stdin).toContain("Refutation by the other reviewer: Checked src/lib.ts:2.");
		expect(ruling!.stdin).not.toContain("<commits>");
		expect(ruling!.stdin).not.toContain("<agreed-findings>");
		expect(out.tiebreak).toMatchObject({
			advisor: { harness: "agy", model: "gemini-4-neon", effort: "medium" },
			verdict: null,
			approaches: [],
			recommendation: null,
			rationale: null,
			steps: [],
			decide: false,
			rulings: [{ round: 0, finding: 1, verdict: "dismiss", closed: true }],
		});
		// The raw findings stay on the rounds for calibration, closed.
		expect(
			out.rounds.map((round: { findings: unknown[]; closed: unknown[] }) => [round.findings.length, round.closed]),
		).toEqual([
			[1, [{ finding: 1, reason: "The refutation holds at src/lib.ts:2." }]],
			[0, undefined],
		]);
		expect(out.tallies).toMatchObject([{ refuted: 1 }, { refuted: 0 }]);
		// One post holds the passed run, its raw findings, and their refuted outcomes, which the store's parser takes.
		const post = github.posts.at(-1)!;
		expect(() => parseReviews(post)).not.toThrow();
		expect(post.runs[0]).toMatchObject({
			outcome: "passed",
			disputes: [
				{
					roundId: `codex:${out.rounds[0].session}:1`,
					finding: 1,
					body: MEDIUM.body,
					writer: null,
					peer: { harness: "claude", session: out.rounds[1].session, refutation: "Checked src/lib.ts:2." },
					ruling: { ...out.tiebreak.advisor, verdict: "dismiss", closed: true, irreversible: false },
				},
			],
		});
		const refuted = post.outcomes.filter((each) => each.outcome === "refuted");
		expect(refuted.map((each) => [each.harness, each.round, each.finding])).toEqual([["codex", 1, 1]]);
		expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
		// The store refuses a passed run whose gating finding lacks its refuted outcome.
		expect(() =>
			parseReviews({ ...post, outcomes: post.outcomes.filter((each) => each.outcome !== "refuted") }),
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

agyFakes("a Round 1 disputed high finding dismissed closes without locking, while a Round 3 drop locks", async () => {
	const s = setup();
	const github = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_CODEX_REPLY", raises([HIGH]));
	stubEnv("FAKE_REPLY", raises([]));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	stubEnv("FAKE_CODEX_REPLY", undefined);
	expect(first.code, first.stderr).toBe(0);
	const out = JSON.parse(first.stdout);
	expect(out.next).toStartWith("next done");
	expect(out.tiebreak).toMatchObject({
		verdict: null,
		decide: false,
		rulings: [{ verdict: "dismiss", closed: true }],
	});
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("passed");
	expect(github.statuses.at(-1)).toMatchObject({ state: "success" });

	// Now test verdict: "drop" at the Round 3 checkpoint — only the maintainer unlocks a drop lock.
	const {
		s: s2,
		github: github2,
		third: dropped,
		responses,
	} = await threeRounds(HIGH, {
		FAKE_CROSS: JSON.stringify({ A1: "refute" }),
		FAKE_TIEBREAK: JSON.stringify({
			adviceVerdict: "drop",
			recommendation: "Close PR",
			rationale: "Premise is wrong.",
		}),
	});
	expect(dropped.code, dropped.stderr).toBe(0);
	const dropOut = JSON.parse(dropped.stdout);
	expect(dropOut.next).toStartWith("next decide: the advisor handed this PR back to the maintainer");
	expect(dropOut.next).toContain("drop (Close PR): Premise is wrong.");
	expect(github2.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
	const refused = await quest("--root", s2.repo, "review", "--size", "M", "--responses", responses);
	expect(refused.code).toBe(2);
	expect(refused.stderr).toContain("advisor recommended drop");
});

const BODY: Finding = { ...SECURITY, file: "PR body", title: "Security pass: overstates the fix" };

async function contributorDispute(findings = [BODY], ruling: Record<string, unknown> = { verdict: "uphold" }) {
	const s = setup();
	const pull = { number: 7, body: "Fixes everything.", author: { login: "stranger", association: "NONE" } };
	const github = onGitHub(s.repo, [pull]);
	const run = (...args: string[]) => quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
	stubEnv("FAKE_CODEX_REPLY", raises(findings));
	stubEnv("FAKE_REPLY", raises([]));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", A2: "refute", S1: "refute", S2: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify(ruling));
	const first = await run();
	expect(first.code, first.stderr).toBe(0);
	expect(JSON.parse(first.stdout).next).toStartWith("next decide");
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_CODEX_REPLY", raises([], 10));
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const respond = () => run("--responses", join(s.repo, ".tmp", "responses.md"));
	return { pull, github, run, respond };
}

agyFakes("fixing a contributor's disputed PR body retires the hand-back across reruns and --accept", async () => {
	const { pull, github, respond, run } = await contributorDispute();
	expect(github.posts[0]!.runs[0]).toMatchObject({
		disputes: [{ ruling: { verdict: "uphold", closed: false } }],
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

agyFakes("a dismissed high body finding still needs its own fix after an earlier medium ruling closed", async () => {
	const { pull, respond, github } = await contributorDispute([MEDIUM, BODY], { verdict: "dismiss" });
	expect(github.posts[0]!.runs[0]).toMatchObject({
		disputes: [true, false].map((closed) => ({ ruling: { verdict: "dismiss", closed } })),
	});
	pull.body = "Fixes rounding.";
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	expect(JSON.parse(second.stdout).next).toStartWith("next done");
});

for (const reason of ["--new", "unchanged body", "refuted", "code"] as const) {
	agyFakes(`a contributor's hand-back stays locked after a clean round with ${reason}`, async () => {
		const ruling = { verdict: reason === "unchanged body" ? "uphold" : "dismiss" };
		const { pull, github, respond, run } = await contributorDispute(
			reason === "code" ? [BODY, SECURITY] : [BODY],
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

agyFakes("a new medium dismissal after fixing a contributor body finding passes cleanly", async () => {
	const { pull, respond } = await contributorDispute([BODY], { verdict: "uphold" });
	pull.body = "Fixes rounding.";
	stubEnv("FAKE_CODEX_REPLY", raises([MEDIUM]));
	stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "dismiss" }));
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	expect(JSON.parse(second.stdout).next).toContain("next done");
});

for (const carried of [false, true]) {
	agyFakes(
		`a third round settles a body dispute through ${carried ? "a repeated dispute" : "an unrelated finding"}`,
		async () => {
			const { pull, respond } = await contributorDispute();
			pull.body = "Fixes some cases.";
			if (carried) stubEnv("FAKE_DISPOSITION", "open");
			else stubEnv("FAKE_CROSS", "{}");
			stubEnv("FAKE_CODEX_REPLY", raises([carried ? BODY : MEDIUM]));
			const second = await respond();
			expect(second.code, second.stderr).toBe(0);
			expect(JSON.parse(second.stdout).next).toStartWith("next decide");
			pull.body = "Fixes rounding.";
			stubEnv("FAKE_DISPOSITION", "fixed");
			stubEnv("FAKE_CODEX_REPLY", raises([], 10));
			const third = await respond();
			expect(third.code, third.stderr).toBe(0);
			expect(JSON.parse(third.stdout).next).toStartWith("next done");
		},
	);
}
