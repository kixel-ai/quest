import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GitHubReader, memoryResponseCache } from "@kixel-ai/quest-github/client";
import {
	GITHUB_READ_TOKEN,
	GITHUB_READ_TOKEN_EXHAUSTED,
	GITHUB_READ_TOKEN_REJECTED,
} from "@kixel-ai/quest-protocol/ingest/github-token";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { createCli, type Output } from "../src/commands/cli";
import { main } from "../src/main";
import { gitHubDependencies } from "../src/pr/github";
import {
	GITHUB_APP_ID_ENV,
	GITHUB_APP_KEY_ENV,
	GITHUB_READ_TOKEN_ENV,
	GITHUB_VIEWER_ENV,
	readTokenResolver,
} from "../src/pr/read-token";
import { closeSqliteCaches } from "../src/sys/sqlite-caches";
import { brokerPath, coverage, ingestPath } from "../src/telemetry/tokens";
import { onTestEnd, tempDir } from "./fixture";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const { privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs1", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});

const repo = { owner: "kixel-ai", repo: "quest" };

/** A configuration directory whose `github-broker.json` holds `token`. */
function brokerConfig(token: string): string {
	const dir = tempDir();
	const path = brokerPath({ XDG_CONFIG_HOME: dir });
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify({ url: "https://kixel.quest", token }), { mode: 0o600 });
	return dir;
}

