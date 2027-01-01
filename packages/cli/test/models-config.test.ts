// This host's models.json: what it replaces, which A/B draws it stops, and what it refuses.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { iterateWriters } from "../src/pr/writers";
import { pickReviewer, seating } from "../src/review/lineup";
import { ADVICE, fill, ladders, questWriters, REVIEWS, reviewLadder, WRITERS } from "../src/review/models";
import { run, tempDir } from "./fixture";

afterEach(unstubAllEnvs);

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
		draws: { writer: true, reviewer: true },
	});
	const arms = new Set(Array.from({ length: 64 }, (_, i) => quest("M", i).arm));
	expect(arms).toEqual(new Set(["A", "B"]));
	expect(iterateWriters("M", { arm: "B", cohort: "m-astra-high-opus-high" }).arm).toBe("B");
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
		draws: { writer: false, reviewer: true },
	});
	for (const size of SIZES)
		for (let i = 0; i < 8; i++)
			expect(quest(size, i)).toEqual({ role: "code", arm: null, cohort: null, models: ladders().writers[size] });
	// Nor does an iterate on a PR another host drew into an arm carry that arm when this host opts out.
	expect(iterateWriters("M", { arm: "B", cohort: "m-astra-high-opus-high" })).toEqual({
		arm: null,
		cohort: null,
		models: [fable, sol],
	});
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
	configure({ reviews: { S: { seats: 1, models: [fable] } } });
	expect(ladders().reviews.S.models).toEqual([fable]);
	const [plain, other] = [tempDir(), tempDir()];
	const env = (home: string, more: NodeJS.ProcessEnv = {}) => ({ HOME: home, XDG_CONFIG_HOME: home, ...more });
	mkdirSync(join(other, "quest"), { recursive: true });
	writeFileSync(join(other, "quest", "models.json"), JSON.stringify({ reviews: { S: { seats: 1, models: [sol] } } }));
	expect(ladders(env(other)).reviews.S.models).toEqual([sol]);
	expect(ladders(env(plain)).reviews.S).toEqual(REVIEWS.S);
	// One models.json, or none, draws by where its environment reports.
	const reporting = { QUEST_INGEST_URL: "https://kixel.example", QUEST_INGEST_TOKEN: "secret" };
	expect(ladders(env(plain)).draws).toEqual({ writer: false, reviewer: false });
	expect(ladders(env(plain, reporting)).draws).toEqual({ writer: true, reviewer: true });
	expect(ladders(env(plain)).draws).toEqual({ writer: false, reviewer: false });
	expect(ladders().reviews.S.models).toEqual([fable]);
});
