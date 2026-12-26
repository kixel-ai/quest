import { expect, test } from "bun:test";
import { limiter, pool } from "../src/shared/limits";

test("a pool runs its limit at once in order, and a failure frees its slot", async () => {
	const run = pool(2);
	const started: number[] = [];
	const held = Array.from({ length: 5 }, () => Promise.withResolvers<number>());
	const results = held.map(({ promise }, i) =>
		run(() => {
			started.push(i);
			return promise;
		}),
	);
	expect(started).toEqual([0, 1]);
	held[1]!.reject(new Error("failed"));
	await expect(results[1]).rejects.toThrow("failed");
	expect(started).toEqual([0, 1, 2]);
	for (const [i, { resolve }] of held.entries()) resolve(i);
	expect(await Promise.all([0, 2, 3, 4].map((i) => results[i]))).toEqual([0, 2, 3, 4]);
	expect(started).toEqual([0, 1, 2, 3, 4]);
});

test("a limiter refills each key over a minute, and forgets only the least recently seen", () => {
	const allow = limiter(2, 2);
	expect([allow("a", 0), allow("a", 0), allow("a", 0)]).toEqual([true, true, false]);
	expect(allow("b", 0)).toBe(true);
	expect([allow("a", 29_999), allow("a", 30_000), allow("a", 30_000)]).toEqual([false, true, false]);
	// A clock stepping back refills nothing.
	expect(allow("a", 0)).toBe(false);
	// A third key evicts "b", the least recently seen.
	expect([allow("c", 0), allow("a", 0), allow("b", 0), allow("b", 0)]).toEqual([true, false, true, true]);
});
