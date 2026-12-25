import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { GITHUB_READ_TOKEN } from "@kixel-ai/quest-core";
import { GitHubReader, memoryResponseCache } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import {
	GITHUB_APP_ID_ENV,
	GITHUB_APP_KEY_ENV,
	GITHUB_READ_TOKEN_ENV,
	GITHUB_VIEWER_ENV,
	readTokenResolver,
} from "../src/pr/read-token";
import { tempDir } from "./fixture";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const { privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs1", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});

const repo = { owner: "kixel-ai", repo: "quest" };

beforeEach(() => {
	stubEnv("GH_TOKEN", "");
	stubEnv("GITHUB_TOKEN", "");
});
afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

describe("readTokenResolver", () => {
	test("prefers QUEST_GITHUB_READ_TOKEN override and passes optional QUEST_GITHUB_VIEWER", async () => {
		const resolver = readTokenResolver({
			env: {
				[GITHUB_READ_TOKEN_ENV]: "ghs_direct",
				[GITHUB_VIEWER_ENV]: "kixelated",
				XDG_CACHE_HOME: tempDir(),
			},
			fetch: (async () => {
				throw new Error("should not call fetch");
			}) as unknown as typeof fetch,
			now: () => NOW,
			warn: () => {},
		});
		expect(await resolver(repo)).toEqual({ token: "ghs_direct", viewer: "kixelated" });
	});

	test("scopes owner/repo=token entries in QUEST_GITHUB_READ_TOKEN to matching repositories", async () => {
		const resolver = readTokenResolver({
			env: {
				[GITHUB_READ_TOKEN_ENV]: "Kixel-AI/Quest=ghs_quest, moq-dev/moq=ghs_moq",
				XDG_CACHE_HOME: tempDir(),
				XDG_CONFIG_HOME: tempDir(),
			},
			fetch: (async () => {
				throw new Error("should not call fetch");
			}) as unknown as typeof fetch,
			now: () => NOW,
			warn: () => {},
		});
		expect(await resolver(repo)).toEqual({ token: "ghs_quest", viewer: undefined });
		expect(await resolver({ owner: "moq-dev", repo: "moq" })).toEqual({ token: "ghs_moq", viewer: undefined });
		expect(await resolver({ owner: "other", repo: "private" })).toBeNull();
	});

	test("mints single-repo read-only token from local App key, caches on disk, and refreshes five minutes before expiry", async () => {
		const dir = tempDir();
		const keyPath = join(dir, "app.pem");
		writeFileSync(keyPath, privateKey, { mode: 0o600 });
		let clock = NOW;
		let mints = 0;
		const requests: { path: string; body?: unknown }[] = [];
		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(input)).pathname;
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ path, body });
			if (path === "/repos/kixel-ai/quest/installation") return Response.json({ id: 99 });
			if (path === "/repos/other/uninstalled/installation") return new Response("no", { status: 404 });
			if (path === "/app/installations/99/access_tokens") {
				mints++;
				return Response.json({
					token: `ghs_app_${mints}`,
					expires_at: new Date(clock + 60 * 60_000).toISOString(),
				});
			}
			throw new Error(`unexpected ${path}`);
		}) as unknown as typeof fetch;

		const env = {
			[GITHUB_APP_ID_ENV]: "1039466",
			[GITHUB_APP_KEY_ENV]: keyPath,
			XDG_CACHE_HOME: dir,
			XDG_CONFIG_HOME: dir,
		};
		const first = readTokenResolver({ env, fetch: fakeFetch, now: () => clock, warn: () => {} });
		const cred1 = await first(repo);
		expect(cred1).toMatchObject({ token: "ghs_app_1", viewer: undefined });
		expect(cred1?.expiresAt).toBe(new Date(clock + 60 * 60_000).toISOString());
		expect(cred1?.cacheIdentity).toBe("app\x001039466\x00kixel-ai/quest");
		expect(requests).toEqual([
			{ path: "/repos/kixel-ai/quest/installation", body: undefined },
			{
				path: "/app/installations/99/access_tokens",
				body: {
					repositories: ["quest"],
					permissions: {
						actions: "read",
						checks: "read",
						contents: "read",
						issues: "read",
						pull_requests: "read",
						statuses: "read",
					},
				},
			},
		]);

		// A fresh process reuses the disk cache until five minutes before expiry.
		const second = readTokenResolver({ env, fetch: fakeFetch, now: () => clock, warn: () => {} });
		clock += 54 * 60_000;
		expect(await second(repo)).toMatchObject({
			token: "ghs_app_1",
			viewer: undefined,
			cacheIdentity: cred1?.cacheIdentity,
		});
		expect(mints).toBe(1);

		// Within five minutes of expiry, it mints anew while preserving the stable cacheIdentity.
		clock += 2 * 60_000;
		expect(await second(repo)).toMatchObject({
			token: "ghs_app_2",
			viewer: undefined,
			cacheIdentity: cred1?.cacheIdentity,
		});
		expect(mints).toBe(2);

		// A repository without the App installed returns null (falls back to personal token).
		expect(await second({ owner: "other", repo: "uninstalled" })).toBeNull();
	});

	test("falls back with a single warning when local App lookup or mint fails transiently", async () => {
		const dir = tempDir();
		const keyPath = join(dir, "app.pem");
		writeFileSync(keyPath, privateKey, { mode: 0o600 });
		let clock = NOW;
		const warnings: string[] = [];
		let lookupCalls = 0;
		const fakeFetch = (async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.pathname === "/repos/kixel-ai/quest/installation") {
				lookupCalls++;
				return new Response("upstream error", { status: 502 });
			}
			if (url.pathname === GITHUB_READ_TOKEN) {
				return Response.json({
					token: "ghs_broker_fallback",
					expiresAt: new Date(clock + 60 * 60_000).toISOString(),
					viewer: "kixelated",
				});
			}
			throw new Error(`unexpected ${url.href}`);
		}) as unknown as typeof fetch;

		const resolver = readTokenResolver({
			env: {
				[GITHUB_APP_ID_ENV]: "1039466",
				[GITHUB_APP_KEY_ENV]: keyPath,
				QUEST_INGEST_URL: "https://kixel.quest",
				QUEST_INGEST_TOKEN: "ing-1",
				XDG_CACHE_HOME: dir,
				XDG_CONFIG_HOME: dir,
			},
			fetch: fakeFetch,
			now: () => clock,
			warn: (m) => warnings.push(m),
		});
		expect(await resolver(repo)).toMatchObject({ token: "ghs_broker_fallback", viewer: "kixelated" });
		expect(warnings).toHaveLength(1);
		expect(lookupCalls).toBe(1);
		// Second call within retry backoff skips local App lookup.
		clock += 10_000;
		expect(await resolver(repo)).toMatchObject({ token: "ghs_broker_fallback", viewer: "kixelated" });
		expect(lookupCalls).toBe(1);
	});

	test("fails loudly when only one of QUEST_GITHUB_APP_ID / QUEST_GITHUB_APP_KEY is set", async () => {
		const resolver = readTokenResolver({
			env: { [GITHUB_APP_ID_ENV]: "1039466", XDG_CACHE_HOME: tempDir() },
			now: () => NOW,
			warn: () => {},
		});
		await expect(resolver(repo)).rejects.toThrow(GITHUB_APP_KEY_ENV);
	});

	test("brokers per-repository read tokens from kixel.quest, caches on disk, rotates with ingest token, and falls back cleanly", async () => {
		const dir = tempDir();
		const clock = NOW;
		let calls = 0;
		const warnings: string[] = [];
		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			expect(url.pathname).toBe(GITHUB_READ_TOKEN);
			const targetRepo = url.searchParams.get("repository");
			if (targetRepo === "external/fork") return Response.json({ error: "not admitted" }, { status: 404 });
			if (targetRepo === "broken/repo") return Response.json({ error: "down" }, { status: 503 });
			calls++;
			const auth = new Headers(init?.headers).get("authorization");
			return Response.json({
				token: `ghs_broker_${calls}_${auth === "Bearer ing-2" ? "rot" : "1"}`,
				expiresAt: new Date(clock + 60 * 60_000).toISOString(),
				viewer: "kixelated",
			});
		}) as unknown as typeof fetch;

		const env1 = {
			QUEST_INGEST_URL: "https://kixel.quest",
			QUEST_INGEST_TOKEN: "ing-1",
			XDG_CACHE_HOME: dir,
			XDG_CONFIG_HOME: dir,
		};
		const r1 = readTokenResolver({ env: env1, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		const b1 = await r1(repo);
		expect(b1).toMatchObject({ token: "ghs_broker_1_1", viewer: "kixelated" });
		expect(b1?.cacheIdentity).toBeDefined();
		expect(calls).toBe(1);

		// Fresh process hits disk cache without calling kixel.quest.
		const r2 = readTokenResolver({ env: env1, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		expect(await r2(repo)).toMatchObject({
			token: "ghs_broker_1_1",
			viewer: "kixelated",
			cacheIdentity: b1?.cacheIdentity,
		});
		expect(calls).toBe(1);

		// Rotating the ingest token invalidates the cached key and changes cacheIdentity.
		const env2 = { ...env1, QUEST_INGEST_TOKEN: "ing-2" };
		const r3 = readTokenResolver({ env: env2, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		const b2 = await r3(repo);
		expect(b2).toMatchObject({ token: "ghs_broker_2_rot", viewer: "kixelated" });
		expect(b2?.cacheIdentity).not.toBe(b1?.cacheIdentity);
		expect(calls).toBe(2);

		// 404 (unadmitted repo) falls back silently without warning; 503 warns once and falls back.
		expect(await r3({ owner: "external", repo: "fork" })).toBeNull();
		expect(warnings).toEqual([]);
		expect(await r3({ owner: "broken", repo: "repo" })).toBeNull();
		expect(warnings).toHaveLength(1);
	});

	test("GitHubReader preserves ETag 304 cache hits across rotating App tokens via stable cacheIdentity", async () => {
		let token = "ghs_hour_1";
		const cache = memoryResponseCache();
		const isolation = new Map<string, boolean>([["kixel-ai/quest", false]]);
		const ifNoneMatch: (string | null)[] = [];
		const reader = new GitHubReader({
			fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				ifNoneMatch.push(headers.get("if-none-match"));
				if (headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304 });
				return Response.json({ ok: true }, { headers: { etag: '"v1"' } });
			}) as unknown as typeof fetch,
			now: () => NOW,
			sleep: async () => {},
			readToken: async () => token,
			cacheIdentity: "ingest\0https://kixel.quest\0hash\0kixel-ai/quest",
			isolation,
			cache,
			warn: () => {},
			quota: "fail",
		});
		expect(await (await reader.request("/repos/kixel-ai/quest/branches/main")).json()).toEqual({ ok: true });
		token = "ghs_hour_2";
		expect(await (await reader.request("/repos/kixel-ai/quest/branches/main")).json()).toEqual({ ok: true });
		expect(ifNoneMatch).toEqual([null, '"v1"']);
	});

	test("quest pr view uses brokered App read token without needing GH_TOKEN", async () => {
		const dir = tempDir();
		stubEnv("QUEST_INGEST_URL", "https://kixel.quest");
		stubEnv("QUEST_INGEST_TOKEN", "ing-1");
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", dir);
		const seenTokens: string[] = [];
		stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.origin === "https://kixel.quest" && url.pathname === GITHUB_READ_TOKEN) {
				expect(url.searchParams.get("repository")).toBe("kixel-ai/quest");
				return Response.json({
					token: "ghs_scoped_read",
					expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
					viewer: "kixelated",
				});
			}
			const auth = new Headers(init?.headers).get("authorization") ?? "";
			seenTokens.push(auth);
			const { query } = JSON.parse(String(init?.body)) as { query: string };
			if (query.includes("pullRequest(number: $number)"))
				return Response.json({
					data: {
						repository: {
							pullRequest: {
								url: "https://github.com/kixel-ai/quest/pull/1",
								title: "Test PR",
								body: "Hello",
								state: "OPEN",
								isDraft: false,
								author: { login: "kixelated" },
							},
						},
					},
				});
			const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
			return Response.json({
				data: {
					repository: {
						p1: {
							headRefOid: "a".repeat(40),
							commits: { nodes: [{ commit: { oid: "a".repeat(40), committedDate: "2026-12-25T00:00:00Z" } }] },
							reviews: empty,
							reviewThreads: empty,
							comments: empty,
						},
					},
				},
			});
		});

		let stdout = "";
		let stderr = "";
		const out: Output = {
			stdout: (s) => {
				stdout += s;
			},
			stderr: (s) => {
				stderr += s;
			},
		};
		const code = await main(["pr", "view", "https://github.com/kixel-ai/quest/pull/1"], out);
		expect(stderr).toBe("");
		expect(code).toBe(0);
		expect(stdout).toContain("Test PR");
		expect(seenTokens.length).toBeGreaterThan(0);
		expect(seenTokens.every((t) => t === "Bearer ghs_scoped_read")).toBe(true);
	});
});
