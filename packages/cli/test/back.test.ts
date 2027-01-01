import { expect, test } from "bun:test";
import { back } from "../src/pr/back";
import type { NextAction } from "../src/pr/next/action";

test.each([
	{ code: "destructive_migration", detail: "migration is unread" },
	{ code: "protected_path", detail: "it changes CODEOWNERS" },
] as const)("back treats $code as a pick that is ready to hand back", (given) => {
	const action = {
		action: "ask_human",
		pr: "https://github.com/o/r/pull/1",
		quest: null,
		head: "a".repeat(40),
		idleSince: null,
		reasons: [given],
		judge: [],
		waits: [],
		hosts: null,
		afk: null,
		gates: null,
	} satisfies NextAction;
	expect(back([action], new Set(), [])).toMatchObject({ heldReady: [action], blockers: [] });
});
