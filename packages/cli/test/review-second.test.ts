// When a level's second seat runs again, and when the first alone keeps a head passing.

import { afterEach, expect } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "@kixel-ai/quest-core/doc";
import { parseReviews } from "@kixel-ai/quest-core/reviews";
import type { ReviewedSeat } from "@kixel-ai/quest-protocol/pr-state";
import { stubEnv, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { sessionFile } from "../src/review/state";
import type { Round, Tally } from "../src/review/types";
import { accept, FINDING, fakes, git, quest, review, reviewed, setup, UNRECORDED, write } from "./review-fakes";
import { commit, moveBase, onGitHub, reviewersOf } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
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

fakes("a passing writer review replays from pr-state on a clone without local sessions", async () => {
	const s = setup();
	const { repo } = s;
	const writes = onGitHub(repo, [{ number: 11, body: "" }]);
	const { posts, statuses } = writes;
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 10,
			rationale: "Lands as is.",
			findings: [],
			decisions: [{ file: "src/lib.ts", line: 1, title: "Choice", body: "Keep it." }],
			askFirst: [],
		}),
	);
	try {
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		const source = posts[0]!.runs[0]!;
		if (
			"carried" in source ||
			source.level === undefined ||
			source.diffDigest === undefined ||
			source.rulesDigest === undefined
		)
			throw new Error("the first review did not record replay metadata");
		writes.replay = {
			head: source.head,
			mergeBase: source.base.sha,
			baseRef: source.base.ref,
			level: source.level,
			diffDigest: source.diffDigest,
			rulesDigest: source.rulesDigest,
			decisions: source.decisions ?? [],
			askFirst: source.askFirst ?? [],
		};
		rmSync(sessionFile(join(repo, ".git"), "feature"), { force: true });
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
		git(repo, "fetch", "origin");
		git(repo, "rebase", "origin/main");
		const calls = s.calls().length;
		const replayed = await quest("--root", repo, "review", "--json");
		expect(replayed.code, replayed.stderr).toBe(0);
		expect(s.calls()).toHaveLength(calls);
		expect(JSON.parse(replayed.stdout)).toMatchObject({
			rounds: [],
			decisions: [{ file: "src/lib.ts", line: 1, title: "Choice", body: "Keep it.", seats: ["pick", "second"] }],
			askFirst: [],
		});
		expect(statuses.at(-1)).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });
		expect(posts[1]?.runs[0]).toMatchObject({
			carried: { from: source.head },
			decisions: [
				{ path: "src/lib.ts", start: 1, end: 1, title: "Choice", body: "Keep it.", seats: ["pick", "second"] },
			],
		});
		expect(posts[1]?.runs[0]).not.toHaveProperty("askFirst");
	} finally {
		unstubAllGlobals();
	}
});

fakes("cross-host replay does not need the source commit in the local clone", async () => {
	const s = setup();
	const { repo } = s;
	const writes = onGitHub(repo, [{ number: 11, body: "" }]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		const source = writes.posts[0]!.runs[0]!;
		if (
			"carried" in source ||
			source.level === undefined ||
			source.diffDigest === undefined ||
			source.rulesDigest === undefined
		)
			throw new Error("the first review did not record replay metadata");
		writes.replay = {
			head: "f".repeat(40),
			mergeBase: source.base.sha,
			baseRef: source.base.ref,
			level: source.level,
			diffDigest: source.diffDigest,
			rulesDigest: source.rulesDigest,
			decisions: source.decisions ?? [],
			askFirst: source.askFirst ?? [],
		};
		rmSync(sessionFile(join(repo, ".git"), "feature"), { force: true });
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
		git(repo, "fetch", "origin");
		git(repo, "rebase", "origin/main");
		const calls = s.calls().length;
		const replayed = await quest("--root", repo, "review", "--json");
		expect(replayed.code, replayed.stderr).toBe(0);
		expect(s.calls()).toHaveLength(calls);
		expect(writes.posts[1]?.runs[0]).toMatchObject({ carried: { from: "f".repeat(40) } });
	} finally {
		unstubAllGlobals();
	}
});

