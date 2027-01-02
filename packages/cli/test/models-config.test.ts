// This host's models.json: what it replaces, which A/B draws it stops, and what it refuses.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import * as claims from "../src/pr/claims";
import { iterateWriters } from "../src/pr/writers";
import { pickReviewer, seating } from "../src/review/lineup";
import * as models from "../src/review/models";
import { ADVICE, fill, ladders, questWriters, REVIEWS, reviewLadder, WRITERS } from "../src/review/models";
import * as prState from "../src/telemetry/pr-state";
import { cli } from "./claim-fakes";
import { run, tempDir } from "./fixture";
import { facts, listed, plan, tree } from "./next-fixture";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

const fable = { harness: "claude", model: "claude-fable-5-2", effort: "high" } as const;
const sol = { harness: "codex", model: "openai/gpt-6.2-sol", effort: "low" } as const;

/** Name a new config file holding `config`, or its raw text, in `QUEST_MODELS_FILE`. */
function configure(config: unknown): string {
	const path = join(tempDir(), "routing.json");
	writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
	stubEnv("QUEST_MODELS_FILE", path);
	return path;
}

const quest = (size: Size, i = 0) => questWriters(parse(`quest/m1/q-${i}.md`, `# [${size}] Test\n`));
const thinking = parse("quest/m1/think.md", "# [M] Test\n\n## Role\n\n- advice\n");

test("a host without ingest uses the built-in ladders unless it opts in", () => {
	expect(ladders().draws).toEqual({ writer: false, reviewer: false });
	for (const size of SIZES)
		expect(quest(size)).toEqual({ role: "code", arm: null, cohort: null, models: WRITERS[size] });
	configure({ experiments: true });
	expect(ladders().draws).toEqual({ writer: true, reviewer: true });
});

test("a query-only host stays out of both experiments", () => {
	stubEnv("QUEST_INGEST_URL", "https://example.org");
	stubEnv("QUEST_QUERY_TOKEN", "query");
	expect(ladders().draws).toEqual({ writer: false, reviewer: false });
});

test("with ingest configured, the built-in ladders draw both A/Bs unless disabled", () => {
	stubEnv("QUEST_INGEST_URL", "https://example.org");
	stubEnv("QUEST_INGEST_TOKEN", "ingest");
	expect(ladders()).toEqual({
		writers: WRITERS,
		advice: ADVICE,
		reviews: REVIEWS,
		starts: {},
		draws: { writer: true, reviewer: true },
	});
	spyOn(models, "armEntry").mockReturnValue(WRITERS.M[1]!);
	expect(iterateWriters("M", { arm: "B", cohort: "m-try" }).arm).toBe("B");
	configure({ experiments: false });
	expect(ladders().draws).toEqual({ writer: false, reviewer: false });
	// Codex/Astra never runs advice unless a host's own config names it.
	for (const { harness, model } of Object.values(ADVICE).flat()) {
		expect(harness).not.toBe("codex");
		expect(model).not.toMatch(/astra/i);
	}
});

test("the default file is quest/models.json under XDG_CONFIG_HOME, which QUEST_MODELS_FILE replaces", async () => {
	const path = join(process.env.XDG_CONFIG_HOME!, "quest", "models.json");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ writers: { M: [fable] } }));
	expect((await run("models", "M")).stdout).toBe("claude\tclaude-fable-5-2\thigh\n");
	configure({ writers: { M: [sol] } });
	expect((await run("models", "M")).stdout).toBe("codex\topenai/gpt-6.2-sol\tlow\n");
});

test("a config replaces each size it names, and its writers stop the writer A/Bs at every size", () => {
	configure({ experiments: true, writers: { M: [fable, sol] } });
	expect(ladders()).toEqual({
		writers: { ...WRITERS, M: [fable, sol] },
		advice: ADVICE,
		reviews: REVIEWS,
		starts: {},
		draws: { writer: false, reviewer: true },
	});
	for (const size of SIZES)
		for (let i = 0; i < 8; i++)
			expect(quest(size, i)).toEqual({ role: "code", arm: null, cohort: null, models: ladders().writers[size] });
	// Nor does an iterate on a PR another host drew into an arm carry that arm when this host opts out.
	spyOn(models, "armEntry").mockReturnValue(WRITERS.M[1]!);
	expect(iterateWriters("M", { arm: "B", cohort: "m-try" })).toEqual({
		arm: null,
		cohort: null,
		models: [fable, sol],
	});
});

