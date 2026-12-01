import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { type Asked, REVIEWS, explores, fill, higher, reviewLevel, weaker } from "../packages/cli/src/models";
import {
	LEVELS,
	type Level,
	REFERENCE_LINE,
	type ReviewUpload,
	SIZES,
	TIERS,
	parseReviews,
} from "../packages/core/src/core";
import { type Round, authored, pickReviewer, review } from "../packages/cli/src/review";
import {
	CLAUDE_LOGGED_OUT,
	CODEX_LOGGED_OUT,
	classified,
	effortOf,
	fakes,
	git,
	narrowPath,
	quest,
	setup,
	write,
} from "./review-fakes";
import { stubEnv, unstubAllEnvs } from "./stubs";
import { codexReset, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

test("review levels move the size by risk, and their ladders fill seats left to right from the models that can run", () => {
	// Each size moves one step down for low risk and one up for high, reaching XXS and XXL only by those steps.
	const levels = SIZES.flatMap((size) => TIERS.map((tier) => `${size} ${tier} ${reviewLevel(size, tier)}`));
	expect(levels).toEqual([
		"XS low XXS",
		"XS medium XS",
		"XS high S",
		"S low XS",
		"S medium S",
		"S high M",
		"M low S",
		"M medium M",
		"M high L",
		"L low M",
		"L medium L",
		"L high XL",
		"XL low L",
		"XL medium XL",
		"XL high XXL",
	]);
	expect(higher("L", "M")).toBe("L");
	expect(higher("M", "XXL")).toBe("XXL");

	// Each level's seats, then the models that fill them in order.
	const named = (models: readonly Asked[]) => models.map((e) => `${e.harness} ${e.model} ${e.effort}`);
	expect(LEVELS.map((level) => [level, REVIEWS[level].seats, named(REVIEWS[level].models)])).toEqual([
		["XXS", 1, ["grok grok-4.7 medium", "codex gpt-6.2-sol medium", "claude claude-opus-5-5 medium"]],
		["XS", 1, ["grok grok-4.7 high", "codex gpt-6.2-sol high", "claude claude-opus-5-5 medium"]],
		["S", 1, ["codex gpt-6.2-sol xhigh", "claude claude-opus-5-5 high"]],
		["M", 2, ["codex gpt-6.2-sol xhigh", "claude claude-opus-5-5 medium", "agy gemini-4-neon medium"]],
		["L", 2, ["codex gpt-6.2-sol xhigh", "claude claude-opus-5-5 high", "agy gemini-4-neon high"]],
		[
			"XL",
			3,
			[
				"codex gpt-6.2-astra high",
				"claude claude-opus-5-5 high",
				"agy gemini-4-neon medium",
				"codex gpt-6.2-sol xhigh",
				"claude claude-fable-5-2 medium",
			],
		],
		[
			"XXL",
			3,
			[
				"codex gpt-6.2-astra xhigh",
				"claude claude-fable-5-2 high",
				"agy gemini-4-neon high",
				"codex gpt-6.2-sol xhigh",
				"claude claude-opus-5-5 xhigh",
			],
		],
	]);
	for (const { models } of Object.values(REVIEWS)) {
		// Neon and Fable never run at low, nor does any reviewer.
		expect(models.every((e) => e.effort !== "low")).toBe(true);
	}

	// A model on a CLI that cannot run passes its seat on: without Neon, XL takes Sol; without Codex, Fable; and fewer
	// models left than seats fill fewer seats, which the run fails as an outage.
	const without =
		(...harnesses: string[]) =>
		(e: Asked) =>
			!harnesses.includes(e.harness);
	const seated = (level: Level, explore: boolean, runs: (e: Asked) => boolean) =>
		named(fill(REVIEWS[level], explore, runs)).map((each) => each.split(" ")[1]);
	expect(seated("XL", false, () => true)).toEqual(["gpt-6.2-astra", "claude-opus-5-5", "gemini-4-neon"]);
	expect(seated("XL", false, without("agy"))).toEqual(["gpt-6.2-astra", "claude-opus-5-5", "gpt-6.2-sol"]);
	expect(seated("XL", false, without("codex"))).toEqual(["claude-opus-5-5", "gemini-4-neon", "claude-fable-5-2"]);
	expect(seated("XXL", false, without("claude"))).toEqual(["gpt-6.2-astra", "gemini-4-neon", "gpt-6.2-sol"]);
	expect(seated("M", false, without("codex"))).toEqual(["claude-opus-5-5", "gemini-4-neon"]);
	expect(seated("M", false, without("codex", "agy"))).toEqual(["claude-opus-5-5"]);
	expect(seated("S", false, without("codex"))).toEqual(["claude-opus-5-5"]);
	// Grok leads XXS and XS alone, falling through to Sol, then Opus.
	expect(LEVELS.filter((level) => REVIEWS[level].models.some((e) => e.harness === "grok"))).toEqual(["XXS", "XS"]);
	expect(seated("XXS", false, () => true)).toEqual(["grok-4.7"]);
	expect(seated("XXS", false, without("grok"))).toEqual(["gpt-6.2-sol"]);
	expect(seated("XXS", false, without("grok", "codex"))).toEqual(["claude-opus-5-5"]);
	// The fallbacks are a plain priority order: with Opus at its limit, XL's next model, Sol, takes its seat.
	const but = (model: string) => (e: Asked) => e.model !== model;
	expect(seated("XL", false, but("claude-opus-5-5"))).toEqual(["gpt-6.2-astra", "gemini-4-neon", "gpt-6.2-sol"]);
	expect(seated("XXL", false, but("claude-fable-5-2"))).toEqual(["gpt-6.2-astra", "gemini-4-neon", "gpt-6.2-sol"]);
	// An explored PR moves the first model last, so it runs only in place of one that cannot.
	expect(seated("S", true, () => true)).toEqual(["claude-opus-5-5"]);
	expect(seated("S", true, but("claude-opus-5-5"))).toEqual(["gpt-6.2-sol"]);
	// An explored XXS PR starts on Sol, and seats Grok only once Sol and Opus both cannot run.
	expect(seated("XXS", true, () => true)).toEqual(["gpt-6.2-sol"]);
	expect(seated("XXS", true, without("codex", "claude"))).toEqual(["grok-4.7"]);
	expect(seated("M", true, without("agy"))).toEqual(["claude-opus-5-5", "gpt-6.2-sol"]);
	expect(seated("XL", true, () => true)).toEqual(["claude-opus-5-5", "gemini-4-neon", "gpt-6.2-sol"]);
	expect(seated("XXL", true, without("agy"))).toEqual(["claude-fable-5-2", "gpt-6.2-sol", "claude-opus-5-5"]);

	// A quarter of PRs explore, drawn per ladder and PR, so a PR's draw holds across rounds and differs by ladder.
	const pulls = Array.from({ length: 4000 }, (_, i) => `kixel-ai/quest#${i + 1}`);
	const share = pulls.filter((pull) => explores("review", pull)).length / pulls.length;
	expect(share).toBeGreaterThan(0.22);
	expect(share).toBeLessThan(0.28);
	expect(pulls.some((pull) => explores("review", pull) !== explores("writer", pull))).toBe(true);
	// Kixel Quest recomputes the arm as the first byte of sha256("review:kixel-ai/quest#1002") (0x0c) below 64, as
	// `sha256sum` gives it; #999's is 0xb2.
	expect(explores("review", "kixel-ai/quest#1002")).toBe(true);
	expect(explores("review", "kixel-ai/quest#999")).toBe(false);

	const none = authored({});
	const at = (level: Level, wrote: typeof none) => {
		const { harness, model, effort } = pickReviewer(level, {}, wrote).picked;
		return `${harness} ${model} ${effort}`;
	};
	expect(at("XXS", none)).toBe("grok grok-4.7 medium");
	expect(at("XS", none)).toBe("grok grok-4.7 high");
	expect(at("S", none)).toBe("codex gpt-6.2-sol xhigh");
	expect(at("L", none)).toBe("codex gpt-6.2-sol xhigh");
	expect(at("XXL", none)).toBe("codex gpt-6.2-astra xhigh");

	// The writer's own model may review: Opus's and Sol's work keep each level's first entry.
	const byOpus = authored({}, "claude-opus-5-5");
	expect(at("S", byOpus)).toBe("codex gpt-6.2-sol xhigh");
	expect(at("S", authored({}, "gpt-6.2-sol"))).toBe("codex gpt-6.2-sol xhigh");
	expect(byOpus({ harness: "claude", model: "claude-opus-5-5", effort: "high" })).toBe(false);
	// An unknown latest writer avoids nothing.
	expect(at("M", authored({}, "unknown"))).toBe("codex gpt-6.2-sol xhigh");
	expect(pickReviewer("M", { harness: "claude" }, byOpus).picked.model).toBe("claude-opus-5-5");
	expect(at("S", authored({ exclude: ["claude-opus-5-5"] }))).toBe("codex gpt-6.2-sol xhigh");
	expect(at("S", authored({ exclude: ["gpt-6.2-sol"] }))).toBe("claude claude-opus-5-5 high");
	// A provider-qualified spelling of a listed model is that model, whether a record or --exclude-model names it.
	expect(at("S", authored({ exclude: ["openai/gpt-6.2-sol"] }))).toBe("claude claude-opus-5-5 high");
	// Sol reviews what any model wrote; only Sonnet is too weak for another's work.
	expect(at("S", authored({}, "anthropic/claude-fable-5-2"))).toBe("codex gpt-6.2-sol xhigh");
	expect(weaker("gpt-6.2-sol", "claude-fable-5-2")).toBe(false);
	expect(weaker("claude-sonnet-5-5", "claude-opus-5-5")).toBe(true);
	// A qualified --model keeps its spelling yet matches its entry.
	expect(pickReviewer("L", { harness: "codex", model: "openai/gpt-6.2-sol" }, () => false)).toEqual({
		picked: { harness: "codex", model: "openai/gpt-6.2-sol", effort: "xhigh" },
		at: 0,
	});
	// A saved session spelled another way is still the excluded model.
	expect(
		authored({ exclude: ["gpt-6.2-astra"] })({ harness: "codex", model: "openai/gpt-6.2-astra", effort: "medium" }),
	).toBe(true);
	expect(at("S", authored({ exclude: ["other-model"] }))).toBe("codex gpt-6.2-sol xhigh");
	// --exclude-model avoids every model weaker than one it names too.
	const sonnet = { harness: "claude" as const, model: "claude-sonnet-5-5", effort: "high" };
	expect(authored({ exclude: ["claude-opus-5-5"] })(sonnet)).toBe(true);
	expect(authored({}, "claude-opus-5-5")(sonnet)).toBe(true);
	const all = authored({ exclude: ["gpt-6.2-sol", "claude-opus-5-5"] });
	expect(() => pickReviewer("S", {}, all)).toThrow("is avoided; pass --harness and --model");
	// A model name is looked up as data, never as one of an object's inherited keys.
	expect(weaker("constructor", "claude-opus-5-5")).toBe(false);

	// A listed --model runs on its own entry's harness and effort, standing in for that entry; an unlisted one at
	// --harness's first entry.
	expect(pickReviewer("S", { model: "claude-opus-5-5" }, none)).toEqual({
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
		at: 1,
	});
	expect(pickReviewer("M", { harness: "claude", model: "claude-fable-5-2" }, byOpus).picked).toEqual({
		harness: "claude",
		model: "claude-fable-5-2",
		effort: "medium",
	});
	// With Sol excluded, no Codex entry is left.
	const sol = authored({ harness: "codex", exclude: ["gpt-6.2-sol"] });
	expect(() => pickReviewer("S", { harness: "codex" }, sol)).toThrow(
		"gpt-6.2-sol is avoided, as excluded or weaker than the latest writer; pass --model",
	);
	expect(pickReviewer("S", { harness: "codex", model: "gpt-6-astra" }, sol).picked.model).toBe("gpt-6-astra");
	// Nor does --model bring back an avoided model.
	expect(() => pickReviewer("S", { harness: "codex", model: "gpt-6.2-sol" }, sol)).toThrow("gpt-6.2-sol is avoided");
	const opusExcluded = authored({ exclude: ["claude-opus-5-5"] });
	expect(() => pickReviewer("S", { model: "claude-opus-5-5" }, opusExcluded)).toThrow("claude-opus-5-5 is avoided");
	// --model and --effort override the picked entry.
	expect(pickReviewer("XXS", { effort: "high" }, none).picked).toEqual({
		harness: "grok",
		model: "grok-4.7",
		effort: "high",
	});

	// `parseReviews` accepts `seat: "third"` so Kixel Quest can pin and deploy it before third-seat reviews ship.
	const thirdPayload: ReviewUpload = {
		runs: [
			{
				repository: "acme/widget",
				number: 1,
				head: "a".repeat(40),
				base: { ref: "main", sha: "b".repeat(40) },
				risk: {
					tier: "high",
					reason: "Touches auth.",
					classified: "high",
					class: null,
					classifier: null,
					riskFile: "none",
				},
				outcome: "passed",
				rounds: [
					{
						harness: "codex",
						model: "gpt-6.2-sol",
						effort: "xhigh",
						seat: "pick",
						session: "s1",
						round: 1,
						score: 10,
						rationale: "Clean.",
						findings: [],
					},
					{
						harness: "claude",
						model: "claude-opus-5-5",
						effort: "xhigh",
						seat: "second",
						session: "s2",
						round: 1,
						score: 10,
						rationale: "Clean.",
						findings: [],
					},
					{
						harness: "antigravity",
						model: "gemini-4-neon",
						effort: "high",
						seat: "third",
						session: "s3",
						round: 1,
						score: 10,
						rationale: "Clean.",
						findings: [],
					},
				],
			},
		],
		outcomes: [],
	};
	expect(parseReviews(thirdPayload)).toEqual(thirdPayload);
	// An advisor's acceptance is no outcome: advice is the maintainer's to pick from.
	const advised = { ...thirdPayload, runs: [{ ...thirdPayload.runs[0]!, outcome: "findings accepted by advisor" }] };
	expect(() => parseReviews(advised)).toThrow();
});

fakes("a quest branch is reviewed at its quest's size on the base, which its own change cannot lower", async () => {
	const s = setup();
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "medium", reason: "It changes a quest." }));
	git(s.repo, "checkout", "-q", "main");
	write(s.repo, "quest/m0/big.md", "# [L] Big\n\n## Goal\n\nBig.\n");
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "plan");
	git(s.repo, "push", "-q", "origin", "main");
	git(s.repo, "checkout", "-qb", "quest/m0/big");
	write(s.repo, "quest/m0/big.md", "# [XS] Big\n\n## Goal\n\nBig.\n");
	git(s.repo, "commit", "-qam", "shrink");

	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toBe("");
	expect(result.stdout).toMatch(/^size L quest\/m0\/big.md\n/);
	expect(result.stdout).toContain("\nreviewer codex gpt-6.2-sol xhigh\n");
	expect(result.stdout).toContain("\nreviewer claude claude-opus-5-5 high second\n");

	// --size overrides the quest's, though never below the level the branch already reviewed at, even with --new.
	const sized = await quest("--root", s.repo, "review", "--size", "S", "--new");
	expect(sized.stdout).toMatch(/^size S --size\n/);
	expect(sized.stdout).toContain("\nlevel L held\n");
	expect(sized.stdout).toContain("\nreviewer codex gpt-6.2-sol xhigh\n");
	expect(sized.stdout).toContain("\nreviewer claude claude-opus-5-5 high second\n");
	// A checkout on another branch, as the runner's review checkout is, takes the size of the branch it names.
	git(s.repo, "checkout", "-qb", "kix-review/job1");
	const {
		rounds: [runner],
	} = await review(
		{ root: s.repo, base: "origin/main", sizeBranch: "quest/m0/big" },
		{ env: { ...process.env, CLAUDECODE: "1" }, queue: () => {} },
	);
	expect([runner!.size, runner!.sizeFrom, runner!.effort]).toEqual(["L", "quest/m0/big.md", "xhigh"]);
	git(s.repo, "checkout", "-q", "quest/m0/big");
	const invalid = await quest("--root", s.repo, "review", "--size", "XXL", "--new");
	expect(invalid.code).not.toBe(0);
	expect(invalid.stderr).toContain("Allowed choices are XS, S, M, L, XL");

	// A quest branch whose quest the base lacks, such as one planned on the branch, takes the default.
	git(s.repo, "checkout", "-qb", "quest/m0/new", "main");
	write(s.repo, "quest/m0/new.md", "# [XS] New\n\n## Goal\n\nNew.\n");
	git(s.repo, "add", ".");
	git(s.repo, "commit", "-qm", "new");
	expect((await quest("--root", s.repo, "review")).stdout).toContain("size M default\n");
});

