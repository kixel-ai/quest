import { expect, test } from "vitest";
import { describe, rounds, runnerOf, settle, type Thread } from "../../src/online";

/** A thread `reviewer` opened, then `replies` as `[author, body]`, oldest first. */
function thread(reviewer: string, finding: string, ...replies: [string, string][]): Thread {
	return {
		path: "src/a.ts",
		originalLine: 12,
		originalStartLine: 10,
		comments: {
			nodes: [[reviewer, finding] as [string, string], ...replies].map(([login, body], i) => ({
				fullDatabaseId: String(i + 1),
				author: { login },
				body,
				createdAt: new Date(Date.UTC(2030, 0, 1, 0, i)).toISOString(),
				pullRequestReview: i === 0 ? { fullDatabaseId: "7" } : null,
			})),
		},
	};
}

const FINDING = "**Major** · **Functional Correctness** · **Quick win**\n\n**Check the flag.**\n\nIt never checks it.";

test("a thread settles by the replies that say how, a fix over any refutation", () => {
	const outcome = (...replies: [string, string][]) => settle(thread("coderabbitai", FINDING, ...replies)).outcome;
	// Refuted, then fixed after all.
	expect(outcome(["alice", "Refuted. It cannot happen."], ["alice", "Fixed in 3ff26a1 after all."])).toBe("fixed");
	// Fixed, and the reviewer's doubt after leaves it so, resolved or not.
	expect(outcome(["alice", "Fixed in 3ff26a1."], ["coderabbitai", "I'm not marking it as addressed yet."])).toBe(
		"fixed",
	);
	// An acknowledgement first, the fix further in.
	expect(outcome(["alice", "Valid: it never checks. Fixed in 0bba892a by checking."])).toBe("fixed");
	// The reviewer withdraws after a refutation that opens with no verdict.
	expect(
		outcome(["alice", "Already handled at install:116."], ["coderabbitai", "You're right. I withdraw the finding."]),
	).toBe("refuted");
	expect(outcome(["alice", "Declined: it needs two failures at once."])).toBe("refuted");
	// A fix in the same reply wins over the verdict it opens with, but a negated one is none.
	expect(outcome(["alice", "Declined at first. Fixed in 3ff26a1 after reproducing it."])).toBe("fixed");
	expect(outcome(["alice", "Agreed, but not fixed in this PR."])).toBe("uncertain");
	expect(outcome(["alice", "Deferred initially. Fixed in `3ff26a1`."])).toBe("fixed");
	expect(outcome(["alice", "Deferred initially. Fixed in commit 3ff26a1."])).toBe("fixed");
	expect(outcome(["alice", "Deferred: this will be fixed in #123."])).toBe("deferred");
	expect(outcome(["alice", "Deferred: this will be fully fixed in #123."])).toBe("deferred");
	expect(outcome(["alice", "Agreed: a real gap. Deferred, not fixed here."])).toBe("deferred");
	// A commit named for something else is no fix.
	expect(outcome(["alice", "Agreed on the gap; a successor quest owns it, added in bf96cf5d."])).toBe("uncertain");
	// Never settled, or only by the reviewer's own chatter.
	expect(outcome()).toBe("uncertain");
	expect(outcome(["coderabbitai", "### Rate Limit Exceeded"])).toBe("uncertain");
	// The reviewer marked its finding addressed by a later commit, with no reply.
	expect(settle(thread("coderabbitai", `${FINDING}\n\n✅ Addressed in commit 12f743a`)).outcome).toBe("fixed");
	// Its reason is the reply that settled it, as one line.
	expect(settle(thread("pullfrog", "Quadratic.", ["alice", "Declined.\n\nIt is linear."])).reason).toBe(
		"Declined. It is linear.",
	);
});

test("a finding's severity and title come from its text where it gives them", () => {
	const coderabbit = describe(
		`<!-- coderabbit-ai-generated:v1 -->\n\n**<picture><img src="major-16.svg" alt=""></picture> Major** · **Functional Correctness** · **Quick win**\n\n**Retire the service first.**\n\nThe change removes it.`,
	);
	expect(coderabbit).toEqual({ severity: "major", title: "Retire the service first." });
	// Pullfrog names no severity, and titles its technical details.
	const pullfrog = describe(
		"`CULPRIT` is quadratic. It scans every PR.\n\n<details><summary>Technical details</summary>\n\n# `REVERTS` joins every closed PR\n</details>",
	);
	expect(pullfrog).toEqual({ severity: null, title: "`REVERTS` joins every closed PR" });
	expect(describe("It is quadratic. It scans every PR.")).toEqual({ severity: null, title: "It is quadratic." });
});

