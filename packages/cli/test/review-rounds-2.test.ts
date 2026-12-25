import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { parseReviews, type Size } from "@kixel-ai/quest-core";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { review } from "../src/review/review";
import type { Round, Started } from "../src/review/types";
import { afk, agyFakes, asked, FINDING, fakes, git, quest, setup, without, write } from "./review-fakes";
import { moveBase, onGitHub, reviewersOf } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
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
	const first = await quest("--root", s.repo, "review", "--size", "M");
	expect(first.code, first.stderr).toBe(0);
	expect(reviewersOf(first.stdout)).toEqual([
		"reviewer codex gpt-6.3-astra medium",
		"reviewer claude claude-opus-5-6 high second",
	]);
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
	const responses = join(s.repo, ".tmp", "responses.md");
	// --harness codex settles Sol's pick, and no --harness reaches Opus's second seat.
	const alone = await quest("--root", s.repo, "review", "--size", "M", "--harness", "codex", "--responses", responses);
	expect(alone.code).toBe(2);
	expect(alone.stderr).toContain(
		"claude (second) still has findings to settle on this branch; settle them in a run of the level's reviewers, without --harness, with --responses, or pass --new to drop them",
	);
});

fakes(
	"level XL seats Astra and Opus, numbering findings across seats, and a smaller later head stays at XL",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
		try {
			const first = await quest("--root", s.repo, "review", "--size", "XL");
			expect(first.code, first.stderr).toBe(0);
			expect(reviewersOf(first.stdout)).toEqual([
				"reviewer codex gpt-6.3-astra high",
				"reviewer claude claude-opus-5-6 high second",
			]);
			// Each seat's finding numbers after the seats before it.
			for (const n of [1, 2]) expect(first.stdout).toContain(`\n${n}. high src/lib.ts:2 Off by one\n`);
			expect(writes.posts.at(-1)!.runs[0]!.rounds.map((round) => [round.harness, round.seat])).toEqual([
				["codex", "pick"],
				["claude", "second"],
			]);
			// A later head sized M is still level XL, which never lowers, so Codex settles Opus's finding by its number.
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
			expect(reviewersOf(settled.stdout)).toEqual(["reviewer codex gpt-6.3-astra high"]);
			expect(settled.stdout).toContain("\n2. fixed high src/lib.ts:2 Off by one (raised by claude second)\n");
		} finally {
			unstubAllGlobals();
		}
	},
);

fakes("too few models left to fill level XL's seats is an outage, which --harness runs past", async () => {
	const s = setup();
	without(s, "agy");
	// Without Codex or Neon, Opus alone cannot fill two seats.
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
		const seats = ["reviewer codex gpt-6.3-astra low", "reviewer claude claude-opus-5-6 medium second"];
		expect(reviewersOf(first.stdout)).toEqual(seats);
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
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
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	try {
		// Level S seats Sol and Opus like every level, so only its level shows it never reviewed at XL.
		const one = await quest("--root", s.repo, "review", "--size", "S");
		expect(one.code, one.stderr).toBe(0);
		const refused = await asked("--root", s.repo, "review", "--size", "XL", "--accept", "Fine.");
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level S");
		const same = await asked("--root", s.repo, "review", "--size", "S", "--accept", "Fine.");
		expect(same.code, same.stderr).toBe(0);
		expect(reviewersOf(same.stdout)).toEqual([
			"reviewer codex gpt-6.3-astra low",
			"reviewer claude claude-opus-5-6 medium second",
		]);
	} finally {
		unstubAllGlobals();
	}
});

/** A plan branch reviewed to its Round 3 design checkpoint, with helpers to run further rounds and refused turns. */
async function atCheckpoint() {
	const s = setup();
	const { repo } = s;
	// Plan branches lock at Round 3 directly (implementation writer PRs run the checkpoint advisor at Round 3).
	git(repo, "branch", "-m", "quest-plan/test");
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
	// Refused before any reviewer runs.
	const refused = async (run: typeof quest, ...args: string[]) => {
		const before = s.calls().length;
		const result = await run("--root", repo, "review", ...args);
		expect(result.code).toBe(2);
		expect(s.calls()).toHaveLength(before);
		return result.stderr;
	};
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
	expect((await quest("--root", repo, "review")).code).toBe(0);
	stubEnv("FAKE_REPLY", undefined);
	expect((await round(quest)).next).toMatch(/^next respond: /);
	expect(await round(quest)).toMatchObject({ round: 3, next: expect.stringMatching(/^next decide: /) });
	return { repo, responses, round, refused };
}