fakes("--exclude-model avoids each model it names, and every model weaker than it", async () => {
	const s = setup(null);
	const result = await quest("--root", s.repo, "review", "--exclude-model", "gpt-6.2-sol", "--json");
	expect(result.stderr).toBe("");
	const [round] = JSON.parse(result.stdout).rounds;
	expect([round.reviewer, round.model, round.effort, round.size, round.sizeFrom]).toEqual([
		"claude",
		"claude-opus-5-5",
		"high",
		"M",
		"default",
	]);

	// Qualified flags compare as the listed model, an unlisted --model runs at the first eligible entry's effort, and
	// the CLI still gets the spelling given.
	const qualified = await quest(
		"--root",
		s.repo,
		"review",
		"--exclude-model",
		"anthropic/claude-opus-5-5",
		"--model",
		"openai/gpt-6.2-astra",
		"--json",
		"--new",
	);
	expect(qualified.stderr).toBe("");
	const [astra] = JSON.parse(qualified.stdout).rounds;
	expect([astra.reviewer, astra.model, astra.effort]).toEqual(["codex", "openai/gpt-6.2-astra", "xhigh"]);

	const all = ["gpt-6.2-sol", "claude-opus-5-5"].flatMap((m) => ["--exclude-model", m]);
	const none = await quest("--root", s.repo, "review", ...all, "--new");
	expect(none.code).toBe(2);
	expect(none.stderr).toContain("level M seats 2 reviewers, and only 1 of its models are not avoided");

	// Exclusions that leave no tier's level enough models fail before spending a classifier turn.
	const twoSeat = setup(null);
	const avoided = ["gpt-6.2-sol", "gemini-4-neon", "claude-fable-5-2"].flatMap((m) => ["--exclude-model", m]);
	const excluded = await quest("--root", twoSeat.repo, "review", "--size", "L", ...avoided);
	expect(excluded.code).toBe(2);
	expect(excluded.stderr).toContain("level L seats 2 reviewers, and only 1 of its models are not avoided");
	expect(twoSeat.calls()).toEqual([]);
});

