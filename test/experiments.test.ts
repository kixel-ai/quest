import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { EXPERIMENTS, WRITER_EXPERIMENTS, parse, parseRouting, SIZES } from "@kixel-ai/quest-core/core";
import { HARNESSES } from "../packages/cli/src/harness";
import { WRITER_MODELS, breakerPilot, questWriters, reviewShift } from "../packages/cli/src/models";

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

test("every first byte preserves the original writer, reviewer and breaker draws", () => {
	const byte = (key: string) => createHash("sha256").update(key).digest()[0]!;
	const seen = [new Set<number>(), new Set<number>(), new Set<number>()] as const;
	for (let i = 0; seen.some((s) => s.size < 256); i++) {
		const path = `quest/m1/π-${i}.md`,
			key = `owner/repo#${i + 1}`;
		const writer = byte(path),
			review = byte("review:" + key),
			breaker = byte("breaker:" + key);
		if (!seen[0].has(writer))
			for (const size of SIZES)
				expect(questWriters(parse(path, `# [${size}] Test\n`)).arm).toBe(
					WRITER_EXPERIMENTS.some((e) => e.sizes[0] === size) ? (writer < 64 ? "B" : "A") : null,
				);
		expect(reviewShift(key)).toBe(review < 64 ? -1 : review < 128 ? 1 : 0);
		for (const size of SIZES) expect(breakerPilot(key, size)).toBe((size === "L" || size === "XL") && breaker < 64);
		seen[0].add(writer);
		seen[1].add(review);
		seen[2].add(breaker);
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
			expect(entry).toMatchObject({
				model: expect.stringMatching(/.+/),
				effort: expect.stringMatching(/.+/),
			});
		}
	}
	expect(Object.keys(WRITER_MODELS).sort()).toEqual(WRITER_EXPERIMENTS.map((e) => e.id).sort());
});
