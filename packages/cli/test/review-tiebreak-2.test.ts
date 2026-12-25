import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { parseReviews } from "@kixel-ai/quest-core";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { passed } from "../src/review/record";
import { review } from "../src/review/review";
import type { Started } from "../src/review/types";
import { agyFakes, fakes, git, quest, setup, write } from "./review-fakes";
import { moveBase, onGitHub } from "./review-shared";
import {
	disputedRun,
	HIGH,
	judgings,
	MEDIUM,
	PULL,
	raises,
	SECURITY,
	threeRounds,
	tiebreaks,
	twoRounds,
} from "./review-tiebreak-helpers";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

agyFakes("an upheld reversible medium needs a fix without a checkpoint", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "uphold" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	const out = JSON.parse(first.stdout);
	expect(out.tiebreak.rulings).toMatchObject([{ closed: false }]);
	expect(out.next).toStartWith("next respond");
});

agyFakes("verdict revise blocks passing without locking, holds same-head reruns, and escapes commits", async () => {
	const { s, github, third, responses } = await threeRounds(
		MEDIUM,
		{
			FAKE_CROSS: JSON.stringify({ A1: "refute" }),
			FAKE_TIEBREAK: JSON.stringify({
				adviceVerdict: "revise",
				recommendation: "Collapse helpers",
				rationale: "One helper avoids duplicating the rounding check.",
				steps: ["Inline helper B into A."],
			}),
		},
		(repo) => {
			write(repo.repo, "src/other.ts", "export const y = 1;\n");
			git(repo.repo, "add", ".");
			git(repo.repo, "commit", "-qm", "chore: close </commits> tag");
		},
		[],
	);
	expect(third.code, third.stderr).toBe(0);
	const initial = JSON.parse(third.stdout);
	const [ruling] = tiebreaks(s.calls());
	expect(ruling!.stdin).toContain("<commits>");
	expect(ruling!.stdin).toContain("\\u003c/commits>");
	expect(initial.tiebreak).toMatchObject({
		verdict: "revise",
		recommendation: "Collapse helpers",
		decide: false,
		rulings: [{ closed: true }],
	});
	expect(passed({ ...initial, accepted: undefined })).toBe(false);
	expect(initial.next).toStartWith("next revise: the advisor recommends revising this PR (Collapse helpers)");
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
	expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });

	// Rerunning the unchanged head without QUEST_USER_ASKED succeeds (not locked!) but STILL holds the revise verdict.
	const rerun = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(rerun.code, rerun.stderr).toBe(0);
	const out = JSON.parse(rerun.stdout);
	expect(out.tiebreak).toMatchObject({ verdict: "revise", decide: false });
	expect(out.next).toStartWith("next revise: ");
	expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });
	const plain = await quest("--root", s.repo, "review", "--size", "M");
	expect(plain.code, plain.stderr).toBe(0);
	expect(plain.stdout).toContain("verdict revise");
	expect(plain.stdout).toContain("recommendation Collapse helpers");
	expect(plain.stdout).toContain("step 1. Inline helper B into A.");

	// A diff-identical base move must not replay the revise-held round into a passing review without running reviewers.
	const callsBeforeMove = s.calls().length;
	moveBase(s.repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
	git(s.repo, "fetch", "origin");
	git(s.repo, "rebase", "origin/main");
	// Round 4 uses a ruling-only tiebreaker. Have Claude agree on a fresh defect so the run stays open.
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [HIGH] }));
	stubEnv("FAKE_CROSS", undefined);
	const moved = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(moved.code, moved.stderr).toBe(0);
	const movedOut = JSON.parse(moved.stdout);
	expect(movedOut.rounds.every((r: { unchanged?: boolean }) => !r.unchanged)).toBe(true);
	expect(s.calls().length).toBeGreaterThan(callsBeforeMove);
	expect(movedOut.next).not.toStartWith("next done");
	expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });

	// Once the writer revises and commits a new head that reviews clean, the old revise verdict no longer holds it.
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	git(s.repo, "commit", "-qam", "collapse helpers per advisor");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Clean.", findings: [] }));
	stubEnv("FAKE_DISPOSITION", "fixed");
	const revised = await quest("--root", s.repo, "review", "--size", "M", "--responses", responses, "--json");
	expect(revised.code, revised.stderr).toBe(0);
	expect(JSON.parse(revised.stdout).next).toStartWith("next done");
	expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
});