fakes("a missing or logged-out reviewer CLI with no reviewer after it is an outage", async () => {
	const s = setup();
	await classified(s);
	// Only git is on PATH, so no codex install outside the fakes is found either.
	const only = join(s.bin, "..", "git-only");
	mkdirSync(only);
	symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(only, "git"));
	stubEnv("PATH", only);
	const missing = await quest("--root", s.repo, "review");
	expect(missing.code).toBe(3);
	expect(missing.stderr).toContain("codex is not installed");

	const t = setup();
	await classified(t);
	stubEnv("FAKE_LOGGED_OUT", "1");
	const out = await quest("--root", t.repo, "review");
	expect(out.code).toBe(3);
	expect(out.stderr).toContain(CODEX_LOGGED_OUT);
	// Each reviewer's CLI checks its login, Codex's and then Claude's, and no turn runs.
	expect(t.calls().length).toBeGreaterThanOrEqual(1);
	for (const call of t.calls()) expect(["login status", "auth status"]).toContain(call.argv.join(" "));
});

const CODEX_PROFILE = "codex is not logged in to the profile CODEX_HOME=/work; run `codex login`";

const CLAUDE_PROFILE = "claude is not logged in to the profile CLAUDE_CONFIG_DIR=/work; run `claude auth login`";

