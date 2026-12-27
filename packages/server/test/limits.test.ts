import { expect, test } from "bun:test";
import { limiter, PoolFull, pool } from "../src/shared/limits";

test("a pool runs its limit at once in order, and a failure frees its slot", async () => {
	const run = pool(2, 3);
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

test("a full queue refuses excess work and immediately reuses an aborted waiter's place", async () => {
	const run = pool(1, 1);
	const held = Promise.withResolvers<void>();
	const running = run(() => held.promise);
	const controller = new AbortController();
	const started: string[] = [];
	const add = (key: string, signal?: AbortSignal) => run(async () => started.push(key), signal);
	const queued = add("cancelled", controller.signal);
	await expect(add("excess")).rejects.toBeInstanceOf(PoolFull);
	controller.abort(new Error("gone"));
	const next = add("next");
	await expect(queued).rejects.toThrow("gone");
	held.resolve();
	await Promise.all([running, next]);
	await expect(add("already cancelled", controller.signal)).rejects.toThrow("gone");
	await add("last");
	expect(started).toEqual(["next", "last"]);
});

test("an abort during handoff releases the acquired slot", async () => {
	const run = pool(1);
	const held = Promise.withResolvers<void>();
	const controller = new AbortController();
	const running = run(() => held.promise);
	const queued = run(async () => "unexpected", controller.signal);
	held.resolve();
	await Promise.resolve();
	controller.abort(new Error("gone"));
	await running;
	await expect(queued).rejects.toThrow("gone");
	expect(await run(async () => "done")).toBe("done");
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

test("a limiter charges a bounded batch as one atomic amount", () => {
	const allow = limiter(3);
	expect(allow("batch", 0, 2)).toBe(true);
	expect(allow("batch", 0, 2)).toBe(false);
	expect(allow("batch", 0, 1)).toBe(true);
	expect(allow("batch", 0, 1)).toBe(false);
	expect(allow("large", 0, 4)).toBe(false);
});
