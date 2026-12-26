// `quest models`: the ranked lists and the routing commands it prints.

import { expect, test } from "bun:test";

import { REVIEWS, WRITERS } from "../src/review/models";
import { Tree } from "./fixture";

test("models --route prints each entry's routing command, dropping and naming those passed", async () => {
	const tree = Tree.baseline();
	const [first, second, third] = WRITERS.M.map(
		({ harness, model, effort }) =>
			`quest records route --size M --harness ${harness} --model ${model} --effort ${effort}`,
	);
	expect((await tree.run("models", "M", "--route")).stdout).toBe(`${first}\n${second}\n${third}\n`);
	const passed = (at: number, reason: string) => {
		const { harness, model, effort } = WRITERS.M[at]!;
		return ["--passed", `${harness}/${model}/${effort}=${reason}`];
	};
	// Rank order, whatever order they are given in.
	const both = await tree.run("models", "M", "--route", ...passed(1, "limited"), ...passed(0, "missing"));
	expect(both.stdout).toBe(`${[third, ...passed(0, "missing"), ...passed(1, "limited")].join(" ")}\n`);
	// An entry names only those ranked above it.
	const lower = await tree.run("models", "M", "--route", "--json", ...passed(1, "limited"));
	expect(JSON.parse(lower.stdout)).toEqual([
		{ ...WRITERS.M[0], routeCommand: first },
		{ ...WRITERS.M[2], routeCommand: [third, ...passed(1, "limited")].join(" ") },
	]);
	for (const args of [
		passed(0, "limited"),
		["--route", ...passed(0, "tired")],
		["--route", "--passed", "codex/gpt-6.3-astra/low=limited"],
	])
		expect((await tree.run("models", "M", ...args)).code).toBe(2);
});

test("models ranks each role's list and rejects ended writer cohorts", async () => {
	const tree = Tree.baseline();
	expect(await tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\thigh\nclaude\tclaude-opus-5-6\tlow\nagy\tgemini-4-neon\tmedium\n",
		stderr: "",
	});
	expect((await tree.run("models", "S")).stdout).toBe(
		"codex\tgpt-6.3-astra\thigh\nclaude\tclaude-opus-5-6\tmedium\nagy\tgemini-4-neon\tmedium\n",
	);
	expect(JSON.parse((await tree.run("models", "M", "--json")).stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "medium" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "L", "--json")).stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "XL", "--json")).stdout)).toEqual([
		{ harness: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
		{ harness: "claude", model: "claude-opus-5-6", effort: "xhigh" },
		{ harness: "agy", model: "gemini-4-neon", effort: "high" },
	]);
	expect((await tree.run("models", "XXL")).code).toBe(2);
	expect(JSON.parse((await tree.run("models", "XL", "--role", "review", "--json")).stdout)).toEqual(REVIEWS.XL.models);
	expect((await tree.run("models", "L", "--role", "review", "--arm", "A", "--cohort", "l-opus-astra")).code).toBe(2);
	for (const role of ["advice", "bogus"]) expect((await tree.run("models", "M", "--role", role)).code).toBe(2);
	const arm = (size: string, name: string, cohort = "m-backup-writer") =>
		tree.run("models", size, "--arm", name, "--cohort", cohort);
	expect(await arm("M", "A")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-backup-writer has ended"),
	});
	expect(await arm("M", "B", "advisor-2026-11")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort advisor-2026-11 has ended"),
	});
	expect(await arm("L", "A", "l-backup-writer")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort l-backup-writer has ended"),
	});
	expect(await arm("L", "B", "l-opus-effort-down")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort l-opus-effort-down has ended"),
	});
	expect(await tree.run("models", "S", "--arm", "B")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("together"),
	});
	expect((await arm("S", "C")).code).toBe(2);
});