// Signed out at the status check, and rejected by the API after it passed.
fakes.each([
	["CLAUDECODE", "CODEX_HOME", "FAKE_LOGGED_OUT", "1", CODEX_PROFILE],
	["CLAUDECODE", "CODEX_HOME", "FAKE_REJECTED", "turn", CODEX_PROFILE],
	["CODEX_THREAD_ID", "CLAUDE_CONFIG_DIR", "FAKE_LOGGED_OUT", "1", CLAUDE_PROFILE],
	["CODEX_THREAD_ID", "CLAUDE_CONFIG_DIR", "FAKE_REJECTED", "status", CLAUDE_PROFILE],
] as const)(
	"a logged-out error names the profile its status check read (host %s, %s, %s=%s)",
	async (host, variable, flag, value, message) => {
		const s = setup(host);
		await classified(s);
		stubEnv(variable, "/work");
		stubEnv(flag, value);
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(3);
		expect(result.stderr).toContain(message);
	},
);

fakes.each([
	["CLAUDECODE", "turn", CODEX_LOGGED_OUT],
	["CLAUDECODE", "stderr", CODEX_LOGGED_OUT],
	["CODEX_THREAD_ID", "status", CLAUDE_LOGGED_OUT],
	["CODEX_THREAD_ID", "text", CLAUDE_LOGGED_OUT],
	["CODEX_THREAD_ID", "stderr", CLAUDE_LOGGED_OUT],
] as const)(
	"a login the API rejects fails as logged out, whatever the status check said (host %s, rejected in %s)",
	async (host, variant, message) => {
		const s = setup(host);
		await classified(s);
		stubEnv("FAKE_REJECTED", variant);
		const result = await quest("--root", s.repo, "review");
		expect(result.stderr).toContain(message);
		expect(result.code).toBe(3);
		// A rejected login rules out every model of its CLI, so Claude's later reviewer never runs. The failing seat's
		// status check passed, and the first turn to fail stopped the other seat before it
		// resumed. That seat runs its own status check concurrently, so the abort may stop it before its CLI
		// logs, or before it spawns at all.
		const calls = s.calls();
		const checks = calls.filter((c) => effortOf(c) === null).length;
		expect(checks).toBeGreaterThanOrEqual(1);
		expect(checks).toBeLessThanOrEqual(2);
		const turns = calls.filter((c) => effortOf(c) !== null);
		expect(turns.length).toBeGreaterThanOrEqual(1);
		expect(turns.every((c) => !c.argv.includes("--resume") && !c.argv.includes("resume"))).toBe(true);
	},
);