/** #3041's 75/25 Codex/Claude split, as a host holds it. */
const split = [
	{ ...WRITERS.M[1]!, percent: 75 },
	{ ...WRITERS.M[0]!, percent: 25 },
];

test("writerStarts splits its size's starts by path and leaves every other start and all iterates on writers", () => {
	configure({ experiments: true, writerStarts: { M: split } });
	expect(ladders()).toEqual({
		writers: WRITERS,
		advice: ADVICE,
		reviews: REVIEWS,
		starts: { M: split },
		draws: { writer: false, reviewer: true },
	});
	const [opus, astra] = WRITERS.M;
	const drawn = Array.from({ length: 4000 }, (_, i) => quest("M", i));
	const leads = drawn.filter(({ models }) => models[0]!.harness === "codex");
	for (const each of drawn)
		expect(each).toEqual({
			role: "code",
			arm: null,
			cohort: null,
			models: leads.includes(each) ? [astra!, opus!] : [opus!, astra!],
		});
	// Within five standard errors of 75%, and the same for a path on every draw.
	expect(Math.abs(leads.length / drawn.length - 0.75)).toBeLessThan(5 * Math.sqrt((0.75 * 0.25) / drawn.length));
	expect(Array.from({ length: 4000 }, (_, i) => quest("M", i))).toEqual(drawn);
	for (const size of SIZES.filter((each) => each !== "M"))
		for (let i = 0; i < 32; i++) expect(quest(size, i).models).toEqual(WRITERS[size]);
	expect(questWriters(thinking).models).toEqual(ADVICE.M);
	for (const size of SIZES)
		expect(iterateWriters(size, { arm: "B", cohort: "m-try" })).toEqual({
			arm: null,
			cohort: null,
			models: WRITERS[size],
		});
});

test("a split entry its size does not rank leads the whole ladder, which the host may also replace", () => {
	configure({ writers: { M: [fable] }, writerStarts: { M: [{ ...sol, percent: 100 }] } });
	expect(quest("M").models).toEqual([sol, fable]);
	expect(iterateWriters("M", null).models).toEqual([fable]);
});

