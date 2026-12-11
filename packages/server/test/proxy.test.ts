// The Grafana reverse proxy against a fake Grafana: no ClickHouse, since every route it tests refuses or proxies before
// reaching one.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

import { access } from "../src/access";
import { routes } from "../src/main";
import { USER_HEADER, upstream } from "../src/proxy";

const issuer = "https://test-team.cloudflareaccess.com";
const EMAIL = "user@example.com";
let signer: CryptoKey;
let token: string;
let keyReads = 0;
let grafana: ReturnType<typeof Bun.serve<{ user: string | null }>>;
let server: ReturnType<typeof Bun.serve>;
let unproxied: ReturnType<typeof Bun.serve>;
/** What the fake Grafana last received. */
let seen: { method: string; path: string; headers: Headers; body: string } | undefined;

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

/** Routes for `grafanaUrl`, with handlers for the server's own routes that refuse before touching a database. */
const serve = (grafanaUrl?: URL) =>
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
			grafana: grafanaUrl && { verify: verifier, upstream: grafanaUrl },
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
	grafana = Bun.serve<{ user: string | null }>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, self) {
			const url = new URL(request.url);
			if (url.pathname === "/api/live/ws")
				return self.upgrade(request, {
					data: { user: request.headers.get(USER_HEADER) },
					headers: { "Sec-WebSocket-Protocol": "centrifuge" },
				})
					? undefined
					: new Response("no upgrade", { status: 400 });
			seen = {
				method: request.method,
				path: url.pathname + url.search,
				headers: request.headers,
				body: await request.text(),
			};
			if (url.pathname === "/login") return new Response(null, { status: 302, headers: { Location: "/" } });
			if (url.pathname === "/public/app.js") return new Response(null, { status: 304, headers: { ETag: '"a"' } });
			const headers = new Headers({ "Content-Type": "application/json", Connection: "close" });
			headers.append("Set-Cookie", "grafana_session=a; Path=/");
			headers.append("Set-Cookie", "grafana_session_expiry=b; Path=/");
			return new Response(JSON.stringify({ ok: true }), { status: 207, headers });
		},
		websocket: {
			open(ws) {
				ws.send(`hello ${ws.data.user}`);
			},
			message(ws, message) {
				if (message === "bye") ws.close(4000, "done");
				else ws.send(`echo ${message}`);
			},
		},
	});
	server = serve(new URL(grafana.url.origin));
	unproxied = serve();
});

afterAll(async () => {
	await Promise.all([server?.stop(true), unproxied?.stop(true), grafana?.stop(true)]);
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
	const outage = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: { url: "http://127.0.0.1:1", user: "r", password: "" }, tokens: [] },
			ingest: {
				db: { url: "http://127.0.0.1:1", user: "w", password: "" },
				tokens: [],
				oidc: null,
				now: Date.now,
			},
			grafana: { verify: down, upstream: new URL(grafana.url.origin) },
		}),
	});
	try {
		const response = await fetch(new URL("/", outage.url), { headers: { "Cf-Access-Jwt-Assertion": unkeyed } });
		expect(response.status).toBe(503);
	} finally {
		await outage.stop(true);
	}
});