agyFakes("verdict accept automatically accepts remaining non-security findings and passes", async () => {
	// Claude refutes A1, and its own that Codex kept open stays open once A1 is dismissed at Round 3.
	const { github, third } = await threeRounds(MEDIUM, {
		FAKE_CROSS: JSON.stringify({ A1: "refute" }),
		FAKE_TIEBREAK: JSON.stringify({
			verdict: "dismiss",
			adviceVerdict: "accept",
			recommendation: "Accept minor rounding",
			rationale: "Rounding trade-off is documented and benign.",
		}),
	});
	expect(third.code, third.stderr).toBe(0);
	const out = JSON.parse(third.stdout);
	expect(out.accepted).toContain("Advisor (Accept minor rounding): Rounding trade-off is documented and benign.");
	expect(out.next).toStartWith("next done: the advisor accepted the findings left open on this head");
	const post = github.posts.at(-1)!;
	expect(() => parseReviews(post)).not.toThrow();
	expect(post.runs[0]!.outcome).toBe("findings accepted");
	expect(post.outcomes.filter((each) => each.outcome === "refuted")).toHaveLength(1);
	expect(post.outcomes.filter((each) => each.outcome === "deferred")).toHaveLength(1);
	expect(github.statuses.at(-1)).toMatchObject({ state: "success" });
});

agyFakes("a disputed Security pass finding never closes and hands back to the maintainer", async () => {
	const s = setup();
	const pull = { number: 7, body: "Runs script.", author: { login: "stranger", association: "NONE" } };
	const github = onGitHub(s.repo, [pull]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 5, rationale: "Security issue.", findings: [SECURITY] }));
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "dismiss" }));
	const first = await quest("--root", s.repo, "review", "--size", "M", "--json");
	expect(first.code, first.stderr).toBe(0);
	const out = JSON.parse(first.stdout);
	expect(out.accepted).toBeNull();
	expect(out.tiebreak.decide).toBe(true);
	expect(out.tiebreak.rulings).toMatchObject([{ verdict: "dismiss", closed: false }]);
	expect(out.next).toStartWith("next decide");
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
});

agyFakes("a drop hand-back blocks passing and a same-head rerun keeps it until accepted or changed", async () => {
	const { s, github, third, responses } = await threeRounds(
		MEDIUM,
		{
			FAKE_CROSS: JSON.stringify({ A1: "refute" }),
			FAKE_TIEBREAK: JSON.stringify({
				adviceVerdict: "drop",
				recommendation: "Drop PR",
				rationale: "Rounding belongs in the caller.",
			}),
		},
		undefined,
		[],
	);
	expect(third.code, third.stderr).toBe(0);
	const initial = JSON.parse(third.stdout);
	expect(initial.tiebreak.rulings).toMatchObject([{ closed: true }]);
	expect(github.posts.at(-1)!.runs[0]).toMatchObject({ checkpoint: { locked: true, remaining: 0 } });
	expect(github.statuses.at(-1)).toMatchObject({ state: "failure", description: "Review: findings open, locked" });
	expect(passed({ ...initial, accepted: undefined })).toBe(false);
	// The user unlocks the checkpoint and reruns the unchanged head, which replays both clean rounds.
	stubEnv("QUEST_USER_ASKED", "1");
	const rerun = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
	expect(rerun.code, rerun.stderr).toBe(0);
	const out = JSON.parse(rerun.stdout);
	// Claude judged in Rounds 1-3, but not on the rerun of the unchanged head.
	expect(judgings(s.calls())).toHaveLength(3);
	expect(out.tiebreak).toMatchObject({ decide: true, verdict: "drop" });
	expect(out.next).toContain("drop (Drop PR): Rounding belongs in the caller.");
	expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
	expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });
});

