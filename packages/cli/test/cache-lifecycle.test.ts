import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
import { gitHubDependencies } from "../src/pr/github";
import { diskResponseCache } from "../src/sys/response-cache";
import { closeSqliteCaches, openSqliteCaches } from "../src/sys/sqlite-caches";
import { onTestEnd, tempDir } from "./fixture";

beforeEach(() => onTestEnd(async () => closeSqliteCaches()));

const response = { etag: '"etag"', cachedAt: 0, headers: [], body: "body" };
const key = "a".repeat(64);
const output = { stdout: () => {}, stderr: () => {} };

test("main closes SQLite caches after synchronous and asynchronous commands", async () => {
	await diskResponseCache(join(tempDir(), "github.sqlite")).set(key, response);
	expect(openSqliteCaches.size).toBe(1);
	expect(await main(["--version"], output)).toBe(0);
	expect(openSqliteCaches.size).toBe(0);

	await diskResponseCache(join(tempDir(), "github.sqlite")).set(key, response);
	expect(openSqliteCaches.size).toBe(1);
	const pending = main(["wait", "decisions", "--timeout", "1ms"], output);
	expect(await main(["--version"], output)).toBe(0);
	expect(openSqliteCaches.size).toBe(1);
	expect(await pending).toBe(3);
	expect(openSqliteCaches.size).toBe(0);
});

test("responseCache closes the old SQLite cache when XDG_CACHE_HOME changes", async () => {
	stubEnv("GH_TOKEN", "token");
	stubEnv("XDG_CACHE_HOME", tempDir());
	await gitHubDependencies(() => {}).cache!.set(key, response);
	expect(openSqliteCaches.size).toBe(1);

	stubEnv("XDG_CACHE_HOME", tempDir());
	gitHubDependencies(() => {});
	expect(openSqliteCaches.size).toBe(0);
});