fakes("a Round 3 checkpoint locks the branch and the user's pick unlocks only the next two rounds", async () => {
	const { responses, round, refused } = await atCheckpoint();
	// Refused turns leave the branch where it was, so the pick still continues it.
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 3 design checkpoint");
	await refused(quest, "--responses", responses, "--size", "L");
	await refused(quest, "--new");
	await refused(quest, "--accept", "Fine.");
	// Leaving the attestation set slides nothing past Round 5.
	expect(await round(asked)).toMatchObject({ round: 4, next: expect.stringMatching(/^next respond: /) });
	expect(await round(asked)).toMatchObject({ round: 5, next: expect.stringMatching(/^next decide: /) });
	expect(await refused(quest, "--responses", responses)).toContain("locked at its Round 5 design checkpoint");
	expect(await round(asked)).toMatchObject({ round: 6, next: expect.stringMatching(/^next respond: /) });
	expect((await round(asked)).next).toMatch(/^next decide: /);
});

fakes("an attested --new at a checkpoint restarts only the sessions", async () => {
	const { repo, round } = await atCheckpoint();
	const fresh = await asked("--root", repo, "review", "--new", "--json");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(JSON.parse(fresh.stdout)).toMatchObject({
		rounds: [{ round: 1 }, { round: 1 }],
		next: expect.stringMatching(/^next respond: /),
	});
	expect((await round(quest)).round).toBe(2);
});

fakes("an AFK unlock runs the next two rounds once, never --accept, until the user's own unlock", async () => {
	const { responses, round, refused } = await atCheckpoint();
	expect(await refused(quest, "--responses", responses)).toContain("QUEST_AFK_UNLOCK=1, once");
	// Refused before it spends the unlock.
	expect(await refused(afk, "--accept", "Fine.")).toContain("--accept needs the user's explicit pick");
	expect(await round(afk)).toMatchObject({ round: 4, next: expect.stringMatching(/^next respond: /) });
	// Leaving it set slides nothing past Round 5, and the branch takes no second AFK unlock.
	expect(await round(afk)).toMatchObject({ round: 5, next: expect.stringMatching(/^next decide: /) });
	expect(await refused(afk, "--responses", responses)).toContain("QUEST_AFK_UNLOCK=1 already unlocked it once");
	await refused(afk, "--new");
	// The user's unlock gives the next lock an AFK unlock again.
	expect(await round(asked)).toMatchObject({ round: 6, next: expect.stringMatching(/^next respond: /) });
	expect((await round(quest)).next).toMatch(/^next decide: /);
	expect((await round(afk)).round).toBe(8);
});

fakes("an AFK --new preserves the checkpoint, yet the branch takes no second AFK unlock", async () => {
	const { repo, round, refused } = await atCheckpoint();
	const fresh = await afk("--root", repo, "review", "--new", "--json");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(JSON.parse(fresh.stdout)).toMatchObject({
		rounds: [{ round: 1 }, { round: 1 }],
	});
	expect(await round(quest)).toMatchObject({
		round: 2,
		next: expect.stringMatching(/^next decide: /),
	});
	expect(await refused(afk, "--new")).toContain("QUEST_AFK_UNLOCK=1 already unlocked it once");
});

fakes("an acceptance needs the user's attestation, and a clean Round 3 never locks", async () => {
	const s = setup();
	const { repo } = s;
	onGitHub(repo, [{ number: 7, body: "" }]);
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
			// Claude left nothing open on this very head, so its round repeats.
			rounds: [{ round: 3 }, { round: 2, unchanged: true }],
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
	git(repo, "branch", "-m", "quest-plan/test");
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
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				score: 6,
				rationale: "Needs work.",
				findings: [FINDING],
			}),
		);
		await run();
		stubEnv("FAKE_REPLY", undefined);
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