agyFakes("a retargeted PR's new diff of the same head is not held by the old diff's hand-back", async () => {
	const { s, third } = await threeRounds(
		MEDIUM,
		{
			FAKE_CROSS: JSON.stringify({ A1: "refute" }),
			FAKE_TIEBREAK: JSON.stringify({
				adviceVerdict: "drop",
				recommendation: "Drop PR",
				rationale: "Rounding belongs in the caller.",
			}),
		},
		(repo) => {
			// A stacked head: the first commit is what a retarget onto `stack` drops from the diff.
			write(repo.repo, "src/other.ts", "export const y = 1;\n");
			git(repo.repo, "add", ".");
			git(repo.repo, "commit", "-qm", "more");
			git(repo.repo, "push", "-q", "origin", "HEAD~1:refs/heads/stack");
			git(repo.repo, "fetch", "-q", "origin");
		},
	);
	expect(JSON.parse(third.stdout).tiebreak).toMatchObject({ decide: true });
	// Retargeted onto `stack`, the smaller diff of the same head reviews clean, with no hand-back holding it.
	stubEnv("QUEST_USER_ASKED", "1");
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	const run = await quest("--root", s.repo, "review", "--size", "M", "--json", "--base", "origin/stack", "--new");
	expect(run.code, run.stderr).toBe(0);
	const out = JSON.parse(run.stdout);
	expect(out.tiebreak).toBeNull();
	expect(out.next).toStartWith("next done");
});

agyFakes(
	"a judging turn that fails twice, or replies outside its schema twice, fails the run and saves nothing",
	async () => {
		const failures: Record<string, string>[] = [
			{ FAKE_CROSS_CRASH: "1" },
			{ FAKE_CROSS: JSON.stringify({ A1: "maybe" }) },
		];
		for (const env of failures) {
			const { s, github, second, responses } = await twoRounds(MEDIUM, env);
			expect(second.code).toBe(1);
			expect(second.stdout).toBe("");
			expect(github.posts).toHaveLength(1);
			for (const name of Object.keys(env)) stubEnv(name, undefined);
			const again = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
			expect(again.code, again.stderr).toBe(0);
			expect(JSON.parse(again.stdout).rounds).toMatchObject([{ round: 2 }, { round: 2 }]);
			unstubAllEnvs();
			unstubAllGlobals();
		}
	},
);

/** Neon logged out, its turn cut off once it spent tokens, and out of quota before it spent any. */
const NEON_OUT: Record<string, string>[] = [
	{ FAKE_FAILS: "agy", FAKE_OFFLINE: "1" },
	{ FAKE_FAILS: "gemini-4-neon", FAKE_CUT: "1" },
	{ FAKE_FAILS: "agy", FAKE_LIMITED: "1" },
];

for (const [i, env] of NEON_OUT.entries())
	agyFakes(
		`a dispute Neon cannot rule on stays open for the writer, with no other model asked (${i + 1})`,
		async () => {
			const queued: Started[] = [];
			const { s, run } = await disputedRun(queued, env);
			const out = await run;
			expect(out.tiebreak).toMatchObject({
				advisor: null,
				skipped: [{ harness: "agy", model: "gemini-4-neon" }],
				rulings: [],
				unruled: [{ round: 0, finding: 1, refutation: "Checked src/lib.ts:2." }],
				decide: false,
			});
			expect(passed(out)).toBe(false);
			expect(out.disputes).toMatchObject([{ peer: { harness: "claude" }, ruling: null }]);
			expect(tiebreaks(s.calls()).filter((call) => call.argv.includes("claude-opus-5-6"))).toEqual([]);
			// The seats judge in their own sessions, so only a tiebreaker that spent tokens queues another.
			const cut = "FAKE_CUT" in env;
			expect(queued.map((each) => [each.harness, each.role])).toEqual([
				...[
					["codex", "reviewing"],
					["claude", "reviewing"],
				],
				...(cut ? [["agy", "advising"]] : []),
			]);
			if (cut) expect(queued[2]!.untracked).toMatchObject({ input: 300, output: 20 });
		},
	);

agyFakes("a Neon that holds a seat never rules on a dispute it is party to", async () => {
	for (const failing of ["gpt-6.3-astra", "claude-opus-5-6"]) {
		const s = setup();
		stubEnv("FAKE_FAILS", failing);
		stubEnv("FAKE_LIMITED", "unknown");
		stubEnv("FAKE_REPLY", raises([MEDIUM]));
		stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
		const run = await quest("--root", s.repo, "review", "--size", "M", "--json");
		expect(run.code, run.stderr).toBe(0);
		const out = JSON.parse(run.stdout);
		expect(out.rounds.map((each: { reviewer: string }) => each.reviewer)).toContain("agy");
		expect(out.tiebreak).toMatchObject({
			advisor: null,
			skipped: [{ model: "gemini-4-neon", reason: "holds a seat" }],
			unruled: [{ round: 0, finding: 1 }],
		});
		expect(tiebreaks(s.calls())).toHaveLength(0);
		expect(out.next).toStartWith("next respond");
		const plain = await quest("--root", s.repo, "review", "--size", "M", "--new");
		expect(plain.stdout).toContain("\ndisputed medium src/lib.ts:2 Rounds down\n  refutation: Checked src/lib.ts:2.\n");
		unstubAllEnvs();
	}
});

