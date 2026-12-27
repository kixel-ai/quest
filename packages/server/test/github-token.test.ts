import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { INGEST, INGEST_REPOSITORIES, REVIEW_DECISIONS } from "@kixel-ai/quest-protocol/ingest";
import {
	GITHUB_READ_TOKEN,
	GITHUB_READ_TOKEN_EXHAUSTED,
	parseGitHubReadToken,
} from "@kixel-ai/quest-protocol/ingest/github-token";
import { PR_STATE } from "@kixel-ai/quest-protocol/pr-state";
import { brokerTokens, ingestTokens, tokenDigests } from "../src/auth";
import { GITHUB_REQUESTS } from "../src/ingest";
import { routes } from "../src/main";
import { type Connection, exec, rows } from "../src/shared/clickhouse";
import type { GitHub, PushCheck } from "../src/shared/github";
import { AllAppsExhaustedError, type ReadTokenOptions } from "../src/shared/read-token-pool";
import { sharedClickHouse } from "./clickhouse";
import { pushApps, spent } from "./push-apps";
import { admit, repositoryId } from "./seed";
import { canonical as ci } from "./wire/ci";
import { canonical as decisions } from "./wire/decisions";
import { canonical as heartbeats } from "./wire/heartbeats";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const NOW = Date.parse("2030-03-04T12:00:00Z");

const ingest = ingestTokens(`kixelated:432854@desktop=${digest("host-token")}`);

let db: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
let allowPush: boolean | "throw" | GitHub["canPush"] = true;
let appEnabled = true;
let exhaustedResetAt: number | null = null;
const pushChecks: PushCheck[] = [];
const mints: { installation: number; repository: number; rejected?: string; options?: ReadTokenOptions }[] = [];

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
				tokens: ingest,
				brokerTokens: brokerTokens(
					`kixelated:432854@desktop=${digest("broker")},kixelated:432854@ci;repos=Kixel-AI/Quest,kixel-ai/gone=${digest("scoped")}`,
					ingest,
				),
				oidc: null,
				now: () => NOW,
				canPush: async (check) => {
					if (!appEnabled) throw new Error("unexpected canPush");
					pushChecks.push(check);
					if (allowPush === "throw") throw new Error("github down");
					return typeof allowPush === "function" ? allowPush(check) : allowPush;
				},
				readToken: async (installation, repository, _, rejected, options) => {
					mints.push({ installation, repository, rejected, options });
					if (exhaustedResetAt !== null) throw new AllAppsExhaustedError(exhaustedResetAt);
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
	exhaustedResetAt = null;
	pushChecks.length = 0;
	mints.length = 0;
	await exec(db, "TRUNCATE TABLE app_repositories");
	await exec(db, "TRUNCATE TABLE repository_names");
	await exec(db, "TRUNCATE TABLE decisions");
	await admit(db, "kixel-ai/quest");
});

const get = (query: string, token = "broker", method = "GET") =>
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
	expect(pushChecks).toEqual([
		{
			installation: 1,
			repository: expectedId,
			repositoryName: "kixel-ai/quest",
			sender: 432854,
			now: NOW,
			fresh: true,
		},
	]);
	expect(mints).toEqual([{ installation: 1, repository: expectedId, options: { repositoryName: "kixel-ai/quest" } }]);
});

