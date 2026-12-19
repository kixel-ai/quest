import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import {
	type Model,
	REVIEWS,
	fill,
	higher,
	outrankable,
	reviewShift,
	shifted,
	weaker,
} from "../packages/cli/src/models";
import {
	SIZES,
	type Size,
	REFERENCE_LINE,
	type ReviewUpload,
	parseForgeAnswer,
	parseReviews,
} from "../packages/core/src/core";
import { ReviewOutageError, authored, pickReviewer, review } from "../packages/cli/src/review";
import {
	CLAUDE_LOGGED_OUT,
	CODEX_LOGGED_OUT,
	agyFakes,
	effortOf,
	fakes,
	git,
	only,
	quest,
	setup,
	without,
	write,
} from "./review-fakes";
import { stubEnv, unstubAllEnvs } from "./stubs";
import { codexReset, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

test("review levels order by size, and their ladders fill seats left to right from the models that can run", () => {
	expect(higher("L", "M")).toBe("L");
	expect(higher("M", "XL")).toBe("XL");

	// Each level seats two reviewers (Codex + Claude first), with Antigravity Neon third as backup; primary efforts rise strictly.
	const named = (models: readonly Model[]) => models.map((e) => `${e.harness} ${e.model} ${e.effort}`);
	expect(SIZES.map((level) => [level, REVIEWS[level].seats, named(REVIEWS[level].models)])).toEqual([
		["XS", 2, ["codex gpt-6.3-astra low", "claude claude-opus-5-5 medium", "agy gemini-4-neon medium"]],
		["S", 2, ["codex gpt-6.3-astra medium", "claude claude-opus-5-5 medium", "agy gemini-4-neon medium"]],
		["M", 2, ["codex gpt-6.3-astra medium", "claude claude-opus-5-5 high", "agy gemini-4-neon high"]],
		["L", 2, ["codex gpt-6.3-astra high", "claude claude-opus-5-5 high", "agy gemini-4-neon high"]],
		["XL", 2, ["codex gpt-6.3-astra xhigh", "claude claude-opus-5-5 high", "agy gemini-4-neon high"]],
	]);
	const EFFORTS = ["low", "medium", "high", "xhigh"];
	const rank = (e: Model) => EFFORTS.indexOf(e.effort);
	for (const [i, level] of SIZES.entries()) {
		const { seats, models } = REVIEWS[level];
		expect(seats).toBe(2);
		expect(models.map((e) => e.harness)).toEqual(["codex", "claude", "agy"]);
		expect(models.map((e) => e.model)).toEqual(["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-neon"]);
		expect(models.map((e) => e.model)).not.toContain("claude-sonnet-5-5");
		if (i === 0) continue;
		// No seat weakens and at least one primary seat strengthens.
		const [codex, claude, agy] = models;
		const [lowerCodex, lowerClaude, lowerAgy] = REVIEWS[SIZES[i - 1]!].models;
		expect(rank(codex!)).toBeGreaterThanOrEqual(rank(lowerCodex!));
		expect(rank(claude!)).toBeGreaterThanOrEqual(rank(lowerClaude!));
		expect(rank(agy!)).toBeGreaterThanOrEqual(rank(lowerAgy!));
		expect(rank(codex!) + rank(claude!)).toBeGreaterThan(rank(lowerCodex!) + rank(lowerClaude!));
	}

	// Neon fills the second seat when either primary cannot run; two harnesses down leaves one seat empty (outage).
	const withoutHarness =
		(...harnesses: string[]) =>
		(e: Model) =>
			!harnesses.includes(e.harness);
	const seated = (level: Size, runs: (e: Model) => boolean) =>
		named(fill(REVIEWS[level], runs)).map((each) => each.split(" ")[1]);
	for (const level of SIZES) {
		expect(seated(level, withoutHarness("codex"))).toEqual(["claude-opus-5-5", "gemini-4-neon"]);
		expect(seated(level, withoutHarness("claude"))).toEqual(["gpt-6.3-astra", "gemini-4-neon"]);
		expect(seated(level, withoutHarness("claude", "agy"))).toEqual(["gpt-6.3-astra"]);
	}
	expect(seated("XL", () => true)).toEqual(["gpt-6.3-astra", "claude-opus-5-5"]);

	// A quarter of PRs review a rung down and a quarter a rung up, drawn per PR so every round of it draws the same.
	const pulls = Array.from({ length: 4000 }, (_, i) => `kixel-ai/quest#${i + 1}`);
	const share = (shift: number) => pulls.filter((pull) => reviewShift(pull).shift === shift).length / pulls.length;
	for (const [shift, expected] of [
		[-1, 0.25],
		[1, 0.25],
		[0, 0.5],
	] as const) {
		expect(Math.abs(share(shift) - expected)).toBeLessThan(0.03);
	}
	// The first byte of sha256("review:<PR>"), as `sha256sum` gives it: #1002's 0x0c moves down, acme/widget#6's
	// 0x71 up, and #999's 0xb2 stays.
	expect(reviewShift("kixel-ai/quest#1002").shift).toBe(-1);
	expect(reviewShift("acme/widget#6").shift).toBe(1);
	expect(reviewShift("kixel-ai/quest#999").shift).toBe(0);
	expect(SIZES.map((level) => [shifted(level, -1), shifted(level, 1)])).toEqual([
		["XS", "S"],
		["XS", "M"],
		["S", "L"],
		["M", "XL"],
		["L", "XL"],
	]);

	const none = authored({});
	const at = (level: Size, wrote: typeof none) => {
		const { harness, model, effort } = pickReviewer(level, {}, wrote).picked;
		return `${harness} ${model} ${effort}`;
	};
	expect(at("XS", none)).toBe("codex gpt-6.3-astra low");
	expect(at("S", none)).toBe("codex gpt-6.3-astra medium");
	expect(at("L", none)).toBe("codex gpt-6.3-astra high");
	expect(at("XL", none)).toBe("codex gpt-6.3-astra xhigh");

	// The writer's own model may review: Opus's and Astra's work keep each level's first entry.
	const byOpus = authored({}, ["claude-opus-5-5"]);
	expect(at("XS", byOpus)).toBe("codex gpt-6.3-astra low");
	expect(at("XS", authored({}, ["gpt-6.3-astra"]))).toBe("codex gpt-6.3-astra low");
	expect(byOpus({ harness: "claude", model: "claude-opus-5-5", effort: "high" })).toBe(false);
	// An unknown latest writer avoids nothing.
	expect(at("M", authored({}, ["unknown"]))).toBe("codex gpt-6.3-astra medium");
	expect(pickReviewer("M", { harness: "claude" }, byOpus).picked.model).toBe("claude-opus-5-5");
	expect(at("XS", authored({ exclude: ["claude-opus-5-5"] }))).toBe("codex gpt-6.3-astra low");
	expect(at("XS", authored({ exclude: ["gpt-6.3-astra"] }))).toBe("claude claude-opus-5-5 medium");
	// A provider-qualified spelling of a listed model is that model, whether a record or --exclude-model names it.
	expect(at("XS", authored({ exclude: ["openai/gpt-6.3-astra"] }))).toBe("claude claude-opus-5-5 medium");
	// Astra reviews what any model wrote; only Sonnet is too weak for another's work.
	expect(at("XS", authored({}, ["anthropic/claude-fable-5-2"]))).toBe("codex gpt-6.3-astra low");
	expect(weaker("gpt-6.3-astra", "claude-fable-5-2")).toBe(false);
	expect(weaker("claude-sonnet-5-5", "claude-opus-5-5")).toBe(true);
	// No listed reviewer can be outranked, so no default review needs the PR's writers.
	expect(
		Object.values(REVIEWS)
			.flatMap((l) => l.models)
			.some((e) => outrankable(e.model)),
	).toBe(false);
	expect(outrankable("claude-sonnet-5-5")).toBe(true);
	// A qualified --model keeps its spelling yet matches its entry.
	expect(pickReviewer("L", { harness: "codex", model: "openai/gpt-6.3-astra" }, () => false)).toEqual({
		picked: { harness: "codex", model: "openai/gpt-6.3-astra", effort: "high" },
		at: 0,
	});
	// A saved session spelled another way is still the excluded model.
	expect(
		authored({ exclude: ["gpt-6.2-astra"] })({ harness: "codex", model: "openai/gpt-6.2-astra", effort: "medium" }),
	).toBe(true);
	expect(at("S", authored({ exclude: ["other-model"] }))).toBe("codex gpt-6.3-astra medium");
	// --exclude-model avoids every model weaker than one it names too.
	const sonnet = { harness: "claude" as const, model: "claude-sonnet-5-5", effort: "high" };
	expect(authored({ exclude: ["claude-opus-5-5"] })(sonnet)).toBe(true);
	expect(authored({}, ["claude-opus-5-5"])(sonnet)).toBe(true);
	// The stronger of a same-turn writer and the one Kixel Quest records counts, keeping each writer's own model.
	const both = authored({}, ["claude-sonnet-5-5", "claude-opus-5-5"]);
	expect(both(sonnet)).toBe(true);
	expect(both({ ...sonnet, model: "claude-opus-5-5" })).toBe(false);
	expect(authored({}, ["claude-sonnet-5-5"])(sonnet)).toBe(false);
	const all = authored({ exclude: ["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-neon"] });
	expect(() => pickReviewer("S", {}, all)).toThrow("is avoided; pass --harness and --model");
	// A model name is looked up as data, never as one of an object's inherited keys.
	expect(weaker("constructor", "claude-opus-5-5")).toBe(false);

	// A listed --model runs on its own entry's harness and effort, standing in for that entry; an unlisted one at
	// --harness's first entry.
	expect(pickReviewer("S", { model: "claude-opus-5-5" }, none)).toEqual({
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
		at: 1,
	});
	expect(pickReviewer("M", { harness: "claude", model: "claude-fable-5-2" }, byOpus).picked).toEqual({
		harness: "claude",
		model: "claude-fable-5-2",
		effort: "high",
	});
	// With Astra excluded, no Codex entry is left.
	const astraExcluded = authored({ harness: "codex", exclude: ["gpt-6.3-astra"] });
	expect(() => pickReviewer("S", { harness: "codex" }, astraExcluded)).toThrow(
		"gpt-6.3-astra is avoided, as excluded or weaker than a writer; pass --model",
	);
	expect(pickReviewer("S", { harness: "codex", model: "gpt-6-astra" }, astraExcluded).picked.model).toBe(
		"gpt-6-astra",
	);
	// Nor does --model bring back an avoided model.
	expect(() => pickReviewer("S", { harness: "codex", model: "gpt-6.3-astra" }, astraExcluded)).toThrow(
		"gpt-6.3-astra is avoided",
	);
	const opusExcluded = authored({ exclude: ["claude-opus-5-5"] });
	expect(() => pickReviewer("S", { model: "claude-opus-5-5" }, opusExcluded)).toThrow("claude-opus-5-5 is avoided");
	// --model and --effort override the picked entry.
	expect(pickReviewer("XS", { effort: "high" }, none).picked).toEqual({
		harness: "codex",
		model: "gpt-6.3-astra",
		effort: "high",
	});

	// `parseReviews` accepts `seat: "third"` so Kixel Quest can pin and deploy it before third-seat reviews ship.
	const thirdPayload: ReviewUpload = {
		repositoryId: 7,
		runs: [
			{
				repository: "acme/widget",
				number: 1,
				head: "a".repeat(40),
				base: { ref: "main", sha: "b".repeat(40) },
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

test("a carried run holds no review of its own, on the post and in the hosted reviews page", () => {
	const A = "a".repeat(40);
	const B = "b".repeat(40);
	const carried = {
		repository: "acme/widget",
		number: 7,
		head: B,
		base: { ref: "main", sha: "c".repeat(40) },
		outcome: "passed",
		rounds: [],
		carried: { from: A, reason: "typo" },
	};
	const post = (fields: Record<string, unknown>) => ({
		repositoryId: 1,
		runs: [{ ...carried, ...fields }],
		outcomes: [],
	});
	expect(parseReviews(post({}))).toEqual(post({}));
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
	expect(() => parseReviews(post({ rounds: [round] }))).toThrow("a carried run holds rounds");
	expect(() => parseReviews(post({ disputes: [] }))).toThrow("a carried run holds disputes");
	expect(() => parseReviews(post({ level: "M" }))).toThrow("a carried run names a review level");
	expect(() => parseReviews(post({ outcome: "findings open" }))).toThrow("a carried run has findings open");
	expect(() => parseReviews(post({ carried: { from: B, reason: "typo" } }))).toThrow("a run carries its own head");
	expect(() => parseReviews(post({ carried: { from: A } }))).toThrow();
	expect(() => parseReviews(post({ outcome: "passed with no local reviewer" }))).toThrow(
		"only a low head passes with no local reviewer",
	);
	// Without its carry, the same run is a reviewed one, which passes with no local reviewer only when no seat ran.
	const { carried: _, ...reviewed } = carried;
	expect(() => parseReviews({ repositoryId: 1, runs: [reviewed], outcomes: [] })).toThrow("no gating seat ran");

	const page = (run: object) => ({
		value: { pulls: [{ number: 7, runs: [run], outcomes: [] }], next: null },
		asOf: null,
	});
	expect(parseForgeAnswer("reviews", page(carried)).value.pulls[0]!.runs).toEqual([carried]);
	expect(() => parseForgeAnswer("reviews", page({ ...carried, rounds: [round] }))).toThrow("a carried run");
	expect(() => parseForgeAnswer("reviews", page({ ...carried, outcome: "findings open" }))).toThrow("a carried run");
});

fakes("a quest branch is reviewed at its quest's size on the base, which its own change cannot lower", async () => {
	const s = setup();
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
	expect(result.stdout).toContain("\nreviewer codex gpt-6.3-astra high\n");
	expect(result.stdout).toContain("\nreviewer claude claude-opus-5-5 high second\n");

	// --size overrides the quest's, though never below the level the branch already reviewed at, even with --new.
	const sized = await quest("--root", s.repo, "review", "--size", "S", "--new");
	expect(sized.stdout).toMatch(/^size S --size\n/);
	expect(sized.stdout).toContain("\nlevel L held\n");
	expect(sized.stdout).toContain("\nreviewer codex gpt-6.3-astra high\n");
	expect(sized.stdout).toContain("\nreviewer claude claude-opus-5-5 high second\n");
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
	// Every level seats two of three models (Astra, Opus, Neon), so excluding two families leaves too few.
	const short = await quest(
		"--root",
		s.repo,
		"review",
		"--exclude-model",
		"gpt-6.3-astra",
		"--exclude-model",
		"gemini-4-neon",
	);
	expect(short.code).toBe(2);
	expect(short.stderr).toContain("seats 2 reviewers, and only 1 of its models are not avoided");
	expect(s.calls()).toEqual([]);
	// --harness runs the other family's reviewer alone.
	const result = await quest(
		"--root",
		s.repo,
		"review",
		"--exclude-model",
		"gpt-6.3-astra",
		"--harness",
		"claude",
		"--json",
	);
	expect(result.stderr).toBe("");
	const [round] = JSON.parse(result.stdout).rounds;
	expect([round.reviewer, round.model, round.effort, round.size, round.sizeFrom]).toEqual([
		"claude",
		"claude-opus-5-5",
		"high",
		"M",
		"default",
	]);

	// Qualified flags compare as the listed model, an unlisted --model runs at the harness's first entry's effort, and
	// the CLI still gets the spelling given.
	const qualified = await quest(
		"--root",
		s.repo,
		"review",
		"--exclude-model",
		"anthropic/claude-opus-5-5",
		"--harness",
		"codex",
		"--model",
		"openai/gpt-6.2-astra",
		"--json",
		"--new",
	);
	expect(qualified.stderr).toBe("");
	const [astra] = JSON.parse(qualified.stdout).rounds;
	expect([astra.reviewer, astra.model, astra.effort]).toEqual(["codex", "openai/gpt-6.2-astra", "medium"]);

	const all = ["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-neon"].flatMap((m) => ["--exclude-model", m]);
	const none = await quest("--root", s.repo, "review", ...all, "--new");
	expect(none.code).toBe(2);
	expect(none.stderr).toContain("level M seats 2 reviewers, and only 0 of its models are not avoided");

	// Exclusions that leave the level too few models fail before any reviewer runs.
	const twoSeat = setup(null);
	const avoided = ["claude-opus-5-5", "gemini-4-neon"].flatMap((m) => ["--exclude-model", m]);
	const excluded = await quest("--root", twoSeat.repo, "review", "--size", "L", ...avoided);
	expect(excluded.code).toBe(2);
	expect(excluded.stderr).toContain("level L seats 2 reviewers, and only 1 of its models are not avoided");
	expect(twoSeat.calls()).toEqual([]);
});

fakes.each([
	["codex", "claude", CODEX_LOGGED_OUT],
	["claude", "codex", CLAUDE_LOGGED_OUT],
] as const)(
	"a missing or logged-out %s is an outage without the backup, though %s can run",
	async (harness, other, loggedOut) => {
		const s = setup();
		only(s, other);
		const missing = await quest("--root", s.repo, "review");
		expect(missing.code).toBe(3);
		expect(missing.stderr).toContain(`${harness} is not installed`);

		const t = setup();
		without(t, "agy");
		stubEnv("FAKE_FAILS", harness);
		stubEnv("FAKE_LOGGED_OUT", "1");
		const out = await quest("--root", t.repo, "review");
		expect(out.code).toBe(3);
		expect(out.stderr).toContain(loggedOut);
	},
);

const CODEX_PROFILE = "codex is not logged in to the profile CODEX_HOME=/work; run `codex login`";

const CLAUDE_PROFILE = "claude is not logged in to the profile CLAUDE_CONFIG_DIR=/work; run `claude auth login`";

// Signed out at the status check, and rejected by the API after it passed.
fakes.each([
	["CLAUDECODE", "CODEX_HOME", "FAKE_REJECTED", "turn", "codex", CODEX_PROFILE],
	["CODEX_THREAD_ID", "CLAUDE_CONFIG_DIR", "FAKE_LOGGED_OUT", "1", "claude", CLAUDE_PROFILE],
] as const)(
	"a logged-out error names the profile its status check read (host %s, %s, %s=%s on %s)",
	async (host, variable, flag, value, fails, message) => {
		const s = setup(host);
		without(s, "agy");
		stubEnv(variable, "/work");
		stubEnv("FAKE_FAILS", fails);
		stubEnv(flag, value);
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(3);
		expect(result.stderr).toContain(message);
	},
);

fakes.each([
	["CLAUDECODE", "turn", "codex", CODEX_LOGGED_OUT],
	["CODEX_THREAD_ID", "status", "claude", CLAUDE_LOGGED_OUT],
] as const)(
	"a login the API rejects fails as logged out, whatever the status check said (host %s, rejected in %s on %s)",
	async (host, variant, fails, message) => {
		const s = setup(host);
		without(s, "agy");
		stubEnv("FAKE_FAILS", fails);
		stubEnv("FAKE_REJECTED", variant);
		const result = await quest("--root", s.repo, "review");
		expect(result.stderr).toContain(message);
		expect(result.stderr).toContain("agy is not installed");
		expect(result.code).toBe(3);

		// Both seats passed status before the first turn. Only the healthy seat can check again
		// while the replacement pair discovers that agy is missing.
		const calls = s.calls();
		const checks = calls.filter((c) => effortOf(c) === null).map((c) => c.argv.join(" "));
		expect(checks).toContain("login status");
		expect(checks).toContain("auth status");
		const rejected = fails === "codex" ? "login status" : "auth status";
		expect(checks.filter((check) => check === rejected)).toHaveLength(1);
		const turns = calls.filter((c) => effortOf(c) !== null && (c.argv[0] === "exec") === (fails === "codex"));
		expect(turns).toHaveLength(1);
		expect(turns[0]!.argv).not.toContain(fails === "codex" ? "resume" : "--resume");
	},
);

// One test per case: each runs two full reviews, and all four in one test outran its timeout on loaded runners.
// Without the Neon backup, either primary seat at its limit is an outage.
fakes.each([
	[
		"reset",
		"gpt-6.3-astra",
		`too few level M reviewers could run: gpt-6.3-astra medium (codex hit its usage limit; resets ${codexReset}), gemini-4-neon high (agy is not installed`,
	],
	[
		"unknown",
		"claude-opus-5-5",
		"too few level M reviewers could run: claude-opus-5-5 high (claude hit its usage limit; resets unknown), gemini-4-neon high (agy is not installed",
	],
] as const)(
	"a usage limit on either seat without the backup exits 3 with its reset, and records no round (%s on %s)",
	async (variant, model, message) => {
		const s = setup();
		without(s, "agy");
		stubEnv("FAKE_FAILS", model);
		stubEnv("FAKE_LIMITED", variant);
		const result = await quest("--root", s.repo, "review");
		expect(result.stderr).toContain(`error: ${message}`);
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("");
		// No turn runs on any model but the level's two.
		for (const call of s.calls()) {
			const at = call.argv.findIndex((arg) => arg === "-m" || arg === "--model");
			if (at !== -1 && effortOf(call) !== null)
				expect(["gpt-6.3-astra", "claude-opus-5-5"]).toContain(call.argv[at + 1]);
		}
		stubEnv("FAKE_LIMITED", undefined);
		// No round was recorded, so the next one needs no responses.
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
	},
);

agyFakes(
	"a primary seat at its usage limit falls back to Antigravity Neon with exported head and untracked usage",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-5");
		stubEnv("FAKE_LIMITED", "unknown");
		const queued: {
			harness: string;
			session: string;
			untracked?: { model: string; effort: string; input: number };
		}[] = [];
		const result = await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) });
		expect(result.rounds.map((r) => `${r.reviewer} ${r.model} ${r.effort}`)).toEqual([
			"codex gpt-6.3-astra medium",
			"agy gemini-4-neon high",
		]);
		expect(result.skipped).toEqual([
			expect.objectContaining({
				harness: "claude",
				model: "claude-opus-5-5",
				effort: "high",
				reason: "usage limit, resets unknown",
			}),
		]);
		const agyCall = s.calls().find((c) => c.argv.includes("--model") && c.argv.includes("gemini-4-neon"));
		expect(agyCall?.workspace).toMatchObject({
			"head/src/lib.ts": "export const x = 2;\n",
			"diff-1.diff": expect.stringContaining("+export const x = 2;"),
		});
		expect(queued).toContainEqual(
			expect.objectContaining({
				harness: "agy",
				session: "conversation-1",
				untracked: expect.objectContaining({ model: "gemini-4-neon", effort: "high", input: 1000 }),
			}),
		);
	},
);

agyFakes(
	"a malformed Neon backup verdict repairs via --resume in the same preserved workspace and cleans it up",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-5");
		stubEnv("FAKE_LIMITED", "unknown");
		stubEnv("FAKE_AGY_REPLY", JSON.stringify({ reviewed: true, score: 8, findings: [] }));
		stubEnv(
			"FAKE_REPAIR",
			JSON.stringify({ score: 8, rationale: "Repaired verdict.", recommendation: null, findings: [] }),
		);
		try {
			const result = await review({ root: s.repo }, { env: process.env, queue: () => {} });
			expect(result.rounds.map((r) => `${r.reviewer} ${r.model}`)).toEqual([
				"codex gpt-6.3-astra",
				"agy gemini-4-neon",
			]);
			const agyTurns = s
				.calls()
				.filter(
					(c) =>
						c.argv.includes("--model") &&
						c.argv.includes("gemini-4-neon") &&
						!c.stdin.includes("<peer-findings>"),
				);
			expect(agyTurns).toHaveLength(2);
			expect(agyTurns[1]!.argv).toContain("--resume");
			expect(agyTurns[1]!.argv[agyTurns[1]!.argv.indexOf("--resume") + 1]).toBe("conversation-1");
			expect(agyTurns[1]!.cwd).toBe(agyTurns[0]!.cwd);
			expect(existsSync(agyTurns[0]!.cwd)).toBe(false);
		} finally {
			stubEnv("FAKE_AGY_REPLY", undefined);
			stubEnv("FAKE_REPAIR", undefined);
		}
	},
);

fakes("a reviewer's first turn that hit its usage limit after its session opened is still queued", async () => {
	const s = setup(null);
	without(s, "agy");
	stubEnv("FAKE_FAILS", "gpt-6.3-astra");
	stubEnv("FAKE_LIMITED", "reset");
	const queued: { harness: string; session: string }[] = [];
	const failed = await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(
		(error: unknown) => error,
	);
	// No model stands in for Astra, so the run is an outage.
	expect(failed).toBeInstanceOf(ReviewOutageError);
	// Astra's session spent tokens before the limit ended its turn, so it is queued with the level that seated it.
	expect(queued).toContainEqual(
		expect.objectContaining({
			harness: "codex",
			session: "thread-1",
			routing: {
				size: "M",
				picked: { harness: "codex", model: "gpt-6.3-astra", effort: "medium" },
				arm: null,
				cohort: null,
				passed: [],
			},
		}),
	);
});

fakes("a seat cancelled by its sibling's usage limit queues no session but its own", async () => {
	const s = setup();
	without(s, "agy");
	write(s.repo, "AGENTS.md", `HEAD-ROOT rule\n${REFERENCE_LINE}\n`);
	git(s.repo, "commit", "-qam", "use Quest");
	onGitHub(s.repo, []);
	// Astra hits its limit after opening thread-1, once Claude's review turn is running.
	stubEnv("FAKE_FAILS", "gpt-6.3-astra");
	stubEnv("FAKE_LIMITED", "reset");
	const started = join(s.bin, "..", "claude-turn");
	execFileSync("mkfifo", [started]);
	stubEnv("FAKE_HANG_CLAUDE", started);
	const queued: { harness: string; session: string }[] = [];
	await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) }).catch(() => {});
	expect(queued).toContainEqual(expect.objectContaining({ harness: "codex", session: "thread-1" }));
	expect(queued).not.toContainEqual(expect.objectContaining({ harness: "claude", session: "thread-1" }));
});