// One test per case: each runs two full reviews, and all four in one test outran its timeout on loaded runners.
// Each model's limit falls through to the next, Codex's and Claude's alike, until none is left.
fakes.each([
	[
		"reset",
		`too few level S reviewers could run: gpt-6.2-sol xhigh (codex hit its usage limit; resets ${codexReset}), claude-opus-5-5 high (claude hit its usage limit; resets 2030-03-17T17:46:40Z)`,
	],
	[
		"unknown",
		"too few level S reviewers could run: gpt-6.2-sol xhigh (codex hit its usage limit; resets unknown), claude-opus-5-5 high (claude hit its usage limit; resets unknown)",
	],
] as const)(
	"a usage limit with no reviewer left exits 3 with its reset, and records no round (%s)",
	async (variant, message) => {
		const s = setup();
		stubEnv("FAKE_LIMITED", variant);
		const result = await quest("--root", s.repo, "review");
		expect(result.stderr).toBe(`error: ${message}\n`);
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("");
		stubEnv("FAKE_LIMITED", undefined);
		// No round was recorded, so the next one needs no responses.
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
	},
);

const OPUS_WROTE = ["--exclude-model", "claude-opus-5-5"];

// Avoids Sol, so a Claude model reviews.
const CLAUDE_REVIEWS = ["--exclude-model", "gpt-6.2-sol"];