/** Two runs whose equal scores stall, the second with `env` stubbed and Claude refuting A1. */
async function stalledDispute(env: Record<string, string>) {
	const s = setup();
	const github = onGitHub(s.repo, [{ number: PULL, body: "" }]);
	stubEnv("FAKE_REPLY", raises([MEDIUM]));
	expect((await quest("--root", s.repo, "review", "--size", "M")).code).toBe(0);
	write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	stubEnv("FAKE_DISPOSITION", "open");
	for (const [name, value] of Object.entries({ FAKE_CROSS: JSON.stringify({ A1: "refute" }), ...env }))
		stubEnv(name, value);
	const respond = () =>
		quest(...["--root", s.repo, "review", "--size", "M", "--json"], "--responses", join(s.repo, ".tmp/responses.md"));
	return { s, github, respond };
}

agyFakes("Claude standing in as advisor gives a verdict but neither rules on a dispute nor accepts it", async () => {
	const neonOut = { FAKE_FAILS: "agy", FAKE_OFFLINE: "1" };
	const { s, github, respond } = await stalledDispute({
		...neonOut,
		FAKE_TIEBREAK: JSON.stringify({ adviceVerdict: "revise", recommendation: "Collapse helpers" }),
	});
	const second = await respond();
	expect(second.code, second.stderr).toBe(0);
	const out = JSON.parse(second.stdout);
	expect(out.tiebreak).toMatchObject({
		advisor: { harness: "claude", model: "claude-opus-5-6" },
		verdict: "revise",
		rulings: [],
		unruled: [{ round: 0, finding: 1 }],
	});
	expect(out.next).toStartWith("next revise");
	const [advice] = tiebreaks(s.calls());
	expect(advice!.stdin).toContain("<disputed-findings>");
	expect(advice!.stdin).toContain("rule on none");
	expect(advice!.stdin).not.toContain("`accept`");
	expect(github.posts.at(-1)!.runs[0]).toMatchObject({ outcome: "findings open", disputes: [{ ruling: null }] });

	// An `accept` it gives anyway is no reply, and with nobody left the run stops.
	const accepting = await stalledDispute({ ...neonOut, FAKE_TIEBREAK: JSON.stringify({ adviceVerdict: "accept" }) });
	const refused = await accepting.respond();
	expect(refused.code).toBe(3);
	expect(refused.stderr).toContain("no advisor could advise on the stall checkpoint");
	expect(refused.stderr).toContain("agy gemini-4-neon");
	expect(accepting.github.posts).toHaveLength(1);
	// The outage holds nothing back, so the next run judges the head again.
	stubEnv("FAKE_FAILS", undefined);
	stubEnv("FAKE_OFFLINE", undefined);
	stubEnv("FAKE_TIEBREAK", undefined);
	const again = await accepting.respond();
	expect(again.code, again.stderr).toBe(0);
	expect(JSON.parse(again.stdout).tiebreak).toMatchObject({
		advisor: { harness: "agy" },
		rulings: [{ closed: true }],
	});
});

