import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parse, SIZES } from "@kixel-ai/quest-core/doc";
import {
	drawExperiment,
	ENDED_EXPERIMENTS,
	EXCLUDED,
	EXPERIMENTS,
	type Experiment,
	REVIEW_M_SINGLE_OPUS,
	WRITER_EXPERIMENTS,
} from "@kixel-ai/quest-core/experiments";
import { parseRouting } from "@kixel-ai/quest-core/record";
import { HARNESSES } from "../src/review/harness";
import { questWriters, WRITER_MODELS } from "../src/review/models";

test("routing accepts independent assignments and rejects malformed maps", () => {
	const routing = {
		size: "M",
		picked: { harness: "codex", model: "astra", effort: "medium" },
		arm: null,
		cohort: null,
		passed: [],
	};
	expect(parseRouting(routing)).toEqual(routing);
	for (const experiments of [{}, { "review-shift": "down", breaker: "control" }])
		expect(parseRouting({ ...routing, experiments })).toEqual({ ...routing, experiments });
	for (const experiments of [
		null,
		[],
		1,
		"A",
		{ "": "A" },
		{ x: "" },
		{ x: 1 },
		{ x: null },
		...["__proto__", "constructor", "prototype", "toString"].map((key) => ({ [key]: "bad" })),
	])
		expect(() => parseRouting({ ...routing, experiments })).toThrow();
});

test("every first byte of its own prefixed hash decides each writer and reviewer draw", () => {
	const byte = (key: string) => createHash("sha256").update(key).digest()[0]!;
	const seen = new Map(EXPERIMENTS.map(({ id }) => [id, new Set<number>()]));
	for (let i = 0; [...seen.values()].some((s) => s.size < 256); i++) {
		const path = `quest/m1/π-${i}.md`,
			key = `owner/repo#${i + 1}`;
		for (const size of SIZES) {
			const experiment = WRITER_EXPERIMENTS.find((each) => each.sizes[0] === size);
			const writer = experiment && byte(`${experiment.id}:${path}`);
			if (experiment && seen.get(experiment.id)!.has(writer!)) continue;
			const { arm } = questWriters(parse(path, `# [${size}] Test\n`));
			expect(arm).toBe(writer === undefined ? null : writer < 64 ? "B" : "A");
			if (experiment) seen.get(experiment.id)!.add(writer!);
		}
		const review = byte(`review-m-single-opus:${key}`);
		expect(drawExperiment(REVIEW_M_SINGLE_OPUS, key)).toBe(review < 64 ? "B" : "A");
		seen.get(REVIEW_M_SINGLE_OPUS.id)!.add(review);
	}
});

test("each running experiment hashes under its own prefix, while cohorts that drew without one keep none", () => {
	const prefixes = EXPERIMENTS.map(({ hashPrefix }) => hashPrefix);
	expect(prefixes).not.toContain("");
	expect(new Set(prefixes).size).toBe(prefixes.length);
	expect(ENDED_EXPERIMENTS.filter(({ hashPrefix }) => hashPrefix === "").map(({ id }) => id)).toEqual([
		"m-opus-astra",
		"l-opus-astra",
		"xl-opus-astra",
	]);
});

test("registry partitions each byte exactly once and every writer arm resolves to a model", () => {
	const ids = [...EXPERIMENTS, ...ENDED_EXPERIMENTS].map((e) => e.id);
	expect(new Set(ids).size).toBe(ids.length);
	for (const experiment of [...EXPERIMENTS, ...ENDED_EXPERIMENTS]) {
		const names = experiment.arms.map((a) => a.arm);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toContain(experiment.control);
		expect(names).not.toContain(EXCLUDED);
		expect(experiment.arms.reduce((n, a) => n + a.share, 0)).toBe(256);
		for (const { share } of experiment.arms) expect(Number.isInteger(share) && share > 0).toBe(true);
	}
	for (const experiment of WRITER_EXPERIMENTS) {
		const models = WRITER_MODELS[experiment.id]!;
		expect(Object.keys(models).sort()).toEqual(experiment.arms.map((a) => a.arm).sort());
		for (const { arm } of experiment.arms) {
			const entry = models[arm];
			expect(HARNESSES).toContain(entry.harness);
			expect(entry.model).toMatch(/.+/);
			expect(entry.effort).toMatch(/.+/);
		}
	}
	expect(Object.keys(WRITER_MODELS).sort()).toEqual(WRITER_EXPERIMENTS.map((e) => e.id).sort());
});

test("the writer pilot runs a quarter of S to XL code quests one Opus effort lower", () => {
	const lower = { S: ["medium", "low"], M: ["medium", "low"], L: ["high", "medium"], XL: ["xhigh", "high"] } as const;
	expect(WRITER_EXPERIMENTS.flatMap((each) => each.sizes)).toEqual(["S", "M", "L", "XL"]);
	const drawn = new Set<string>();
	for (let i = 0; i < 64; i++)
		for (const size of ["S", "M", "L", "XL"] as const) {
			const path = `quest/m1/${i}.md`;
			const { arm, cohort, models } = questWriters(parse(path, `# [${size}] Test\n`));
			expect(cohort).toBe(`${size.toLowerCase()}-opus-effort-down`);
			expect(models[0]).toEqual({
				harness: "claude",
				model: "claude-opus-5-6",
				effort: lower[size][arm === "A" ? 0 : 1],
			});
			drawn.add(arm!);
			const advice = parse(path, `# [${size}] Test\n\n## Role\n\n- advice\n`);
			expect(questWriters(advice)).toMatchObject({ arm: null, cohort: null });
		}
	expect([...drawn].sort()).toEqual(["A", "B"]);
});

// The maintainer capped experiments (AGENTS.md): end the running question before asking another.
test("each surface asks at most one question at a time", () => {
	for (const surface of ["writer", "reviewer"] as const) {
		const questions = new Set(EXPERIMENTS.filter((e) => e.surface === surface).map((e) => e.question));
		expect([...questions].length, `${surface} questions: ${[...questions].join(", ")}`).toBeLessThanOrEqual(1);
	}
	expect(EXPERIMENTS.filter((e: Experiment) => e.end !== undefined)).toEqual([]);
});