fakes("a reviewer's first turn that hit its usage limit after its session opened is still queued", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "gpt-6.2-sol");
	stubEnv("FAKE_LIMITED", "reset");
	const queued: { harness: string; session: string }[] = [];
	await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) });
	// Sol's session spent tokens before the limit ended its turn, and Opus then answered in its place.
	const sol = { harness: "codex", model: "gpt-6.2-sol", effort: "xhigh" };
	expect(queued).toContainEqual(
		expect.objectContaining({
			harness: "codex",
			session: "thread-1",
			routing: { size: "S", picked: sol, arm: null, cohort: null, passed: [] },
		}),
	);
	// Opus's session records the level whose ladder seated it, and Sol's fall at its usage limit before it.
	expect(queued).toContainEqual(
		expect.objectContaining({
			harness: "claude",
			routing: {
				size: "S",
				picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
				arm: null,
				cohort: null,
				passed: [{ ...sol, reason: "limited" }],
			},
		}),
	);
});

fakes("a seat cancelled by its sibling's usage limit queues no session but its own", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	// Sol hits its limit after opening thread-1, once Claude's review turn is running.
	stubEnv("FAKE_FAILS", "gpt-6.2-sol");
	stubEnv("FAKE_LIMITED", "reset");
	// Without agy, Neon cannot stand in for Sol, so the limit ends the run.
	rmSync(join(s.bin, "agy"));
	const started = join(s.bin, "..", "claude-turn");
	execFileSync("mkfifo", [started]);
	narrowPath(s.bin);
	stubEnv("FAKE_HANG_CLAUDE", started);
	const queued: { harness: string; session: string }[] = [];
	await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(() => {});
	expect(queued).toContainEqual(expect.objectContaining({ harness: "codex", session: "thread-1" }));
	expect(queued).not.toContainEqual(expect.objectContaining({ harness: "claude", session: "thread-1" }));
});

