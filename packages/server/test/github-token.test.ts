import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { GITHUB_READ_TOKEN, parseGitHubReadToken } from "@kixel-ai/quest-protocol/ingest/github-token";

import { ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, exec } from "../src/shared/clickhouse";
import type { PushCheck } from "../src/shared/github";
import { sharedClickHouse } from "./clickhouse";
import { admit, repositoryId } from "./seed";
import { canonical as decisions } from "./wire/decisions";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const NOW = Date.parse("2030-03-04T12:00:00Z");

let db: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
let allowPush: boolean | "throw" = true;
let appEnabled = true;
const pushChecks: PushCheck[] = [];
const mints: { installation: number; repository: number; rejected?: string }[] = [];

beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
			health: {
				expectedHosts: [],
				staleMinutes: 120,
				disabledStreams: ["queue_snapshots"],
				redelivery: () => ({ status: "unconfigured" }),
				signal: () => new AbortController().signal,
			},
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:432854@desktop=${digest("host-token")}`),
				oidc: null,
				now: () => NOW,
				canPush: async (check) => {
					if (!appEnabled) throw new Error("unexpected canPush");
					pushChecks.push(check);
					if (allowPush === "throw") throw new Error("github down");
					return allowPush;
				},
				readToken: async (installation, repository, _, rejected) => {
					mints.push({ installation, repository, rejected });
					return { token: `ghs_${installation}_${repository}`, expiresAt: new Date(NOW + 3_600_000).toISOString() };
				},
			},
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
});
beforeEach(async () => {
	allowPush = true;
	appEnabled = true;
	pushChecks.length = 0;
	mints.length = 0;
	await exec(db, "TRUNCATE TABLE app_repositories");
	await exec(db, "TRUNCATE TABLE repository_names");
	await admit(db, "kixel-ai/quest");
});

const get = (query: string, token = "host-token", method = "GET") =>
	fetch(`${server.url}${GITHUB_READ_TOKEN}${query}`, {
		method,
		headers: token ? { authorization: `Bearer ${token}` } : {},
	});

test("GET /ingest/github-token mints a single-repository read token for verified writers", async () => {
	const response = await get("?repository=Kixel-AI/Quest");
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	const parsed = parseGitHubReadToken(await response.json());
	const expectedId = repositoryId("kixel-ai/quest");
	expect(parsed).toEqual({
		token: `ghs_1_${expectedId}`,
		expiresAt: new Date(NOW + 3_600_000).toISOString(),
		viewer: "kixelated",
	});
	expect(pushChecks).toEqual([{ installation: 1, repository: expectedId, sender: 432854, now: NOW, fresh: true }]);
	expect(mints).toEqual([{ installation: 1, repository: expectedId }]);
});

test("GET /ingest/github-token rejects invalid methods, auth, repository names, unadmitted repos, and non-writers", async () => {
	expect((await get("?repository=kixel-ai/quest", "host-token", "POST")).status).toBe(405);
	expect((await get("?repository=kixel-ai/quest", "")).status).toBe(401);
	expect((await get("?repository=kixel-ai/quest", "wrong")).status).toBe(401);
	expect((await get("")).status).toBe(400);
	expect((await get("?repository=kixel-ai/..")).status).toBe(400);
	expect((await get("?repository=bad/repo/extra")).status).toBe(400);
	expect((await get("?repository=external/other")).status).toBe(404);

	allowPush = false;
	expect((await get("?repository=kixel-ai/quest")).status).toBe(403);
	expect(mints).toEqual([]);

	allowPush = "throw";
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect((await get("?repository=kixel-ai/quest")).status).toBe(503);
		expect(errors.mock.calls).toEqual([
			[
				"Cannot confirm writer access",
				{
					repository_id: repositoryId("kixel-ai/quest"),
					installation: 1,
					sender: 432854,
					error: new Error("github down"),
				},
			],
		]);
	} finally {
		errors.mockRestore();
	}
	expect(mints).toEqual([]);
});

test("GET /ingest/github-token passes on the digest of a token GitHub rejected", async () => {
	const rejected = digest("ghs_revoked");
	expect((await get(`?repository=kixel-ai/quest&rejected=${rejected}`)).status).toBe(200);
	expect(mints).toEqual([{ installation: 1, repository: repositoryId("kixel-ai/quest"), rejected }]);
	expect((await get("?repository=kixel-ai/quest&rejected=ghs_revoked")).status).toBe(400);
	expect(mints).toHaveLength(1);
});

test("a wedged ClickHouse write answers 502 within the statement budget", async () => {
	const wedged = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		const { fetch: handle } = routes({
			query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
			ingest: {
				db: { url: wedged.url.href, user: "default", password: "", timeout: 50 },
				tokens: ingestTokens(`kixelated:432854@desktop=${digest("host-token")}`),
				oidc: null,
				now: () => NOW,
			},
		});
		const response = await handle(
			new Request("http://quest/ingest/decisions", {
				method: "POST",
				headers: { authorization: "Bearer host-token" },
				body: JSON.stringify(decisions[0]),
			}),
		);
		expect({ status: response.status, retry: response.headers.get("retry-after") }).toEqual({
			status: 502,
			retry: "60",
		});
	} finally {
		errors.mockRestore();
		await wedged.stop(true);
	}
});
