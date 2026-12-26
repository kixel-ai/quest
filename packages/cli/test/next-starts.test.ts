// The quests `quest next` starts and the PRs it iterates, with their models and routing commands.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Size } from "@kixel-ai/quest-core/doc";
import * as experiments from "@kixel-ai/quest-core/experiments";
import type { NextFacts, PullState } from "../src/pr/next/gather";
import { nextLine } from "../src/pr/next/render";
import * as models from "../src/review/models";
import { routeCommand, routeLine, routeOptions } from "../src/telemetry/route-command";
import {
	check,
	DECISION,
	facts,
	type Given,
	heldDraft,
	hold,
	listed,
	plan,
	pull,
	reader,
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

/** What each of three ready quests gets beside `pulls`, and why one does not start. */
function capped(pulls: PullState[], wip: NextFacts["wip"] = facts().wip) {
	const docs = tree({ "x.md": "", "y.md": "", "z.md": "" });
	const found = plan(facts({ docs, pulls, wip, claims: [] })).filter(({ pr }) => pr === null);
	expect(found.map(({ quest }) => quest)).toEqual(["quest/m0/x.md", "quest/m0/y.md", "quest/m0/z.md"]);
	const waits = found.filter(({ action }) => action === "wait");
	for (const { reasons, judge } of waits) {
		expect(reasons.map(({ code }) => code)).toEqual(["wip_capped"]);
		expect(judge).toEqual([]);
	}
	return {
		starts: found.filter(({ action }) => action === "dispatch_start").length,
		why: waits[0]?.reasons[0]?.detail ?? null,
	};
}

const many = (count: number, given: Given, from = 1) =>
	Array.from({ length: count }, (_, index) => pull({ branch: "feat/x", ...given }, from + index));
const DRAFT = { draft: true, sweep: { draft: true } };

test("PRs waiting on the maintainer stop every start at the cap", () => {
	const asking = waits(DECISION);
	expect(capped(many(4, asking))).toEqual({ starts: 3, why: null });
	expect(capped(many(5, asking))).toEqual({ starts: 0, why: "5 waiting PRs >= cap 5" });
	const mixed = [...many(3, asking), ...many(2, { afkUnsure: 1 }, 4), heldDraft(asking, 6)];
	expect(capped([...mixed, heldDraft({ sweep: { afkUnsure: 2 } }, 7)])).toEqual({
		starts: 0,
		why: "7 waiting PRs >= cap 5",
	});
	expect(capped(many(2, asking), { maxWaitingPrs: 2, maxOpenDrafts: 0 }).starts).toBe(0);
	expect(capped(many(9, asking), { maxWaitingPrs: 0, maxOpenDrafts: 15 }).starts).toBe(3);
	expect(capped(many(9, asking), null).starts).toBe(3);
	// An outside wait, a reviewer outage, a queued PR, and one closed since the sweep need nothing from the maintainer.
	expect(capped(many(9, waits("- o/r: #1 lands"))).starts).toBe(3);
	expect(capped(many(9, waits("- Maintainer: `quest review` exited 3, a usage limit"))).starts).toBe(3);
	expect(capped(many(9, { ...asking, sweep: { inMergeQueue: true } })).starts).toBe(3);
	expect(capped(many(9, { ...asking, state: "closed" })).starts).toBe(3);
});

test("open drafts leave room only for the starts that fit under the cap", () => {
	expect(capped(many(12, DRAFT))).toEqual({ starts: 3, why: null });
	expect(capped(many(13, DRAFT))).toEqual({ starts: 2, why: "13 open drafts + 2 listed to start >= cap 15" });
	expect(capped([...many(14, DRAFT), heldDraft({}, 15)])).toEqual({ starts: 0, why: "15 open drafts >= cap 15" });
	expect(capped(many(20, DRAFT))).toEqual({ starts: 0, why: "20 open drafts >= cap 15" });
	expect(capped(many(1, DRAFT), { maxWaitingPrs: 0, maxOpenDrafts: 2 }).starts).toBe(1);
	expect(capped(many(20, DRAFT), { maxWaitingPrs: 5, maxOpenDrafts: 0 }).starts).toBe(3);
	expect(capped(many(20, DRAFT), null).starts).toBe(3);
	expect(capped(many(20, { sweep: { draft: true, inMergeQueue: true } })).starts).toBe(3);
});

test("a contributor's PRs never use up a cap, while a writer's from a fork do", () => {
	const given = { ...waits(DECISION), afkUnsure: 1, sweep: { draft: true, afkUnsure: 1 }, from: "stranger/r" };
	expect(capped(many(20, { ...given, ...reader })).starts).toBe(3);
	expect(capped(Array.from({ length: 20 }, (_, index) => heldDraft(given, index + 1))).starts).toBe(3);
	expect(capped(many(5, { ...given, from: "writer/r" })).starts).toBe(0);
});

test("the caps change only starts", () => {
	const docs = tree({
		"x.md": "",
		"ask.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"out.md": "\n## Waiting\n\n- moq-dev/moq: a release\n",
	});
	const pulls = [
		...many(6, waits(DECISION)),
		pull({ mergeable: "conflicting" }, 7),
		pull({}, 8),
		pull({ reviewRecord: null }, 9),
	];
	const given = { docs, pulls, claims: [], waiting: listed(docs, ["quest/m0/out.md"]) };
	const free = plan(facts({ ...given, wip: null }));
	const held = plan(facts(given));
	expect(new Set(free.map(({ action }) => action))).toEqual(
		new Set(["merge_candidate", "dispatch_iterate", "dispatch_review", "ask_human", "dispatch_start"]),
	);
	const rest = free.filter(({ action }) => action !== "dispatch_start");
	expect(held.slice(0, rest.length)).toEqual(rest);
	expect(held.slice(rest.length).map(({ action, quest, judge }) => [action, quest, judge])).toEqual(
		free.filter(({ action }) => action === "dispatch_start").map(({ quest }) => ["wait", quest, []]),
	);
	expect(nextLine(held.at(-1)!)).toEndWith("\twip_capped (6 waiting PRs >= cap 5)\t-");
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
	const cohort = experiments.ENDED_EXPERIMENTS.find(({ id }) => id === "s-opus-effort-down")! as experiments.Experiment<
		"A" | "B"
	>;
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
	const [first, second, third] = models.WRITERS.M;
	const passed = [
		{ ...first!, reason: "limited" as const },
		{ ...second!, reason: "logged-out" as const },
	];
	const line = routeLine("M", third!, { role: "iterating", passed });
	const command = routeCommand().action(() => {});
	command.parse(line.split(" ").slice(3), { from: "user" });
	expect(routeOptions(command.opts(), third!.harness)).toEqual({
		routing: { size: "M", picked: third!, arm: null, cohort: null, passed },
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
		["a landing stopped by a conflict", stopped("merge_conflict"), "L", "XS"],
		["a landing stopped by a check", stopped("failed_checks"), "L", "S"],
	];
	expect(sizes.map(([name, given, quest]) => [name, iterate(given, quest).size])).toEqual(
		sizes.map(([name, , , size]) => [name, size]),
	);
});

test("an iterate lists its size's models, a running arm's entry first with its cohort", () => {
	const conflict = { mergeable: "conflicting" as const };
	const plain = iterate({ ...conflict, recorded: recorded([], "B") });
	// An ended cohort's arm runs the size's own list.
	expect(plain).toMatchObject({ size: "XS", arm: null, cohort: null });
	expect(plain.models).toEqual(
		models.WRITERS.XS.map((each) => ({ ...each, routeCommand: routeLine("XS", each, { role: "iterating" }) })),
	);
	const entry = models.WRITERS.M[1]!;
	spyOn(models, "armEntry").mockReturnValue(entry);
	const armed = iterate({ ...conflict, recorded: recorded([], "B") });
	expect(armed).toMatchObject({ size: "XS", arm: "B", cohort: "m-try" });
	const [first, ...rest] = armed.models.map(({ routeCommand }) => routeCommand);
	expect(first).toBe(routeLine("XS", entry, { role: "iterating", arm: "B", cohort: "m-try" }));
	expect(rest).toEqual(
		models.WRITERS.XS.filter((each) => !models.sameEntry(each, entry)).map((each) =>
			routeLine("XS", each, { role: "iterating", arm: "B", cohort: "m-try" }),
		),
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