fakes("a seat cancelled by its sibling's usage limit still queues the session it had opened", async () => {
	const s = setup();
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	stubEnv("FAKE_RISK", JSON.stringify({ tier: "high", reason: "It rewrites the wire format peers read." }));
	// Opus hits its limit on its findings turn, once Sol has opened its thread and while its first turn is still running.
	stubEnv("FAKE_FAILS", "claude-opus-5-5");
	stubEnv("FAKE_LIMITED", "reset");
	// Without agy, Neon cannot stand in for Opus, so the limit ends the run.
	rmSync(join(s.bin, "agy"));
	const opened = join(s.bin, "..", "codex-thread");
	execFileSync("mkfifo", [opened]);
	narrowPath(s.bin);
	stubEnv("FAKE_HANG_CODEX", opened);
	const queued: { harness: string; session: string }[] = [];
	await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(() => {});
	expect(queued).toContainEqual(expect.objectContaining({ harness: "codex", session: "thread-1" }));
});

fakes("a reviewer at its usage limit passes the round to the next eligible one, and the record names it", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "gpt-6.2-sol");
	stubEnv("FAKE_LIMITED", "reset");
	const plain = await quest("--root", s.repo, "review");
	expect(plain.code, plain.stderr).toBe(0);
	expect(plain.stdout).toContain(`\nskipped codex gpt-6.2-sol xhigh usage limit, resets ${codexReset}\n`);
	expect(plain.stdout).toContain("\nreviewer claude claude-opus-5-5 high\nsession ");
	// Only Opus ran turns after Sol's limit, its review and its report.
	const turns = s.calls().filter((c) => effortOf(c) !== null);
	expect(turns.filter((c) => c.argv.join(" ").includes("claude-opus-5-5"))).toHaveLength(2);

	// The responses answer Opus's finding, which Sol settles once it is back, as a replaced reviewer's.
	stubEnv("FAKE_LIMITED", undefined);
	const responses = join(s.bin, "..", "responses.md");
	writeFileSync(responses, "1. Fixed: the average divides by the count.\n");
	write(s.repo, "src/lib.ts", "export const x = 3;\n");
	git(s.repo, "commit", "-qam", "fix");
	const back = await quest("--root", s.repo, "review", "--responses", responses, "--json");
	expect(back.code, back.stderr).toBe(0);
	const { rounds, skipped } = JSON.parse(back.stdout);
	expect(skipped).toEqual([]);
	expect(rounds.map((r: Round) => `${r.reviewer} ${r.model} ${r.effort}`)).toEqual(["codex gpt-6.2-sol xhigh"]);
	expect(rounds.map((r: Round) => r.earlier?.findings.map((f) => f.disposition))).toEqual([["fixed"]]);
});

