import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { githubApp } from "../src/github-app";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** An App over a fake GitHub that mints a numbered token per request, each lasting an hour, at a settable time. */
async function harness() {
	const state = { now: NOW, minted: [] as { installation: string; body: unknown; jwt: string }[], status: 201 };
	const app = await githubApp({
		id: 42,
		pem: PEM,
		userAgent: "test-agent",
		now: () => state.now,
		fetch: (async (input: string | URL | Request, init: RequestInit = {}) => {
			const url = new URL(String(input));
			const headers = init.headers as Record<string, string>;
			expect(url.origin).toBe("https://api.github.com");
			expect(headers["User-Agent"]).toBe("test-agent");
			const installation = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname)?.[1];
			if (installation === undefined) return Response.json({ path: url.pathname, redirect: init.redirect });
			expect(init.method).toBe("POST");
			expect(headers["Content-Type"]).toBe("application/json");
			if (state.status !== 201) return new Response("no", { status: state.status });
			state.minted.push({
				installation,
				body: JSON.parse(String(init.body)),
				jwt: headers.Authorization!.slice("Bearer ".length),
			});
			return Response.json(
				{ token: `t${state.minted.length}`, expires_at: new Date(state.now + 60 * 60 * 1000).toISOString() },
				{ status: 201 },
			);
		}) as unknown as typeof fetch,
	});
	return { app, state };
}

const read = { permissions: { contents: "read" } } as const;

test("the App's JWT is RS256-signed by its PKCS#1 key, naming the App, backdated a minute, and good for nine", async () => {
	const { app } = await harness();
	const [head, body, signature] = (await app.jwt()).split(".") as [string, string, string];
	const decode = (text: string) => JSON.parse(Buffer.from(text, "base64url").toString());
	expect(decode(head)).toEqual({ alg: "RS256", typ: "JWT" });
	expect(decode(body)).toEqual({ iat: NOW / 1000 - 60, exp: NOW / 1000 + 9 * 60, iss: 42 });
	const verifyKey = await crypto.subtle.importKey(
		"spki",
		publicKey.export({ type: "spki", format: "der" }),
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["verify"],
	);
	const signed = await crypto.subtle.verify(
		"RSASSA-PKCS1-v1_5",
		verifyKey,
		Buffer.from(signature, "base64url"),
		new TextEncoder().encode(`${head}.${body}`),
	);
	expect(signed).toBe(true);
});

test("installation tokens are cached per installation and scope until five minutes before they expire", async () => {
	const { app, state } = await harness();
	expect(await app.token(7, read)).toBe("t1");
	expect(await app.token(7, read)).toBe("t1");
	expect(state.minted).toEqual([{ installation: "7", body: read, jwt: expect.any(String) }]);
	// Another installation keeps its own token beside the first.
	expect(await app.token(8, read)).toBe("t2");
	expect(await app.token(7, read)).toBe("t1");
	// A token five minutes from expiry is minted anew.
	state.now += 55 * 60 * 1000 - 1;
	expect(await app.token(7, read)).toBe("t1");
	state.now += 1;
	expect(await app.token(7, read)).toBe("t3");
	// `fresh` mints anew and caches the result.
	expect(await app.token(7, read, true)).toBe("t4");
	expect(await app.token(7, read)).toBe("t4");
});

test("an installation holds one token, replaced when another scope asks", async () => {
	const { app, state } = await harness();
	const one = { repositories: [1], permissions: { administration: "write" } } as const;
	const two = { repositories: [2], permissions: { administration: "write" } } as const;
	expect(await app.token(7, one)).toBe("t1");
	expect(await app.token(7, two)).toBe("t2");
	expect(await app.token(7, two)).toBe("t2");
	expect(await app.token(7, one)).toBe("t3");
	expect(state.minted.map(({ body }) => body)).toEqual([
		{ repository_ids: [1], permissions: { administration: "write" } },
		{ repository_ids: [2], permissions: { administration: "write" } },
		{ repository_ids: [1], permissions: { administration: "write" } },
	]);
});

test("refuses invalid ids, failed mints, and paths off the GitHub API", async () => {
	await expect(githubApp({ id: 0, pem: PEM, userAgent: "x" })).rejects.toThrow(/App ID/);
	await expect(githubApp({ id: 1, pem: "not a key", userAgent: "x" })).rejects.toThrow(/PKCS#1/);
	const { app, state } = await harness();
	await expect(app.token(0, read)).rejects.toThrow(/installation ID/);
	state.status = 403;
	await expect(app.token(7, read)).rejects.toThrow(/HTTP 403/);
	await expect(app.request("https://example.com/app", "token")).rejects.toThrow(/outside the GitHub API/);
	await expect(app.request("//example.com/app", "token")).rejects.toThrow(/outside the GitHub API/);
	expect(await (await app.request("/repos/a/b", "token")).json()).toEqual({ path: "/repos/a/b", redirect: "manual" });
});

test("mint returns the token with its ISO expiry and supports repositoryNames", async () => {
	const { app, state } = await harness();
	const minted = await app.mint(9, { repositoryNames: ["quest"], permissions: { contents: "read" } });
	expect(minted).toEqual({
		token: "t1",
		expiresAt: new Date(NOW + 60 * 60 * 1000).toISOString(),
	});
	expect(state.minted).toEqual([
		{
			installation: "9",
			body: { repositories: ["quest"], permissions: { contents: "read" } },
			jwt: expect.any(String),
		},
	]);
});