test("GET /ingest/github-token rejects invalid methods, auth, repository names, unadmitted repos, and non-writers", async () => {
	expect((await get("?repository=kixel-ai/quest", "broker", "POST")).status).toBe(405);
	expect((await get("?repository=kixel-ai/quest", "")).status).toBe(401);
	expect((await get("?repository=kixel-ai/quest", "wrong")).status).toBe(401);
	// A telemetry token reads no repository.
	expect((await get("?repository=kixel-ai/quest", "host-token")).status).toBe(401);
	expect((await get("")).status).toBe(400);
	expect((await get("?repository=kixel-ai/..")).status).toBe(400);
	expect((await get("?repository=bad/repo/extra")).status).toBe(400);
	const missing = await get("?repository=external/other");
	expect(missing.status).toBe(404);

	// Answered as an unadmitted repository is, so it never says the App reads a private one.
	allowPush = false;
	const unwritable = await get("?repository=kixel-ai/quest");
	expect(unwritable.status).toBe(404);
	expect(await unwritable.text()).toBe((await missing.text()).replace("external/other", "kixel-ai/quest"));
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

test("a broker token mints only within its scope, and lists or posts nothing", async () => {
	await admit(db, "kixel-ai/other");
	expect((await get("?repository=kixel-ai/quest", "scoped")).status).toBe(200);
	pushChecks.length = 0;
	const outside = await get("?repository=kixel-ai/other", "scoped");
	const unadmitted = await get("?repository=kixel-ai/gone", "scoped");
	expect([outside.status, unadmitted.status]).toEqual([404, 404]);
	expect(await outside.text()).toBe((await unadmitted.text()).replace("kixel-ai/gone", "kixel-ai/other"));
	expect(pushChecks).toEqual([]);
	expect(mints).toHaveLength(1);
	expect((await get("?repository=kixel-ai/other")).status).toBe(200);
	const listed = await fetch(`${server.url}ingest/repositories`, { headers: { authorization: "Bearer broker" } });
	expect(listed.status).toBe(401);
});

test("broker token lists parse scopes strictly and share no digest with an ingest token", () => {
	const [a, b] = [digest("a"), digest("b")];
	const parse = (list: string) => brokerTokens(list, ingest);
	expect(parse("")).toEqual([]);
	expect(
		parse(` ada:1@desk=${a} , bob:2@ci-1.lan;repos=Acme/App, acme/lib=${b},`).map(({ sender, repositories }) => ({
			sender,
			repositories: repositories && [...repositories],
		})),
	).toEqual([
		{ sender: { person: "ada", githubId: 1, host: "desk" }, repositories: null },
		{ sender: { person: "bob", githubId: 2, host: "ci-1.lan" }, repositories: ["acme/app", "acme/lib"] },
	]);
	for (const bad of ["repos=", "repos=acme", "repos=acme/..", "repos=acme/app,", "scope=acme/app"])
		expect(() => parse(`ada:1@desk;${bad}=${a}`)).toThrow();
	for (const bad of [`ada:1@desk=${a},bob`, `ada@desk=${a}`, `bob,ada:1@desk=${a}`, "ada:1@desk", `ada:1@desk=${a}0`])
		expect(() => parse(bad)).toThrow();
	expect(() => parse(`ada:1@desk=${a},bob:2@desk=${a}`)).toThrow(/twice/);
	expect(() => parse(`ada:1@desk=${digest("host-token")}`)).toThrow(/also an ingest token/);
});

test("GET /ingest/github-token passes on the digest of a token GitHub rejected", async () => {
	const rejected = digest("ghs_revoked");
	expect((await get(`?repository=kixel-ai/quest&rejected=${rejected}`)).status).toBe(200);
	expect(mints).toEqual([
		{
			installation: 1,
			repository: repositoryId("kixel-ai/quest"),
			rejected,
			options: { repositoryName: "kixel-ai/quest" },
		},
	]);
	expect((await get("?repository=kixel-ai/quest&rejected=ghs_revoked")).status).toBe(400);
	expect(mints).toHaveLength(1);
});

test("GET /ingest/github-token validates exhausted digests and answers 429 when all Apps are spent", async () => {
	const [d1, d2] = [digest("ghs_1"), digest("ghs_2")];
	expect((await get(`?repository=kixel-ai/quest&${GITHUB_READ_TOKEN_EXHAUSTED}=${d1},${d2}`)).status).toBe(200);
	expect(mints).toEqual([
		{
			installation: 1,
			repository: repositoryId("kixel-ai/quest"),
			rejected: undefined,
			options: { repositoryName: "kixel-ai/quest", exhausted: [d1, d2] },
		},
	]);
	// Validation errors reject malformed exhausted inputs.
	expect((await get(`?repository=kixel-ai/quest&${GITHUB_READ_TOKEN_EXHAUSTED}=not-hex`)).status).toBe(400);
	expect(
		(await get(`?repository=kixel-ai/quest&${GITHUB_READ_TOKEN_EXHAUSTED}=${Array(17).fill(d1).join(",")}`)).status,
	).toBe(400);

	// When every covering App is exhausted, answer 429 with Retry-After and resetAt.
	exhaustedResetAt = NOW + 180_000;
	const limited = await get(`?repository=kixel-ai/quest&${GITHUB_READ_TOKEN_EXHAUSTED}=${d1}`);
	expect(limited.status).toBe(429);
	expect(limited.headers.get("retry-after")).toBe("180");
	expect(limited.headers.get("cache-control")).toBe("no-store");
	expect(await limited.json()).toMatchObject({ resetAt: new Date(NOW + 180_000).toISOString() });
});

test("GET /ingest/github-token reports the earliest reset when every push check spends core REST", async () => {
	const early = NOW + 180_000;
	const gh = await pushApps((id, step) => {
		if (id === 1 && step === "login") return spent(NOW + 360_000);
		if (id === 2 && step === "permission") return spent(early);
	});
	allowPush = gh.canPush;
	const limited = await get("?repository=kixel-ai/quest");
	expect(limited.status).toBe(429);
	expect(limited.headers.get("retry-after")).toBe("180");
	expect(limited.headers.get("cache-control")).toBe("no-store");
	expect(await limited.json()).toMatchObject({ resetAt: new Date(early).toISOString() });
	expect(mints).toEqual([]);
});

const primary = () => spent(NOW + 180_000);
const secondary = () => new Response(null, { status: 429, headers: { "retry-after": "30" } });
const ambiguous = (headers: Record<string, string>) => () => {
	const response = primary();
	for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
	return response;
};

for (const [scenario, first, second] of [
	["two secondary limits", secondary, secondary],
	["secondary then primary", secondary, primary],
	["primary then secondary", primary, secondary],
	["primary then unauthorized", primary, () => new Response(null, { status: 401 })],
	["secondary with zero remaining", ambiguous({ "retry-after": "30" }), primary],
	["a different bucket", primary, ambiguous({ "x-ratelimit-resource": "search" })],
	["infinite reset", ambiguous({ "x-ratelimit-reset": "9".repeat(310) }), primary],
	["out-of-range reset", primary, ambiguous({ "x-ratelimit-reset": "99999999999999" })],
] as const) {
	test(`GET /ingest/github-token answers 503 on push check failure with ${scenario}`, async () => {
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const gh = await pushApps((id, step) => (step === "login" ? (id === 1 ? first() : second()) : undefined));
			allowPush = gh.canPush;
			const response = await get("?repository=kixel-ai/quest");
			expect(response.status).toBe(503);
			expect(response.headers.has("retry-after")).toBe(false);
			expect(await response.json()).toEqual({ error: "GitHub could not confirm push access" });
			expect(mints).toEqual([]);
			// The App without a valid primary reset remains available to mint.
			const minted = await gh.readToken(1, repositoryId("kixel-ai/quest"), NOW, undefined, {
				repositoryName: "kixel-ai/quest",
			});
			expect(minted.token).toBe(first === primary ? "ghs_2" : "ghs_1");
		} finally {
			errors.mockRestore();
		}
	});
}

const repoId = repositoryId("kixel-ai/quest");
const request = (path: string, token: string, body?: unknown) =>
	new Request(`http://quest${path}`, {
		headers: { authorization: `Bearer ${token}` },
		...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
	});

for (const [path, body] of [
	[PR_STATE.path, { pulls: [{ repositoryId: repoId, number: 1 }] }],
	[INGEST.decisions.path, decisions[0]],
	[INGEST_REPOSITORIES, undefined],
	[`${REVIEW_DECISIONS}?repositoryId=${repoId}&number=1`, undefined],
] as const) {
	test(`${path} uses the second App when the primary exhausts core REST`, async () => {
		const seen: number[] = [];
		const gh = await pushApps((id, step) => {
			if (step !== "login") return;
			seen.push(id);
			if (id === 1) return spent(NOW + 180_000);
		});
		const handle = routes({
			query: { readonly: reader, tokens: [] },
			ingest: { db, tokens: ingest, canPush: gh.canPush, oidc: null, now: () => NOW },
		}).fetch;
		const response = await handle(request(path, "host-token", body));
		expect(response.status).toBe(200);
		expect(seen).toEqual([1, 2]);
		if (path === INGEST_REPOSITORIES) expect(await response.json()).toEqual({ repositories: ["kixel-ai/quest"] });
	});
}

test("triage is a permanent denial for reads and writes", async () => {
	const gh = await pushApps((_, step) =>
		step === "permission" ? Response.json({ permission: "triage", user: { id: 432854 } }) : undefined,
	);
	const handle = routes({
		query: { readonly: reader, tokens: [] },
		ingest: { db, tokens: ingest, canPush: gh.canPush, oidc: null, now: () => NOW },
	}).fetch;
	expect(
		(await handle(request(PR_STATE.path, "host-token", { pulls: [{ repositoryId: repoId, number: 1 }] }))).status,
	).toBe(403);
	expect((await handle(request(INGEST.ci.path, "host-token", ci[0]))).status).toBe(422);
});

test("live GitHub endpoints limit each authenticated token before work and refill over time", async () => {
	let now = NOW;
	const tokens = ingestTokens(`dev:1@desk=${digest("a")},dev:1@desk=${digest("b")}`);
	const brokers = brokerTokens(`dev:1@desk=${digest("c")},dev:1@desk=${digest("d")}`, tokens);
	let checks = 0;
	const handle = routes({
		query: { readonly: reader, tokens: [] },
		ingest: {
			db,
			tokens,
			brokerTokens: brokers,
			oidc: null,
			now: () => now,
			canPush: async () => {
				checks++;
				return true;
			},
		},
	}).fetch;
	for (const [path, first, other, body, normal] of [
		[PR_STATE.path, "a", "b", {}, 400],
		[GITHUB_READ_TOKEN, "c", "d", undefined, 400],
		[INGEST_REPOSITORIES, "a", "b", undefined, 200],
	] as const) {
		const ask = async (token: string) => handle(request(path, token, body));
		for (let i = 0; i < GITHUB_REQUESTS; i++) expect((await ask(first)).status).toBe(normal);
		const before = checks;
		const limited = await ask(first);
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
		expect(checks).toBe(before);
		expect((await ask(other)).status).toBe(normal);
		expect((await ask("invalid")).status).toBe(401);
		now += 60_000;
		expect((await ask(first)).status).toBe(normal);
	}
});

test("repeated listings in one flush reuse GitHub grants even for more repositories than the burst", async () => {
	const names = Array.from({ length: GITHUB_REQUESTS }, (_, i) => `kixel-ai/repo-${i}`);
	await admit(db, ...names);
	let reads = 0;
	const gh = await pushApps((_, step) => {
		if (step === "permission") reads++;
	}, []);
	const handle = routes({
		query: { readonly: reader, tokens: [] },
		ingest: { db, tokens: ingest, canPush: gh.canPush, oidc: null, now: () => NOW },
	}).fetch;
	// Session records, holds, reviews and host logs each ask for coverage.
	for (let i = 0; i < 4; i++) {
		const response = await handle(request(INGEST_REPOSITORIES, "host-token"));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ repositories: [...names, "kixel-ai/quest"].sort() });
		expect(reads).toBe(names.length + 1);
	}
});

