// The level a branch reviews at, the PR its saved state belongs to, and accepting a level's findings.

import { afterEach, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "@kixel-ai/quest-core/doc";
import { EXCLUDED, REVIEW_OPUS_XHIGH } from "@kixel-ai/quest-core/experiments";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { passed } from "../src/review/record";
import type { Round, Started } from "../src/review/types";
import { enableExperiments } from "./fixture";
import { configureIngest } from "./kixel-fakes";
import { accept, FINDING, fakes, git, quest, questFrom, review, setup, UNRECORDED, write } from "./review-fakes";
import { moveBase, onGitHub, reviewersOf } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("checkout-only --size runs without attestation during a GitHub outage", async () => {
	const s = setup();
	onGitHub(s.repo, []);
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	stubGlobal("fetch", async () => new Response("offline", { status: 503, headers: { "retry-after": "0" } }));
	try {
		const args = ["--root", s.repo, "review", "--size", "S", "--json"];
		const local = await questFrom([join(s.repo, "src/lib.ts")], ...args);
		expect(local.code, local.stderr).toBe(UNRECORDED);
		expect(JSON.parse(local.stdout)).toMatchObject({
			disposition: "unrecorded",
			level: "S",
			rounds: [expect.anything()],
		});
		const installed = await questFrom(undefined, ...args);
		expect(installed.stderr).toContain("GitHub HTTP 503");
		expect(installed.stdout).toBe("");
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
	const at = async (size: Size | undefined, number: number) =>
		(await review({ root: s.repo, size, fresh: true }, deps(number))).level;
	// A remainder PR reuses the branch's name, starting over from the base.
	const restart = (x: number) => {
		git(s.repo, "reset", "-q", "--hard", "origin/main");
		write(s.repo, "src/lib.ts", `export const x = ${x};\n`);
		git(s.repo, "commit", "-qam", "remainder");
	};
	expect(await at("L", 7)).toBe("L");
	// The same PR never reviews lower, nor does one that replaced it with the same commits.
	expect(await at(undefined, 7)).toBe("L");
	expect(await at(undefined, 8)).toBe("L");
	restart(3);
	expect(await at("S", 12)).toBe("S");
	await expect(at("XS", 12)).rejects.toThrow("floor S from prior review level");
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
	const at = async (size: Size | undefined, number: number) =>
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
	expect(await at(undefined, 8)).toBe("L");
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
		const at = async (size: Size | undefined, number?: number) =>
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
		expect(await at(undefined)).toBe("L");
		// The PR then opened claims it, and keeps it across a rebase.
		expect(await at(undefined, 7)).toBe("L");
		rebase(4);
		expect(await at(undefined, 7)).toBe("L");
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
	const aloneXS = ["claude", "medium", undefined, false];
	const aloneS = ["claude", "high", undefined, false];
	try {
		expect(await run("XS")).toEqual([aloneXS]);
		expect(posts.at(-1)!.runs[0]).toMatchObject({ level: "XS", outcome: "passed", rounds: [{ seat: "pick" }] });
		// A changed diff is read again after a clean round, and an unchanged one is not.
		commit("src/lib.ts");
		expect(await run("XS")).toEqual([aloneXS]);
		expect(await run("XS")).toEqual([["claude", "medium", undefined, true]]);
		commit("src/other.ts");
		expect(await run("S")).toEqual([aloneS]);
		for (const path of [".github/workflows/a.yml", ".github/CODEOWNERS"]) {
			commit(path);
			expect(await run("S"), path).toEqual([aloneS, ["codex", "medium", "second", false]]);
			git(s.repo, "rm", "-q", path);
			git(s.repo, "commit", "-qm", "drop");
		}
		expect(await run("S")).toEqual([aloneS]);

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
	expect((await review({ root: s.repo, responses: "Nothing was open.\n" }, deps)).level).toBe("L");
});

fakes("--new starts over from a branch's review the PR's head does not continue", async () => {
	const s = setup("CODEX_THREAD_ID");
	const first = await review({ root: s.repo, size: "L" }, { env: process.env, queue: () => {} });
	expect(first.rounds[0]!.findings).not.toBeEmpty();
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Lands as is.", findings: [] }));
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
	expect(first.code, first.stderr).toBe(UNRECORDED);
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
		const writes = onGitHub(s.repo, [{ number: 3, body: "" }]);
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
			const settled = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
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
	expect(alone.code, alone.stderr).toBe(UNRECORDED);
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
		const seats = ["reviewer claude claude-opus-5-6 high"];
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
		const refused = await quest("--root", s.repo, "review", "--size", "XS", "--new");
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain("floor XL from prior review level");
		const held = await quest("--root", s.repo, "review", "--new");
		expect(held.code, held.stderr).toBe(0);
		expect(held.stdout).toContain("\nlevel XL held\n\n");
	} finally {
		unstubAllGlobals();
	}
});

fakes("accepting a level XL head's findings refuses a lower level's rounds", async () => {
	const s = setup();
	const pull = { number: 11, body: "## Models\n\n- Size: S" };
	onGitHub(s.repo, [pull]);
	try {
		// The lower level shows the head was never reviewed at XL.
		const one = await quest("--root", s.repo, "review");
		expect(one.code, one.stderr).toBe(0);
		pull.body = "## Models\n\n- Size: XL";
		const refused = await accept(s.repo, "Fine.");
		pull.body = "## Models\n\n- Size: S";
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level S");
		const same = await accept(s.repo, "Fine.");
		expect(same.code, same.stderr).toBe(0);
		expect(reviewersOf(same.stdout)).toEqual(["reviewer claude claude-opus-5-6 high"]);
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
		const accepted = await accept(repo, "Fine.");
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

fakes("a stall offers the orchestrator an acceptance only where the base does not guard every review", async () => {
	for (const review of ["sized", "guarded"]) {
		const { repo } = setup();
		moveBase(repo, (dir) => write(dir, "quest.toml", `[repo]\ndecisions = "orchestrator"\nreview = "${review}"\n`));
		git(repo, "merge", "-q", "--no-edit", "origin/main");
		onGitHub(repo, [{ number: 11, body: "" }]);
		try {
			expect((await quest("--root", repo, "review")).code).toBe(0);
			write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n2. The fix is in src/lib.ts.\n");
			stubEnv("FAKE_DISPOSITION", "open");
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [] }));
			const again = () => quest("--root", repo, "review", "--responses", join(repo, ".tmp", "responses.md"));
			await again();
			const { stdout } = await again();
			expect(stdout).toContain("next escalate: ");
			expect(stdout.includes("accept findings with --orchestrator"), review).toBe(review === "sized");
		} finally {
			unstubAllGlobals();
			unstubAllEnvs();
		}
	}
});

fakes("open findings escalate without an ingest token", async () => {
	const { repo } = setup();
	onGitHub(repo, [{ number: 11, body: "" }]);
	configureIngest(process.env);
	const responses = join(repo, ".tmp", "responses.md");
	write(repo, ".tmp/responses.md", "1. The fix is in src/lib.ts.\n2. The fix is in src/lib.ts.\n");
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		const first = await quest("--root", repo, "review", "--json");
		expect(first.code, first.stderr).toBe(0);
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 6, rationale: "Needs work.", findings: [FINDING] }));
		const second = await quest("--root", repo, "review", "--json", "--responses", responses);
		expect(second.code, second.stderr).toBe(0);
		const third = await quest("--root", repo, "review", "--json", "--responses", responses);
		expect(third.code, third.stderr).toBe(0);
		expect(JSON.parse(third.stdout)).toMatchObject({
			stalled: true,
			stallReason: "findings stayed open for 3 rounds in a row",
		});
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
		const unasked = await quest("--root", repo, "review", "accept", "--reason", "Fine.");
		expect(unasked.code).toBe(2);
		expect(unasked.stderr).toContain(
			"accepting findings needs the user's explicit pick; pass QUEST_USER_ASKED=1 quest review accept --user-asked",
		);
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

fakes("a base's review setting seats two at every size, docs-only or not, and only the base's own counts", async () => {
	enableExperiments();
	stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 10, rationale: "Ready.", findings: [] }));
	const at = async (repo: string, size: Size, fresh: boolean) => {
		const queued: Started[] = [];
		const result = await review(
			{ root: repo, size, fresh },
			{
				env: process.env,
				queue: (session) => queued.push(session),
				// Unguarded code at M and up would draw arm B, Opus at xhigh.
				posting: async () => ({ repository: "acme/widget", repositoryId: 1, number: 5 }),
				author: async () => ({ writer: true, login: "acme", body: "", comments: [] }),
			},
		);
		const experiments = queued.map(({ routing }) => routing?.experiments?.[REVIEW_OPUS_XHIGH.id]);
		return { rounds: result.rounds.map((r) => `${r.reviewer} ${r.effort}`), experiments };
	};
	const SIZED: Size[] = ["XS", "S", "M", "L", "XL"];
	const edit = (repo: string, path: string, text: string) => {
		write(repo, path, text);
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "edit");
	};
	const based = (manifest: string, docs: boolean) => {
		const { repo } = setup();
		moveBase(repo, (dir) => write(dir, "quest.toml", manifest));
		git(repo, "fetch", "-q", "origin");
		if (docs) git(repo, "reset", "-q", "--hard", "origin/main");
		else git(repo, "merge", "-q", "--no-edit", "origin/main");
		if (docs) edit(repo, "docs/a.md", "# A\n");
		return repo;
	};
	const GUARDED = '[repo]\nreview = "guarded"\n';
	for (const docs of [false, true]) {
		const repo = based(GUARDED, docs);
		for (const size of SIZED) {
			const first = await at(repo, size, true);
			expect(first.rounds, `${size} docs=${docs}`).toEqual([
				`claude ${size === "XS" ? "medium" : "high"}`,
				`codex ${size === "XL" ? "high" : "medium"}`,
			]);
			expect(first.experiments).not.toContain("B");
			expect(first.experiments).not.toContain("A");
			// A later round that touches no new file would otherwise skip the second seat.
			edit(repo, docs ? "docs/a.md" : "src/lib.ts", `export const at = "${size}";\n`);
			expect((await at(repo, size, false)).rounds, `${size} docs=${docs} again`).toHaveLength(2);
		}
	}

	// A head that weakens the setting stays guarded by its base, as it does on a base nothing can read.
	const weakened = based(GUARDED, false);
	edit(weakened, "quest.toml", '[repo]\nreview = "sized"\n');
	expect((await at(weakened, "S", true)).rounds).toHaveLength(2);
	for (const broken of ["[repo\n", '[repo]\nreview = "strict"\n'])
		expect((await at(based(broken, false), "S", true)).rounds, broken).toHaveLength(2);
	// A head cannot guard itself, and any other base is sized.
	const itself = setup().repo;
	edit(itself, "quest.toml", GUARDED);
	expect((await at(itself, "S", true)).rounds).toHaveLength(1);
	for (const sized of ['[repo]\nreview = "sized"\n', '[repo]\nmerge = "main"\n'])
		expect((await at(based(sized, false), "S", true)).rounds, sized).toHaveLength(1);
});

