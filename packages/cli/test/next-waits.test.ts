// How `quest next` parks, asks about, and clears waits.

import { afterEach, expect, mock, test } from "bun:test";
import { parse } from "@kixel-ai/quest-core/doc";
import { nextLine } from "../src/pr/next/render";
import * as models from "../src/review/models";
import {
	DECISION,
	decide,
	facts,
	HEAD,
	hold,
	LATER,
	listed,
	OLD,
	plan,
	pull,
	stale,
	tree,
	waits,
} from "./next-fixture";

afterEach(() => {
	mock.restore();
});

test("a draft blocked for over a week is parked, unless it waits on a decision or its wait cleared", () => {
	const week = 7 * 86_400_000;
	const now = Date.parse(LATER) + week + 1;
	const ACTION = "- Maintainer (action): plug it in";
	const parks = "dispatch_iterate: stale_blocked_draft";
	expect(decide(waits(ACTION), { now })).toBe(parks);
	expect(decide(waits(ACTION), { now: now - 1 })).toBe("ask_human: maintainer_wait");
	expect(decide(waits("- Maintainer (PC): log in\n- moq-dev/moq: a release"), { now })).toBe(parks);
	expect(decide(waits("- moq-dev/moq: a release"), { now })).toBe(parks);
	expect(decide(waits(`${ACTION}\n${DECISION}`), { now })).toBe("ask_human: maintainer_wait");
	expect(decide(waits("- Maintainer: a question"), { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits("- x: y"), waits: [stale] }, { now })).toBe("dispatch_iterate: cleared_wait [wait_cleared]");
	expect(decide({ ...waits(ACTION), draft: false }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), from: "me/r" }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), branch: "feat/x" }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), parkable: false }, { now })).toBe("ask_human: maintainer_wait");
	expect(decide({ ...waits(ACTION), holds: [hold], idleReason: "held" }, { now })).toBe("wait: held");

	const parking = pull({ branch: "quest-park/m0-a-1", body: `Supersedes: #1 (head ${HEAD})`, routine: "park" }, 2);
	const actions = plan(facts({ now, pulls: [pull(waits(ACTION)), parking] }));
	expect(actions.map(({ action, pr }) => [action, pr!.at(-1)])).toEqual([
		["merge_candidate", "2"],
		["wait", "1"],
	]);
	expect(actions[1]!.reasons).toEqual([{ code: "parking", detail: parking.sweep.url }]);
	// A decision added since still asks, a wait that cleared since is verified, and a push since needs the park run again.
	const first = (draft: object) =>
		plan(facts({ now: now - 1, pulls: [pull({ ...waits(ACTION), ...draft }), parking] })).find(({ pr }) =>
			pr?.endsWith("/1"),
		)!.reasons[0]!.code;
	expect(first(waits(`${ACTION}\n${DECISION}`))).toBe("maintainer_wait");
	expect(first({ ...waits("- x: y"), waits: [stale] })).toBe("cleared_wait");
	const { body } = parking.pull;
	parking.pull.body = body.replace(HEAD, OLD);
	expect(first({})).toBe("stale_blocked_draft");
	parking.pull.body = body;
	// A park cut short leaves its own PR a draft, which only a rerun finishes. The sweep reads it as held, with no status.
	parking.sweep.draft = true;
	parking.status = null;
	expect(first({})).toBe("stale_blocked_draft");
});

test("a start this host cannot take stays a start, naming the mismatch an epic's Hosts makes too", () => {
	const docs = [
		...tree({ "mac.md": "\n## Hosts\n\n- macos\n", "any.md": "" }),
		parse("quest/m0/epic/README.md", "# Epic\n\n## Goal\n\nX.\n\n## Hosts\n\n- windows\n"),
		parse("quest/m0/epic/one.md", "# [S] One\n\n## Goal\n\nX.\n\n## Hosts\n\n- windows\n- linux\n"),
	];
	const starts = plan(facts({ docs, claims: [] })).filter((item) => item.action === "dispatch_start");
	expect(starts.map(({ quest, localHostMismatch }) => [quest, localHostMismatch])).toEqual([
		["quest/m0/any.md", null],
		["quest/m0/epic/one.md", "runs linux, not windows, as ## Hosts of quest/m0/epic/README.md requires"],
		["quest/m0/mac.md", "runs linux, not macos, as ## Hosts of quest/m0/mac.md requires"],
	]);
	expect(starts[1]!.hosts).toEqual({ os: ["windows"], arch: [], nix: false });
	expect(nextLine(starts[2]!)).toContain("; not here: runs linux, not macos");
});