beforeEach(() => {
	stubEnv("GH_TOKEN", "");
	stubEnv("GITHUB_TOKEN", "");
	onTestEnd(async () => closeSqliteCaches());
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
		expect(await resolver.resolve(repo)).toEqual({
			token: "ghs_direct",
			source: "direct_read_token",
			viewer: "kixelated",
		});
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
		expect(await resolver.resolve(repo)).toEqual({
			token: "ghs_quest",
			source: "direct_read_token",
			viewer: undefined,
		});
		expect(await resolver.resolve({ owner: "moq-dev", repo: "moq" })).toEqual({
			token: "ghs_moq",
			source: "direct_read_token",
			viewer: undefined,
		});
		expect(await resolver.resolve({ owner: "other", repo: "private" })).toBeNull();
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
		const cred1 = await first.resolve(repo);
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
		expect(await second.resolve(repo)).toMatchObject({
			token: "ghs_app_1",
			viewer: undefined,
			cacheIdentity: cred1?.cacheIdentity,
		});
		expect(mints).toBe(1);

		// Within five minutes of expiry, it mints anew while preserving the stable cacheIdentity.
		clock += 2 * 60_000;
		expect(await second.resolve(repo)).toMatchObject({
			token: "ghs_app_2",
			viewer: undefined,
			cacheIdentity: cred1?.cacheIdentity,
		});
		expect(mints).toBe(2);

		// A repository without the App installed returns null (falls back to personal token).
		expect(await second.resolve({ owner: "other", repo: "uninstalled" })).toBeNull();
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
				XDG_CACHE_HOME: dir,
				XDG_CONFIG_HOME: brokerConfig("broker-1"),
			},
			fetch: fakeFetch,
			now: () => clock,
			warn: (m) => warnings.push(m),
		});
		expect(await resolver.resolve(repo)).toMatchObject({ token: "ghs_broker_fallback", viewer: "kixelated" });
		expect(warnings).toHaveLength(1);
		expect(lookupCalls).toBe(1);
		// Second call within retry backoff skips local App lookup.
		clock += 10_000;
		expect(await resolver.resolve(repo)).toMatchObject({ token: "ghs_broker_fallback", viewer: "kixelated" });
		expect(lookupCalls).toBe(1);
	});

	test("fails loudly when only one of QUEST_GITHUB_APP_ID / QUEST_GITHUB_APP_KEY is set", async () => {
		const resolver = readTokenResolver({
			env: { [GITHUB_APP_ID_ENV]: "1039466", XDG_CACHE_HOME: tempDir() },
			now: () => NOW,
			warn: () => {},
		});
		await expect(resolver.resolve(repo)).rejects.toThrow(GITHUB_APP_KEY_ENV);
	});

	test("brokers per-repository read tokens from kixel.quest, caches on disk, rotates with the broker token, and falls back cleanly", async () => {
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
				token: `ghs_broker_${calls}_${auth === "Bearer broker-2" ? "rot" : "1"}`,
				expiresAt: new Date(clock + 60 * 60_000).toISOString(),
				viewer: "kixelated",
			});
		}) as unknown as typeof fetch;

		const env1 = {
			XDG_CACHE_HOME: dir,
			XDG_CONFIG_HOME: brokerConfig("broker-1"),
		};
		const r1 = readTokenResolver({ env: env1, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		const b1 = await r1.resolve(repo);
		expect(b1).toMatchObject({ token: "ghs_broker_1_1", viewer: "kixelated" });
		expect(b1?.cacheIdentity).toBeDefined();
		expect(calls).toBe(1);

		// Fresh process hits disk cache without calling kixel.quest.
		const r2 = readTokenResolver({ env: env1, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		expect(await r2.resolve(repo)).toMatchObject({
			token: "ghs_broker_1_1",
			viewer: "kixelated",
			cacheIdentity: b1?.cacheIdentity,
		});
		expect(calls).toBe(1);

		// Rotating the broker token invalidates the cached key and changes cacheIdentity.
		const env2 = { ...env1, XDG_CONFIG_HOME: brokerConfig("broker-2") };
		const r3 = readTokenResolver({ env: env2, fetch: fakeFetch, now: () => clock, warn: (m) => warnings.push(m) });
		const b2 = await r3.resolve(repo);
		expect(b2).toMatchObject({ token: "ghs_broker_2_rot", viewer: "kixelated" });
		expect(b2?.cacheIdentity).not.toBe(b1?.cacheIdentity);
		expect(calls).toBe(2);

		// 404 (unadmitted repo) falls back silently without warning; 503 warns once and falls back.
		expect(await r3.resolve({ owner: "external", repo: "fork" })).toBeNull();
		expect(warnings).toEqual([]);
		expect(await r3.resolve({ owner: "broken", repo: "repo" })).toBeNull();
		expect(warnings).toEqual([
			"could not read GitHub App token from https://kixel.quest (HTTP 503: down); using personal GitHub token",
		]);
	});

	test("never sends the ingest token to the broker, and refuses a broker file others can read", async () => {
		const config = tempDir();
		const warnings: string[] = [];
		const open = () =>
			readTokenResolver({
				env: {
					QUEST_INGEST_URL: "https://kixel.quest",
					QUEST_INGEST_TOKEN: "ing-1",
					XDG_CACHE_HOME: tempDir(),
					XDG_CONFIG_HOME: config,
				},
				fetch: (async () => {
					throw new Error("unexpected request");
				}) as unknown as typeof fetch,
				now: () => NOW,
				warn: (message) => warnings.push(message),
			});
		mkdirSync(join(config, "quest"));
		const file = JSON.stringify({ url: "https://kixel.quest", token: "ing-1" });
		writeFileSync(ingestPath({ XDG_CONFIG_HOME: config }), file, { mode: 0o600 });
		expect(await open().resolve(repo)).toBeNull();
		expect(warnings).toEqual([]);
		if (process.platform === "win32") return;
		const path = brokerPath({ XDG_CONFIG_HOME: config });
		writeFileSync(path, file);
		chmodSync(path, 0o644);
		expect(await open().resolve(repo)).toBeNull();
		expect(warnings).toEqual([expect.stringContaining("is accessible by other users")]);
	});

	/** A broker serving `tokens` in turn, its last one repeatedly, recording each request's rejected-token digest. */
	function broker(tokens: string[], lifetime = 60 * 60_000) {
		const dir = tempDir();
		const config = brokerConfig("broker-1");
		const state = { clock: NOW };
		const rejected: (string | null)[] = [];
		const warnings: string[] = [];
		const open = () =>
			readTokenResolver({
				env: {
					XDG_CACHE_HOME: dir,
					XDG_CONFIG_HOME: config,
				},
				fetch: (async (input: string | URL | Request) => {
					rejected.push(new URL(String(input)).searchParams.get(GITHUB_READ_TOKEN_REJECTED));
					const token = tokens.length > 1 ? tokens.shift()! : tokens[0]!;
					if (token === "") return Response.json({ error: "not admitted" }, { status: 404 });
					const expiresAt = new Date(state.clock + lifetime).toISOString();
					return Response.json({ token, expiresAt, viewer: "kixelated" });
				}) as unknown as typeof fetch,
				now: () => state.clock,
				warn: (message) => warnings.push(message),
			});
		const files = () => readdirSync(join(dir, "quest", "github-read-tokens"));
		return { state, rejected, warnings, open, files };
	}
	test("a broker answer already inside the refresh margin backs off instead of polling on every read", async () => {
		const { state, rejected, open } = broker(["short"], 5 * 60_000);
		const resolver = open();
		for (let i = 0; i < 5; i++) expect(await resolver.resolve(repo)).toBeNull();
		expect(rejected).toHaveLength(1);
		state.clock += 60_000;
		expect(await resolver.resolve(repo)).toBeNull();
		expect(rejected).toHaveLength(2);
	});
	test.each([-15, 15, 120])("a host clock %i minutes off mints once and trusts the token its hour", async (minutes) => {
		const skew = minutes * 60_000;
		const dir = tempDir();
		const keyPath = join(dir, "app.pem");
		writeFileSync(keyPath, privateKey, { mode: 0o600 });
		let server = NOW;
		const mints = { app: 0, broker: 0 };
		const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const { pathname } = new URL(String(input));
			const headers = { date: new Date(server).toUTCString() };
			const expires = new Date(server + 60 * 60_000).toISOString();
			if (pathname === GITHUB_READ_TOKEN)
				return Response.json({ token: `broker${++mints.broker}`, expiresAt: expires, viewer: "k" }, { headers });
			// GitHub refuses a JWT from the future or one expiring over ten minutes out.
			const jwt = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			const { iat, exp } = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
			if (iat * 1000 > server || exp * 1000 > server + 10 * 60_000 || exp * 1000 <= server)
				return Response.json({ message: "bad JWT" }, { status: 401, headers });
			if (pathname.endsWith("/installation")) return Response.json({ id: 99 }, { headers });
			return Response.json({ token: `app${++mints.app}`, expires_at: expires }, { headers });
		}) as unknown as typeof fetch;
		const home = { XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir };
		for (const [kind, env] of [
			["app", { ...home, [GITHUB_APP_ID_ENV]: "1", [GITHUB_APP_KEY_ENV]: keyPath }],
			["broker", { ...home, XDG_CONFIG_HOME: brokerConfig("broker-clock") }],
		] as const) {
			server = NOW;
			const warnings: string[] = [];
			// Each resolver is a new process, which has only the disk to go by.
			const resolve = () =>
				readTokenResolver({ env, fetch: fakeFetch, now: () => server + skew, warn: (m) => warnings.push(m) }).resolve(
					repo,
				);
			expect((await resolve())?.token).toBe(`${kind}1`);
			server = NOW + 54 * 60_000;
			expect((await resolve())?.token).toBe(`${kind}1`);
			server = NOW + 56 * 60_000;
			expect((await resolve())?.token).toBe(`${kind}2`);
			expect(warnings).toEqual([]);
		}
	});

	const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

	test("a rejected token is evicted from memory and disk, and the broker is told its digest", async () => {
		const { rejected, open, files } = broker(["dead", "live"]);
		const first = open();
		expect(await first.resolve(repo)).toMatchObject({ token: "dead", source: "broker_app_fresh" });
		const second = open();
		expect(await second.resolve(repo)).toMatchObject({ token: "dead", source: "broker_app_cached" });

		second.invalidate(repo, "dead");
		expect(files()).toEqual([]);
		// Concurrent reads that all saw the 401 share one new token.
		const found = await Promise.all([second.resolve(repo), second.resolve(repo)]);
		expect(found.map((credential) => credential?.token)).toEqual(["live", "live"]);
		second.invalidate(repo, "dead");
		expect(await second.resolve(repo)).toMatchObject({ token: "live" });
		expect(rejected).toEqual([null, sha256("dead")]);

		// The first process takes the replacement from disk rather than evicting it.
		first.invalidate(repo, "dead");
		expect(await first.resolve(repo)).toMatchObject({ token: "live", source: "broker_app_cached" });
		expect(rejected).toHaveLength(2);
	});

	test("a broker that returns the rejected token again is not believed, nor its answer cached", async () => {
		const { state, rejected, warnings, open, files } = broker(["dead"]);
		const tokens = open();
		await tokens.resolve(repo);
		tokens.invalidate(repo, "dead");
		expect(await tokens.resolve(repo)).toBeNull();
		expect(await tokens.resolve(repo)).toBeNull();
		expect(files()).toEqual([]);
		expect(rejected).toHaveLength(2);
		expect(warnings).toEqual([
			"https://kixel.quest returned the read token GitHub rejected with 401; using personal GitHub token",
		]);
		state.clock += 60_000;
		await tokens.resolve(repo);
		expect(rejected).toHaveLength(3);
	});

	test("a repository the broker does not cover is asked about again after five minutes", async () => {
		const { state, open } = broker(["", "admitted"]);
		const tokens = open();
		expect(await tokens.resolve(repo)).toBeNull();
		state.clock += 5 * 60_000 - 1;
		expect(await tokens.resolve(repo)).toBeNull();
		state.clock += 1;
		expect(await tokens.resolve(repo)).toMatchObject({ token: "admitted" });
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
			cacheIdentity: () => "broker\0https://kixel.quest\0hash\0kixel-ai/quest",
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
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", brokerConfig("broker-1"));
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
			if (url.pathname === "/repos/kixel-ai/quest/collaborators/kixelated/permission")
				return Response.json({ permission: "admin" });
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

	/** Run `quest pr view` against a GitHub that accepts only `accepted`, with `broker` answering for read tokens. */
	async function view(accepted: string, broker: () => Response) {
		const seen: string[] = [];
		stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.origin === "https://kixel.quest") return broker();
			const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			seen.push(token);
			if (token !== accepted) return Response.json({ message: "Bad credentials" }, { status: 401 });
			return Response.json({ data: { repository: { pullRequest: null } } });
		});
		let stderr = "";
		const out: Output = {
			stdout: () => {},
			stderr: (text) => {
				stderr += text;
			},
		};
		await main(["pr", "view", "https://github.com/kixel-ai/quest/pull/1"], out);
		return { seen, stderr };
	}

	test("a revoked brokered token gives way to the personal one, and an explicit read token fails by name", async () => {
		const dir = tempDir();
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", brokerConfig("broker-1"));
		stubEnv("GH_TOKEN", "personal");
		const dead = () =>
			Response.json({
				token: "dead",
				expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
				viewer: "kixelated",
			});
		const fallback = await view("personal", dead);
		expect(fallback.seen.slice(0, 2)).toEqual(["dead", "personal"]);
		expect(fallback.seen.slice(1).every((token) => token === "personal")).toBe(true);
		expect(fallback.stderr).not.toContain("HTTP 401");

		const neither = await view("none", dead);
		expect(neither.stderr).toContain("Bad credentials (credential: env:GH_TOKEN)");

		stubEnv(GITHUB_READ_TOKEN_ENV, "explicit");
		const direct = await view("personal", dead);
		expect(direct.seen).toEqual(["explicit"]);
		expect(direct.stderr).toContain("(credential: direct_read_token)");
	});

	test("an exhausted brokered token evicts disk cache, reports exhausted, rotates across Apps, and falls back to personal on 429", async () => {
		const dir = tempDir();
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", brokerConfig("broker-1"));
		stubEnv("GH_TOKEN", "personal");
		const resetSeconds = Math.floor((Date.now() + 20 * 60_000) / 1000);
		const brokerTokens = ["app1", "app2"];
		const brokerQueries: (string | null)[] = [];
		const seen: string[] = [];

		stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.origin === "https://kixel.quest" && url.pathname === GITHUB_READ_TOKEN) {
				brokerQueries.push(url.searchParams.get(GITHUB_READ_TOKEN_EXHAUSTED));
				const next = brokerTokens.shift();
				if (next === undefined)
					return Response.json(
						{ error: "all apps spent", resetAt: new Date(resetSeconds * 1000).toISOString() },
						{ status: 429, headers: { "retry-after": "1200" } },
					);
				return Response.json({
					token: next,
					expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
					viewer: "kixelated",
				});
			}
			const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			seen.push(token);
			if (token === "app1" || token === "app2")
				return Response.json(
					{ errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit exceeded" }] },
					{
						status: 200,
						headers: {
							"x-ratelimit-remaining": "0",
							"x-ratelimit-reset": String(resetSeconds),
							"x-ratelimit-resource": "graphql",
						},
					},
				);
			return Response.json({ data: { repository: { pullRequest: null } } });
		});

		let stderr = "";
		const out: Output = {
			stdout: () => {},
			stderr: (text) => {
				stderr += text;
			},
		};
		await main(["pr", "view", "https://github.com/kixel-ai/quest/pull/1"], out);
		expect(seen).toEqual(["app1", "app2", "personal"]);
		expect(brokerQueries).toEqual([null, sha256("app1"), `${sha256("app1")},${sha256("app2")}`]);
		expect(stderr).toContain("are rate-limited");
		expect(stderr).not.toContain("API rate limit exceeded");
	});

	test("explicit QUEST_GITHUB_READ_TOKEN never falls back to personal even across multiple resolves after all are exhausted", async () => {
		let clock = NOW;
		const resolver = readTokenResolver({
			env: {
				[GITHUB_READ_TOKEN_ENV]: "direct1, direct2",
				XDG_CACHE_HOME: tempDir(),
				XDG_CONFIG_HOME: tempDir(),
			},
			fetch: (async () => {
				throw new Error("should not call fetch");
			}) as unknown as typeof fetch,
			now: () => clock,
			warn: () => {},
		});
		expect((await resolver.resolve(repo))?.token).toBe("direct1");
		resolver.exhaust(repo, "direct1", clock + 20 * 60_000);
		expect((await resolver.resolve(repo))?.token).toBe("direct2");
		resolver.exhaust(repo, "direct2", clock + 10 * 60_000);
		// All direct tokens are exhausted: returns the soonest-resetting explicit token instead of null.
		expect(await resolver.resolve(repo)).toMatchObject({ token: "direct2", source: "direct_read_token" });
		// After direct2's reset passes, it is cleanly healthy again.
		clock += 10 * 60_000;
		expect((await resolver.resolve(repo))?.token).toBe("direct2");
	});

	test("the personal token a read falls back to never reads the App's cached answers", async () => {
		stubEnv("XDG_CACHE_HOME", tempDir());
		stubEnv("XDG_CONFIG_HOME", brokerConfig("broker-1"));
		stubEnv("GH_TOKEN", "personal");
		stubGlobal("fetch", async (input: string | URL | Request) => {
			expect(new URL(String(input)).pathname).toBe(GITHUB_READ_TOKEN);
			const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
			return Response.json({ token: "app", expiresAt, viewer: "kixelated" });
		});
		const cli = createCli([], { stdout: () => {}, stderr: () => {} });
		const deps = await (await cli.forge()).readDeps(repo);
		const read = deps.readToken as () => Promise<string>;
		expect(await read()).toBe("app");
		expect(deps.cacheIdentity?.("app")).toStartWith("broker\0");
		deps.invalidateToken?.("app");
		expect(await read()).toBe("personal");
		expect(deps.cacheIdentity?.("personal")).toBeUndefined();
	});

	test("readDeps for quota=wait upgrades back to the broker after an initial 429 and clears expired exhaustion", async () => {
		const dir = tempDir();
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", brokerConfig("broker-wait"));
		stubEnv("GH_TOKEN", "personal");
		let broker429 = true;
		let now = NOW;
		const realNow = Date.now;
		Date.now = () => now;
		try {
			stubGlobal("fetch", async (input: string | URL | Request) => {
				const url = new URL(String(input));
				if (url.origin === "https://kixel.quest" && url.pathname === GITHUB_READ_TOKEN) {
					if (broker429)
						return Response.json(
							{ error: "spent", resetAt: new Date(now + 60_000).toISOString() },
							{ status: 429, headers: { "retry-after": "60" } },
						);
					return Response.json({
						token: "app_recovered",
						expiresAt: new Date(now + 60 * 60_000).toISOString(),
						viewer: "kixelated",
					});
				}
				throw new Error(`unexpected ${url.href}`);
			});
			const cli = createCli([], { stdout: () => {}, stderr: () => {} });
			const deps = await (await cli.forge()).readDeps(repo, "wait");
			const getToken = deps.readToken as () => Promise<string>;
			// Initially broker is 429 -> uses personal token.
			expect(await getToken()).toBe("personal");
			// Personal token exhausted until +30s, then resets; must become usable again after +30s.
			deps.exhaustToken?.("personal", { resource: "graphql", resetAt: now + 30_000 });
			now += 30_000;
			expect(await getToken()).toBe("personal");
			// Once broker backoff (60s) clears and broker recovers, readToken upgrades to the App token.
			broker429 = false;
			now += 35_000;
			expect(await getToken()).toBe("app_recovered");
		} finally {
			Date.now = realNow;
		}
	});

	test("comma-separated QUEST_GITHUB_READ_TOKEN rotates across explicit tokens without falling back to personal", async () => {
		const dir = tempDir();
		stubEnv("XDG_CACHE_HOME", dir);
		stubEnv("XDG_CONFIG_HOME", dir);
		stubEnv("GH_TOKEN", "personal");
		stubEnv(GITHUB_READ_TOKEN_ENV, "direct1, direct2");
		const resetSeconds = Math.floor((Date.now() + 20 * 60_000) / 1000);
		const seen: string[] = [];

		stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
			const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			seen.push(token);
			if (token === "direct1")
				return Response.json(
					{ errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit exceeded" }] },
					{
						status: 200,
						headers: {
							"x-ratelimit-remaining": "0",
							"x-ratelimit-reset": String(resetSeconds),
							"x-ratelimit-resource": "graphql",
						},
					},
				);
			return Response.json({ data: { repository: { pullRequest: null } } });
		});

		let stderr = "";
		const out: Output = {
			stdout: () => {},
			stderr: (text) => {
				stderr += text;
			},
		};
		await main(["pr", "view", "https://github.com/kixel-ai/quest/pull/1"], out);
		expect(seen).toEqual(["direct1", "direct2"]);
		expect(stderr).not.toContain("rate limit");

		// If every direct token is spent, it fails cleanly without leaking to personal.
		seen.length = 0;
		stderr = "";
		stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
			const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			seen.push(token);
			return Response.json(
				{ errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit exceeded" }] },
				{
					status: 200,
					headers: {
						"x-ratelimit-remaining": "0",
						"x-ratelimit-reset": String(resetSeconds),
						"x-ratelimit-resource": "graphql",
					},
				},
			);
		});
		const code = await main(["pr", "view", "https://github.com/kixel-ai/quest/pull/1"], out);
		expect(code).toBe(1);
		expect(seen).toEqual(["direct1", "direct2"]);
		expect(stderr).toContain("rate limit");
	});
});