fakes("acceptance cannot attach a remote lock to older local rounds", async () => {
	const { repo } = setup();
	const github = onGitHub(repo, [{ number: 7, body: "" }]);
	try {
		expect((await quest("--root", repo, "review")).code).toBe(0);
		const fetching = globalThis.fetch;
		stubEnv("QUEST_INGEST_URL", "https://query.test");
		stubEnv("QUEST_QUERY_TOKEN", "reader");
		stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
			new URL(input).origin !== "https://query.test"
				? fetching(input, init)
				: new Response(
						JSON.stringify({
							run: "remote",
							level: "S",
							outcome: "findings open",
							seat: "pick",
							turn: "codex:remote:2",
							score: 7,
							findings: 1,
							high: [],
							rulings: [],
							open: [1],
							told: [],
							settled: [],
							checkpoint: JSON.stringify({
								round: 2,
								locked: true,
								remaining: 0,
								afkUnlocked: false,
								scores: { pick: 7 },
							}),
						}),
					),
		);
		const result = await asked("--root", repo, "review", "--accept", "Fine.");
		expect(result.stderr).toContain("different reviewer turns");
		expect(github.posts).toHaveLength(1);
	} finally {
		unstubAllGlobals();
	}
});

fakes(
	"a passing writer review replays across diff-identical rebases and merges onto unrelated base commits",
	async () => {
		const s = setup();
		const { repo } = s;
		const { posts } = onGitHub(repo, [{ number: 7, body: "" }]);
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
	onGitHub(repo, [{ number: 7, body: "Contributor fix.", author: { login: "stranger", association: "NONE" } }]);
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

fakes("a later Claude round skips the whole-change draw", async () => {
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Ready.", findings: [] }));
	const s = setup(null);
	const queued: Started[] = [];
	const run = () =>
		review(
			{ root: s.repo, size: "XL" },
			{
				env: process.env,
				queue: (session) => queued.push(session),
				posting: async () => ({
					repository: "acme/widget",
					repositoryId: 1,
					number: 1,
				}),
			},
		);
	await run();
	write(s.repo, "src/lib.ts", "export const x = 10;\n");
	git(s.repo, "commit", "-qam", "update");
	await run();
	expect(queued.filter((q) => q.harness === "claude").map((q) => q.routing?.experiments)).toEqual([
		{ "claude-ask": "A" },
		undefined,
	]);
});

const PASSING = JSON.stringify({ score: 10, rationale: "Ready.", findings: [] });

function commit(repo: string, text: string) {
	write(repo, "src/lib.ts", text);
	git(repo, "commit", "-qam", "edit");
}

agyFakes("a clean later Codex round passes a writer PR's head without starting Claude", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", ...args);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown };
	};
	const ran = ({ rounds }: { rounds: Round[] }) => rounds.map((each) => [each.reviewer, each.unchanged]);
	const both = [
		["codex", false],
		["claude", false],
	];
	const opus = { harness: "claude", model: "claude-opus-5-6", effort: "high" };
	const claudeCalls = () => s.calls().filter((call) => call.argv.includes("claude-opus-5-6")).length;
	const change = () => commit(repo, `// edit ${s.calls().length}\n`);
	stubEnv("FAKE_REPLY", PASSING);
	try {
		expect(await run()).toMatchObject({ rounds: [{ reviewer: "codex" }, { reviewer: "claude" }], unneeded: null });
		for (const size of ["M", "XS", "S"]) {
			change();
			const before = claudeCalls();
			const later = await run("--size", size);
			expect(ran(later)).toEqual([["codex", false]]);
			expect(later.unneeded).toEqual({ ...opus, seat: "second" });
			expect(claudeCalls()).toBe(before);
			const head = git(repo, "rev-parse", "HEAD");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const post = posts.at(-1)!;
			expect(() => parseReviews(post)).not.toThrow();
			expect(post.runs[0]).toMatchObject({ head, outcome: "passed", unneeded: opus, rounds: [{ harness: "codex" }] });
		}
		const plain = await quest("--root", repo, "review", "--size", "S");
		expect(plain.stdout).toContain("\nnot needed claude claude-opus-5-6 high second (codex left no finding open)\n");

		// One open finding brings Claude in, and only it settling the finding again leaves Claude out.
		change();
		stubEnv(
			"FAKE_CODEX_REPLY",
			JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }),
		);
		expect(ran(await run("--size", "S"))).toEqual(both);
		expect(statuses.at(-1)?.state).toBe("failure");
		stubEnv("FAKE_CODEX_REPLY", undefined);
		change();
		write(repo, ".tmp/responses.md", "1. Fixed.\n");
		expect(ran(await run("--size", "S", "--responses", join(repo, ".tmp/responses.md")))).toEqual([["codex", false]]);
		expect(statuses.at(-1)?.state).toBe("success");

		// A clean Neon round in Codex's place still runs Claude.
		change();
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot review." }));
		expect(ran(await run("--size", "S"))).toEqual([
			["agy", false],
			["claude", false],
		]);
		stubEnv("FAKE_CODEX_REPLY", undefined);
		// So does a round that starts a new session: a new Codex seat's, --new's, or a level's with another effort.
		for (const args of [
			["--size", "S"],
			["--new", "--size", "S"],
			["--size", "XL"],
		]) {
			change();
			expect(ran(await run(...args))).toEqual(both);
		}
		// Rounds Codex ran alone in a session that never reviewed beside Claude are no Round 1.
		change();
		stubEnv("FAKE_CODEX_REPLY", JSON.stringify({ reviewed: false, rationale: "Cannot review." }));
		expect((await run("--new", "--size", "S")).rounds[0]!.reviewer).toBe("agy");
		stubEnv("FAKE_CODEX_REPLY", undefined);
		change();
		await run("--size", "S", "--harness", "codex");
		change();
		expect(ran(await run("--size", "S"))).toEqual(both);
	} finally {
		unstubAllGlobals();
	}
});

