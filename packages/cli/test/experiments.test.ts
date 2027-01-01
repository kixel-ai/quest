import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parse, SIZES } from "@kixel-ai/quest-core/doc";
import {
	drawExperiment,
	ENDED_EXPERIMENTS,
	EXCLUDED,
	EXPERIMENTS,
	type Experiment,
	REVIEW_OPUS_XHIGH,
	WRITER_EXPERIMENTS,
} from "@kixel-ai/quest-core/experiments";
import { parseRouting } from "@kixel-ai/quest-core/record";
import { HARNESSES } from "../src/review/harness";
import { questWriters, WRITER_MODELS, WRITERS } from "../src/review/models";
import { enableExperiments } from "./fixture";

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

test("every first byte of its own prefixed hash decides each active draw", () => {
	enableExperiments();
	const byte = (key: string) => createHash("sha256").update(key).digest()[0]!;
	const seen = new Map(EXPERIMENTS.map(({ id }) => [id, new Set<number>()]));
	for (let i = 0; [...seen.values()].some((s) => s.size < 256); i++) {
		const path = `quest/m1/π-${i}.md`;
		for (const size of SIZES) {
			const experiment = WRITER_EXPERIMENTS.find((each) => each.sizes[0] === size);
			const writer = experiment && byte(`${experiment.id}:${path}`);
			if (experiment && seen.get(experiment.id)!.has(writer!)) continue;
			const { arm } = questWriters(parse(path, `# [${size}] Test\n`));
			expect(arm).toBe(writer === undefined ? null : writer < 64 ? "B" : "A");
			if (experiment) seen.get(experiment.id)!.add(writer!);
		}
		const prKey = `acme/widget#${i}`;
		const revByte = byte(`${REVIEW_OPUS_XHIGH.id}:${prKey}`);
		if (!seen.get(REVIEW_OPUS_XHIGH.id)!.has(revByte)) {
			expect(drawExperiment(REVIEW_OPUS_XHIGH, prKey)).toBe(revByte < 64 ? "B" : "A");
			seen.get(REVIEW_OPUS_XHIGH.id)!.add(revByte);
		}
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

test("opus-xhigh enrolls M-XL in a 75/25 Opus high/xhigh split and leaves XS, S, and advice out", () => {
	enableExperiments();
	expect(WRITER_EXPERIMENTS.map(({ id }) => id)).toEqual(["m-opus-xhigh", "l-opus-xhigh", "xl-opus-xhigh"]);
	expect(questWriters(parse("quest/m1/xs.md", "# [XS] Test\n"))).toMatchObject({ arm: null, cohort: null });
	expect(questWriters(parse("quest/m1/s.md", "# [S] Test\n"))).toMatchObject({ arm: null, cohort: null });
	expect(questWriters(parse("quest/m1/adv.md", "# [M] Test\n\n## Role\n\n- advice\n"))).toMatchObject({
		role: "advice",
		arm: null,
		cohort: null,
	});
	// Find one path for each arm at M and verify its leading writer and fallback order.
	let seenA = false;
	let seenB = false;
	for (let i = 0; !(seenA && seenB); i++) {
		const drawn = questWriters(parse(`quest/m1/m-${i}.md`, "# [M] Test\n"));
		expect(drawn.cohort).toBe("m-opus-xhigh");
		if (drawn.arm === "A") {
			seenA = true;
			expect(drawn.models).toEqual(WRITERS.M);
		} else {
			seenB = true;
			expect(drawn.models).toEqual([{ harness: "claude", model: "claude-opus-5-6", effort: "xhigh" }, ...WRITERS.M]);
		}
	}
});

// The maintainer capped experiments (AGENTS.md): end the running question before asking another.
test("each surface asks at most one question at a time", () => {
	for (const surface of ["writer", "reviewer"] as const) {
		const questions = new Set(EXPERIMENTS.filter((e) => e.surface === surface).map((e) => e.question));
		expect([...questions].length, `${surface} questions: ${[...questions].join(", ")}`).toBeLessThanOrEqual(1);
	}
	expect(EXPERIMENTS.filter((e: Experiment) => e.end !== undefined)).toEqual([]);
	expect(ENDED_EXPERIMENTS.find(({ id }) => id === "review-m-single-opus")).toMatchObject({ end: "2026-12-27" });
	expect(ENDED_EXPERIMENTS.find(({ id }) => id === "review-opus-medium")).toMatchObject({ end: "2027-01-01" });
	for (const id of ["s-astra-opus", "m-astra-opus", "l-astra-opus", "xl-astra-opus"])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2026-12-27" });
	for (const id of ["s-astra-opus-base", "m-astra-opus-base", "l-astra-opus-base", "xl-astra-opus-base"])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2026-12-28" });
	for (const id of [
		"s-astra-high-opus-base",
		"m-astra-high-opus-base",
		"l-astra-high-opus-base",
		"xl-astra-high-opus-base",
	])
		expect(ENDED_EXPERIMENTS.find((e) => e.id === id)).toMatchObject({ end: "2027-01-01" });
	expect(EXPERIMENTS.find(({ id }) => id === "review-opus-xhigh")).toEqual(REVIEW_OPUS_XHIGH);
});
