// `quest review --carry`, the land gate's carry of a deterministic regeneration, and the carried run's wire.
import { afterEach, describe, expect, test } from "bun:test";

import { parseReviews } from "../packages/core/src/core";
import { GitHubReader } from "../packages/core/src/github/client";
import {
	attestation,
	carriedReview,
	reviewTarget,
	unrecordedOutcome,
	unreviewedHigh,
} from "../packages/core/src/github/review-trust";
import { commit, gitRoutes, repository } from "./git-history";
import { git, quest, setup, write } from "./review-fakes";
import { OVERRIDDEN, moveBase, onGitHub, riskFile } from "./review-shared";
import { A, B, MERGE_BASE, pr, reviewStatus, setup as statusSetup } from "./status-fakes";
import { unstubAllEnvs, unstubAllGlobals } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

describe("quest review --carry", () => {
	/** A PR whose head passed review, then gained `edit` as a later commit; returns both heads and GitHub's writes. */
	function passed(
		edit: (repo: string) => void,
		description = "Risk medium, risk file none: passed",
		state = "success",
	) {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "## Models\n\n- Size: S\n" }]);
		writes.pushAccess = { "acme/widget": true };
		writes.permissions = { acme: "admin" };
		const reviewed = git(s.repo, "rev-parse", "HEAD");
		const from = git(s.repo, "merge-base", "origin/main", reviewed);
		writes.statuses.push({
			sha: reviewed,
			state,
			context: "quest review",
			description,
			target_url: reviewTarget({ owner: "acme", repo: "widget" }, from, reviewed),
		});
		edit(s.repo);
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "trivial");
		return { s, writes, reviewed, head: git(s.repo, "rev-parse", "HEAD"), mergeBase: from };
	}
	const typo = (repo: string) => write(repo, "src/lib.ts", "export const x = 2; // the value\n");

	test("sets the head's status naming the carried commit and posts a run with no rounds", async () => {
		const { s, writes, reviewed, head, mergeBase } = passed(typo);
		const run = await quest("--root", s.repo, "review", "--carry", reviewed, "--reason", "comment  only");
		expect(run.stderr).toBe(OVERRIDDEN);
		expect(run.code).toBe(0);
		expect(run.stdout.split("\n")).toEqual([
			`carried ${reviewed} to ${head}: comment only`,
			"risk medium, passed",
			"record https://github.com/acme/widget/pull/7",
			`next done: ${head} carries the passed review of ${reviewed}`,
			"",
		]);
		const carried = `carried from ${reviewed.slice(0, 12)}`;
		expect(writes.statuses.slice(1).map(({ sha, state, description }) => [sha, state, description])).toEqual([
			[head, "failure", `Risk medium, risk file none: passed, ${carried}, unrecorded`],
			[head, "success", `Risk medium, risk file none: passed, ${carried}`],
		]);
		expect(writes.statuses[2]!.target_url).toBe(reviewTarget({ owner: "acme", repo: "widget" }, mergeBase, head));
		expect(writes.posts).toHaveLength(1);
		const [posted] = writes.posts[0]!.runs;
		expect(posted).toMatchObject({
			number: 7,
			head,
			outcome: "passed",
			rounds: [],
			risk: { tier: "medium", riskFile: "none", classifier: null },
			carried: { from: reviewed, reason: "comment only" },
			status: "SC_2",
		});
	});

	test("refuses a reviewed head no writer's passing status covers", async () => {
		const failing = passed(typo, "Risk medium, risk file none: findings open", "failure");
		let run = await quest("--root", failing.s.repo, "review", "--carry", failing.reviewed, "--reason", "typo");
		expect(run.code).toBe(1);
		expect(run.stderr).toContain(`no passing review of ${failing.reviewed} carries`);
		expect(failing.writes.statuses).toHaveLength(1);
		expect(failing.writes.posts).toEqual([]);
		unstubAllEnvs();
		unstubAllGlobals();

		// A status the land gate would not count carries nothing either, as one a reader set.
		const stranger = passed(typo);
		stranger.writes.setter = "stranger";
		stranger.writes.permissions = { stranger: "read" };
		run = await quest("--root", stranger.s.repo, "review", "--carry", stranger.reviewed, "--reason", "typo");
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("has read access to acme/widget, not write");
		expect(stranger.writes.statuses).toHaveLength(1);
	});

	test("refuses edits whose paths raise the reviewed tier", async () => {
		const { s, writes, reviewed } = passed(
			(repo) => write(repo, "quest/new.md", "# [S] New\n\n## Goal\n\nWork.\n"),
			"Risk low, risk file none: passed",
		);
		const run = await quest("--root", s.repo, "review", "--carry", reviewed, "--reason", "typo");
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("raise its low tier to at least medium, since it adds to quest/new.md");
		expect(writes.statuses).toHaveLength(1);
	});

	test("counts a mode change alone on a high path", async () => {
		const s = setup();
		moveBase(s.repo, (dir) => write(dir, "RISK.md", riskFile(["- `src/run.sh` - it runs on hosts"])));
		git(s.repo, "fetch", "-q", "origin");
		write(s.repo, "src/run.sh", "echo hi\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "script");
		const writes = onGitHub(s.repo, [{ number: 7, body: "## Models\n\n- Size: S\n" }]);
		writes.pushAccess = { "acme/widget": true };
		writes.permissions = { acme: "admin" };
		const reviewed = git(s.repo, "rev-parse", "HEAD");
		const from = git(s.repo, "merge-base", "origin/main", reviewed);
		const risk = git(s.repo, "rev-parse", "origin/main:RISK.md").slice(0, 12);
		writes.statuses.push({
			sha: reviewed,
			state: "success",
			context: "quest review",
			description: `Risk medium, risk file ${risk}: passed`,
			target_url: reviewTarget({ owner: "acme", repo: "widget" }, from, reviewed),
		});
		git(s.repo, "update-index", "--chmod=+x", "src/run.sh");
		git(s.repo, "commit", "-qm", "executable");
		const run = await quest("--root", s.repo, "review", "--carry", reviewed, "--reason", "mode");
		expect(run.stderr).toContain("raise its medium tier to at least high, since it changes src/run.sh");
		expect(run.code).toBe(1);
		expect(writes.statuses).toHaveLength(1);
	});

	test("counts only the PR's own edits, not what a merge of the base brought in", async () => {
		const { s, writes, reviewed } = passed((repo) => {
			git(repo, "checkout", "-q", "main");
			write(repo, "quest/new.md", "# [S] New\n\n## Goal\n\nWork.\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "plan");
			git(repo, "push", "-q", "origin", "refs/heads/main:refs/heads/main");
			git(repo, "checkout", "-q", "feature");
			git(repo, "merge", "-q", "--no-edit", "main");
			typo(repo);
		}, "Risk low, risk file none: passed");
		const run = await quest("--root", s.repo, "review", "--carry", reviewed, "--reason", "typo");
		expect(run.stderr).toBe(OVERRIDDEN);
		expect(run.code).toBe(0);
		expect(writes.statuses.at(-1)).toMatchObject({ state: "success" });
	});

	test("refuses a contributor's PR, which needs a security pass on every head", async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [
			{ number: 7, body: "", author: { login: "stranger", association: "CONTRIBUTOR" } },
		]);
		writes.pushAccess = { "acme/widget": true };
		writes.permissions = { stranger: "read" };
		const reviewed = git(s.repo, "rev-parse", "HEAD");
		typo(s.repo);
		git(s.repo, "commit", "-qam", "trivial");
		const run = await quest("--root", s.repo, "review", "--carry", reviewed, "--reason", "typo");
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("stranger cannot push to acme/widget");
		expect(writes.statuses).toEqual([]);
	});

	test("refuses a commit HEAD does not descend from, and flags that would run a round", async () => {
		const { s, head } = passed(typo);
		const other = git(s.repo, "rev-parse", "origin/main");
		git(s.repo, "checkout", "-q", "--detach", other);
		write(s.repo, "elsewhere.txt", "x\n");
		git(s.repo, "add", ".");
		git(s.repo, "commit", "-qm", "elsewhere");
		git(s.repo, "checkout", "-q", "feature");
		const away = git(s.repo, "rev-parse", "HEAD@{1}");
		let run = await quest("--root", s.repo, "review", "--carry", away, "--reason", "typo");
		expect(run.code).toBe(2);
		expect(run.stderr).toContain(`HEAD does not descend from ${away}`);
		run = await quest("--root", s.repo, "review", "--carry", head, "--reason", "typo");
		expect(run.code).toBe(2);
		expect(run.stderr).toContain("is HEAD itself");
		run = await quest("--root", s.repo, "review", "--carry", head);
		expect(run.code).toBe(2);
		expect(run.stderr).toContain("--carry needs --reason");
		run = await quest("--root", s.repo, "review", "--carry", head, "--reason", "typo", "--new");
		expect(run.code).toBe(2);
		expect(run.stderr).toContain("--carry runs no reviewer");
	});
});

