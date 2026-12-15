import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { runInNewContext, SyntheticModule } from "node:vm";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

import { dashboard } from "../dashboards/server";
import { pages } from "../dashboards/pages";
import { sharedClickHouse } from "./clickhouse";
import { admit } from "./seed";
import { access } from "../src/access";
import { routes } from "../src/main";
const issuer = "https://test-team.cloudflareaccess.com";
const EMAIL = "user@example.com";
let signer: CryptoKey;
let token: string;
let keyReads = 0;
let server: ReturnType<typeof Bun.serve>;
let disabled: ReturnType<typeof Bun.serve>;

const sign = (extra: JWTPayload = {}) =>
	new SignJWT({
		iss: issuer,
		aud: ["dashboard"],
		sub: "user-id",
		email: EMAIL,
		type: "app",
		exp: Math.floor(Date.now() / 1000) + 600,
		...extra,
	})
		.setProtectedHeader({ alg: "RS256", kid: "test-key" })
		.sign(signer);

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
	const pair = await generateKeyPair("RS256");
	signer = pair.privateKey;
	const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key" };
	verifier = access("test-team", "dashboard", (async (url) => {
		expect(String(url)).toBe(issuer + "/cdn-cgi/access/certs");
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
	const keys = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
	const jwks = { keys: await Promise.all(keys.map(async (pair) => exportJWK(pair.publicKey))) };
	const request = (assertion: string) =>
		new Request("http://dashboard/", { headers: { "Cf-Access-Jwt-Assertion": assertion } });
	const unkeyed = await new SignJWT({ iss: issuer, aud: "dashboard", sub: "u", email: "u@example.com", type: "app" })
		.setProtectedHeader({ alg: "RS256" })
		.setExpirationTime("10m")
		.sign(keys[0].privateKey);
	const both = access("test-team", "dashboard", (async () => Response.json(jwks)) as unknown as typeof fetch);
	expect(await both(request(unkeyed))).toBeNull();
	const down = access(
		"test-team",
		"dashboard",
		(async () => new Response("", { status: 503 })) as unknown as typeof fetch,
	);
	await expect(down(request(unkeyed))).rejects.toThrow();
	// An outage answers 503 rather than a refusal.
	const outage = serve(down);
	try {
		const response = await fetch(new URL("/", outage.url), { headers: { "Cf-Access-Jwt-Assertion": unkeyed } });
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
		await sign({ iss: issuer + ".example" }),
		await sign({ aud: "other" }),
		await sign({ exp: 1 }),
		await sign({ nbf: Math.ceil(Date.now() / 1000) + 100 }),
		await sign({ type: "org" }),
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
	expect((await get("/reports/pulse?days=-1")).status).toBe(400);
});

test("the CSP admits the bootstrap and failed or stalled imports show recovery actions", async () => {
	const response = await get("/");
	const html = await response.text();
	const script = html.match(/<script>([^]*?)<\/script>/)?.[1];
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

test("a failed live build can be retried without restarting the dashboard", async () => {
	const build = spyOn(Bun, "build").mockRejectedValueOnce(new Error("build failed"));
	try {
		expect((await get("/live.js")).status).toBe(503);
		const retry = await get("/live.js");
		expect(retry.status).toBe(200);
		expect(retry.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		await retry.body?.cancel();
	} finally {
		build.mockRestore();
	}
});

test("the dashboard module graph defers the live bundle", async () => {
	const parser = new Bun.Transpiler({ loader: "js" });
	const paths = new Set(["/dashboard.js"]);
	const lazy = [];
	for (const path of paths) {
		const response = await get(path);
		expect(response.status).toBe(200);
		for (const dependency of parser.scanImports(await response.text())) {
			if (dependency.kind === "dynamic-import") lazy.push(dependency.path);
			else paths.add(dependency.path);
		}
	}
	expect(paths.has("/live.js")).toBe(false);
	expect(lazy).toContain("/live.js");
});

test("split views require Access and GET, and reject invalid selectors", async () => {
	for (const page of [
		"attention",
		"projects",
		"project",
		"models/summary",
		"models/reviewers",
		"models/decisions",
		"models/experiments",
		"models/coverage",
		"models/spend",
		"models/quality",
		"system/fleet",
		"system/plans",
		"system/ci",
		"system/caches",
		"system/commands",
		"system/sources",
	]) {
		const path = "/dashboard/" + page;
		expect((await get(path, null)).status, path).toBe(401);
		expect((await get(path, token, { method: "POST" })).status, path).toBe(405);
		expect((await fetch(new URL(path, disabled.url))).status, path).toBe(404);
	}
	for (const suffix of ["", "?repo=", "?repo=bad", "?repo=a/b&repo=c/d", "?repo=a/b%27"])
		expect((await get("/dashboard/project" + suffix)).status).toBe(400);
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
		expect((await get("/dashboard/" + path)).status).toBe(404);
	expect((await get("/dashboard/grant?host=unknown")).status).toBe(403);
});

test("split views handle an admitted repository without telemetry", async () => {
	const { db, reader } = await sharedClickHouse();
	await admit(db, "empty/repo");
	const site = dashboard(async () => "user", reader, {
		expectedHosts: [],
		staleMinutes: 120,
		redelivery: () => ({ status: "unconfigured" }),
	});
	const read = (page: string) => site(new Request("http://dashboard/dashboard/" + page));
	expect((await read("project?repo=unknown/repo")).status).toBe(404);
	for (const [name, queries] of Object.entries(pages)) {
		const res = await read(name === "project" ? "project?repo=empty/repo" : name);
		expect(res.status, name).toBe(200);
		const { data } = (await res.json()) as { data: Record<string, unknown[]> };
		for (const key of Object.keys(queries)) expect(Array.isArray(data[key]), name + "." + key).toBe(true);
		if (name === "attention") {
			expect(data.needsMe).toEqual([]);
			expect(data.pulse).toHaveLength(14);
		}
	}
});
