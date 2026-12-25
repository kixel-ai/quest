// The disk cache's size bound under concurrent writes.

import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { diskCache } from "../src/sys/disk-cache";

const key = (index: number) => createHash("sha256").update(String(index)).digest("hex");

test("a process's concurrent writes share one sum of the directory, which still bounds it", async () => {
	const dir = tempDir();
	const { readdir, rename } = fsp;
	// The directory's sum waits until every write has landed and reached its size check, so all of them overlap it.
	let resolve!: () => void;
	const landed = new Promise<void>((done) => (resolve = done));
	let renamed = 0;
	const renames = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (++renamed === 8) setTimeout(resolve, 0);
	});
	const scans = spyOn(fsp, "readdir").mockImplementation((async (path: string) => {
		if (path === dir) await landed;
		return readdir(path);
	}) as typeof readdir);
	try {
		const cache = diskCache(dir, (value) => (typeof value === "string" ? value : undefined), 1024);
		// Each entry is 102 bytes, so eight fit and the first write sums the directory.
		await Promise.all(Array.from({ length: 8 }, (_, index) => cache.set(key(index), "x".repeat(100))));
		expect(scans.mock.calls.filter(([path]) => path === dir)).toHaveLength(1);
		expect(readdirSync(dir)).toHaveLength(8);
		// Writes past the limit, the ones the shared sum may have missed included, evict down below it.
		for (let index = 8; index < 12; index++) await cache.set(key(index), "x".repeat(100));
		const total = readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);
		expect(total).toBeLessThanOrEqual(1024);
		expect(await cache.get(key(11))).toBe("x".repeat(100));
	} finally {
		scans.mockRestore();
		renames.mockRestore();
	}
});