agyFakes("a backup beside a new Codex session repeats its clean round without holding Codex up", async () => {
	const s = setup();
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_FAILS", "claude");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const run = async (size: string) => {
		const result = await quest("--root", s.repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		const { rounds } = JSON.parse(result.stdout) as { rounds: Round[] };
		return rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	expect(await run("S")).toEqual([
		["codex", false],
		["agy", false],
	]);
	// M runs Codex at another effort, and Neon at the same one.
	expect(await run("M")).toEqual([
		["codex", false],
		["agy", true],
	]);
});

agyFakes("a clean later Codex round passes without the backup that last filled Claude's seat", async () => {
	const s = setup();
	const { repo } = s;
	stubEnv("FAKE_REPLY", PASSING);
	stubEnv("FAKE_FAILS", "claude");
	stubEnv("FAKE_LOGGED_OUT", "1");
	const run = async (...args: string[]) => {
		const result = await quest("--root", repo, "review", "--json", "--size", "M", ...args);
		expect(result.code, result.stderr).toBe(0);
		const { rounds, unneeded } = JSON.parse(result.stdout) as { rounds: Round[]; unneeded: unknown };
		return { ran: rounds.map((each) => [each.reviewer, each.unchanged]), unneeded };
	};
	const rebase = (text: string) => {
		moveBase(repo, (dir) => write(dir, "unrelated.txt", text));
		git(repo, "rebase", "-q", "origin/main");
	};
	const neon = { harness: "agy", model: "gemini-4-neon", effort: "medium", seat: "second" };
	expect((await run()).ran).toEqual([
		["codex", false],
		["agy", false],
	]);
	// The head Neon did review replays its round, on the same diff too.
	const replay = {
		ran: [
			["codex", true],
			["agy", true],
		],
		unneeded: null,
	};
	expect(await run()).toEqual(replay);
	rebase("one\n");
	expect(await run()).toEqual(replay);
	commit(repo, "// edit\n");
	const before = s.calls().length;
	expect(await run()).toEqual({ ran: [["codex", false]], unneeded: neon });
	expect(
		s
			.calls()
			.slice(before)
			.some((call) => call.argv.includes("claude-opus-5-6")),
	).toBe(false);
	expect(await run()).toEqual({ ran: [["codex", true]], unneeded: neon });
	rebase("two\n");
	expect(await run()).toEqual({ ran: [["codex", true]], unneeded: neon });
	// A finding Codex leaves open brings the second seat back, Claude first.
	commit(repo, "// another\n");
	stubEnv(
		"FAKE_CODEX_REPLY",
		JSON.stringify({ reviewed: true, score: 6, rationale: "Needs work.", findings: [FINDING] }),
	);
	stubEnv("FAKE_LOGGED_OUT", undefined);
	expect((await run()).ran).toEqual([
		["codex", false],
		["claude", false],
	]);
});

fakes("a head Claude was not needed on keeps passing across retries, merges, and rebases", async () => {
	const s = setup();
	const { repo } = s;
	const { posts, statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASSING);
	const run = async (size: string) => {
		const result = await quest("--root", repo, "review", "--json", "--size", size);
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout) as { rounds: Round[]; next: string; unneeded: unknown };
	};
	try {
		await run("XS");
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "one\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		commit(repo, "// later\n");
		const source = git(repo, "rev-parse", "HEAD");
		await run("XS");
		const calls = s.calls().length;
		const replayed = async (size: string) => {
			const { rounds, next, unneeded } = await run(size);
			const head = git(repo, "rev-parse", "HEAD");
			expect(s.calls()).toHaveLength(calls);
			expect(rounds).toHaveLength(1);
			expect(rounds).toMatchObject([{ reviewer: "codex", head: source, unchanged: true }]);
			expect(unneeded).toMatchObject({ harness: "claude", seat: "second" });
			expect(next).toStartWith("next done: ");
			expect(statuses.at(-1)).toMatchObject({ sha: head, state: "success" });
			const runs = posts.at(-1)!.runs;
			if (head !== source)
				expect(runs[0]).toMatchObject({ head, outcome: "passed", rounds: [], carried: { from: source } });
			expect(runs).toHaveLength(head === source ? 1 : 2);
			expect(runs.at(-1)).toMatchObject({ head: source, outcome: "passed", unneeded: { harness: "claude" } });
			expect(runs.at(-1)!.rounds.map((round) => round.harness)).toEqual(["codex"]);
		};
		for (const size of ["XS", "S", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "two\n"));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		for (const size of ["S", "S"]) await replayed(size);
		moveBase(repo, (dir) => write(dir, "unrelated.txt", "three\n"));
		git(repo, "rebase", "-q", "origin/main");
		await replayed("S");
		// A rise to M starts new sessions, in which both reviewers read the same diff.
		expect((await run("M")).rounds).toMatchObject([{ unchanged: false }, { unchanged: false }]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a lone Codex round is no Round 1, and never lets an acceptance skip Claude", async () => {
	const { repo } = setup();
	const { statuses } = onGitHub(repo, [{ number: 7, body: "" }]);
	const codex = (...args: string[]) => quest("--root", repo, "review", "--size", "S", "--harness", "codex", ...args);
	const full = async () => {
		const result = await quest("--root", repo, "review", "--size", "S", "--json");
		expect(result.code, result.stderr).toBe(0);
		return (JSON.parse(result.stdout) as { rounds: Round[] }).rounds.map((each) => [each.reviewer, each.unchanged]);
	};
	stubEnv("FAKE_REPLY", PASSING);
	try {
		// Claude reads the branch however many rounds Codex ran alone.
		expect((await codex()).stdout).toContain("next stop: run quest review without --harness");
		commit(repo, "// solo\n");
		expect((await codex()).code).toBe(0);
		expect(statuses).toHaveLength(0);
		expect(await full()).toEqual([
			["codex", true],
			["claude", false],
		]);
		expect(statuses.at(-1)).toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });

		commit(repo, "// findings\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		expect((await codex()).code).toBe(0);
		const accepted = await asked("--root", repo, "review", "--size", "S", "--accept", "Fine.");
		expect(accepted.code).toBe(2);
		expect(accepted.stderr).toContain("needs its second reviewer's round before its findings are accepted");
		expect(statuses.at(-1)).not.toMatchObject({ sha: git(repo, "rev-parse", "HEAD"), state: "success" });
	} finally {
		unstubAllGlobals();
	}
});

fakes("protected paths and changed base rules require Claude even after a clean M round", async () => {
	const { repo } = setup();
	onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASSING);
	const reviewers = async () => {
		const result = await quest("--root", repo, "review", "--size", "M", "--json");
		expect(result.code, result.stderr).toBe(0);
		return JSON.parse(result.stdout).rounds.length;
	};
	try {
		expect(await reviewers()).toBe(2);
		for (const path of ["one", "two", ".github/actions/a/action.yml", ".github/workflows/a.yml"]) {
			if (path.includes("workflows")) git(repo, "rm", ".github/actions/a/action.yml");
			if (path === "two") moveBase(repo, (dir) => write(dir, "REVIEW.md", "Check this.\n"));
			write(repo, path, "change\n");
			git(repo, "add", "-A");
			git(repo, "commit", "-qm", "edit");
			expect(await reviewers()).toBe(path === "one" ? 1 : 2);
		}
	} finally {
		unstubAllGlobals();
	}
});