fakes.each([
	["--harness", "codex"],
	["--model", "gpt-6.3-astra"],
	["--effort", "high"],
])("a reviewer named with %s %s never falls through", async (flag, value) => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "reset");
	const result = await quest("--root", s.repo, "review", flag, value);
	expect(result.stderr).toBe(`error: codex hit its usage limit; resets ${codexReset}\n`);
	expect(result.code).toBe(3);
	// Codex never runs another model in the named reviewer's place.
	const codex = s.calls().filter((c) => c.argv[0] === "exec");
	expect(codex.length).toBeGreaterThan(0);
	for (const call of codex) expect(call.argv[call.argv.indexOf("-m") + 1]).toBe("gpt-6.3-astra");
	if (flag === "--harness")
		expect(s.calls().filter((c) => c.argv[0] !== "exec" && c.argv[0] !== "login")).toEqual([]);
});

fakes("a failed turn whose reply only quotes a usage limit is no limit, so no other reviewer runs", async () => {
	const s = setup();
	stubEnv("FAKE_QUOTED", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("claude failed with exit status 1");
	expect(s.calls().filter((c) => effortOf(c) !== null && !c.argv.includes("claude-opus-5-5"))).toEqual([]);
});

fakes("Codex reaches a gateway at OPENAI_BASE_URL, whose persistent 429 is the pool's usage limit", async () => {
	const s = setup();
	without(s, "agy");
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LOGGED_OUT", "1");
	stubEnv("CODEX_API_KEY", "proxy-key");
	stubEnv("FAKE_LIMITED", "retried");
	// From the provider itself, giving up on a 429 may be a brief throttle, so it is no limit.
	const direct = await quest("--root", s.repo, "review");
	expect(direct.code).toBe(1);
	expect(direct.stderr).toContain("exceeded retry limit, last status: 429");
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	const pooled = await quest("--root", s.repo, "review");
	expect(pooled.stderr).toContain(
		"error: too few level M reviewers could run: gpt-6.3-astra medium (codex gave up retrying a 429, a usage limit or throttle; resets unknown)",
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

fakes(
	"a gateway's model cooldown is a usage limit with its reset, whatever credential error its output also carries",
	async () => {
		const s = setup();
		without(s, "agy");
		stubEnv("FAKE_FAILS", "codex");
		stubEnv("FAKE_LOGGED_OUT", "1");
		stubEnv("CODEX_API_KEY", "proxy-key");
		stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
		stubEnv("FAKE_STDERR_401", "1");
		stubEnv("FAKE_LIMITED", "cooldown");
		const before = Date.now();
		const cooled = await quest("--root", s.repo, "review");
		expect(cooled.code).toBe(3);
		// A cooldown hours away is no contention to wait out, so its turn is never retried.
		expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(1);
		const reset = /codex hit its usage limit; resets (\S+)\)/.exec(cooled.stderr)?.[1];
		const window = (65 * 3600 + 14 * 60 + 10) * 1000;
		expect(Date.parse(reset ?? "")).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + window);
		expect(Date.parse(reset ?? "")).toBeLessThanOrEqual(Date.now() + window);
		// A bare 429 is no evidence of a limit, so the credential error still stands.
		stubEnv("FAKE_LIMITED", "retried");
		const throttled = await quest("--root", s.repo, "review");
		const rejected =
			"error: too few level M reviewers could run: gpt-6.3-astra medium (codex rejected CODEX_API_KEY through OPENAI_BASE_URL; replace it, or run `codex login`)";
		expect(throttled.stderr).toContain(rejected);
		// The turn's own credential refusal outranks an earlier attempt's cooldown left on stderr.
		stubEnv("FAKE_LIMITED", undefined);
		stubEnv("FAKE_STDERR_401", undefined);
		stubEnv("FAKE_REJECTED", "after-cooldown");
		expect((await quest("--root", s.repo, "review")).stderr).toContain(rejected);
	},
);

fakes(
	"a failing turn's own TPM rate limit is a rate limit, whatever credential error stderr also carries",
	async () => {
		const s = setup();
		without(s, "agy");
		stubEnv("FAKE_FAILS", "codex");
		stubEnv("FAKE_LOGGED_OUT", "1");
		stubEnv("CODEX_API_KEY", "proxy-key");
		stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
		stubEnv("FAKE_STDERR_401", "1");
		stubEnv("FAKE_LIMITED", "tpm");
		const limited = await quest("--root", s.repo, "review");
		expect(limited.code).toBe(3);
		expect(limited.stderr).toMatch(
			/too few level M reviewers could run: gpt-6\.3-astra medium \(codex hit a rate limit; resets \d{4}-\d\d-\d\dT/,
		);
		expect(limited.stderr).not.toContain("rejected");
		// The limit lifts within seconds, so the turn is retried within its budget before the seat is given up.
		expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(4);
		// Once Codex retried it itself, the same limit fails at once.
		stubEnv("FAKE_LIMITED", "tpm-retried");
		expect((await quest("--root", s.repo, "review")).code).toBe(3);
		expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(5);
	},
);

fakes("a model Codex reports at capacity is passed over at once, naming no usage limit", async () => {
	const s = setup();
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "capacity");
	const named = await quest("--root", s.repo, "review", "--harness", "codex");
	expect(named.stderr).toBe("error: codex reported gpt-6.3-astra at capacity\n");
	expect(named.code).toBe(3);
	// Codex already retried it, so the review never runs the turn again.
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(1);
	without(s, "agy");
	const outage = await quest("--root", s.repo, "review");
	expect(outage.stderr).toContain("gpt-6.3-astra medium (codex reported gpt-6.3-astra at capacity)");
	expect(outage.code).toBe(3);
});

fakes("a TPM rate limit that lifts within seconds is waited out in-process", async () => {
	const s = setup();
	without(s, "agy");
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "tpm-once");
	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	expect(s.calls().filter((c) => c.argv[0] === "exec").length).toBeGreaterThan(1);
});

agyFakes("a seat a sibling's usage limit reseats still waits out a TPM rate limit in-process", async () => {
	const s = setup(null);
	// Claude hits its limit while Codex's first turn is running. Neon replaces only Claude, while Codex waits out its
	// own TPM limit in the same in-flight round.
	stubEnv("FAKE_FAILS", "codex,claude-opus-5-5");
	stubEnv("FAKE_LIMITED", "tpm-once");
	const ready = join(s.bin, "..", "codex-ready");
	execFileSync("mkfifo", [ready]);
	stubEnv("FAKE_HANG_CODEX", ready);
	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	// Codex's in-flight launch, its retry, and the findings turn, alongside Claude and Neon.
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(3);
});

fakes("a seat a sibling's TPM limit cancels never waits out that limit itself", async () => {
	const s = setup();
	without(s, "agy");
	// Codex exhausts its TPM retries while Claude's review turn hangs, so the limit's own retry deadline cancels Claude.
	stubEnv("FAKE_FAILS", "codex");
	stubEnv("FAKE_LIMITED", "tpm");
	const started = join(s.bin, "..", "claude-turn");
	execFileSync("mkfifo", [started]);
	stubEnv("FAKE_HANG_CLAUDE", started);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("codex hit a rate limit");
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(4);
	// Claude's cancelled turn is never relaunched.
	expect(s.calls().filter((c) => c.argv.includes("--session-id") && !c.argv.includes("--json-schema"))).toHaveLength(
		1,
	);
});

agyFakes("an Antigravity throttle's retry delay is waited out in-process, and a spent quota never is", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "claude-opus-5-5,agy");
	stubEnv("FAKE_LIMITED", "throttle");
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("gemini-4-neon high (agy hit a rate limit; resets ");
	// One launch and three retries before the seat is given up.
	const agy = () => s.calls().filter((c) => c.argv.includes("gemini-4-neon")).length;
	expect(agy()).toBe(4);
	stubEnv("FAKE_LIMITED", "reset");
	expect((await quest("--root", s.repo, "review")).code).toBe(3);
	expect(agy()).toBe(5);
});

