// The PRs `quest next` settles from the sweep alone, without a status.

import { afterEach, expect, mock, test } from "bun:test";
import type { PullFiles } from "@kixel-ai/quest-core/forge";
import type { PullState } from "../src/pr/next/gather";
import { nextLine } from "../src/pr/next/render";
import { type Routine, type RoutinePull, routine } from "../src/pr/routine";
import { AT, DECISION, decide, facts, HEAD, LATER, OLD, plan, pull, quest } from "./next-fixture";

afterEach(() => {
	mock.restore();
});

test("an unflagged Triage: pick settles an import, as it does today", () => {
	const body = "## Decisions\n\n- Triage: Plan — worth it (alternatives: Close)\n";
	expect(decide({ branch: "quest-import/x", body })).toBe("merge_candidate: gates_passed [plan_choices]");
	expect(decide({ branch: "quest-import/x", body, decisions: "pending" })).toBe("dispatch_review: decisions_pending");
	const settled = `## Review\n\n- pick: a.ts:7 needs a pick\n\n${body}- Maintainer: keep a.ts:7\n`;
	expect(decide({ branch: "quest-import/x", body: settled, decisions: "pending" })).toBe(
		"merge_candidate: gates_passed [plan_choices]",
	);
});
const PARKED = (sha: string) =>
	quest(`\n## Plan\n\nParked: parked/m0/a @ ${sha}\n\n## Waiting\n\n- moq-dev/moq: a release\n`);
const PICKED = "## Decisions\n\n- Maintainer: Plan [new](/quest/m0/new.md) as settled\n";
const GATED = quest(`\n## Waiting\n\n${DECISION}\n`);

