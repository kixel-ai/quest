import { expect, test } from "bun:test";
import { memo } from "../src/shared/coalesce";

test("a refresh leaves the kept result readable until it lands, and drops it when it fails", async () => {
	let at = 0;
	const shared = memo<string>({ ttl: 10, max: 4, now: () => at });
	const never = () => Promise.reject(new Error("loaded again"));
	await shared.get("a", async () => "old");
	const next = Promise.withResolvers<string>();
	const refreshed = shared.refresh("a", () => next.promise);
	expect(await shared.get("a", never)).toBe("old");
	// Once the old result expires, callers wait for the refresh instead of loading beside it.
	at = 10;
	const waiting = shared.get("a", never);
	next.resolve("new");
	expect(await Promise.all([refreshed, waiting])).toEqual(["new", "new"]);
	expect(await shared.get("a", never)).toBe("new");
	await expect(shared.refresh("a", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
	expect(await shared.get("a", async () => "recovered")).toBe("recovered");
});

test("a refused result answers its waiting callers and is then loaded again", async () => {
	const shared = memo<number | null>({ ttl: 10, max: 4, keep: (result) => result !== null });
	const missing = Promise.withResolvers<null>();
	const waiting = [shared.get("a", () => missing.promise), shared.get("a", async () => 1)];
	missing.resolve(null);
	expect(await Promise.all(waiting)).toEqual([null, null]);
	expect(await shared.get("a", async () => 1)).toBe(1);
});

test("eviction drops the least recently used result without duplicating a running load", async () => {
	const shared = memo<string>({ ttl: 10, max: 2, now: () => 0 });
	const slow = Promise.withResolvers<string>();
	const first = shared.get("a", () => slow.promise);
	await shared.get("b", async () => "b");
	await shared.get("c", async () => "c");
	const second = shared.get("a", async () => "duplicate");
	expect(await shared.get("b", async () => "reloaded")).toBe("b");
	slow.resolve("late");
	expect(await Promise.all([first, second])).toEqual(["late", "late"]);
	expect(await shared.get("a", async () => "reloaded")).toBe("late");
	expect(await shared.get("b", async () => "reloaded")).toBe("b");
	expect(await shared.get("c", async () => "reloaded")).toBe("reloaded");
});