agyFakes("a primary at its limit and Antigravity at its subscription quota exit 3 naming both", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "claude-opus-5-5,agy");
	stubEnv("FAKE_LIMITED", "individual");
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"error: too few level M reviewers could run: claude-opus-5-5 high (claude hit its usage limit",
	);
	const reset = /gemini-4-neon high \(agy hit its usage limit; resets (\S+)\)/.exec(result.stderr)?.[1];
	expect(Date.parse(reset ?? "") - Date.now()).toBeGreaterThan(54 * 3_600_000);
});

agyFakes(
	"a backup that fails once a primary was passed over exits 3 naming every seat that could not run",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-5");
		stubEnv("FAKE_LIMITED", "unknown");
		stubEnv("FAKE_AGY_CRASH", "1");
		const result = await quest("--root", s.repo, "review");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain(
			"error: too few level M reviewers could run: claude-opus-5-5 high (claude hit its usage limit; resets unknown), gemini-4-neon high (",
		);
		expect(result.stderr).toContain("printed no result");
	},
);

// Codex trims a credential and reads a blank one as unset, so it would send its stored login.
fakes("Codex sent to a gateway with no credential never gets the stored login", async () => {
	const s = setup();
	stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:4000/v1");
	stubEnv("CODEX_API_KEY", " \t");
	stubEnv("CODEX_ACCESS_TOKEN", undefined);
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
});