test("each bot review is a round of its bot, and each thread it opened a finding of that round", () => {
	const reviews = [
		{
			id: 7,
			user: { login: "coderabbitai[bot]", type: "Bot" },
			state: "COMMENTED",
			submitted_at: "2030-01-01T00:00:00Z",
			commit_id: "a",
		},
		{
			id: 8,
			user: { login: "alice", type: "User" },
			state: "APPROVED",
			submitted_at: "2030-01-01T00:01:00Z",
			commit_id: "a",
		},
		{
			id: 9,
			user: { login: "coderabbitai[bot]", type: "Bot" },
			state: "COMMENTED",
			submitted_at: "2030-01-01T00:02:00Z",
			commit_id: "b",
		},
		{ id: 10, user: { login: "coderabbitai[bot]", type: "Bot" }, state: "PENDING", submitted_at: null, commit_id: "c" },
	];
	// One opened in review 7, one GitHub names no review for, which joins the round before it, and one a person opened.
	const unnamed = thread("coderabbitai", FINDING);
	const [first] = unnamed.comments.nodes;
	if (first) Object.assign(first, { pullRequestReview: null, createdAt: "2030-01-01T00:03:00Z", fullDatabaseId: "5" });
	const found = rounds(reviews, [
		thread("coderabbitai", FINDING, ["alice", "Fixed in 3ff26a1."]),
		unnamed,
		thread("alice", "Hm."),
	]);
	expect(found.map((r) => [r.id, r.reviewer, r.head, r.round, r.findings.map((f) => [f.id, f.outcome])])).toEqual([
		["github:7", "coderabbitai", "a", 1, [["github:1", "fixed"]]],
		["github:9", "coderabbitai", "b", 2, [["github:5", "uncertain"]]],
	]);
	expect(found[0]?.findings[0]).toMatchObject({ path: "src/a.ts", start: 10, end: 12, severity: "major" });
});

/** Lines of a Pullfrog run's log, each stamped as Actions stamps it. */
const log = (...lines: string[]) => lines.map((line) => `2026-11-24T03:37:12.5491425Z ${line}`).join("\n");

const PULLFROG = runnerOf({ actor: { login: "pullfrog[bot]" } });

test("a Pullfrog run's log gives its seat and cost, and the PR its name reviews", () => {
	expect(runnerOf({ actor: { login: "dependabot[bot]" } })).toBeNull();
	expect(PULLFROG?.pull("Review new commits on #129 [dl1eq]")).toBe(129);
	expect(PULLFROG?.pull("Pullfrog")).toBeNull();
	const ran = log(
		"» model:   anthropic/claude-opus-5-5 (resolved from anthropic/claude-opus)",
		"» effort:  high",
		"» agent:   claude (auto-selected for anthropic/claude-opus-5-5)",
		"model: anthropic/claude-sonnet",
		"» Pullfrog result: subtype=success, turns=44",
		"╔═══════╤════════════╤═════════════╤════════╤═════════╤══════════╗",
		"║ Input │ Cache Read │ Cache Write │ Output │ Total   │ Cost ($) ║",
		"╟───────┼────────────┼─────────────┼────────┼─────────┼──────────╢",
		"║ 75    │ 6506723    │ 197558      │ 31358  │ 6735714 │ 3.5093   ║",
		"╚═══════╧════════════╧═════════════╧════════╧═════════╧══════════╝",
	);
	expect(PULLFROG?.spent(ran)).toEqual({
		harness: "claude",
		model: "claude-opus-5-5",
		effort: "high",
		input: 75,
		cacheRead: 6506723,
		cacheWrite: 197558,
		output: 31358,
		cost: 3.5093,
	});
	// A run that stopped before its table names its seat, at an unknown cost.
	expect(PULLFROG?.spent(log("» model:   anthropic/claude-sonnet-5-5", "» effort:  low"))).toMatchObject({
		model: "claude-sonnet-5-5",
		cost: null,
	});
	// A cell that is not a number leaves its total unknown, never a smaller one.
	const garbled = ran.replace("3.5093", "n/a");
	expect(PULLFROG?.spent(garbled)).toMatchObject({ cost: null, output: 31358 });
	// One that failed before it started names neither.
	expect(PULLFROG?.spent(log("##[error]**No configured credential can serve this run.**"))).toBeNull();
});