fakes("a reviewer CLI that is not installed passes the round to the next eligible one", async () => {
	const s = setup(null);
	// Only git and Claude Code are on PATH, so no codex install outside the fakes is found either.
	const only = join(s.bin, "..", "claude-only");
	mkdirSync(only);
	symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(only, "git"));
	symlinkSync(join(s.bin, "claude"), join(only, "claude"));
	stubEnv("PATH", only);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toContain("\nskipped codex gpt-6.2-sol xhigh not installed\n");
	expect(result.stdout).toContain("\nreviewer claude claude-opus-5-5 high\n");
});

fakes.each([
	["--harness", "codex"],
	["--model", "gpt-6.2-sol"],
	["--effort", "high"],
])("a reviewer named with %s %s never falls through", async (flag, value) => {
	const s = setup(null);
	await classified(s);
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "reset");
	const result = await quest("--root", s.repo, "review", ...OPUS_WROTE, flag, value);
	expect(result.stderr).toBe(`error: codex hit its usage limit; resets ${codexReset}\n`);
	expect(result.code).toBe(3);
	expect(s.calls().filter((c) => c.argv[0] !== "exec" && c.argv[0] !== "login")).toEqual([]);
});

fakes("a failed turn whose reply only quotes a usage limit is no limit, so no other reviewer runs", async () => {
	const s = setup();
	await classified(s);
	stubEnv("FAKE_QUOTED", "1");
	const result = await quest("--root", s.repo, "review", ...CLAUDE_REVIEWS);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("claude failed with exit status 1");
	expect(s.calls().filter((c) => effortOf(c) !== null && !c.argv.includes("claude-opus-5-5"))).toEqual([]);
});

fakes("Codex reaches a gateway at OPENAI_BASE_URL, whose persistent 429 is the pool's usage limit", async () => {
	const s = setup();
	await classified(s);
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_API_KEY", "proxy-key");
	stubEnv("FAKE_LIMITED", "retried");
	// From the provider itself, giving up on a 429 may be a brief throttle, so it is no limit.
	const direct = await quest("--root", s.repo, "review");
	expect(direct.code).toBe(1);
	expect(direct.stderr).toContain("exceeded retry limit, last status: 429");
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	const pooled = await quest("--root", s.repo, "review");
	expect(pooled.stderr).toBe(
		"error: too few level S reviewers could run: gpt-6.2-sol xhigh (codex hit its usage limit; resets unknown), claude-opus-5-5 high (claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`)\n",
	);
	expect(pooled.code).toBe(3);
	stubEnv("FAKE_LIMITED", undefined);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	// Codex reads no OPENAI_BASE_URL itself, so the review sets its openai_base_url.
	for (const call of s
		.calls()
		.filter((c) => c.argv[0] === "exec")
		.slice(-2))
		expect(call.argv.join(" ")).toContain('-c openai_base_url="http://127.0.0.1:4000/v1"');
});

// Codex trims a credential and reads a blank one as unset, so it would send its stored login.
fakes.each([
	["", undefined],
	["1", undefined],
	["", " \t"],
])(
	"Codex sent to a gateway with no credential never gets the stored login (logged out: %j, credentials: %j)",
	async (loggedOut, blank) => {
		const s = setup();
		await classified(s);
		stubEnv("FAKE_LOGGED_OUT", loggedOut);
		stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
		stubEnv("CODEX_API_KEY", blank);
		stubEnv("CODEX_ACCESS_TOKEN", blank);
		// OpenAI's own key is no credential Codex reads.
		stubEnv("OPENAI_API_KEY", "openai-key");
		const result = await quest("--root", s.repo, "review", "--harness", "codex");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain(
			"codex would send its stored login to the gateway OPENAI_BASE_URL names, which has no credential; " +
				"set CODEX_API_KEY (any value, for a gateway that needs none) or CODEX_ACCESS_TOKEN for the gateway, " +
				"or unset OPENAI_BASE_URL",
		);
		// Refused before Codex runs at all, not even its status check.
		expect(s.calls()).toEqual([]);
	},
);