describe("the land gate's trust", () => {
	const passing = "Risk high, risk file none: passed";
	const open = "Risk high, risk file none: findings open";
	const C = "c".repeat(40);
	/** The PR's statuses as GitHub reads them, with `B` an ordinary commit whose parent is `parent`. */
	function gate(
		statuses: Record<string, ReturnType<typeof reviewStatus>>,
		parent = A,
		permissions?: Record<string, string>,
	) {
		const { deps } = statusSetup(
			[{ data: { repository: { object: null } } }, { data: { repository: { object: null } } }],
			{
				statuses,
				permissions,
				diffs: { [A]: "a diff", [B]: "another diff", [C]: "a third diff" },
				git: (url) =>
					url.pathname === `/repos/example/project/git/commits/${B}`
						? Response.json({ sha: B, tree: { sha: "1".repeat(40) }, parents: [{ sha: parent }] })
						: undefined,
			},
		);
		return new GitHubReader(deps);
	}
	const base = { ...pr, base: "main" };

	test("names the carried commit in the status, as the gate reads it back", () => {
		const risk = { tier: "medium" as const, riskFile: "none" };
		const described = attestation(risk, "passed", true, A);
		expect(described).toBe(`Risk medium, risk file none: passed, carried from ${A.slice(0, 12)}, unrecorded`);
		expect(unrecordedOutcome(described)).toBe("passed");
		expect(unrecordedOutcome(attestation(risk, "passed", false, A))).toBeNull();
		// Open findings carry nothing, so the description never names a carry for them.
		expect(attestation(risk, "findings open", true, A)).toBe("Risk medium, risk file none: findings open");
	});

	test("carries only a writer's pass", async () => {
		expect(await carriedReview(gate({ [A]: reviewStatus("SUCCESS", passing, A) }), base, A, B)).toEqual({
			attested: { tier: "high", riskFile: "none", outcome: "passed", carried: null, unrecorded: false },
		});
		const app = await carriedReview(gate({ [A]: reviewStatus("SUCCESS", passing, A, "fixer", "Bot") }), base, A, B);
		expect(app).toEqual({ refused: expect.stringContaining("is a Bot, not a user") });
		const failed = await carriedReview(
			gate({ [A]: reviewStatus("FAILURE", "Risk high, risk file none: findings open", A) }),
			base,
			A,
			B,
		);
		expect(failed).toEqual({ refused: expect.stringContaining("findings open") });
	});

	test("covers a regenerated head with its parent's review, and nothing else does", async () => {
		const statuses = { [A]: reviewStatus("SUCCESS", passing, A) };
		expect(await unreviewedHigh(gate(statuses), base, B)).toContain(`${B} is high`);
		expect(await unreviewedHigh(gate(statuses), base, B, A)).toBeNull();
		// Another parent than the one replayed, or a parent no writer passed, leaves the head uncovered.
		expect(await unreviewedHigh(gate(statuses, MERGE_BASE), base, B, A)).toContain("is not its only parent");
		const app = { [A]: reviewStatus("SUCCESS", passing, A, "fixer", "Bot") };
		expect(await unreviewedHigh(gate(app), base, B, A)).toContain(`it regenerates ${A}, but for that commit`);
	});

	test("refuses a pass a later round did not keep, but not one awaiting its post", async () => {
		const later = { [A]: reviewStatus("SUCCESS", passing, A), [C]: reviewStatus("FAILURE", open, C) };
		expect(await carriedReview(gate(later), base, A, B)).toEqual({
			refused: expect.stringContaining(`the quest review status on ${C}, set after ${A}'s pass, is failure`),
		});
		// A round on the head itself refuses it however the two rounds finished.
		const own = { [B]: reviewStatus("FAILURE", open, B), [A]: reviewStatus("SUCCESS", passing, A) };
		expect(await carriedReview(gate(own), base, A, B)).toEqual({
			refused: expect.stringContaining(`the quest review status on ${B}, the head's own, is failure`),
		});
		const posting = {
			[A]: reviewStatus("SUCCESS", passing, A),
			[B]: reviewStatus("FAILURE", "Risk high, risk file none: passed, carried from aaaaaaaaaaaa, unrecorded", B),
		};
		expect(await carriedReview(gate(posting), base, A, B)).toMatchObject({ attested: { tier: "high" } });
	});

	test("refuses a carry to a clean merge of the base into a commit whose round failed before the pass", async () => {
		const dir = repository();
		commit(dir, { "a.txt": "base\n" });
		git(dir, "switch", "-q", "-c", "pr");
		const a = commit(dir, { "b.txt": "ours\n" });
		const b = commit(dir, { "b.txt": "ours, again\n" });
		const from = git(dir, "merge-base", "main", b);
		git(dir, "switch", "-q", "main");
		commit(dir, { "c.txt": "theirs\n" });
		git(dir, "switch", "-q", "pr");
		git(dir, "merge", "-q", "--no-edit", "main");
		const merged = git(dir, "rev-parse", "HEAD");
		const status = (state: string, description: string, sha: string) => ({
			...reviewStatus(state, description, sha),
			targetUrl: reviewTarget(pr, from, sha),
		});
		// B's round posts its findings first, then A's slower round passes.
		const statuses = { [b]: status("FAILURE", open, b), [a]: status("SUCCESS", passing, a) };
		const reader = () =>
			new GitHubReader(
				statusSetup([{ data: { repository: { object: null } } }], { statuses, git: gitRoutes(dir) }).deps,
			);
		expect(await carriedReview(reader(), base, a, merged)).toEqual({
			refused: `the quest review status on ${b}, which governs ${merged}, is failure: ${open}`,
		});
		// The gate counts the same failure for the merge, which the pass of A does not outweigh.
		expect(await unreviewedHigh(reader(), base, merged)).toContain(`the quest review status on ${b}`);
	});

	test("never lets a regeneration outrank the head's own review or a lower-tier parent's", async () => {
		const own = { [A]: reviewStatus("SUCCESS", passing, A), [B]: reviewStatus("FAILURE", open, B) };
		expect(await unreviewedHigh(gate(own), base, B, A)).toContain("a review of its own diff outranks");
		// C's failed round rates the PR high, while the parent passed at medium.
		const medium = {
			[C]: reviewStatus("FAILURE", open, C),
			[A]: reviewStatus("SUCCESS", "Risk medium, risk file none: passed", A),
		};
		expect(await unreviewedHigh(gate(medium), base, B, A)).toContain(`${A}'s review is medium, not high`);
	});
});