test("base waits ask, wait, or start once every reference on the quest and its epics went stale", () => {
	const wait = (item: string) => `\n## Waiting\n\n${item}\n`;
	const docs = [
		...tree(
			{
				"ask.md": wait(DECISION),
				"out.md": wait("- moq-dev/moq: a release"),
				"step.md": wait("- Maintainer (action): log in"),
			},
			"M",
		),
		parse("quest/m0/epic/README.md", `# Epic\n\n## Goal\n\nAll.\n${wait("- moq-dev/moq: the API")}`),
		parse("quest/m0/epic/child.md", `# [S] Child\n\n## Goal\n\nWork.\n${wait("- moq-dev/web: the port")}`),
	];
	const of = (cleared: string[], afk = false, orchestratorDecisions = false, push = true) =>
		plan(facts({ docs, waiting: listed(docs, cleared), afk, orchestratorDecisions, push })).map((item) =>
			[item.action, item.quest, item.action === "ask_human" ? item.afk : null].filter(Boolean).join(" "),
		);
	const waited = ["wait quest/m0/epic/child.md", "wait quest/m0/out.md", "wait quest/m0/epic/README.md"];
	const asked = ["ask_human quest/m0/ask.md", "ask_human quest/m0/step.md"];
	expect(of([])).toEqual([...asked, ...waited]);
	expect(of([], true).slice(0, 2)).toEqual(["ask_human quest/m0/ask.md decide", "ask_human quest/m0/step.md hold"]);
	expect(of([], false, true).slice(0, 2)).toEqual(["decide quest/m0/ask.md", "ask_human quest/m0/step.md"]);
	expect(of([], false, true, false).slice(0, 2)).toEqual(asked);
	// The epic still holds its child.
	expect(of(["quest/m0/epic/child.md"])).toEqual([...asked, ...waited]);
	expect(of(["quest/m0/epic/child.md", "quest/m0/epic/README.md", "quest/m0/out.md"])).toEqual([
		...asked,
		"dispatch_start quest/m0/epic/child.md",
		"dispatch_start quest/m0/out.md",
		"wait quest/m0/epic/README.md",
	]);
	const [start] = plan(facts({ docs, waiting: listed(docs, ["quest/m0/out.md"]) })).filter(
		({ action }) => action === "dispatch_start",
	);
	expect(start).toMatchObject({
		cleared: true,
		arm: null,
		cohort: null,
		models: expect.arrayContaining([
			expect.objectContaining({
				routeCommand: expect.stringMatching(/ --role implementing --excluded m-astra-high-opus-high$/),
			}),
		]),
		judge: [{ gate: "wait_cleared" }],
		waits: [{ party: "moq-dev/moq" }],
	});
	// A wait the evidence pass lost never reads as cleared.
	expect(plan(facts({ docs, waiting: [] })).filter(({ action }) => action === "dispatch_start")).toEqual([]);
	// A cleared advice quest still routes on the advice ladder (Neon/Opus, never Codex/Astra).
	const adviceDocs = tree({ "out.md": "\n## Role\n\n- advice\n\n## Waiting\n\n- moq-dev/moq: release\n" }, "M");
	const [clearedAdvice] = plan(facts({ docs: adviceDocs, waiting: listed(adviceDocs, ["quest/m0/out.md"]) })).filter(
		({ action }) => action === "dispatch_start",
	);
	expect(clearedAdvice).toMatchObject({
		cleared: true,
		role: "advice",
		models: models.ADVICE.M.map((each) => expect.objectContaining(each)),
	});
});