fakes(
	"review-opus-xhigh runs Opus at xhigh on 25% of unguarded M-XL writer code PRs and excludes the rest",
	async () => {
		enableExperiments();
		const s = setup();
		stubEnv("FAKE_REPLY", JSON.stringify({ reviewed: true, score: 10, rationale: "Ready.", findings: [] }));
		const run = async (size: Size, number: number, writer = true) => {
			const queued: Started[] = [];
			const result = await review(
				{ root: s.repo, size, fresh: true },
				{
					env: process.env,
					queue: (session) => queued.push(session),
					posting: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
					author: async () => ({ writer, login: "acme", body: "", comments: [] }),
				},
			);
			return {
				efforts: result.rounds.map((r) => [r.reviewer, r.effort]),
				experiments: queued.map((q) => q.routing?.experiments),
			};
		};

		// S is outside the pilot, so it records no assignment (checked before lifting the PR's floor to M/L).
		expect(await run("S", 5)).toEqual({
			efforts: [["claude", "high"]],
			experiments: [undefined],
		});
		// acme/widget#5 draws arm B (xhigh); acme/widget#3 draws arm A (high).
		expect(await run("M", 5)).toEqual({
			efforts: [
				["claude", "xhigh"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: "B" }, { [REVIEW_OPUS_XHIGH.id]: "B" }],
		});
		expect(await run("M", 3)).toEqual({
			efforts: [
				["claude", "high"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: "A" }, { [REVIEW_OPUS_XHIGH.id]: "A" }],
		});
		expect(await run("L", 5)).toEqual({
			efforts: [
				["claude", "xhigh"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: "B" }, { [REVIEW_OPUS_XHIGH.id]: "B" }],
		});
		// Contributor PRs and hosts with experiments disabled are explicitly excluded and keep Opus high.
		expect(await run("L", 5, false)).toEqual({
			efforts: [
				["claude", "high"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: EXCLUDED }, { [REVIEW_OPUS_XHIGH.id]: EXCLUDED }],
		});
		const config = join(s.repo, "..", "models.json");
		writeFileSync(config, JSON.stringify({ experiments: false }));
		stubEnv("QUEST_MODELS_FILE", config);
		expect(await run("L", 5)).toEqual({
			efforts: [
				["claude", "high"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: EXCLUDED }, { [REVIEW_OPUS_XHIGH.id]: EXCLUDED }],
		});
		stubEnv("QUEST_MODELS_FILE", undefined);
		// Guarded paths (e.g. workflows) are excluded and keep Opus high.
		write(s.repo, ".github/workflows/ci.yml", "name: ci\n");
		git(s.repo, "add", "-A");
		git(s.repo, "commit", "-qm", "workflow");
		expect(await run("L", 5)).toEqual({
			efforts: [
				["claude", "high"],
				["codex", "medium"],
			],
			experiments: [{ [REVIEW_OPUS_XHIGH.id]: EXCLUDED }, { [REVIEW_OPUS_XHIGH.id]: EXCLUDED }],
		});
		// A PR continuing a prior high Claude session (such as a pre-PR branch review) is excluded from both arms.
		git(s.repo, "rm", "-q", ".github/workflows/ci.yml");
		git(s.repo, "commit", "-qm", "drop workflow");
		for (const number of [5, 3]) {
			const seeded = setup();
			await review({ root: seeded.repo, size: "M" }, { env: process.env, queue: () => {} });
			write(seeded.repo, "src/lib.ts", `export const x = ${number};\n`);
			git(seeded.repo, "commit", "-qam", "follow-up");
			const queued: Started[] = [];
			const continued = await review(
				{ root: seeded.repo, size: "M" },
				{
					env: process.env,
					queue: (session) => queued.push(session),
					posting: async () => ({ repository: "acme/widget", repositoryId: 1, number }),
					author: async () => ({ writer: true, login: "acme", body: "", comments: [] }),
				},
			);
			expect(
				{
					efforts: continued.rounds.map((r) => [r.reviewer, r.effort]),
					experiments: queued.map((q) => q.routing?.experiments),
				},
				`PR #${number}`,
			).toEqual({
				efforts: [["claude", "high"]],
				experiments: [{ [REVIEW_OPUS_XHIGH.id]: EXCLUDED }],
			});
		}
	},
);