test("a missing or failing gh says why it gave no token", async () => {
	const bin = tempDir();
	stubEnv("PATH", bin);
	expect(() => gitHubDependencies(() => {})).toThrow("or sign in with gh auth login (gh is not on PATH: ENOENT)");
	if (process.platform === "win32") return;
	const script = "#!/bin/sh\nprintf '\\n\\033no oauth token\\nmore\\n' >&2\nexit 1\n";
	writeFileSync(join(bin, "gh"), script, { mode: 0o755 });
	expect(() => gitHubDependencies(() => {})).toThrow("(gh auth token: no oauth token)");
	stubEnv("GITHUB_TOKEN", "token");
	expect(gitHubDependencies(() => {})).toMatchObject({ token: "token", credentialSource: "env:GITHUB_TOKEN" });
});

test("an ingest lookup's error shows a bounded, one-line reason from its body", async () => {
	const failing = (body: string | null) =>
		coverage(
			{ url: "https://kixel.quest", token: "t" },
			(async () => new Response(body, { status: 503 })) as unknown as typeof fetch,
		)().then(
			() => "",
			(error: Error) => error.message,
		);
	const plain = "https://kixel.quest/ingest/repositories answered HTTP 503";
	expect(await failing(JSON.stringify({ error: "database down" }))).toBe(`${plain}: database down`);
	expect(await failing("<p>bad\n\u001b gateway</p>")).toBe(`${plain}: <p>bad gateway</p>`);
	expect(await failing(null)).toBe(plain);
	expect(await failing("x".repeat(1_000_000))).toBe(`${plain}: ${"x".repeat(500)}`);
});
