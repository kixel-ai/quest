// The quests `quest next` starts and the PRs it iterates, with their models and routing commands.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Size } from "@kixel-ai/quest-core/doc";
import * as experiments from "@kixel-ai/quest-core/experiments";
import * as models from "../src/review/models";
import { routeCommand, routeLine, routeOptions } from "../src/telemetry/route-command";
import { enableExperiments } from "./fixture";
import {
	check,
	DECISION,
	facts,
	type Given,
	hold,
	plan,
	pull,
	recorded,
	signal,
	stale,
	starts,
	stopped,
	thread,
	tree,
	waits,
} from "./next-fixture";

afterEach(() => {
	mock.restore();
});

test("ready quests start with their models, leaving out claims and naming open PRs that edit them", () => {
	const docs = tree({
		"a.md": "",
		"b.md": "\n## Hosts\n\n- macos - Metal\n",
		"c.md": "\n## Required\n\n- [B](/quest/m0/b.md) - first\n",
	});
	const editing = pull({ branch: "quest-plan/x", files: ["quest/m0/b.md"] }, 7);
	const found = plan(facts({ docs, pulls: [editing] })).filter(({ action }) => action === "dispatch_start");
	expect(found).toHaveLength(1);
	expect(found[0]).toMatchObject({
		quest: "quest/m0/b.md",
		pr: null,
		reasons: [{ code: "ready_quest" }],
		judge: [{ gate: "implemented_elsewhere" }],
		overlaps: ["https://github.com/o/r/pull/7"],
		cleared: false,
		dependents: 1,
		size: "S",
		role: "code",
		hosts: { os: ["macos"], arch: [], nix: false },
	});
	expect((found[0] as unknown as { models: unknown[] }).models.length).toBeGreaterThan(0);
	// A tree below the top level is named by its repository path.
	const nested = pull({ files: ["app/quest/m0/b.md"] }, 7);
	expect(plan(facts({ docs, prefix: "app/", pulls: [nested] })).at(-1)).toMatchObject({ overlaps: [nested.sweep.url] });
});

test("every ready quest starts, however many PRs are drafts or wait on the maintainer", () => {
	const docs = tree({ "x.md": "", "y.md": "", "z.md": "" });
	const pulls = Array.from({ length: 40 }, (_, index) =>
		pull({ branch: "feat/x", sweep: { draft: true }, ...waits(DECISION) }, index + 1),
	);
	const found = plan(facts({ docs, pulls, claims: [] })).filter(({ pr }) => pr === null);
	expect(found.map(({ action, quest }) => [action, quest])).toEqual([
		["dispatch_start", "quest/m0/x.md"],
		["dispatch_start", "quest/m0/y.md"],
		["dispatch_start", "quest/m0/z.md"],
	]);
});

test("each entry carries the command its session records, every one with the PR's arm", () => {
	const docs = tree({ "c.md": "" });
	const listed = models.WRITERS.S;
	spyOn(models, "questWriters").mockReturnValue({ role: "code", arm: "B", cohort: "s-try", models: listed });
	expect(starts(docs)[0]!.models.map(({ routeCommand }) => routeCommand)).toEqual(
		listed.map(
			(each) =>
				`quest records route --size S --harness ${each.harness} --model ${each.model} --effort ${each.effort} --role implementing --arm B --cohort s-try`,
		),
	);
});

test("a start kept out of the writer A/B records the cohort it was kept out of on every entry", () => {
	const cohort: experiments.Experiment<"A" | "B"> = {
		id: "s-opus-effort-down",
		question: "opus-effort-down",
		surface: "writer",
		sizes: ["S"],
		control: "A",
		hashPrefix: "s-opus-effort-down",
		start: "2026-12-25",
		arms: [
			{ arm: "B", share: 64, label: "Opus 5.6 low" },
			{ arm: "A", share: 192, label: "Opus 5.6 medium" },
		],
	};
	spyOn(experiments, "writerCohort").mockImplementation((size) => (size === "S" ? cohort : undefined));
	const commands = (size: Size) =>
		starts(tree({ "c.md": "\n## Role\n\n- advice\n" }, size))[0]!.models.map(({ routeCommand }) => routeCommand);
	for (const command of commands("S")) {
		expect(command).toEndWith(" --role implementing --excluded s-opus-effort-down");
		const parsed = routeCommand().action(() => {});
		parsed.parse(command.split(" ").slice(3), { from: "user" });
		expect(routeOptions(parsed.opts(), parsed.opts().harness).routing).toMatchObject({
			arm: null,
			cohort: null,
			experiments: { "s-opus-effort-down": "excluded" },
		});
	}
	// No cohort enrolls XS.
	for (const command of commands("XS")) expect(command).toEndWith(" --role implementing");
});