test("quest next splits ready and cleared starts alike, and models --route passes over a split entry", async () => {
	configure({ writerStarts: { M: [{ ...sol, percent: 100 }] } });
	const docs = tree({ "a.md": "", "out.md": "\n## Waiting\n\n- moq-dev/moq: a release\n" }, "M");
	const found = plan(facts({ docs, claims: [], waiting: listed(docs, ["quest/m0/out.md"]) })).filter(
		(each) => each.action === "dispatch_start",
	);
	expect(found.map(({ quest, cleared }) => [quest, cleared])).toEqual(
		expect.arrayContaining([
			["quest/m0/a.md", false],
			["quest/m0/out.md", true],
		]),
	);
	for (const { models } of found)
		expect(models.map(({ routeCommand, ...entry }) => entry)).toEqual([sol, ...WRITERS.M]);
	const passed = `${sol.harness}/${sol.model}/${sol.effort}=limited`;
	const solLead = `${sol.harness}/${sol.model}/${sol.effort}`;
	// Skipping a writerStarts entry without --lead is refused so callers cannot silently misorder skips.
	const missingLead = await run("models", "M", "--route", "--passed", passed);
	expect(missingLead).toMatchObject({ code: 2, stderr: expect.stringContaining("--lead") });
	const { code, stdout, stderr } = await run("models", "M", "--route", "--lead", solLead, "--passed", passed);
	expect(code, stderr).toBe(0);
	expect(stdout.split("\n")[0]).toEndWith(`--model ${WRITERS.M[0]!.model} --effort high --passed ${passed}`);
	expect(stdout).not.toContain("--lead");
	// Ad hoc work starts from `writers.M[0]` even when `writerStarts.M` omits it, so `--lead` still accepts `writers.M[0]`.
	const [opus, astra] = WRITERS.M;
	const opusEntry = `${opus!.harness}/${opus!.model}/${opus!.effort}`;
	const astraEntry = `${astra!.harness}/${astra!.model}/${astra!.effort}`;
	const skippedAstra = `${astraEntry}=limited`;
	const skippedOpus = `${opusEntry}=logged-out`;
	const adHocSkip = await run("models", "M", "--route", "--lead", opusEntry, "--passed", skippedOpus);
	expect(adHocSkip.code, adHocSkip.stderr).toBe(0);
	expect(adHocSkip.stdout).toBe(
		`quest records route --size M --harness ${astra!.harness} --model ${astra!.model} --effort ${astra!.effort} --passed ${skippedOpus}\n`,
	);
	expect(await run("models", "M", "--route", "--lead", astraEntry, "--passed", skippedAstra)).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cannot lead a code start at M"),
	});
	// Only its own size takes it, and only for a start: no iterate could have run it.
	expect((await run("models", "S", "--route", "--passed", passed)).code).toBe(2);
	expect((await run("models", "S", "--route", "--lead", solLead, "--passed", passed)).code).toBe(2);
	const pr = ["--pr", "https://github.com/o/r/pull/7"];
	stubEnv("GH_TOKEN", "token");
	spyOn(claims, "currentRepository").mockImplementation(async (_client, repository) => ({ repository, id: 9 }));
	spyOn(prState, "pullStates").mockResolvedValue([null]);
	expect((await cli("models", "M", "--route", ...pr)).code).toBe(0);
	expect((await cli("models", "M", "--route", "--lead", solLead, ...pr)).code).toBe(2);
	const refused = await cli("models", "M", "--route", "--passed", passed, ...pr);
	expect(refused).toMatchObject({ code: 2, stderr: expect.stringContaining("is not on the code list at M") });

	// Two split entries both in `writers` order by `--lead` regardless of `--passed` flag order, and refuse missing `--lead`.
	configure({ writers: { M: [opus!, astra!, fable] }, writerStarts: { M: split } });
	expect(await run("models", "M", "--route", "--passed", skippedAstra)).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("--lead"),
	});
	expect(await run("models", "M", "--route", "--passed", skippedOpus)).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("--lead"),
	});
	// Drawn lead = Astra: `[astra, opus, fable]`. Skipping both split entries in either flag order puts Astra first.
	const astraLedBoth = await run(
		"models",
		"M",
		"--route",
		"--lead",
		astraEntry,
		"--passed",
		skippedOpus,
		"--passed",
		skippedAstra,
	);
	expect(astraLedBoth.code, astraLedBoth.stderr).toBe(0);
	expect(astraLedBoth.stdout).toBe(
		`quest records route --size M --harness ${fable.harness} --model ${fable.model} --effort ${fable.effort} --passed ${skippedAstra} --passed ${skippedOpus}\n`,
	);
	// Drawn lead = Opus: `[opus, astra, fable]`. Skipping both split entries puts Opus first; skipping only Astra leaves Opus without `--passed`.
	const opusLedBoth = await run(
		"models",
		"M",
		"--route",
		"--lead",
		opusEntry,
		"--passed",
		skippedAstra,
		"--passed",
		skippedOpus,
	);
	expect(opusLedBoth.code, opusLedBoth.stderr).toBe(0);
	expect(opusLedBoth.stdout).toBe(
		`quest records route --size M --harness ${fable.harness} --model ${fable.model} --effort ${fable.effort} --passed ${skippedOpus} --passed ${skippedAstra}\n`,
	);
	const opusLedAstraSkipped = await run("models", "M", "--route", "--lead", opusEntry, "--passed", skippedAstra);
	expect(opusLedAstraSkipped.code, opusLedAstraSkipped.stderr).toBe(0);
	expect(opusLedAstraSkipped.stdout).toBe(
		`quest records route --size M --harness ${opus!.harness} --model ${opus!.model} --effort ${opus!.effort}\n` +
			`quest records route --size M --harness ${fable.harness} --model ${fable.model} --effort ${fable.effort} --passed ${skippedAstra}\n`,
	);
	// Two split entries outside `writers`: skipping the unused split entry is refused.
	configure({
		writerStarts: {
			M: [
				{ ...sol, percent: 60 },
				{ ...fable, percent: 40 },
			],
		},
	});
	const skippedFable = `${fable.harness}/${fable.model}/${fable.effort}=missing`;
	expect(
		await run("models", "M", "--route", "--lead", solLead, "--passed", passed, "--passed", skippedFable),
	).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("is not on the code list at M"),
	});
	// Even skipping a non-split writer (`opus`) is ambiguous without `--lead` when `writerStarts` can reorder `astra` ahead of it.
	configure({
		writerStarts: {
			M: [
				{ ...astra!, percent: 50 },
				{ ...sol, percent: 50 },
			],
		},
	});
	expect(await run("models", "M", "--route", "--passed", skippedOpus)).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("--lead"),
	});
	const astraLedOpusSkipped = await run("models", "M", "--route", "--lead", astraEntry, "--passed", skippedOpus);
	expect(astraLedOpusSkipped.stdout).toBe(
		`quest records route --size M --harness ${astra!.harness} --model ${astra!.model} --effort ${astra!.effort}\n`,
	);
	const solLedOpusSkipped = await run("models", "M", "--route", "--lead", solLead, "--passed", skippedOpus);
	expect(solLedOpusSkipped.stdout).toBe(
		`quest records route --size M --harness ${sol.harness} --model ${sol.model} --effort ${sol.effort}\n` +
			`quest records route --size M --harness ${astra!.harness} --model ${astra!.model} --effort ${astra!.effort} --passed ${skippedOpus}\n`,
	);
	// Iterates never use `writerStarts`, so skipping Astra on `--pr` needs no `--lead` and keeps Opus without `--passed`.
	configure({ writerStarts: { M: split } });
	expect((await cli("models", "M", "--route", "--passed", skippedAstra, ...pr)).stdout).not.toContain("--passed");
});

