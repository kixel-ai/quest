import { expect, test } from "bun:test";
import { back } from "../src/pr/back";
import type { NextAction } from "../src/pr/next/action";

test("back treats destructive migrations as picks that are ready to hand back", () => {
	const action = {
		action: "ask_human",
		pr: "https://github.com/o/r/pull/1",
		quest: null,
		head: "a".repeat(40),
		idleSince: null,
		reasons: [{ code: "destructive_migration", detail: "migration is unread" }],
		judge: [],
		waits: [],
		hosts: null,
		afk: null,
		gates: null,
	} satisfies NextAction;
	expect(back([action], new Set(), [])).toMatchObject({ heldReady: [action], blockers: [] });
});
