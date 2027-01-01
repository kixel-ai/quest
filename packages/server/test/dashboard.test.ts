import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runInNewContext, SyntheticModule } from "node:vm";
import { pages } from "../dashboards/pages";
import { dashboard } from "../dashboards/server";
import { access } from "../src/access";
import { sharedHealth } from "../src/health";
import { routes } from "../src/main";

const issuer = "https://test-team.cloudflareaccess.com";
const EMAIL = "user@example.com";
let signer: CryptoKey;
let token: string;
let keyReads = 0;
let server: ReturnType<typeof Bun.serve>;
let disabled: ReturnType<typeof Bun.serve>;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An Access application token whose payload is `extra` over valid defaults, signed under `header`. */
async function sign(extra: Record<string, unknown> = {}, header: Record<string, unknown> = { kid: "test-key" }) {
	const signed = `${encode({ alg: "RS256", ...header })}.${encode({
		iss: issuer,
		aud: ["dashboard"],
		sub: "user-id",
		email: EMAIL,
		type: "app",
		exp: Math.floor(Date.now() / 1000) + 600,
		...extra,
	})}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(signed));
	return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

const serve = (verifyAccess?: ReturnType<typeof access>) =>
	Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: { url: "http://127.0.0.1:1", user: "reader", password: "" }, tokens: [] },
			ingest: {
				db: { url: "http://127.0.0.1:1", user: "writer", password: "" },
				tokens: [],
				oidc: null,
				now: Date.now,
			},
			verifyAccess,
		}),
	});
let verifier: ReturnType<typeof access>;

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	signer = pair.privateKey;
	const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "test-key" };
	verifier = access("test-team", "dashboard", (async (url) => {
		expect(String(url)).toBe(`${issuer}/cdn-cgi/access/certs`);
		keyReads++;
		return Response.json({ keys: [jwk] });
	}) as typeof fetch);
	token = await sign();
	server = serve(verifier);
	disabled = serve();
});
afterAll(async () => {
	await Promise.all([server?.stop(true), disabled?.stop(true)]);
});

// Concatenated rather than resolved, so a path such as `//host/x` reaches the server as written.
const get = (path: string, assertion: string | null = token, init: RequestInit = {}) =>
	fetch(server.url.origin + path, {
		...init,
		headers: { ...(assertion === null ? {} : { "Cf-Access-Jwt-Assertion": assertion }), ...init.headers },
	});

test("a token Access's keys cannot settle is refused, and an unreachable key set is an outage", async () => {
	const request = (assertion: string) =>
		new Request("http://dashboard/", { headers: { "Cf-Access-Jwt-Assertion": assertion } });
	const answering = (response: () => Response) =>
		access("test-team", "dashboard", (async () => response()) as unknown as typeof fetch);
	expect(await verifier(request(token))).toBe(EMAIL);
	expect(await answering(() => Response.json({ keys: [] }))(request(token))).toBeNull();
	const down = answering(() => new Response("", { status: 503 }));
	// A token naming no key is refused whatever the key set answers.
	expect(await down(request(await sign({}, {})))).toBeNull();
	await expect(down(request(token))).rejects.toThrow();
	await expect(answering(() => Response.json({}))(request(token))).rejects.toThrow();
	// An outage answers 503 rather than a refusal.
	const outage = serve(down);
	try {
		const response = await fetch(new URL("/", outage.url), { headers: { "Cf-Access-Jwt-Assertion": token } });
		expect(response.status).toBe(503);
	} finally {
		await outage.stop(true);
	}
});

test("only a verified Access application token reaches pages, scripts and data", async () => {
	const paths = ["/", "/dashboard.js", "/dashboard.css", "/dashboard/attention", "/reports/pulse"];
	for (const path of paths) {
		expect((await get(path, null)).status, path).toBe(401);
		// A client's own user header never stands in for Access.
		expect((await get(path, null, { headers: { "X-Webauth-User": "admin" } })).status, path).toBe(401);
	}
	for (const assertion of [
		"invalid",
		await sign({}, { kid: "unknown" }),
		await sign({ iss: `${issuer}.example` }),
		await sign({ aud: "other" }),
		await sign({ exp: 1 }),
		await sign({ nbf: Math.ceil(Date.now() / 1000) + 100 }),
		await sign({ type: "org" }),
		await sign({ sub: undefined }),
		await sign({ email: undefined }),
		await sign({ email: "" }),
		await sign({ exp: undefined }),
	])
		expect(
			(
				await get("/dashboard/attention", assertion, {
					method: "POST",
					body: "{}",
				})
			).status,
		).toBe(401);
	const forged = token.split(".");
	forged[2] = (forged[2]![0] === "A" ? "B" : "A") + forged[2]!.slice(1);
	expect((await get("/", forged.join("."))).status).toBe(401);
	expect(keyReads).toBe(1);
	for (const path of paths) expect((await fetch(new URL(path, disabled.url))).status).toBe(404);
	expect((await get("/api/query", token, { method: "POST", body: "SELECT 1" })).status).toBe(401);
	expect((await get("/ingest/records", token, { method: "POST", body: "{}" })).status).toBe(401);
	expect((await get("/webhooks/github", token, { method: "POST", body: "{}" })).status).toBe(404);
});

test("only packaged assets and named reads are exposed", async () => {
	for (const path of ["/", "/dashboard.css", "/dashboard.js", "/logo.svg"]) {
		const response = await get(path);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toContain("no-store");
		expect((await response.text()).length).toBeGreaterThan(0);
	}
	for (const path of ["/dashboard/constructor", "/reports/__proto__", "/api/ds/query", "/server.ts"])
		expect((await get(path)).status).toBe(404);
	expect((await get("/dashboard/attention", token, { method: "POST" })).status).toBe(405);
	for (const query of ["days=-1", "offset=-1"]) {
		const refused = await get(`/reports/pulse?${query}`);
		expect(refused.status).toBe(400);
		expect(refused.headers.get("content-security-policy")).toContain("default-src 'none'");
	}
});

test("every module the dashboard imports is served, behind Access", async () => {
	const seen = new Set(["/dashboard.js"]);
	for (const path of seen) {
		const response = await get(path);
		expect(response.status, path).toBe(200);
		expect(response.headers.get("Content-Type"), path).toStartWith("text/javascript");
		expect((await get(path, null)).status, path).toBe(401);
		for (const { path: specifier } of new Bun.Transpiler({ loader: "js" }).scanImports(await response.text()))
			seen.add(new URL(specifier, new URL(path, "http://dashboard")).pathname);
	}
	expect(seen).toContain("/display.js");
	expect(seen).toContain("/system-fleet.js");
});

test("the CSP admits the bootstrap and failed or stalled imports show recovery actions", async () => {
	const response = await get("/");
	const html = await response.text();
	const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
	if (!script) throw new Error("missing bootstrap");
	const hash = createHash("sha256").update(script).digest("base64");
	expect(response.headers.get("content-security-policy")).toContain(`script-src 'self' 'sha256-${hash}'`);
	expect(html).toContain('href="/">Retry');
	expect(html).toContain("sign in again");
	for (const failure of ["stall", "error", "none"]) {
		const loading = { hidden: false };
		const fallback = { hidden: true };
		let alarm: (() => void) | undefined;
		const ready = Promise.withResolvers<SyntheticModule>();
		const boot = runInNewContext(
			script,
			{
				document: {
					getElementById: (id: string) => ({ loading, fallback })[id],
				},
				setTimeout: (fn: () => void) => {
					alarm = fn;
				},
				clearTimeout: () => {
					alarm = undefined;
				},
			},
			{
				importModuleDynamically: async (path) => {
					expect(path).toBe("/dashboard.js");
					return ready.promise;
				},
			},
		);
		if (failure === "stall") {
			expect(fallback.hidden).toBe(true);
			alarm?.();
			expect(fallback.hidden).toBe(false);
		}
		if (failure === "error") ready.reject(new Error("missing module"));
		else ready.resolve(new SyntheticModule([], () => {}));
		await boot;
		expect(alarm).toBeUndefined();
		expect(loading.hidden).toBe(failure === "error");
		expect(fallback.hidden).toBe(failure !== "error");
	}
});

test("split views require Access and GET, and reject invalid selectors", async () => {
	for (const page of [
		"attention",
		"projects",
		"project",
		"models/spend",
		"models/quality",
		"models/health",
		"system/ci",
		"system/alerts",
		"system/caches",
		"system/fleet",
		"system/sources",
	]) {
		const path = `/dashboard/${page}`;
		expect((await get(path, null)).status, path).toBe(401);
		expect((await get(path, token, { method: "POST" })).status, path).toBe(405);
		expect((await fetch(new URL(path, disabled.url))).status, path).toBe(404);
	}
	for (const suffix of ["", "?repo=", "?repo=bad", "?repo=a/b&repo=c/d", "?repo=a/b%27"])
		expect((await get(`/dashboard/project${suffix}`)).status).toBe(400);
	for (const path of [
		"overview",
		"book",
		"watch",
		"queue",
		"models",
		"cost",
		"CI",
		"Plans",
		"Caches",
		"commands",
		"data",
		"models/other",
		"system/constructor",
	])
		expect((await get(`/dashboard/${path}`)).status).toBe(404);
});

/** A dashboard over a ClickHouse that is empty but for every repository, counting the queries it takes at once. */
function counted() {
	const queries: string[] = [];
	const load = { running: 0, most: 0 };
	const clickhouse = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const sql = await request.text();
			queries.push(sql);
			load.most = Math.max(load.most, ++load.running);
			// Let every query already sent arrive before this one ends.
			await new Promise((resolve) => setImmediate(resolve));
			load.running--;
			if (sql.includes("FROM v_repositories WHERE admitted AND shown")) return new Response('{"1":1}\n');
			if (sql.includes("AS recent_lookups"))
				return Response.json({ recent_lookups: "0", recent_hits: "0", base_lookups: "0", base_hits: "0" });
			return new Response("");
		},
	});
	const db = { url: `http://127.0.0.1:${clickhouse.port}`, user: "reader", password: "" };
	const health = sharedHealth(db, {
		expectedHosts: [],
		staleMinutes: 120,
		redelivery: () => ({ status: "unconfigured" }),
		signal: () => new AbortController().signal,
	});
	const site = dashboard(async () => EMAIL, { db, health });
	return {
		queries,
		load,
		health,
		/** Request every path at once, expecting each to succeed. */
		all: async (paths: string[]) => {
			const responses = await Promise.all(paths.map((path) => site(new Request(`http://dashboard${path}`))));
			expect(responses.map((response) => response.status)).toEqual(paths.map(() => 200));
		},
		[Symbol.dispose]: () => void clickhouse.stop(true),
	};
}