test("every route but the server's own needs a valid Access application token, Grafana's API included", async () => {
	const paths = [
		"/",
		"/d/quest-overview",
		"/api/ds/query",
		"/api/dashboards/uid/quest-pr",
		"/api/search",
		"/public/x",
	];
	seen = undefined;
	for (const path of paths) {
		expect((await get(path, null)).status, path).toBe(401);
		// A client's own user header never stands in for Access.
		expect((await get(path, null, { headers: { [USER_HEADER]: "admin" } })).status, path).toBe(401);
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
		expect((await get("/api/ds/query", assertion, { method: "POST", body: "{}" })).status).toBe(401);
	const forged = token.split(".");
	forged[2] = (forged[2]![0] === "A" ? "B" : "A") + forged[2]!.slice(1);
	expect((await get("/", forged.join("."))).status).toBe(401);
	// A refused WebSocket upgrade never reaches Grafana either.
	expect((await get("/api/live/ws", null, { headers: { Upgrade: "websocket", Connection: "Upgrade" } })).status).toBe(
		401,
	);
	expect(seen).toBeUndefined();
	expect(keyReads).toBe(1);
	// The server's own routes keep their own authentication.
	expect((await get("/api/query")).status).toBe(405);
	expect((await get("/api/query", token, { method: "POST", body: "SELECT 1" })).status).toBe(401);
	expect((await get("/ingest/repositories", token)).status).toBe(401);
	expect((await get("/ingest/records", token, { method: "POST", body: "{}" })).status).toBe(401);
	expect((await get("/webhooks/github", token, { method: "POST", body: "{}" })).status).toBe(404);
	expect(seen).toBeUndefined();
	// Without Grafana, every other route is absent.
	expect((await fetch(new URL("/", unproxied.url), { headers: { "Cf-Access-Jwt-Assertion": token } })).status).toBe(
		404,
	);
});

test("a verified request reaches Grafana as its verified user, with no spoofed identity, and its answer returns whole", async () => {
	const response = await get("//evil.example/api/ds/query?from=now-7d&to=now", token, {
		method: "POST",
		body: JSON.stringify({ queries: [{ refId: "A" }] }),
		headers: {
			"Content-Type": "application/json",
			[USER_HEADER]: "admin",
			"X-WEBAUTH-NAME": "Admin",
			"X-Forwarded-For": "10.0.0.1",
			"X-Forwarded-Host": "evil.example",
			Forwarded: "for=10.0.0.1",
			Cookie: "CF_Authorization=jwt; grafana_session=a",
			Authorization: "Basic YWRtaW46YWRtaW4=",
			Host: "kixel.quest",
			Origin: "https://kixel.quest",
		},
	});
	expect(response.status).toBe(207);
	expect(await response.json()).toEqual({ ok: true });
	expect(response.headers.getSetCookie()).toEqual(["grafana_session=a; Path=/", "grafana_session_expiry=b; Path=/"]);
	expect(response.headers.get("content-type")).toBe("application/json");
	expect(seen?.method).toBe("POST");
	// The path stays a path on Grafana's origin, whichever slashes lead it.
	expect(seen?.path.replace(/^\/+/, "/")).toBe("/evil.example/api/ds/query?from=now-7d&to=now");
	expect(seen?.body).toBe(JSON.stringify({ queries: [{ refId: "A" }] }));
	const headers = seen!.headers;
	expect(headers.get(USER_HEADER)).toBe(EMAIL);
	expect(headers.get("x-webauth-name")).toBeNull();
	expect(headers.get("x-forwarded-for")).toBeNull();
	expect(headers.get("x-forwarded-host")).toBeNull();
	expect(headers.get("forwarded")).toBeNull();
	expect(headers.get("cf-access-jwt-assertion")).toBeNull();
	expect(headers.get("cookie")).toBe("grafana_session=a");
	expect(headers.get("authorization")).toBeNull();
	// The public host, which Grafana's CSRF check compares the browser's Origin with.
	expect(headers.get("host")).toBe("kixel.quest");
	// Grafana's redirects reach the browser rather than being followed here.
	const redirect = await get("/login", token, { redirect: "manual" });
	expect(redirect.status).toBe(302);
	expect(redirect.headers.get("location")).toBe("/");
	// A revalidated asset stays a bodiless 304.
	const unchanged = await get("/public/app.js", token, { headers: { "If-None-Match": '"a"' } });
	expect(unchanged.status).toBe(304);
	expect(unchanged.headers.get("etag")).toBe('"a"');
});

test("a state-changing request from another site, or with no Origin, never reaches Grafana", async () => {
	const send = (method: string, origin?: string) =>
		get("/api/dashboards/db", token, {
			method,
			body: method === "GET" ? undefined : "{}",
			headers: { Host: "kixel.quest", ...(origin === undefined ? {} : { Origin: origin }) },
		});
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		for (const origin of [
			"https://evil.example",
			"https://kixel.quest.evil.example",
			"null",
			"not a url",
			undefined,
		]) {
			seen = undefined;
			const response = await send(method, origin);
			expect(response.status).toBe(403);
			expect(seen).toBeUndefined();
		}
		expect((await send(method, "https://kixel.quest")).status).toBe(207);
		expect(seen?.method).toBe(method);
	}
	// Reads need no Origin: a cross-site page can trigger them but not read their answers.
	expect((await send("GET", "https://evil.example")).status).toBe(207);
	expect((await send("GET")).status).toBe(207);
});

test("Grafana being down is a bad gateway", async () => {
	const down = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const origin = new URL(down.url.origin);
	await down.stop(true);
	const proxy = serve(origin);
	try {
		const response = await fetch(new URL("/", proxy.url), { headers: { "Cf-Access-Jwt-Assertion": token } });
		expect(response.status).toBe(502);
	} finally {
		await proxy.stop(true);
	}
});

test("a verified WebSocket relays both ways as the verified user and closes with Grafana's code", async () => {
	const url = new URL("/api/live/ws", server.url);
	url.protocol = "ws:";
	const socket = new WebSocket(url, {
		headers: { "Cf-Access-Jwt-Assertion": token, [USER_HEADER]: "admin" },
		protocols: ["centrifuge"],
	});
	const messages: string[] = [];
	let arrived = () => {};
	socket.addEventListener("message", (event) => {
		messages.push(String(event.data));
		arrived();
	});
	const closed = new Promise<{ code: number; reason: string }>((resolve) =>
		socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason })),
	);
	const received = (count: number) =>
		new Promise<void>((resolve) => {
			arrived = () => {
				if (messages.length >= count) resolve();
			};
			arrived();
		});
	const first = received(1);
	await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
	expect(socket.protocol).toBe("centrifuge");
	await first;
	socket.send("ping");
	await received(2);
	expect(messages).toEqual([`hello ${EMAIL}`, "echo ping"]);
	socket.send("bye");
	expect(await closed).toEqual({ code: 4000, reason: "done" });
});

test("GRAFANA_URL must be a bare http(s) origin", () => {
	expect(upstream("http://127.0.0.1:3000").href).toBe("http://127.0.0.1:3000/");
	for (const bad of ["ftp://127.0.0.1", "http://127.0.0.1:3000/grafana", "http://u:p@127.0.0.1", "http://h/?a=1"])
		expect(() => upstream(bad), bad).toThrow(/bare http\(s\) origin/);
});
