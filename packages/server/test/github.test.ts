import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import { github } from "../src/github";

afterEach(() => {
	(globalThis.fetch as unknown as { mockRestore?(): void }).mockRestore?.();
});

test("each repository listing mints its own installation token, which only reads may reuse", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	let minted = 0;
	const used: string[] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens") {
			minted++;
			return Response.json({ token: `t${minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		used.push(`${path} ${new Headers(init?.headers).get("authorization")}`);
		if (path === "/installation/repositories") return Response.json({ repositories: [] });
		return Response.json({ object: { sha: "a".repeat(40) } });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	await gh.tip(7, "main", 5);
	await gh.listing.repositories(5);
	await gh.listing.repositories(5);
	await gh.tip(7, "main", 5);
	expect(used).toEqual([
		"/repositories/7/git/ref/heads/main Bearer t1",
		"/installation/repositories Bearer t2",
		"/installation/repositories Bearer t3",
		"/repositories/7/git/ref/heads/main Bearer t3",
	]);
});
