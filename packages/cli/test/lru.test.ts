import { expect, test } from "bun:test";
import { Lru } from "../src/sys/lru";

test("holds its weight limit, dropping the least recently used first", () => {
	const lru = new Lru<string, string>(10, (value) => value.length);
	lru.set("a", "aaaa");
	lru.set("b", "bbbb");
	expect(lru.get("a")).toBe("aaaa");
	lru.set("c", "cccc");
	expect([lru.get("a"), lru.get("b"), lru.get("c")]).toEqual(["aaaa", undefined, "cccc"]);
	expect(lru.weight).toBe(8);
	// A replaced value stops counting, and one over the whole limit is not kept, nor the value it replaces.
	lru.set("a", "a");
	expect(lru.weight).toBe(5);
	lru.set("a", "a".repeat(11));
	expect([lru.get("a"), lru.weight]).toEqual([undefined, 4]);
});
