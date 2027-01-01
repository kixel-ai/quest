// The server under test for each endpoint's file here: its ingest and query routes over ClickHouse, with fake GitHub.

import { afterAll, beforeAll, expect } from "bun:test";
import { createHash } from "node:crypto";
import { ingestTokens, ownerIds, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { ISSUER, verifier } from "@kixel-ai/quest-server/oidc";
import { type Connection, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { admit, repositoryId } from "@kixel-ai/quest-server/test/seed";

export const TOKEN = "laptop-token";
export const READER_TOKEN = "reader-token";
export const OUTAGE_TOKEN = "outage-token";
export const QUEUE_TOKEN = "land-token";
export const QUERY_TOKEN = "query-token";
// A static token shaped like a JWT is still a static token.
export const DOTTED_TOKEN = "aa.bb.cc";
export const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export const NOW = Date.parse("2030-03-04T12:30:00Z");
export const iso = (ms: number) => new Date(ms).toISOString();
export const sha = (n: number) => String(n).padStart(40, "0");

/** kixel-ai/quest's ID, as admitted. */
export const QUEST_ID = repositoryId("kixel-ai/quest");

/** An admitted repository no token's holder can push to. */
export const LOCKED = "kixel-ai/locked";

/** An admitted repository GitHub never answers for. */
export const DOWN = "kixel-ai/down";

/** Serve the calling file's tests. Its fields are set once the file's `beforeAll` hooks have run. */
export function ingestServer(queueSenders?: ReadonlySet<string>) {
	let db: Connection;
	let server: ReturnType<typeof Bun.serve>;
	let key: CryptoKeyPair;
	let jwksReads = 0;

	beforeAll(async () => {
		const clickhouse = await sharedClickHouse();
		db = clickhouse.db;
		await admit(db, "kixel-ai/quest", LOCKED, DOWN);
		key = (await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
		// GitHub's keys, served without the network.
		const github = (async (url: string | URL | Request) => {
			expect(String(url)).toBe(`${ISSUER}/.well-known/jwks`);
			jwksReads++;
			return Response.json({ keys: [{ ...jwk, kid: "k1" }] });
		}) as typeof fetch;
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			...routes({
				query: {
					readonly: clickhouse.reader,
					tokens: tokenDigests(digest(QUERY_TOKEN)),
				},
				ingest: {
					db,
					queueSenders,
					tokens: ingestTokens(
						`reader:2@reader=${digest(READER_TOKEN)}, error:3@error=${digest(OUTAGE_TOKEN)}, kixelated:1@laptop=${digest(TOKEN)}, kixelated:1@land=${digest(QUEUE_TOKEN)}, kixelated:1@dotted=${digest(DOTTED_TOKEN)}`,
					),
					canPush: async ({ installation, repository, sender }) => {
						expect(installation).toBe(1);
						if (sender === 3 || repository === repositoryId(DOWN)) throw new Error("GitHub unavailable");
						return sender === 1 && repository !== repositoryId(LOCKED);
					},
					oidc: { verify: verifier({ fetch: github, now: () => NOW }), owners: ownerIds("Kixel-AI:355263551") },
					now: () => NOW,
				},
			}),
		});
	});

	afterAll(async () => {
		await server?.stop(true);
	});

	const post = (path: string, body: unknown, token: string | null = TOKEN) =>
		fetch(`${server.url.origin}${path}`, {
			method: "POST",
			headers: token === null ? {} : { Authorization: `Bearer ${token}` },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});

	/** Post `body` twice, as a retry would, expecting both to land. */
	async function postTwice(path: string, body: unknown, token = TOKEN): Promise<unknown> {
		const first = await post(path, body, token);
		expect(first.status).toBe(200);
		const second = await post(path, body, token);
		expect(second.status).toBe(200);
		return second.json();
	}

	const select = <T = Record<string, unknown>>(sql: string) => rows<T>(db, sql);

	const read = async (sql: string): Promise<Record<string, unknown>[]> => {
		const response = await fetch(`${server.url.origin}/api/query?format=json`, {
			method: "POST",
			headers: { Authorization: `Bearer ${QUERY_TOKEN}` },
			body: sql,
		});
		if (!response.ok) throw new Error(`${sql} failed with HTTP ${response.status}: ${await response.text()}`);
		const text = await response.text();
		return text === ""
			? []
			: text
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as Record<string, unknown>);
	};

	return {
		post,
		postTwice,
		select,
		read,
		get db() {
			return db;
		},
		get origin() {
			return server.url.origin;
		},
		/** The key GitHub signs OIDC tokens with. */
		get key() {
			return key;
		},
		/** How many times the server read GitHub's keys. */
		get jwksReads() {
			return jwksReads;
		},
	};
}

export const record = (fields: Record<string, unknown> = {}) => ({
	harness: "claude",
	session: "s1",
	parent: null,
	repository: "kixel-ai/quest",
	branch: "quest/m0/a",
	quest: "quest/m0/a.md",
	pulls: [7],
	role: "implementing",
	models: [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 10,
			cacheWrite: 20,
			cacheRead: 30,
			output: 40,
			cost: 1.25,
			complete: true,
		},
		{
			model: "claude-haiku-5-5",
			effort: null,
			input: 1,
			cacheWrite: 2,
			cacheRead: 3,
			output: 4,
			cost: 0.25,
			complete: false,
		},
	],
	cost: 1.5,
	complete: false,
	start: iso(NOW - 3_600_000),
	end: iso(NOW - 60_000),
	waits: [{ kind: "pull", start: iso(NOW - 600_000), end: iso(NOW - 300_000), until: "checks:passed" }],
	gated: null,
	shell: null,
	split: null,
	routing: {
		size: "L",
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
		arm: "A",
		cohort: "m-writer-effort",
		passed: [],
	},
	rulesVersion: "v0.37.0",
	...fields,
});

export const ciRun = (fields: Record<string, unknown> = {}) => ({
	repository: "kixel-ai/quest",
	runId: 123456789,
	attempt: 2,
	workflow: "release",
	job: "linux",
	event: "push",
	branch: "main",
	commit: sha(9),
	number: null,
	status: "failure",
	startedAt: iso(NOW - 600_000),
	endedAt: iso(NOW - 60_000),
	...fields,
});

export const ciPost = (run = ciRun()) => ({
	run,
	// An older sender's per-test results, which the server ignores.
	tests: [
		{
			task: "test",
			crate: "",
			suite: "send",
			test: "retries",
			status: "flaky",
			durationMs: 1200,
			message: "timed out once",
		},
		{ task: "test", crate: "moq", suite: "s", test: "t", status: "passed", durationMs: null, message: "" },
	],
	benchmarks: [{ benchmark: "parse", measure: "latency", unit: "ns", value: 12.5, lower: 11, upper: null }],
});