fakes.each([
	["0", "review", "exit status 0"],
	["2", "review", "exit status 2"],
	["SIGTERM", "review", "terminated by signal SIGTERM"],
	["SIGKILL", "findings", "terminated by signal SIGKILL"],
])("a Claude turn that exits %s without a result reports its %s phase and how it ended", async (how, phase, ended) => {
	const s = setup();
	stubEnv("FAKE_NO_RESULT", how);
	if (phase === "findings") stubEnv("FAKE_NO_RESULT_TURN", "findings");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain(`claude printed no result in the ${phase} phase (${ended})`);
	// Not a pass, and nothing but the diagnosis: no model output or stderr.
	expect(result.stderr).not.toContain("Found an off-by-one");
	expect(result.stderr).not.toContain("socket hang up");
});

fakes("a transient Claude crash retries the same seat once in-process", async () => {
	const s = setup();
	stubEnv("FAKE_NO_RESULT", "1");
	stubEnv("FAKE_NO_RESULT_ONCE", join(s.bin, "retry-once"));
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code, result.stderr).toBe(0);
	expect(s.calls().filter(({ argv }) => argv[0] === "-p")).toHaveLength(3);
});

fakes("a second transient crash still fails after the in-process retry", async () => {
	const s = setup();
	stubEnv("FAKE_NO_RESULT", "1");
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("printed no result");
	expect(s.calls().filter(({ argv }) => argv[0] === "-p")).toHaveLength(2);
});