describe("a carried run on the wire", () => {
	const run = (fields: Record<string, unknown>) => ({
		repositoryId: 1,
		outcomes: [],
		runs: [
			{
				repository: "acme/widget",
				number: 7,
				head: B,
				base: { ref: "main", sha: MERGE_BASE },
				risk: { tier: "medium", reason: "carried", classified: "medium", classifier: null, riskFile: "none" },
				outcome: "passed",
				rounds: [],
				carried: { from: A, reason: "typo" },
				...fields,
			},
		],
	});

	test("parses with no rounds, and refuses what a carry cannot hold", () => {
		expect(parseReviews(run({})).runs[0]!.carried).toEqual({ from: A, reason: "typo" });
		expect(() => parseReviews(run({ outcome: "findings open" }))).toThrow("a carried run has findings open");
		expect(() => parseReviews(run({ carried: { from: B, reason: "typo" } }))).toThrow("carries its own head");
		expect(() => parseReviews(run({ carried: { from: A } }))).toThrow();
		const round = {
			harness: "codex",
			model: "gpt",
			effort: "high",
			seat: "pick",
			session: "s",
			round: 1,
			score: 10,
			rationale: "ok",
			findings: [],
		};
		expect(() => parseReviews(run({ rounds: [round] }))).toThrow("a carried run holds rounds");
		// A reviewed run still passes with no local reviewer only when no seat ran.
		expect(() => parseReviews(run({ carried: undefined }))).toThrow("no gating seat ran");
	});
});