test.each<[string, Partial<RoutinePull>, string | null, Routine | null]>([
	["an ungated quest nobody picked", {}, quest(), null],
	["a quest waiting on the maintainer's decision", {}, GATED, "plan"],
	["an imported quest waiting on the maintainer's decision", { branch: "quest-import/x" }, GATED, null],
	[
		"an imported quest waiting on the maintainer's decision even when triaged",
		{ branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") },
		GATED,
		null,
	],
	[
		"an imported quest with plain Maintainer prose even when triaged",
		{ branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") },
		quest("\n## Waiting\n\n- Maintainer: decide later\n"),
		null,
	],
	[
		"an imported unsized epic waiting on the maintainer's decision",
		{ branch: "quest-import/x", changes: added("epic/README") },
		quest(`\n## Waiting\n\n${DECISION}\n`, "Epic"),
		null,
	],
	[
		"an imported quest with a human-only action wait when triaged",
		{ branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") },
		quest("\n## Waiting\n\n- Maintainer (action): publish release\n"),
		"plan",
	],
	[
		"an imported quest with a PC action wait when triaged",
		{ branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") },
		quest("\n## Waiting\n\n- Maintainer (PC): test on hardware\n"),
		"plan",
	],
	["a quest waiting on someone else", {}, quest("\n## Waiting\n\n- moq-dev/moq: a release\n"), null],
	["a picked quest", { body: PICKED }, quest(), "plan"],
	["a triaged quest", { branch: "quest-import/x", body: PICKED.replace("Maintainer", "**Triage**") }, quest(), "plan"],
	["an agent's own pick", { body: PICKED.replace("Maintainer", "Agent") }, quest(), null],
	["a pick of another quest", { body: PICKED.replace("m0/new", "m0/new-er") }, quest(), null],
	["a pick beside an unpicked quest", { body: PICKED, changes: added("new", "other") }, quest(), null],
	["an epic that only groups quests", { changes: added("epic/README") }, quest("", "Epic"), "plan"],
	["a sized epic nobody picked", { changes: added("epic/README") }, quest("", "[S] Epic"), null],
	["a leaf without a size", {}, quest("", "New"), null],
	["an edit beside the new quest", { changes: { ...added("new"), "quest/m0/a.md": "modified" } }, GATED, null],
	["a deletion beside it", { changes: { ...added("new"), "quest/m0/a.md": "removed" } }, GATED, null],
	["a file outside the quest tree", { changes: { ...added("new"), "src/a.ts": "added" } }, GATED, null],
	["agent instructions in the quest tree", { changes: { ...added("new"), "quest/AGENTS.md": "added" } }, GATED, null],
	["another branch", { branch: "quest-run/x" }, GATED, null],
	["a tree below the top level", { prefix: "app/", changes: { "app/quest/m0/new.md": "added" } }, GATED, "plan"],
	["a quest the head lacks", {}, null, null],
])("a plan adding %s", async (_, given, text, expected) => {
	const plan = { branch: "quest-plan/x", body: "", prefix: "", changes: added("new"), ...given };
	const kind = await routine(plan, {
		texts: async (_at, paths) => new Map(paths.map((path) => [path, text])),
		draft: async () => null,
	});
	expect(kind).toBe(expected);
});

function added(...names: string[]): RoutinePull["changes"] {
	return Object.fromEntries(names.map((name) => [`quest/m0/${name}.md`, "added" as const]));
}

test.each<[string, { head?: string; base?: string; draft?: object | null } & Partial<RoutinePull>, Routine | null]>([
	["has an unreadable base", { base: ">".repeat(2000) }, null],
	["only adds a wait and the parked ref", {}, "park"],
	["schedules it", { head: quest("\nWork kept at `parked/m0/a`.\n\n## Scheduled\n\n- 2027-01-15 - later\n") }, "park"],
	["replaces an earlier wait", { base: quest("\n## Waiting\n\n- x: y\n") }, "park"],
	[
		"rewrites a line naming the ref",
		{ base: quest("\nRestore `parked/m0/a`.\n"), head: `${quest("\nDrop `parked/m0/a`.\n")}\n## Waiting\n\n- x: y\n` },
		null,
	],
	["adds a Plan that pins the draft's head", { head: PARKED(OLD) }, "park"],
	["parks again at a new head", { base: PARKED(HEAD), head: PARKED(OLD) }, "park"],
	["pins another head than it supersedes", { head: PARKED(HEAD) }, null],
	["drops where the work is kept", { base: PARKED(OLD) }, null],
	["adds a Plan of its own", { head: PARKED(OLD).replace("Parked:", "Rewrite it.\n\nParked:") }, null],
	["drops a maintainer's decision", { base: GATED }, null],
	[
		"keeps a maintainer's decision",
		{ base: GATED, head: `${GATED}\n## Scheduled\n\n- 2027-01-15 - \`parked/m0/a\`\n` },
		"park",
	],
	["adds no wait", { head: quest("\nWork kept at `parked/m0/a`.\n") }, null],
	["names no parked ref", { head: quest("\n## Waiting\n\n- moq-dev/moq: a release\n") }, null],
	["rewrites the Goal", { base: quest().replace("Work.", "Other work.") }, null],
	["names no draft", { body: "Parks it." }, null],
	["names a draft without its head", { body: "Supersedes: #9" }, null],
	["supersedes a draft that moved since", { draft: { branch: "quest/m0/a", sha: HEAD } }, null],
	["supersedes another quest's draft", { draft: { branch: "quest/m0/b", sha: OLD } }, null],
	["supersedes no open draft", { draft: null }, null],
	["edits a second file", { changes: { "quest/m0/a.md": "modified", "quest/m0/b.md": "modified" } }, null],
	["adds the quest", { changes: { "quest/m0/a.md": "added" } }, null],
	["touches a workflow", { changes: { ".github/workflows/ci.yml": "modified" } }, null],
	["is on another branch", { branch: "feat/x" }, null],
])("a parking PR that %s", async (_, given, expected) => {
	const { head, base, draft, ...rest } = {
		head: quest("\n## Waiting\n\n- moq-dev/moq: a release; work kept at `parked/m0/a`\n"),
		base: quest(),
		draft: { branch: "quest/m0/a", sha: OLD },
		branch: "quest-park/a",
		body: `Parks it.\n\nSupersedes: #9 (head ${OLD})\n`,
		prefix: "",
		changes: { "quest/m0/a.md": "modified" } as const,
		...given,
	};
	const kind = await routine(rest, {
		texts: async (at, paths) => new Map(paths.map((path) => [path, at === "head" ? head : base])),
		draft: async (number) => (number === 9 ? (draft as { branch: string; sha: string } | null) : null),
	});
	expect(kind).toBe(expected);
});

test("the sweep settles held and queued PRs without a status, and a closed PR drops out", () => {
	const bare = (sweep: Partial<PullFiles>): PullState => ({ ...pull({ sweep }), status: null });
	const of = (state: PullState) => plan(facts({ pulls: [state] })).map(nextLine);
	expect(of(bare({ inMergeQueue: true }))).toEqual(["wait\thttps://github.com/o/r/pull/1\tqueued\t-"]);
	expect(of(bare({ idleReason: "held", hold: "quest:active", holdTakenAt: AT }))).toEqual([
		`wait\thttps://github.com/o/r/pull/1\theld (quest:active since ${AT})\t-`,
	]);
	expect(of(bare({ idleReason: "held", hold: null }))[0]).toContain(`held (draft, last active ${LATER})`);
	expect(of(pull({ state: "merged" }))).toEqual([]);
});