for (const upheld of [true, false])
	agyFakes(
		`Claude's Security pass finding Codex refutes ${upheld ? "still locks for" : "closes without"} the maintainer`,
		async () => {
			const s = setup();
			const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
			const github = onGitHub(s.repo, [pull]);
			const run = async (...args: string[]) => {
				const result = await quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
				expect(result.code, result.stderr).toBe(0);
				return JSON.parse(result.stdout);
			};
			stubEnv("FAKE_CODEX_REPLY", raises([]));
			stubEnv("FAKE_REPLY", raises([SECURITY]));
			const first = await run();
			expect(first.next).toStartWith("next respond");
			write(s.repo, ".tmp/responses.md", "1. Refuted: the script is the maintainer's own.\n");
			stubEnv("FAKE_DISPOSITION", "refuted");
			// Claude would raise it again, had its review not said it is weighed after.
			stubEnv("FAKE_CROSS", JSON.stringify({ S1: upheld ? "agree" : "refute" }));
			const before = s.calls().length;
			const second = await run("--responses", join(s.repo, ".tmp", "responses.md"));
			const judging = judgings(s.calls().slice(before));
			expect(judging).toHaveLength(1);
			expect(judging[0]!.stdin).toContain("[S1] high src/lib.ts:2 Security pass: runs untrusted script");
			expect(judging[0]!.stdin).toContain("Refuted by a later review: Checked against the head.");
			const post = github.posts.at(-1)!;
			expect(() => parseReviews(post)).not.toThrow();
			if (!upheld) {
				expect(second.next).toStartWith("next done");
				expect(tiebreaks(s.calls())).toHaveLength(0);
				expect(post.outcomes).toMatchObject([{ harness: "claude", round: 1, finding: 1, outcome: "refuted" }]);
				expect(github.statuses.at(-1)!.description).toContain("security clear");
				return;
			}
			// Open again in Claude's round, whatever Codex and the tiebreaker say of it.
			expect(tiebreaks(s.calls())).toHaveLength(1);
			expect(second.next).toStartWith("next decide");
			expect(second.rounds).toMatchObject([
				{ reviewer: "codex", findings: [], earlier: { findings: [] } },
				{ reviewer: "claude", findings: [{ title: SECURITY.title, carries: 1 }], securityPass: "failed" },
			]);
			expect(second.tiebreak.rulings).toMatchObject([{ round: 1, finding: 1, verdict: "dismiss", closed: false }]);
			expect(second.tallies).toMatchObject([
				{ reviewer: "codex", refuted: 0 },
				{ reviewer: "claude", findings: { high: 1 }, refuted: 0 },
			]);
			const { harness, session, round } = post.runs[0]!.rounds[1]!;
			expect(post.outcomes).toMatchObject([
				{ harness: "claude", round: 1, outcome: "superseded", carriedTo: { harness, session, round, finding: 1 } },
			]);
			expect(github.statuses.at(-1)).toMatchObject({ state: "failure" });
			const refused = await quest("--root", s.repo, "review", "--size", "M", "--new");
			expect(refused.stderr).toContain("locked at its Round 2");
		},
	);

for (const held of [true, false])
	agyFakes(
		`a disputed finding Codex dropped the Security pass label from ${held ? "locks when Claude holds the label" : "closes when Claude agrees"}`,
		async () => {
			const s = setup();
			const github = onGitHub(s.repo, [
				{ number: 7, body: "Fix.", author: { login: "stranger", association: "NONE" } },
			]);
			const run = async (...args: string[]) => {
				const result = await quest("--root", s.repo, "review", "--size", "M", "--json", ...args);
				expect(result.code, result.stderr).toBe(0);
				return JSON.parse(result.stdout);
			};
			stubEnv("FAKE_CODEX_REPLY", raises([SECURITY]));
			stubEnv("FAKE_REPLY", raises([]));
			await run();
			write(s.repo, ".tmp/responses.md", "1. Refuted: it is no script.\n");
			stubEnv("FAKE_CODEX_REPLY", raises([HIGH]));
			stubEnv("FAKE_DISPOSITION", "open");
			// Claude disputes the defect either way, and the tiebreaker dismisses it.
			stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute", S1: held ? "agree" : "refute" }));
			const second = await run("--responses", join(s.repo, ".tmp", "responses.md"));
			expect(second.tiebreak.rulings).toMatchObject([
				{ title: held ? SECURITY.title : HIGH.title, verdict: "dismiss", closed: !held },
			]);
			expect(second.next).toStartWith(held ? "next decide" : "next done");
			expect(github.statuses.at(-1)!.description).toContain(`security ${held ? "failed" : "clear"}`);
		},
	);

fakes("a contributor's PR runs both reviewers every round", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "Fix.", author: { login: "stranger", association: "NONE" } }]);
	stubEnv("FAKE_REPLY", raises([]));
	for (const x of [3, 4]) {
		const run = await quest("--root", s.repo, "review", "--size", "M", "--json");
		expect(run.code, run.stderr).toBe(0);
		expect(JSON.parse(run.stdout)).toMatchObject({
			rounds: [
				{ reviewer: "codex", unchanged: false },
				{ reviewer: "claude", unchanged: false },
			],
			unneeded: null,
		});
		write(s.repo, "src/lib.ts", `export const x = ${x};\n`);
		git(s.repo, "commit", "-qam", "more");
	}
});