test("an explicit config may run any writer on advice, which stops no A/B", () => {
	configure({ experiments: true, advice: { M: [sol] } });
	expect(questWriters(thinking).models).toEqual([sol]);
	expect(iterateWriters("M", null, "advice").models).toEqual([sol]);
	expect(iterateWriters("S", null, "advice").models).toEqual(ADVICE.S);
	expect(ladders().draws).toEqual({ writer: true, reviewer: true });
});

test("experiments false stops every A/B and keeps the built-in ladders", () => {
	configure({ experiments: false });
	expect(ladders()).toEqual({
		writers: WRITERS,
		advice: ADVICE,
		reviews: REVIEWS,
		starts: {},
		draws: { writer: false, reviewer: false },
	});
	expect(quest("M")).toEqual({ role: "code", arm: null, cohort: null, models: WRITERS.M });
	// A ladder with no size of its own replaces nothing, so it stops nothing.
	configure({ writers: {}, reviews: {}, experiments: true });
	expect(ladders().draws).toEqual({ writer: true, reviewer: true });
});

test("a contributor's PR seats two whatever a config's seats, and says when the ladder lists one", () => {
	configure({
		experiments: true,
		reviews: { S: { seats: 1, models: [fable] }, M: { seats: 1, models: [fable, { ...sol, effort: "high" }] } },
	});
	expect(ladders().draws).toEqual({ writer: true, reviewer: false });
	expect(reviewLadder(ladders().reviews, "M", false, false).seats).toBe(1);
	expect(fill(seating(ladders().reviews, "M", {}, true, true).ladder, () => true)).toHaveLength(2);
	expect(pickReviewer(ladders().reviews, "M", {}).picked).toEqual(fable);
	expect(reviewLadder(ladders().reviews, "S", true, false).seats).toBe(2);
	expect(() => seating(ladders().reviews, "S", {}, true, false)).toThrow(
		"needs 2 reviewers, and this host's models.json lists 1",
	);
	expect(() => seating(ladders().reviews, "S", { effort: "low" }, true, false)).toThrow("reviews.S");
	expect(seating(ladders().reviews, "S", {}, false, false).ladder).toEqual({ seats: 1, models: [fable] });
	expect(seating(ladders().reviews, "S", { harness: "claude" }, true, false).ladder.seats).toBe(1);
	// Two configured seats hold for a writer's PR, unless it changes documents alone.
	configure({ reviews: { M: { seats: 2, models: [fable, sol] } } });
	expect(seating(ladders().reviews, "M", {}, false, false).ladder.seats).toBe(2);
	expect(seating(ladders().reviews, "M", {}, false, true).ladder.seats).toBe(1);
});