const times = (count: number, path: (index: number) => string) => Array.from({ length: count }, (_, i) => path(i));

test("simultaneous overviews share one load, whose anomalies are the health endpoint's evaluation", async () => {
	using site = counted();
	await site.health.evaluation();
	const evaluation = site.queries.length;
	await site.all(["/dashboard/attention"]);
	const page = site.queries.length - evaluation;
	expect(page).toBe(Object.keys(pages.attention).length);

	using cold = counted();
	await Promise.all([cold.all(times(20, () => "/dashboard/attention")), cold.health.evaluation()]);
	expect(cold.queries).toHaveLength(evaluation + page);
});

test("far more than 16 repositories load at once, each a single time", async () => {
	using site = counted();
	await site.all(["/dashboard/project?repo=org/first"]);
	const single = site.queries.length;
	const paths = times(100, (i) => `/dashboard/project?repo=org/repo-${i % 50}`);
	await site.all(paths);
	expect(site.queries).toHaveLength(51 * single);
	expect(site.load.most).toBeLessThanOrEqual(3);
	await site.all(paths);
	expect(site.queries).toHaveLength(51 * single);
});

test("reports share a query per selection and wait for the dashboard's slots", async () => {
	using site = counted();
	await site.all(times(20, () => "/reports/pulse?days=7"));
	expect(site.queries).toHaveLength(1);
	// The selection a report defaults to is the same one named outright, and an unknown parameter changes nothing.
	await site.all(["/reports/pulse?days=7&offset=0", "/reports/pulse?days=7&other=1"]);
	expect(site.queries).toHaveLength(1);
	await site.all(times(20, (i) => `/reports/pulse?days=7&offset=${100 * (i + 1)}`));
	expect(site.queries).toHaveLength(21);
	expect(site.load.most).toBeLessThanOrEqual(3);
});
