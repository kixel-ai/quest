import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { removeSqliteLegacyAsides, sqliteCache } from "../src/sys/disk-cache";
import { closeSqliteCaches } from "../src/sys/sqlite-caches";
import { lockedSync } from "../src/sys/state-io";
import { onTestEnd, tempDir } from "./fixture";

const key = (index: number) => createHash("sha256").update(String(index)).digest("hex");

test("SQLite caches remove their legacy file-per-entry directory on first open", async () => {
	const root = tempDir();
	const legacy = join(root, "tasks");
	mkdirSync(legacy);
	writeFileSync(join(legacy, key(1)), JSON.stringify("old"));
	const cache = sqliteCache(
		join(root, "tasks.sqlite"),
		(value) => (typeof value === "string" ? value : undefined),
		1024,
		legacy,
	);
	onTestEnd(async () => closeSqliteCaches());
	await cache.set(key(2), "new");
	expect(await cache.get(key(2))).toBe("new");
	expect(existsSync(legacy)).toBe(false);
});

test("daily maintenance removes an interrupted legacy migration aside", () => {
	const cacheHome = tempDir();
	const aside = join(cacheHome, "quest", "tasks.removing");
	mkdirSync(aside, { recursive: true });
	writeFileSync(join(aside, key(1)), "old");
	lockedSync(join(cacheHome, "quest", "tasks.sqlite.init"), "migration", () => {
		removeSqliteLegacyAsides({ XDG_CACHE_HOME: cacheHome });
		expect(existsSync(aside)).toBe(true);
	});
	removeSqliteLegacyAsides({ XDG_CACHE_HOME: cacheHome });
	expect(existsSync(aside)).toBe(false);
});

test("a new migration replaces a stale aside while a ready cache also cleans up interrupted removal", async () => {
	const root = tempDir();
	const legacy = join(root, "tasks");
	const path = `${legacy}.sqlite`;
	const cache = sqliteCache(path, String, 1024, legacy);
	onTestEnd(async () => closeSqliteCaches());
	mkdirSync(legacy);
	for (let i = 0; i < 2; i++) {
		mkdirSync(`${legacy}.removing`);
		writeFileSync(join(`${legacy}.removing`, "old"), "data");
		await cache.set(key(i), "new");
		expect(existsSync(legacy)).toBe(false);
		expect(existsSync(`${legacy}.removing`)).toBe(false);
		cache.close?.();
	}
	expect(await cache.get(key(0))).toBe("new");
});

test("a busy SQLite cache write is dropped without failing the caller", async () => {
	const path = join(tempDir(), "tasks.sqlite");
	const cache = sqliteCache(path, (value) => (typeof value === "string" ? value : undefined), 1024);
	onTestEnd(async () => closeSqliteCaches());
	await cache.set(key(1), "kept");
	const database = new Database(path);
	try {
		database.run("BEGIN IMMEDIATE");
		await cache.set(key(2), "dropped");
		database.run("ROLLBACK");
	} finally {
		database.close();
	}
	expect(await cache.get(key(1))).toBe("kept");
}, 10_000);

test.if(process.platform !== "win32")("a SQLite cache reopens cleanly after its directory is cleared", async () => {
	const root = join(tempDir(), "cache");
	const path = join(root, "tasks.sqlite");
	const cache = sqliteCache(path, (value) => (typeof value === "string" ? value : undefined), 1024);
	onTestEnd(async () => closeSqliteCaches());
	await cache.set(key(1), "before");
	rmSync(root, { recursive: true, force: true });
	await cache.set(key(2), "after");
	expect(await cache.get(key(2))).toBe("after");
	expect(existsSync(path)).toBe(true);
	const reader = sqliteCache(path, String, 1024);
	expect(await reader.get(key(2))).toBe("after");
	expect(await cache.get(key(1))).toBeUndefined();
});
