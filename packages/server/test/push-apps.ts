// Exercise the real App clients and push checks while letting a test change individual GitHub replies.
import { generateKeyPairSync } from "node:crypto";
import { stubGlobal } from "@kixel-ai/quest-test-support/stubs";
import { github } from "../src/shared/github";

export function pem(): string {
	return generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	}).privateKey;
}

export function spent(reset: number) {
	return new Response(null, {
		status: 403,
		headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset / 1000) },
	});
}

/** Each App covers kixel-ai with its own installation of the same ID. By default all confirm the writer. */
export function pushApps(
	answer: (id: number, step: "installations" | "lookup" | "mint" | "login" | "permission") => Response | undefined,
	extras: number[] = [2],
) {
	const original = fetch;
	stubGlobal("fetch", async (input: URL | string | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin !== "https://api.github.com") return original(input, init);
		const path = url.pathname;
		const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
		if (path === "/app/installations" || path === "/repos/kixel-ai/quest/installation") {
			const { iss } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
			if (path === "/repos/kixel-ai/quest/installation") return answer(iss, "lookup") ?? Response.json({ id: iss });
			return (
				answer(iss, "installations") ??
				Response.json([{ id: iss, account: { login: "kixel-ai" }, repository_selection: "all" }])
			);
		}
		const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
		if (mint) {
			const id = Number(mint[1]);
			return (
				answer(id, "mint") ??
				Response.json({
					token: `ghs_${id}`,
					expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				})
			);
		}
		const id = Number(token.slice("ghs_".length));
		if (path === "/user/432854") return answer(id, "login") ?? Response.json({ id: 432854, login: "kixelated" });
		if (/^\/repositories\/\d+\/collaborators\/kixelated\/permission$/.test(path))
			return answer(id, "permission") ?? Response.json({ permission: "admin", user: { id: 432854 } });
		throw new Error(`unexpected ${path}`);
	});
	const key = pem();
	return github(1, key, async () => {}, { readApps: extras.map((id) => ({ id, pem: key })) });
}
