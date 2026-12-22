import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	CLAUDE_ASK,
	drawExperiment,
	ENDED_EXPERIMENTS,
	EXPERIMENTS,
	type Experiment,
	WRITER_EXPERIMENTS,
	parse,
	parseRouting,
	SIZES,
} from "@kixel-ai/quest-core";
import { HARNESSES } from "../packages/cli/src/harness";
import { WRITER_MODELS, questWriters } from "../packages/cli/src/models";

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

test("every first byte preserves the original writer and reviewer draws", () => {
	const byte = (key: string) => createHash("sha256").update(key).digest()[0]!;
	const seen = [new Set<number>(), new Set<number>()] as const;
	for (let i = 0; seen.some((s) => s.size < 256); i++) {
		const path = `quest/m1/π-${i}.md`,
			key = `owner/repo#${i + 1}`;
		const writer = byte(path),
			review = byte(`claude-ask:${key}`);
		if (!seen[0].has(writer))
			for (const size of SIZES) {
				const { arm } = questWriters(parse(path, `# [${size}] Test\n`));
				const experiment = WRITER_EXPERIMENTS.find((each) => each.sizes[0] === size);
				const threshold = experiment?.arms.find((each) => each.arm === "B")?.share;
				expect(arm).toBe(threshold === undefined ? null : writer < threshold ? "B" : "A");
			}
		expect(drawExperiment(CLAUDE_ASK, key)).toBe(review < 64 ? "B" : "A");
		seen[0].add(writer);
		seen[1].add(review);
	}
});

test("registry partitions each byte exactly once and every writer arm resolves to a model", () => {
	const ids = [...EXPERIMENTS, ...ENDED_EXPERIMENTS].map((e) => e.id);
	expect(new Set(ids).size).toBe(ids.length);
	for (const experiment of [...EXPERIMENTS, ...ENDED_EXPERIMENTS]) {
		const names = experiment.arms.map((a) => a.arm);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toContain(experiment.control);
		expect(experiment.arms.reduce((n, a) => n + a.share, 0)).toBe(256);
		for (const { share } of experiment.arms) expect(Number.isInteger(share) && share > 0).toBe(true);
		if (experiment.surface !== "writer") continue;
		const models = WRITER_MODELS[experiment.id as keyof typeof WRITER_MODELS];
		expect(Object.keys(models).sort()).toEqual(names.sort());
		for (const { arm } of experiment.arms) {
			const entry = models[arm as keyof typeof models];
			expect(HARNESSES).toContain(entry.harness);
			expect(entry.model).toMatch(/.+/);
			expect(entry.effort).toMatch(/.+/);
		}
	}
	expect(Object.keys(WRITER_MODELS).sort()).toEqual(WRITER_EXPERIMENTS.map((e) => e.id).sort());
});

// The maintainer capped experiments (AGENTS.md): end the running question before asking another.
test("each surface asks at most one question at a time", () => {
	for (const surface of ["writer", "reviewer"] as const) {
		const questions = new Set(EXPERIMENTS.filter((e) => e.surface === surface).map((e) => e.question));
		expect([...questions].length, `${surface} questions: ${[...questions].join(", ")}`).toBeLessThanOrEqual(1);
	}
	expect(EXPERIMENTS.filter((e: Experiment) => e.end !== undefined)).toEqual([]);
});
