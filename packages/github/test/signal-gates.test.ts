import { expect, test } from "bun:test";
import { pickedHead, TAKEOVER } from "../src/signal-gates";

const HEAD = "a".repeat(40);

test("signal gate markers require the exact head and marker kind", () => {
	expect(pickedHead(`Maintainer decision: land ${HEAD}`, new Set([HEAD]), false)).toBe(true);
	expect(pickedHead(`Maintainer decision: land unreviewed ${HEAD}`, new Set([HEAD]), false)).toBe(false);
	expect(pickedHead(`Maintainer decision: land unreviewed ${HEAD}`, new Set([HEAD]), true)).toBe(true);
	expect(pickedHead(`Maintainer decision: land ${"b".repeat(40)}`, new Set([HEAD]), false)).toBe(false);
	expect(TAKEOVER.test("Maintainer decision: takeover\n\nReason")).toBe(true);
});
