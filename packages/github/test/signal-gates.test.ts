import { expect, test } from "bun:test";
import { manualPicker, pickedHead, TAKEOVER } from "../src/signal-gates";

const HEAD = "a".repeat(40);

test("signal gate markers require the exact head and marker kind", () => {
	expect(pickedHead(`Maintainer decision: land ${HEAD}`, new Set([HEAD]), false)).toBe(true);
	expect(pickedHead(`Maintainer decision: land unreviewed ${HEAD}`, new Set([HEAD]), false)).toBe(false);
	expect(pickedHead(`Maintainer decision: land unreviewed ${HEAD}`, new Set([HEAD]), true)).toBe(true);
	expect(pickedHead(`Maintainer decision: land ${"b".repeat(40)}`, new Set([HEAD]), false)).toBe(false);
	expect(TAKEOVER.test("Maintainer decision: takeover\n\nReason")).toBe(true);
});

test("only a positively identified human with write access can enable a manual marker", async () => {
	const github = {
		request: async (path: string) => Response.json({ permission: path.includes("/writer/") ? "write" : "read" }),
	} as never;
	const picker = (actor: unknown) => manualPicker(github, { owner: "o", repo: "r" }, actor);
	expect(await picker({ login: "writer", __typename: "User" })).toBe("writer");
	for (const actor of [
		null,
		{ login: "writer" },
		{ login: "writer", __typename: "Bot" },
		{ login: "reader", __typename: "User" },
	])
		expect(await picker(actor)).toBeUndefined();
});
