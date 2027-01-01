// `quest models`: the ranked lists and the routing commands it prints.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import * as claims from "../src/pr/claims";
import * as models from "../src/review/models";
import { ADVICE, REVIEWS, WRITERS } from "../src/review/models";
import * as prState from "../src/telemetry/pr-state";
import { cli as run2 } from "./claim-fakes";
import { enableExperiments, run, Tree } from "./fixture";

afterEach(() => {
	mock.restore();
	unstubAllEnvs();
});

test("the advice ladder never routes to Codex/Astra", () => {
	for (const entry of Object.values(ADVICE).flat()) {
		expect(entry.harness).not.toBe("codex");
		expect(entry.model).not.toMatch(/astra/i);
	}
});

test("the built-in writer ladder never routes to Antigravity/Neon", () => {
	for (const entry of Object.values(WRITERS).flat()) {
		expect(entry.harness).not.toBe("agy");
		expect(entry.model).not.toMatch(/neon/i);
	}
});

test("models --route prints each entry's routing command, dropping and naming those passed", async () => {
	const tree = Tree.baseline();
	const [first, second] = WRITERS.M.map(
		({ harness, model, effort }) =>
			`quest records route --size M --harness ${harness} --model ${model} --effort ${effort}`,
	);
	expect((await tree.run("models", "M", "--route")).stdout).toBe(`${first}\n${second}\n`);
	const passed = (at: number, reason: string) => {
		const { harness, model, effort } = WRITERS.M[at]!;
		return ["--passed", `${harness}/${model}/${effort}=${reason}`];
	};
	const afterFirst = await tree.run("models", "M", "--route", ...passed(0, "missing"));
	expect(afterFirst.stdout).toBe(`${[second, ...passed(0, "missing")].join(" ")}\n`);
	// Passing the second entry leaves only the first, with no --passed flag carried onto an entry ranked above it.
	const lower = await tree.run("models", "M", "--route", "--json", ...passed(1, "limited"));
	expect(JSON.parse(lower.stdout)).toEqual([{ ...WRITERS.M[0], routeCommand: first }]);
	// Rank order on a 3-entry ladder (review), whatever order --passed flags are given in.
	const [r0, , r2] = REVIEWS.M.models.map(
		({ harness, model, effort }) =>
			`quest records route --size M --harness ${harness} --model ${model} --effort ${effort}`,
	);
	const rPassed = (at: number, reason: string) => {
		const { harness, model, effort } = REVIEWS.M.models[at]!;
		return ["--passed", `${harness}/${model}/${effort}=${reason}`];
	};
	const both = await tree.run(
		"models",
		"M",
		"--role",
		"review",
		"--route",
		...rPassed(1, "limited"),
		...rPassed(0, "missing"),
	);
	expect(both.stdout).toBe(`${[r2, ...rPassed(0, "missing"), ...rPassed(1, "limited")].join(" ")}\n`);
	const reviewLower = await tree.run("models", "M", "--role", "review", "--route", "--json", ...rPassed(1, "limited"));
	expect(JSON.parse(reviewLower.stdout)).toEqual([
		{ ...REVIEWS.M.models[0], routeCommand: r0 },
		{ ...REVIEWS.M.models[2], routeCommand: [r2, ...rPassed(1, "limited")].join(" ") },
	]);
	for (const args of [
		passed(0, "limited"),
		["--route", ...passed(0, "tired")],
		["--route", "--passed", "codex/gpt-6.3-astra/low=limited"],
	])
		expect((await tree.run("models", "M", ...args)).code).toBe(2);
});