test("a routing command parses back to the decision it names", () => {
	const [first, second] = models.WRITERS.M;
	const third = models.ADVICE.M[0]!;
	const passed = [
		{ ...first!, reason: "limited" as const },
		{ ...second!, reason: "logged-out" as const },
	];
	const line = routeLine("M", third, { role: "iterating", passed });
	const command = routeCommand().action(() => {});
	command.parse(line.split(" ").slice(3), { from: "user" });
	expect(routeOptions(command.opts(), third.harness)).toEqual({
		routing: { size: "M", picked: third, arm: null, cohort: null, passed },
		role: "iterating",
	});
});

/** The `dispatch_iterate` of a PR on a quest of `size`. */
function iterate(given: Given, quest: Size = "M") {
	const [item] = plan(facts({ docs: tree({ "a.md": "" }, quest), pulls: [pull(given)] }));
	if (item?.action !== "dispatch_iterate") throw new Error(`expected an iterate, got ${item?.action}`);
	return item;
}

test("an iterate is sized by the work left on its PR, never above L", () => {
	const failing = (...names: string[]) => ({ checks: { failing: names.map((name) => check(name)) } });
	const open = (...severities: ("low" | "medium" | "high")[]) => ({
		...failing("quest review"),
		reviewRecord: null,
		recorded: recorded(severities),
	});
	const ended = { holds: [hold], idleReason: "abandoned" as const };
	const sizes: [string, Given, Size, Size][] = [
		["a conflict", { mergeable: "conflicting" }, "L", "XS"],
		["an ended hold on a reviewed head", ended, "L", "XS"],
		["an ended hold on unreviewed work", { ...ended, reviewRecord: null }, "L", "L"],
		["a formatting check", failing("Format"), "L", "XS"],
		["one check", failing("Build"), "L", "S"],
		["a conflict and one check", { mergeable: "conflicting", ...failing("Build") }, "L", "S"],
		["three checks", failing("Build", "Test", "Lint"), "S", "M"],
		["two small findings", open("medium", "low"), "L", "S"],
		["three findings", open("medium", "medium", "low"), "L", "L"],
		["a high finding", open("high"), "XL", "L"],
		["a high finding on a small quest", open("high"), "XS", "M"],
		["findings nothing records", { ...failing("quest review"), reviewRecord: null }, "L", "M"],
		[
			"two threads that are also signals",
			{
				resolvesThreads: true,
				threads: [thread, { ...thread, url: `${thread.url}2` }],
				signals: [thread.url, `${thread.url}2`].map((url) => ({ ...signal, kind: "finding" as const, url })),
			},
			"L",
			"S",
		],
		["a cleared wait on a reviewed head", { ...waits("- o/r: #1 lands"), waits: [stale] }, "L", "S"],
		[
			"a cleared wait on unreviewed work",
			{ ...waits("- o/r: #1 lands"), waits: [stale], reviewRecord: null },
			"L",
			"L",
		],
		["a landing stopped by a conflict", { ...stopped("merge_conflict"), mergeable: "conflicting" }, "L", "XS"],
		["a landing stopped by a check", stopped("failed_checks"), "L", "S"],
	];
	expect(sizes.map(([name, given, quest]) => [name, iterate(given, quest).size])).toEqual(
		sizes.map(([name, , , size]) => [name, size]),
	);
});

test("an iterate lists its size's models while keeping a running cohort's arm for attribution", () => {
	enableExperiments();
	const conflict = { mergeable: "conflicting" as const };
	const plain = iterate({ ...conflict, recorded: recorded([], "B") });
	// An ended cohort's arm runs the size's own list without an arm.
	expect(plain).toMatchObject({ size: "XS", arm: null, cohort: null });
	expect(plain.models).toEqual(
		models.WRITERS.XS.map((each) => ({ ...each, routeCommand: routeLine("XS", each, { role: "iterating" }) })),
	);
	const entry = models.WRITERS.M[1]!;
	spyOn(models, "armEntry").mockReturnValue(entry);
	const armed = iterate({ ...conflict, recorded: recorded([], "B") });
	expect(armed).toMatchObject({ size: "XS", arm: "B", cohort: "m-try" });
	expect(armed.models.map(({ routeCommand }) => routeCommand)).toEqual(
		models.WRITERS.XS.map((each) => routeLine("XS", each, { role: "iterating", arm: "B", cohort: "m-try" })),
	);
	expect(iterate(conflict)).toMatchObject({ arm: null, cohort: null });
	// An iterate on an advice quest stays on the advice ladder with no arm, never Codex/Astra.
	const [adviceIterate] = plan(
		facts({
			docs: tree({ "a.md": "\n## Role\n\n- advice\n" }, "M"),
			pulls: [pull({ branch: "quest/m0/a", ...conflict, recorded: recorded([], "B") })],
		}),
	);
	expect(adviceIterate).toMatchObject({
		action: "dispatch_iterate",
		size: "XS",
		arm: null,
		cohort: null,
		models: models.ADVICE.XS.map((each) => ({ ...each, routeCommand: routeLine("XS", each, { role: "iterating" }) })),
	});
});