agyFakes("an L tiebreak runs Neon at medium, queued as advising with its untracked tokens", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs a fix.", findings: [MEDIUM] }));
	const queued: Started[] = [];
	const deps = { env: process.env, queue: (session: Started) => queued.push(session) };
	await review({ root: s.repo, size: "L" }, deps);
	queued.length = 0;
	write(s.repo, ".tmp/responses.md", "1. Refuted.\n2. Refuted.\n");
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	stubEnv("FAKE_DISPOSITION", "open");
	const second = await review({ root: s.repo, size: "L", responses: "1. Refuted.\n2. Refuted.\n" }, deps);
	expect(second.tiebreak).toMatchObject({ advisor: { model: "gemini-4-neon", effort: "medium" } });
	// The agreed finding holds the head; the dismissed one does not.
	expect(passed(second)).toBe(false);
	expect(second.rounds.map((round) => round.closed)).toEqual([[expect.objectContaining({ finding: 1 })], undefined]);
	expect(queued.map((each) => each.role)).toEqual(["reviewing", "reviewing", "advising"]);
	expect(queued.slice(2)).toEqual([
		expect.objectContaining({
			harness: "agy",
			role: "advising",
			session: second.tiebreak!.advisor!.session,
			untracked: expect.objectContaining({
				model: "gemini-4-neon",
				effort: "medium",
				input: 1000,
				cached: 400,
				output: 90,
			}),
		}),
	]);
});

agyFakes("fresh reviews cannot override a same-diff drop with revise then advisor acceptance", async () => {
	const { s, github, third, responses } = await threeRounds(MEDIUM, {
		FAKE_CROSS: JSON.stringify({ A1: "refute" }),
		FAKE_TIEBREAK: JSON.stringify({ verdict: "uphold", adviceVerdict: "drop" }),
	});
	expect(third.code, third.stderr).toBe(0);
	expect(JSON.parse(third.stdout)).toMatchObject({
		next: expect.stringMatching(/^next decide:/),
		tiebreak: expect.objectContaining({ decide: true, verdict: "drop" }),
		accepted: null,
	});
	for (const adviceVerdict of ["revise", "accept"]) {
		stubEnv("QUEST_USER_ASKED", "1");
		stubEnv("FAKE_CROSS", undefined);
		expect((await quest("--root", s.repo, "review", "--size", "M", "--new")).code).toBe(0);
		expect((await quest("--root", s.repo, "review", "--size", "M", "--responses", responses)).code).toBe(0);
		stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
		stubEnv("FAKE_TIEBREAK", JSON.stringify({ verdict: "uphold", adviceVerdict }));
		const run = await quest("--root", s.repo, "review", "--size", "M", "--json", "--responses", responses);
		expect(run.code, run.stderr).toBe(0);
		const out = JSON.parse(run.stdout);
		expect(out.next).toStartWith("next decide:");
		expect(out.tiebreak).toMatchObject({ decide: true, verdict: "drop" });
		expect(out.accepted).toBeNull();
		expect(github.posts.at(-1)!.runs[0]!.outcome).toBe("findings open");
		expect(github.statuses.at(-1)).not.toMatchObject({ state: "success" });
	}
});

agyFakes("an attested --accept settles a drop hand-back with no finding left open", async () => {
	const { s, github } = await threeRounds(
		MEDIUM,
		{
			FAKE_CROSS: JSON.stringify({ A1: "refute" }),
			FAKE_TIEBREAK: JSON.stringify({
				adviceVerdict: "drop",
				recommendation: "Drop PR",
				rationale: "Rounding belongs in the caller.",
			}),
		},
		undefined,
		[],
	);
	stubEnv("QUEST_USER_ASKED", "1");
	const accepted = await quest("--root", s.repo, "review", "--accept", "The caller keeps rounding for now.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(accepted.stdout).toContain("next done");
	const post = github.posts.at(-1)!;
	expect(post.runs[0]).toMatchObject({
		outcome: "findings accepted",
		disputes: expect.arrayContaining([expect.objectContaining({ ruling: expect.objectContaining({ closed: true }) })]),
	});
	// The refutations the earlier post carried go again with the accepted rounds.
	expect(post.outcomes.filter((each) => each.outcome === "refuted")).toHaveLength(1);
	// The settled hand-back takes no second acceptance.
	const again = await quest("--root", s.repo, "review", "--accept", "Again.");
	expect(again.code).toBe(2);
	expect(again.stderr).toContain("nothing to accept");
});
