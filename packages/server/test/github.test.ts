import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import { github } from "../src/shared/github";

afterEach(() => {
	(globalThis.fetch as unknown as { mockRestore?(): void }).mockRestore?.();
});

test("each repository listing and name lookup mints its own installation token, which only other reads may reuse", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	let minted = 0;
	const used: string[] = [];
	const scopes: unknown[] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens") {
			minted++;
			scopes.push(JSON.parse(String(init?.body)).permissions);
			return Response.json({ token: `t${minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		used.push(`${path} ${new Headers(init?.headers).get("authorization")}`);
		if (path === "/installation/repositories") return Response.json({ repositories: [] });
		if (path === "/repos/old/name") return Response.json({ id: 7, full_name: "new/name" });
		return Response.json({ object: { sha: "a".repeat(40) } });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	await gh.tip(7, "main", 5);
	await gh.listing.repositories(5);
	await gh.listing.repositories(5);
	await gh.resolve("old/name", 5);
	await gh.tip(7, "main", 5);
	expect(used).toEqual([
		"/repositories/7/git/ref/heads/main Bearer t1",
		"/installation/repositories Bearer t2",
		"/installation/repositories Bearer t3",
		"/repos/old/name Bearer t4",
		"/repositories/7/git/ref/heads/main Bearer t4",
	]);
	// Reading claims checks a landing receipt from a watcher App by its queue check runs.
	expect(scopes[0]).toEqual({ contents: "read", pull_requests: "read", checks: "read" });
});

test("a name resolves to the repository GitHub serves it as, by a moved repository's redirect without following it", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const redirects: RequestInit["redirect"][] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens")
			return Response.json({
				token: "t",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			});
		redirects.push(init?.redirect);
		const moved = (location: string) => new Response(null, { status: 301, headers: { location } });
		switch (path) {
			case "/repos/old/moved":
				return moved("https://api.github.com/repositories/42");
			case "/repos/old/elsewhere":
				return moved("https://example.com/repositories/42");
			case "/repos/new/here":
				return Response.json({ id: 7, full_name: "new/here" });
			case "/repos/old/gone":
				return new Response(null, { status: 404 });
			default:
				return new Response(null, { status: 500 });
		}
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	expect(await gh.resolve("old/moved", 5)).toBe(42);
	expect(await gh.resolve("new/here", 5)).toBe(7);
	expect(await gh.resolve("old/gone", 5)).toBeNull();
	expect(gh.resolve("old/elsewhere", 5)).rejects.toThrow("unexpected redirect");
	expect(gh.resolve("old/broken", 5)).rejects.toThrow("HTTP 500");
	expect(redirects.every((r) => r === "manual")).toBe(true);
});

test("review push grants follow immutable IDs, expire after 15 minutes and never cache denials or outages", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const requests: string[] = [];
	let current = 42;
	let answer: unknown = { permission: "write", user: { id: 42 } };
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens") {
			expect(JSON.parse(String(init?.body)).permissions).toEqual({
				contents: "read",
				pull_requests: "read",
				checks: "read",
			});
			return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		requests.push(path);
		if (path.startsWith("/user/")) return Response.json({ id: current, login: "renamed" });
		return answer instanceof Response ? answer : Response.json(answer);
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	const check = (now: number, repository = 7, sender = 42) =>
		gh.canPush({ installation: 5, repository, sender, now });
	expect(await check(0)).toBe(true);
	expect(await check(899_999)).toBe(true);
	expect(requests).toEqual(["/user/42", "/repositories/7/collaborators/renamed/permission"]);
	answer = { permission: "none" };
	expect(await check(0, 8)).toBe(false);
	current = 43;
	expect(await check(0, 7, 43)).toBe(false);
	await expect(check(900_000)).rejects.toThrow("ID");
	current = 42;
	answer = { permission: "read", user: { id: 42 } };
	expect(await check(900_000)).toBe(false);
	for (answer of [
		{ permission: "admin" },
		{ permission: "write", user: { id: 43 } },
		{ permission: "unknown" },
		new Response(null, { status: 404 }),
	]) {
		await expect(check(900_000)).rejects.toThrow();
	}
	answer = { permission: "maintain", user: { id: 42 } };
	expect(await check(900_000)).toBe(true);
	answer = { permission: "none" };
	expect(await gh.canPush({ installation: 5, repository: 7, sender: 42, now: 900_001, fresh: true })).toBe(false);
});

test("native membership requires a complete GraphQL result for the same head and base", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const pulls = [1, 2, 3, 4].map((number) => ({
		number,
		node_id: "p" + number,
		state: "open",
		head: { sha: "head" },
		base: { ref: "main" },
	}));
	const nodes = pulls.map(({ number }) => ({
		number,
		headRefOid: number === 2 ? "old" : "head",
		baseRefName: number === 3 ? "next" : "main",
		mergeQueueEntry: number === 4 ? null : { id: "entry" },
	}));
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/app/installations/5/access_tokens")
			return Response.json({
				token: "t",
				expires_at: new Date(Date.now() + 3600000).toISOString(),
			});
		expect(JSON.parse(String(init?.body)).variables.ids).toEqual(["p1", "p2", "p3", "p4"]);
		return Response.json({ data: { nodes } });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	expect(await gh.queued(pulls, 5)).toEqual(new Set([1]));
	nodes.pop();
	await expect(gh.queued(pulls, 5)).rejects.toThrow("incomplete");
});