test("models --pr ranks the size's writers for an iterate, keeping a running cohort's arm for attribution", async () => {
	enableExperiments();
	const url = "https://github.com/o/r/pull/7";
	stubEnv("GH_TOKEN", "token");
	spyOn(claims, "currentRepository").mockImplementation(async (_client, repository) => ({ repository, id: 9 }));
	const none = { models: [], arm: null, cohort: null };
	const read = spyOn(prState, "pullStates").mockImplementation(async () => [
		{ writers: none, progress: null as never },
	]);
	const list = (await run2("models", "S", "--pr", url)).stdout;
	expect(list).toBe((await run("models", "S")).stdout);
	expect(read.mock.calls[0]![0]).toEqual([{ repositoryId: 9, number: 7 }]);
	// Without a record, the size's list stands.
	read.mockImplementation(async () => [null]);
	expect(await run2("models", "S", "--pr", url)).toEqual({ code: 0, stdout: list, stderr: "" });

	const entry = WRITERS.L[1]!;
	spyOn(models, "armEntry").mockReturnValue(entry);
	read.mockImplementation(async () => [{ writers: { ...none, arm: "B", cohort: "m-try" }, progress: null as never }]);
	const [first, second] = (await run2("models", "S", "--pr", url)).stdout.split("\n");
	const [top, backup] = WRITERS.S;
	expect(first).toBe([top!.harness, top!.model, top!.effort, "B", "m-try"].join("\t"));
	expect(second).toBe([backup!.harness, backup!.model, backup!.effort, "B", "m-try"].join("\t"));
	const routed = JSON.parse((await run2("models", "S", "--pr", url, "--route", "--json")).stdout);
	expect(routed[0]).toMatchObject({ ...top, arm: "B", cohort: "m-try" });
	expect(routed[0].routeCommand).toEndWith("--role iterating --arm B --cohort m-try");
	expect(routed[1]).toMatchObject({ ...backup, arm: "B", cohort: "m-try" });
	expect(routed[1].routeCommand).toEndWith("--role iterating --arm B --cohort m-try");
	// The PR stays in the arm it drew when the leading iterate entry is passed over.
	const passed = `${top!.harness}/${top!.model}/${top!.effort}=limited`;
	const [next] = (await run2("models", "S", "--pr", url, "--route", "--passed", passed)).stdout.split("\n");
	expect(next).toEndWith(`--role iterating --arm B --cohort m-try --passed ${passed}`);
	// An advice PR iterate uses the advice ladder with no arm, never Codex/Astra.
	const adviceIterate = JSON.parse(
		(await run2("models", "M", "--role", "advice", "--pr", url, "--route", "--json")).stdout,
	);
	expect(adviceIterate).toEqual(
		ADVICE.M.map((each) => ({
			...each,
			routeCommand: `quest records route --size M --harness ${each.harness} --model ${each.model} --effort ${each.effort} --role iterating`,
		})),
	);
	for (const flags of [
		["--arm", "A", "--cohort", "x"],
		["--role", "review"],
	])
		expect((await run2("models", "S", "--pr", url, ...flags)).code).toBe(2);
});

test("models ranks each role's list and rejects ended writer cohorts", async () => {
	const tree = Tree.baseline();
	expect(await tree.run("models", "XS")).toEqual({
		code: 0,
		stdout: "claude\tclaude-opus-5-6\tmedium\ncodex\tgpt-6.3-astra\tmedium\n",
		stderr: "",
	});
	expect((await tree.run("models", "S")).stdout).toBe("claude\tclaude-opus-5-6\thigh\ncodex\tgpt-6.3-astra\thigh\n");
	expect(JSON.parse((await tree.run("models", "M", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "L", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
	]);
	expect(JSON.parse((await tree.run("models", "XL", "--json")).stdout)).toEqual([
		{ harness: "claude", model: "claude-opus-5-6", effort: "high" },
		{ harness: "codex", model: "gpt-6.3-astra", effort: "high" },
	]);
	expect((await tree.run("models", "XXL")).code).toBe(2);
	expect(JSON.parse((await tree.run("models", "XL", "--role", "review", "--json")).stdout)).toEqual(REVIEWS.XL.models);
	expect(JSON.parse((await tree.run("models", "S", "--role", "advice", "--json")).stdout)).toEqual(ADVICE.S);
	expect(JSON.parse((await tree.run("models", "M", "--role", "advice", "--json")).stdout)).toEqual(ADVICE.M);
	expect((await tree.run("models", "L", "--role", "review", "--arm", "A", "--cohort", "l-opus-astra")).code).toBe(2);
	expect((await tree.run("models", "M", "--role", "advice", "--arm", "A", "--cohort", "m-opus-astra")).code).toBe(2);
	expect((await tree.run("models", "M", "--role", "bogus")).code).toBe(2);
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
	expect(await arm("M", "B", "m-astra-opus")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-astra-opus has ended"),
	});
	expect(await arm("M", "B", "m-astra-opus-base")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-astra-opus-base has ended"),
	});
	expect(await arm("M", "B", "m-astra-high-opus-base")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-astra-high-opus-base has ended"),
	});
	expect(await arm("M", "B", "m-opus-xhigh")).toMatchObject({
		code: 2,
		stderr: expect.stringContaining("cohort m-opus-xhigh has ended"),
	});
	for (const name of ["A", "B"])
		expect(await arm("M", name, "m-astra-high-opus-high")).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("cohort m-astra-high-opus-high has ended, no writer A/B is running"),
		});
	// A running cohort's arm prints its entry alone.
	const running = spyOn(models, "armEntry").mockReturnValue(WRITERS.M[1]!);
	expect(await run2("models", "M", "--arm", "B", "--cohort", "m-try")).toEqual({
		code: 0,
		stdout: "codex\tgpt-6.3-astra\thigh\n",
		stderr: "",
	});
	running.mockRestore();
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
