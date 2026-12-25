import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseReviews, REFERENCE_LINE, type ReviewUpload, SIZES, type Size } from "@kixel-ai/quest-core";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { ReviewOutageError } from "../src/review/errors";
import { authored, pickReviewer } from "../src/review/lineup";
import { fill, higher, type Model, outrankable, REVIEWS, reviewLadder, weaker } from "../src/review/models";
import { review } from "../src/review/review";
import {
	agyFakes,
	CLAUDE_LOGGED_OUT,
	CODEX_LOGGED_OUT,
	effortOf,
	fakes,
	git,
	only,
	quest,
	setup,
	without,
	write,
} from "./review-fakes";
import { codexReset, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

test("review levels order by size, and their ladders fill seats left to right from the models that can run", () => {
	expect(higher("L", "M")).toBe("L");
	expect(higher("M", "XL")).toBe("XL");

	const named = (models: readonly Model[]) => models.map((e) => `${e.harness} ${e.model} ${e.effort}`);
	const EFFORTS = ["low", "medium", "high", "xhigh"];
	const rank = (e: Model) => EFFORTS.indexOf(e.effort);
	for (const [i, level] of SIZES.entries()) {
		// A guarded change seats two of different families at every size.
		const { seats, models } = reviewLadder(level, true);
		expect(seats).toBe(2);
		expect(new Set(models.map((e) => e.harness)).size).toBe(models.length);
		if (i === 0) continue;
		// No reviewer weakens as PR size increases.
		for (const lower of REVIEWS[SIZES[i - 1]!].models)
			expect(rank(models.find((e) => e.harness === lower.harness)!)).toBeGreaterThanOrEqual(rank(lower));
	}

	// Neon fills the second seat when either primary cannot run; two harnesses down leaves one seat empty (outage).
	const withoutHarness =
		(...harnesses: string[]) =>
		(e: Model) =>
			!harnesses.includes(e.harness);
	const seated = (level: Size, runs: (e: Model) => boolean, guarded = true) =>
		named(fill(reviewLadder(level, guarded), runs)).map((each) => each.split(" ")[1]);
	for (const level of SIZES) {
		expect(seated(level, withoutHarness("codex"))).toEqual(["claude-opus-5-6", "gemini-4-neon"]);
		expect(seated(level, withoutHarness("claude"))).toEqual(["gpt-6.3-astra", "gemini-4-neon"]);
		expect(seated(level, withoutHarness("claude", "agy"))).toEqual(["gpt-6.3-astra"]);
	}
	expect(seated("XL", () => true)).toEqual(["gpt-6.3-astra", "claude-opus-5-6"]);
	for (const level of ["XS", "S"] as const) {
		expect(seated(level, () => true, false)).toEqual(["claude-opus-5-6"]);
		expect(seated(level, withoutHarness("claude"), false)).toEqual(["gpt-6.3-astra"]);
		expect(seated(level, withoutHarness("claude", "codex"), false)).toEqual(["gemini-4-neon"]);
	}

	const none = authored({});
	const at = (level: Size, wrote: typeof none) => {
		const { harness, model, effort } = pickReviewer(level, {}, wrote).picked;
		return `${harness} ${model} ${effort}`;
	};
	expect(at("XS", none)).toBe("claude claude-opus-5-6 medium");
	expect(at("S", none)).toBe("claude claude-opus-5-6 medium");
	expect(at("M", none)).toBe("codex gpt-6.3-astra medium");
	expect(at("L", none)).toBe("codex gpt-6.3-astra medium");
	expect(at("XL", none)).toBe("codex gpt-6.3-astra high");

	// The writer's own model may review: Opus's and Astra's work keep each level's first entry.
	const byOpus = authored({}, ["claude-opus-5-6"]);
	expect(at("XS", byOpus)).toBe("claude claude-opus-5-6 medium");
	expect(at("M", authored({}, ["gpt-6.3-astra"]))).toBe("codex gpt-6.3-astra medium");
	expect(byOpus({ harness: "claude", model: "claude-opus-5-6", effort: "high" })).toBe(false);
	// An unknown latest writer avoids nothing.
	expect(at("M", authored({}, ["unknown"]))).toBe("codex gpt-6.3-astra medium");
	expect(pickReviewer("M", { harness: "claude" }, byOpus).picked.model).toBe("claude-opus-5-6");
	expect(at("XS", authored({ exclude: ["claude-opus-5-6"] }))).toBe("codex gpt-6.3-astra medium");
	expect(at("M", authored({ exclude: ["gpt-6.3-astra"] }))).toBe("claude claude-opus-5-6 high");
	// A provider-qualified spelling of a listed model is that model, whether a record or --exclude-model names it.
	expect(at("M", authored({ exclude: ["openai/gpt-6.3-astra"] }))).toBe("claude claude-opus-5-6 high");
	// Astra reviews what any model wrote.
	expect(at("M", authored({}, ["anthropic/claude-fable-5-2"]))).toBe("codex gpt-6.3-astra medium");
	expect(weaker("gpt-6.3-astra", "claude-fable-5-2")).toBe(false);
	// No listed reviewer can be outranked, so no default review needs the PR's writers.
	expect(
		Object.values(REVIEWS)
			.flatMap((l) => l.models)
			.some((e) => outrankable(e.model)),
	).toBe(false);
	// A qualified --model keeps its spelling yet matches its entry.
	expect(pickReviewer("L", { harness: "codex", model: "openai/gpt-6.3-astra" }, () => false)).toEqual({
		picked: { harness: "codex", model: "openai/gpt-6.3-astra", effort: "medium" },
		at: 0,
	});
	// A saved session spelled another way is still the excluded model.
	expect(
		authored({ exclude: ["gpt-6.2-astra"] })({ harness: "codex", model: "openai/gpt-6.2-astra", effort: "medium" }),
	).toBe(true);
	expect(at("M", authored({ exclude: ["other-model"] }))).toBe("codex gpt-6.3-astra medium");
	const all = authored({ exclude: ["gpt-6.3-astra", "claude-opus-5-6", "gemini-4-neon"] });
	expect(() => pickReviewer("S", {}, all)).toThrow("is avoided; pass --harness and --model");
	// A model name is looked up as data, never as one of an object's inherited keys.
	expect(weaker("constructor", "claude-opus-5-6")).toBe(false);

	// A listed --model runs on its own entry's harness and effort, standing in for that entry; an unlisted one at
	// --harness's first entry.
	expect(pickReviewer("S", { model: "claude-opus-5-6" }, none)).toEqual({
		picked: { harness: "claude", model: "claude-opus-5-6", effort: "medium" },
		at: 0,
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
	expect(pickReviewer("S", { harness: "codex", model: "gpt-6-astra" }, astraExcluded).picked.model).toBe("gpt-6-astra");
	// Nor does --model bring back an avoided model.
	expect(() => pickReviewer("S", { harness: "codex", model: "gpt-6.3-astra" }, astraExcluded)).toThrow(
		"gpt-6.3-astra is avoided",
	);
	const opusExcluded = authored({ exclude: ["claude-opus-5-6"] });
	expect(() => pickReviewer("S", { model: "claude-opus-5-6" }, opusExcluded)).toThrow("claude-opus-5-6 is avoided");
	// --model and --effort override the picked entry.
	expect(pickReviewer("XS", { effort: "high" }, none).picked).toEqual({
		harness: "claude",
		model: "claude-opus-5-6",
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
						model: "claude-opus-5-6",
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
	expect(() => parseReviews(post({ rounds: [round] }))).toThrow("runs[0].rounds");
	expect(() => parseReviews(post({ disputes: [] }))).toThrow("unknown field disputes");
	expect(() => parseReviews(post({ level: "M" }))).toThrow("unknown field level");
	expect(() => parseReviews(post({ outcome: "findings open" }))).toThrow("runs[0].outcome");
	expect(() => parseReviews(post({ carried: { from: B, reason: "typo" } }))).toThrow("runs[0].carried");
	expect(() => parseReviews(post({ carried: { from: A } }))).toThrow();
	expect(() => parseReviews(post({ outcome: "passed with no local reviewer" }))).toThrow(
		"passed with no local reviewer though its risk is not low",
	);
	// Without its carry, the same run is a reviewed one, which passes with no local reviewer only when no seat ran.
	const { carried: _, ...reviewed } = carried;
	expect(() => parseReviews({ repositoryId: 1, runs: [reviewed], outcomes: [] })).toThrow("no gating seat ran");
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
	expect(result.stdout).toContain("\nreviewer codex gpt-6.3-astra medium\n");
	expect(result.stdout).toContain("\nreviewer claude claude-opus-5-6 high second\n");

	// --size overrides the quest's, though never below the level the branch already reviewed at, even with --new.
	const sized = await quest("--root", s.repo, "review", "--size", "S", "--new");
	expect(sized.stdout).toMatch(/^size S --size\n/);
	expect(sized.stdout).toContain("\nlevel L held\n");
	expect(sized.stdout).toContain("\nreviewer codex gpt-6.3-astra medium\n");
	expect(sized.stdout).toContain("\nreviewer claude claude-opus-5-6 high second\n");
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
	stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
	// Level M seats two of three models (Astra, Opus, Neon), so excluding two families leaves too few.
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
		"claude-opus-5-6",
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
		"anthropic/claude-opus-5-6",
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

	const all = ["gpt-6.3-astra", "claude-opus-5-6", "gemini-4-neon"].flatMap((m) => ["--exclude-model", m]);
	const none = await quest("--root", s.repo, "review", ...all, "--new");
	expect(none.code).toBe(2);
	expect(none.stderr).toContain("level M seats 2 reviewers, and only 0 of its models are not avoided");

	// Exclusions that leave the level too few models fail before any reviewer runs.
	const twoSeat = setup(null);
	const avoided = ["claude-opus-5-6", "gemini-4-neon"].flatMap((m) => ["--exclude-model", m]);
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

// Without the Neon backup, either primary seat that cannot run is an outage.
fakes.each([
	[
		"codex",
		"CODEX_HOME",
		"turn",
		"codex is not logged in to the profile CODEX_HOME=/work; run `codex login`",
		"reset",
		`gpt-6.3-astra medium (codex hit its usage limit; resets ${codexReset})`,
	],
	[
		"claude",
		"CLAUDE_CONFIG_DIR",
		"status",
		"claude is not logged in to the profile CLAUDE_CONFIG_DIR=/work; run `claude auth login`",
		"unknown",
		"claude-opus-5-6 high (claude hit its usage limit; resets unknown)",
	],
] as const)(
	"a login the API rejects on %s names its profile, a usage limit its reset, and neither records a round",
	async (harness, profile, rejection, loggedOut, limit, limited) => {
		const s = setup();
		without(s, "agy");
		stubEnv(profile, "/work");
		stubEnv("FAKE_FAILS", harness);
		// The status check passed, so only the turn learns the login is no good, and it never runs again.
		stubEnv("FAKE_REJECTED", rejection);
		const rejected = await quest("--root", s.repo, "review");
		expect(rejected.code, rejected.stderr).toBe(3);
		expect(rejected.stderr).toContain(loggedOut);
		expect(rejected.stderr).toContain("agy is not installed");
		expect(
			s.calls().filter((c) => effortOf(c) !== null && (c.argv[0] === "exec") === (harness === "codex")),
		).toHaveLength(1);

		stubEnv("FAKE_REJECTED", undefined);
		stubEnv("FAKE_LIMITED", limit);
		const result = await quest("--root", s.repo, "review");
		expect(result.stderr).toContain(
			`error: too few level M reviewers could run: ${limited}, gemini-4-neon medium (agy is not installed`,
		);
		expect(result.code).toBe(3);
		expect(result.stdout).toBe("");
		stubEnv("FAKE_LIMITED", undefined);
		// No round was recorded, so the next one needs no responses.
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
	},
);

agyFakes(
	"a primary seat at its usage limit falls back to Antigravity Neon with exported head and untracked usage",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-6");
		stubEnv("FAKE_LIMITED", "unknown");
		const queued: {
			harness: string;
			session: string;
			untracked?: { model: string; effort: string; input: number };
		}[] = [];
		const result = await review({ root: s.repo }, { env: process.env, queue: (session) => queued.push(session) });
		expect(result.rounds.map((r) => `${r.reviewer} ${r.model} ${r.effort}`)).toEqual([
			"codex gpt-6.3-astra medium",
			"agy gemini-4-neon medium",
		]);
		expect(result.skipped).toEqual([
			expect.objectContaining({
				harness: "claude",
				model: "claude-opus-5-6",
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
				untracked: expect.objectContaining({ model: "gemini-4-neon", effort: "medium", input: 1000 }),
			}),
		);
	},
);

agyFakes(
	"a malformed Neon backup verdict repairs via --resume in the same preserved workspace and cleans it up",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-6");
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
			const agyTurns = s.calls().filter((c) => c.argv.includes("--model") && c.argv.includes("gemini-4-neon"));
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
	if (flag === "--harness") expect(s.calls().filter((c) => c.argv[0] !== "exec" && c.argv[0] !== "login")).toEqual([]);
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
	// A bare 429 is no evidence of a limit, so a credential error beside it still stands.
	stubEnv("FAKE_STDERR_401", "1");
	expect((await quest("--root", s.repo, "review")).stderr).toContain(
		"gpt-6.3-astra medium (codex rejected CODEX_API_KEY through OPENAI_BASE_URL; replace it, or run `codex login`)",
	);
	stubEnv("FAKE_STDERR_401", undefined);
	stubEnv("FAKE_LIMITED", undefined);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	// Codex reads no OPENAI_BASE_URL itself, so the review sets its openai_base_url.
	for (const call of s
		.calls()
		.filter((c) => c.argv[0] === "exec")
		.slice(-2))
		expect(call.argv.join(" ")).toContain('-c openai_base_url="http://127.0.0.1:4000/v1"');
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
	stubEnv("FAKE_FAILS", "codex,claude-opus-5-6");
	stubEnv("FAKE_LIMITED", "tpm-once");
	const ready = join(s.bin, "..", "codex-ready");
	execFileSync("mkfifo", [ready]);
	stubEnv("FAKE_HANG_CODEX", ready);
	const result = await quest("--root", s.repo, "review");
	expect(result.stderr).toBe("");
	expect(result.code).toBe(0);
	// Codex's in-flight launch and its retry, alongside Claude and Neon.
	expect(s.calls().filter((c) => c.argv[0] === "exec")).toHaveLength(2);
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
	expect(s.calls().filter((c) => c.argv.includes("--session-id") && !c.argv.includes("--json-schema"))).toHaveLength(1);
});

agyFakes("an Antigravity throttle's retry delay is waited out in-process, and a spent quota never is", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "claude-opus-5-6,agy");
	stubEnv("FAKE_LIMITED", "throttle");
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain("gemini-4-neon medium (agy hit a rate limit; resets ");
	// One launch and three retries before the seat is given up.
	const agy = () => s.calls().filter((c) => c.argv.includes("gemini-4-neon")).length;
	expect(agy()).toBe(4);
	stubEnv("FAKE_LIMITED", "reset");
	expect((await quest("--root", s.repo, "review")).code).toBe(3);
	expect(agy()).toBe(5);
});

agyFakes("a primary at its limit and Antigravity at its subscription quota exit 3 naming both", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "claude-opus-5-6,agy");
	stubEnv("FAKE_LIMITED", "individual");
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(
		"error: too few level M reviewers could run: claude-opus-5-6 high (claude hit its usage limit",
	);
	const reset = /gemini-4-neon medium \(agy hit its usage limit; resets (\S+)\)/.exec(result.stderr)?.[1];
	expect(Date.parse(reset ?? "") - Date.now()).toBeGreaterThan(54 * 3_600_000);
});

agyFakes(
	"a backup that fails once a primary was passed over exits 3 naming every seat that could not run",
	async () => {
		const s = setup(null);
		stubEnv("FAKE_FAILS", "claude-opus-5-6");
		stubEnv("FAKE_LIMITED", "unknown");
		stubEnv("FAKE_AGY_CRASH", "1");
		const result = await quest("--root", s.repo, "review");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain(
			"error: too few level M reviewers could run: claude-opus-5-6 high (claude hit its usage limit; resets unknown), gemini-4-neon medium (",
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
