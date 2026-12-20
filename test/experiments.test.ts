import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	CLAUDE_ASK,
	DISPUTE_MEDIUM,
	EARLY_ADVISE,
	REVIEW_ASTRA_EFFORT,
	drawExperiment,
	EXPERIMENTS,
	WRITER_EXPERIMENTS,
	parse,
	parseRouting,
	SIZES,
} from "@kixel-ai/quest-core";
import { HARNESSES } from "../packages/cli/src/harness";
import { WRITER_MODELS, questWriters, reviewShift } from "../packages/cli/src/models";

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
	const seen = [
		new Set<number>(),
		new Set<number>(),
		new Set<number>(),
		new Set<number>(),
		new Set<number>(),
		new Set<number>(),
	] as const;
	for (let i = 0; seen.some((s) => s.size < 256); i++) {
		const path = `quest/m1/π-${i}.md`,
			key = `owner/repo#${i + 1}`;
		const writer = byte(path),
			review = byte("review:" + key);
		if (!seen[0].has(writer))
			for (const size of SIZES) {
				const { arm } = questWriters(parse(path, `# [${size}] Test\n`));
				const experiment = WRITER_EXPERIMENTS.find((each) => each.sizes[0] === size);
				const threshold = experiment?.arms.find((each) => each.arm === "B")?.share;
				expect(arm).toBe(threshold === undefined ? null : writer < threshold ? "B" : "A");
			}
		expect(reviewShift(key).shift).toBe(review < 64 ? -1 : 0);
		for (const [pilot, prefix, threshold, bytes] of [
			[CLAUDE_ASK, "claude-ask", 64, seen[2]],
			[REVIEW_ASTRA_EFFORT, "review-astra-effort", 192, seen[3]],
			[DISPUTE_MEDIUM, "dispute-medium", 192, seen[4]],
			[EARLY_ADVISE, "early-advise", 192, seen[5]],
		] as const) {
			const digest = byte(`${prefix}:${key}`);
			expect(drawExperiment(pilot, key)).toBe(digest < threshold ? "B" : "A");
			bytes.add(digest);
		}
		seen[0].add(writer);
		seen[1].add(review);
	}
});

test("registry partitions each byte exactly once and every writer arm resolves to a model", () => {
	expect(new Set(EXPERIMENTS.map((e) => e.id)).size).toBe(EXPERIMENTS.length);
	for (const experiment of EXPERIMENTS) {
		const names = experiment.arms.map((a) => a.arm);
		expect(new Set(names).size).toBe(names.length);
		expect(names).toContain(experiment.control);
		expect(experiment.arms.reduce((n, a) => n + a.share, 0)).toBe(256);
		for (const { share } of experiment.arms) expect(Number.isInteger(share) && share > 0).toBe(true);
		if (experiment.surface !== "writer") continue;
		const models = WRITER_MODELS[experiment.id];
		expect(Object.keys(models).sort()).toEqual(names.sort());
		for (const { arm } of experiment.arms) {
			const entry = models[arm];
			expect(HARNESSES).toContain(entry.harness);
			expect(entry.model).toMatch(/.+/);
			expect(entry.effort).toMatch(/.+/);
		}
	}
	expect(Object.keys(WRITER_MODELS).sort()).toEqual(WRITER_EXPERIMENTS.map((e) => e.id).sort());
});
