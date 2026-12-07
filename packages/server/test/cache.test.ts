import { expect, test } from "bun:test";

import { Cache } from "../src/ui/cache";

test("the dashboard cache drops the oldest results past its byte bound, keeping the newest alone", async () => {
	const cache = new Cache<string>({ ttl: 60_000, bytes: 100 });
	let reads = 0;
	const fill = (bytes: number) => async () => ({ value: String(++reads), bytes });
	await cache.get("a", fill(40));
	await cache.get("b", fill(40));
	// Fits beside "b" only once "a" goes.
	await cache.get("c", fill(40));
	expect((await cache.get("a", fill(1))).value).toBe("4");
	expect((await cache.get("c", fill(1))).value).toBe("3");
	// Larger than the bound, so it is kept alone, for its continuation pages.
	const big = await cache.get("d", fill(500));
	expect(await cache.find("d", big.id)).toBe(big);
	expect((await cache.get("c", fill(1))).value).toBe("6");
});

test("a snapshot is found only by its own id while it is held", async () => {
	let now = 0;
	const cache = new Cache<string>({ ttl: 10, bytes: 1000 }, () => now);
	const first = await cache.get("k", async () => ({ value: "x", bytes: 1 }));
	expect(await cache.find("k", first.id)).toBe(first);
	expect(await cache.find("k", "other")).toBeUndefined();
	expect(await cache.find("missing", first.id)).toBeUndefined();
	// Paging keeps it.
	now = 9;
	expect(await cache.find("k", first.id)).toBe(first);
	now = 18;
	expect(await cache.find("k", first.id)).toBe(first);
	now = 28;
	expect(await cache.find("k", first.id)).toBeUndefined();
	const second = await cache.get("k", async () => ({ value: "y", bytes: 1 }));
	expect(second.id).not.toBe(first.id);
	expect(await cache.find("k", first.id)).toBeUndefined();
});