test("PR state reserves the whole batch once per distinct repository before checking any", async () => {
	const names = Array.from({ length: Math.floor(GITHUB_REQUESTS / 2) }, (_, i) => `acme/test-${i}`);
	await admit(db, ...names);
	let now = NOW;
	let checks = 0;
	const handle = routes({
		query: { readonly: reader, tokens: [] },
		ingest: {
			db,
			tokens: ingest,
			oidc: null,
			now: () => now,
			canPush: async () => {
				checks++;
				return false;
			},
		},
	}).fetch;
	const pulls = ["kixel-ai/quest", ...names].map((name) => ({ repositoryId: repositoryId(name), number: 1 }));
	const ask = () => handle(request(PR_STATE.path, "host-token", { pulls: [...pulls, ...pulls] }));
	expect((await ask()).status).toBe(403);
	expect(checks).toBe(pulls.length);
	const limited = await ask();
	expect(limited.status).toBe(429);
	expect(checks).toBe(pulls.length);
	now += Number(limited.headers.get("retry-after")) * 1000;
	expect((await ask()).status).toBe(403);
	expect(checks).toBe(2 * pulls.length);
});

test("without a GitHub App, name-only posts to an admitted repository must retry", async () => {
	const { fetch: handle } = routes({
		query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
		ingest: { db, tokens: ingest, oidc: null, now: () => NOW },
	});
	for (const [kind, body] of Object.entries({ ci: ci[0], decisions: decisions[0] })) {
		const response = await handle(
			new Request(`http://quest/ingest/${kind}`, {
				method: "POST",
				headers: { authorization: "Bearer host-token" },
				body: JSON.stringify(body),
			}),
		);
		expect([response.status, response.headers.get("retry-after")]).toEqual([503, "60"]);
	}
	for (const table of ["decisions", "ci_runs", "ci_stages", "benchmarks"])
		expect(await rows(db, `SELECT 1 FROM ${table}`)).toEqual([]);
});

test("a wedged ClickHouse write answers 502 within the statement budget", async () => {
	const wedged = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		const { fetch: handle } = routes({
			query: { readonly: reader, tokens: tokenDigests(digest("reader")) },
			ingest: {
				db: { url: wedged.url.href, user: "default", password: "", timeout: 50 },
				tokens: ingest,
				oidc: null,
				now: () => NOW,
			},
		});
		const response = await handle(
			// A heartbeat goes straight to the insert without an admission query.
			new Request("http://quest/ingest/heartbeats", {
				method: "POST",
				headers: { authorization: "Bearer host-token" },
				body: JSON.stringify(heartbeats[0]),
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