fakes("cross-host replay rejects changed digests, a lower remote level, and explicit reviewer overrides", async () => {
	const run = async (
		mutate: (replay: NonNullable<ReturnType<typeof onGitHub>["replay"]>) => void,
		...args: string[]
	) => {
		const s = setup();
		const { repo } = s;
		const writes = onGitHub(repo, [{ number: 11, body: "" }]);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [], askFirst: [] }));
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		const source = writes.posts[0]!.runs[0]!;
		if (
			"carried" in source ||
			source.level === undefined ||
			source.diffDigest === undefined ||
			source.rulesDigest === undefined
		)
			throw new Error("the first review did not record replay metadata");
		writes.replay = {
			head: source.head,
			mergeBase: source.base.sha,
			baseRef: source.base.ref,
			level: source.level,
			diffDigest: source.diffDigest,
			rulesDigest: source.rulesDigest,
			decisions: source.decisions ?? [],
			askFirst: source.askFirst ?? [],
		};
		mutate(writes.replay);
		rmSync(sessionFile(join(repo, ".git"), "feature"), { force: true });
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "main moved\n"));
		git(repo, "fetch", "origin");
		git(repo, "rebase", "origin/main");
		const calls = s.calls().length;
		const second = await quest("--root", repo, "review", "--json", ...args);
		expect(second.code, second.stderr).toBe(0);
		return s.calls().length > calls;
	};
	try {
		expect(await run((replay) => (replay.diffDigest = "0".repeat(64)))).toBe(true);
		expect(await run((replay) => (replay.rulesDigest = "0".repeat(64)))).toBe(true);
		expect(await run((replay) => (replay.level = "XS"))).toBe(true);
		expect(await run(() => {}, "--effort", "low")).toBe(true);
		expect(await run(() => {}, "--model", "gpt-6.3-astra")).toBe(true);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a contributor PR does not replay across a diff-identical rebase", async () => {
	const s = setup();
	const { repo } = s;
	const writes = onGitHub(repo, [
		{ number: 11, body: "Contributor fix.", author: { login: "stranger", association: "NONE" } },
	]);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
	try {
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		const source = writes.posts[0]!.runs[0]!;
		if (
			"carried" in source ||
			source.level === undefined ||
			source.diffDigest === undefined ||
			source.rulesDigest === undefined
		)
			throw new Error("the contributor review did not record replay metadata");
		writes.replay = {
			head: source.head,
			mergeBase: source.base.sha,
			baseRef: source.base.ref,
			level: source.level,
			diffDigest: source.diffDigest,
			rulesDigest: source.rulesDigest,
			decisions: source.decisions ?? [],
			askFirst: source.askFirst ?? [],
		};
		rmSync(sessionFile(join(repo, ".git"), "feature"), { force: true });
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
	number: number | null,
	options: { size?: Size; fresh?: boolean; harness?: "claude"; accept?: string } = {},
	{ writer = true, elsewhere }: { writer?: boolean | null; elsewhere?: ReviewedSeat["seat"][] } = {},
) => {
	const arms: unknown[] = [];
	const reviewed = await review(
		{ root: repo, ...options },
		{
			env: process.env,
			queue: ({ routing }) => arms.push(routing?.experiments),
			posting: async () => (number === null ? null : { repository: "acme/widget", repositoryId: 1, number }),
			author: async () => (number === null || writer === null ? null : { login: "acme", body: "", writer }),
			...(elsewhere && {
				progress: async () => ({
					attempts: [
						{
							level: "M" as const,
							seats: elsewhere.map((seat) => ({ id: `claude:${seat}:1`, seat, score: 10, open: false, findings: [] })),
							handBack: false,
						},
					],
					skipped: false,
				}),
			}),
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

fakes("the single-seat pilot records exclusions only for identified M PRs", async () => {
	stubEnv("FAKE_REPLY", JSON.stringify({ ...JSON.parse(PASSING), securityPass: "clear" }));
	const excluded = { "review-m-single-opus": "excluded" };
	const both = { seats: ["claude", "codex"], arms: [excluded, excluded] };
	expect(await pilot(setup(null).repo, 7, {}, { writer: false })).toMatchObject(both);
	expect(await pilot(setup(null).repo, 7, {}, { writer: null })).toMatchObject(both);
	const none = [undefined, undefined];
	expect(await pilot(setup(null).repo, null)).toMatchObject({ seats: ["claude", "codex"], arms: none });
	expect(await pilot(setup(null).repo, 7, { size: "L" })).toMatchObject({ seats: ["claude", "codex"], arms: none });
	expect(await pilot(setup(null).repo, 7, { size: "S" })).toMatchObject({ seats: ["claude"], arms: [undefined] });

	const guarded = setup(null);
	write(guarded.repo, ".github/workflows/ci.yml", "on: push\n");
	git(guarded.repo, "add", ".");
	git(guarded.repo, "commit", "-qm", "workflow");
	expect(await pilot(guarded.repo, 7)).toMatchObject(both);

	const docs = setup(null);
	git(docs.repo, "reset", "-q", "--hard", "origin/main");
	write(docs.repo, "notes.md", "Notes.\n");
	git(docs.repo, "add", ".");
	git(docs.repo, "commit", "-qm", "docs");
	expect(await pilot(docs.repo, 1)).toMatchObject({ seats: ["claude"], arms: [excluded] });
});

fakes("a PR two seats reviewed on any host keeps both in the single-seat arm", async () => {
	stubEnv("FAKE_REPLY", PASSING);
	const elsewhere = { elsewhere: ["pick" as const, "second" as const] };
	const both = { seats: ["claude", "codex"], arms: [ARM_B, ARM_B] };
	const { repo } = setup(null);
	expect(await pilot(repo, 7, {}, elsewhere)).toMatchObject(both);
	// The host's own state remembers it, even through --new.
	expect(await pilot(repo, 7, { fresh: true })).toMatchObject(both);
	const single = { elsewhere: ["pick" as const] };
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
	const astra = { harness: "codex", model: "gpt-6.3-astra", effort: "high" };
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
			"\nnot needed codex gpt-6.3-astra high second (it reviewed these files in an earlier round, the change has touched no new file since, and the first reviewer settles any finding it left open)\n",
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
		expect(result.code, result.stderr).toBe(UNRECORDED);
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
		expect((await claude()).stdout).toContain("; run quest review without --harness\n");
		commit(repo, "// solo\n");
		expect((await claude()).code).toBe(UNRECORDED);
		expect(statuses).toHaveLength(0);
		expect(await full()).toEqual([
			["claude", true],
			["codex", false],
		]);
		expect(statuses.at(-1)).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });

		commit(repo, "// findings\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		expect((await claude()).code).toBe(0);
		const accepted = await accept(repo, "Fine.");
		expect(accepted.code).toBe(3);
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
		const accepted = await accept(repo, "Fine.");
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
	const both = [opus, "reviewer codex gpt-6.3-astra high second"];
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
		const accepted = await accept(repo, "Fine.");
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
		expect(await run("docs/more.md")).toEqual(["reviewer codex gpt-6.3-astra xhigh"]);
	} finally {
		unstubAllGlobals();
	}
});