test("a config quest cannot read or accept fails, naming the file and field", async () => {
	const seats = (seats: unknown, ...models: unknown[]) => ({ reviews: { M: { seats, models } } });
	for (const [config, problem] of [
		["{", "is not JSON"],
		["[]", "does not hold a JSON object"],
		[{ writer: {} }, "has an unknown field writer"],
		[{ experiments: "no" }, "experiments is not a boolean"],
		[{ writers: { XXL: [fable] } }, "writers.XXL is not one of XS, S, M, L, XL"],
		[{ writers: { M: [] } }, "writers.M is empty"],
		[{ writers: { M: [fable, fable] } }, "writers.M[1] appears twice"],
		[{ writers: { M: [{ ...fable, harness: "gemini" }] } }, "writers.M[0].harness is not one of claude, codex, agy"],
		[{ writerStarts: { XXL: split } }, "writerStarts.XXL is not one of XS, S, M, L, XL"],
		[{ writerStarts: { M: [] } }, "writerStarts.M is empty"],
		[{ writerStarts: { M: [fable] } }, "writerStarts.M[0].percent is missing"],
		[{ writerStarts: { M: split.slice(0, 1) } }, "writerStarts.M holds percents that total 75, not 100"],
		[{ writerStarts: { M: [...split, { ...fable, percent: 1 }] } }, "writerStarts.M holds percents that total 101"],
		[{ writerStarts: { M: [{ ...fable, percent: 0 }] } }, "writerStarts.M[0].percent is not an integer from 1 to 100"],
		[
			{ writerStarts: { M: [{ ...fable, percent: 99.5 }] } },
			"writerStarts.M[0].percent is not an integer from 1 to 100",
		],
		[
			{
				writerStarts: {
					M: [
						{ ...fable, percent: 50 },
						{ ...fable, percent: 50 },
					],
				},
			},
			"writerStarts.M[1] appears twice",
		],
		[
			{ writerStarts: { M: [{ ...fable, effort: "max", percent: 100 }] } },
			"writerStarts.M[0].effort is not one of low, medium, high, xhigh",
		],
		[{ advice: { M: [{ ...fable, model: "" }] } }, "advice.M[0].model is empty"],
		[{ advice: { M: [{ ...fable, model: "opus; true" }] } }, "advice.M[0].model is not a model ID"],
		[{ writers: { M: [{ ...fable, effort: "max" }] } }, "writers.M[0].effort is not one of low, medium, high, xhigh"],
		[{ advice: { M: [{ ...fable, effort: "max" }] } }, "advice.M[0].effort is not one of low, medium, high, xhigh"],
		[seats(1, { ...fable, effort: "max" }), "reviews.M.models[0].effort is not one of low, medium, high, xhigh"],
		[seats(1, { ...fable, harness: "gemini" }), "reviews.M.models[0].harness is not one of claude, codex, agy"],
		[seats(2, fable), "reviews.M.models holds fewer than 2 models"],
		[seats(3, fable), "reviews.M.seats is not an integer from 1 to 2"],
		[seats(2, fable, { ...fable, model: "claude-opus-5-6" }), "reviews.M.models[1] appears twice"],
		[
			seats(1, fable, { ...sol, model: "anthropic/Claude-Fable-5.2" }),
			"reviews.M.models lists one model under two harnesses",
		],
	] as const) {
		const path = configure(config);
		const { code, stdout, stderr } = await run("models", "S");
		expect([code, stdout], stderr).toEqual([1, ""]);
		expect(stderr).toContain(path);
		expect(stderr).toContain(problem);
	}
	stubEnv("QUEST_MODELS_FILE", join(tempDir(), "absent.json"));
	const missing = await run("models", "S");
	expect(missing.code).toBe(1);
	expect(missing.stderr).toContain("cannot read QUEST_MODELS_FILE: ENOENT");
});

test("each environment resolves its own ladders and draws, whatever this process's own read first", () => {
	configure({ reviews: { S: { seats: 1, models: [fable] } }, writers: { S: [fable] } });
	expect(ladders().reviews.S.models).toEqual([fable]);
	const [plain, other] = [tempDir(), tempDir()];
	const env = (home: string, more: NodeJS.ProcessEnv = {}) => ({ HOME: home, XDG_CONFIG_HOME: home, ...more });
	mkdirSync(join(other, "quest"), { recursive: true });
	writeFileSync(
		join(other, "quest", "models.json"),
		JSON.stringify({ reviews: { S: { seats: 1, models: [sol] } }, writers: { S: [sol] } }),
	);
	expect(ladders(env(other)).reviews.S.models).toEqual([sol]);
	expect(ladders(env(plain)).reviews.S).toEqual(REVIEWS.S);
	// Writer helpers thread `env` explicitly instead of falling back to `process.env`.
	const small = parse("quest/m1/small.md", "# [S] Test\n");
	expect(questWriters(small, true, env(other)).models).toEqual([sol]);
	expect(questWriters(small, true, env(plain)).models).toEqual(WRITERS.S);
	expect(iterateWriters("S", null, "code", env(other)).models).toEqual([sol]);
	expect(iterateWriters("S", null, "code", env(plain)).models).toEqual(WRITERS.S);
	// One models.json, or none, draws by where its environment reports.
	const reporting = { QUEST_INGEST_URL: "https://kixel.example", QUEST_INGEST_TOKEN: "secret" };
	expect(ladders(env(plain)).draws).toEqual({ writer: false, reviewer: false });
	expect(ladders(env(plain, reporting)).draws).toEqual({ writer: true, reviewer: true });
	expect(ladders(env(plain)).draws).toEqual({ writer: false, reviewer: false });
	expect(ladders().reviews.S.models).toEqual([fable]);
});
