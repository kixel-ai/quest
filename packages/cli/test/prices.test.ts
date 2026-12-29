import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";

import { fetchPrices } from "../src/telemetry/prices";
import { Refused } from "../src/telemetry/tokens";
import { tempDir } from "./fixture";
import { pricesResponse } from "./send-fixture";

const TARGET = { url: "https://kixel.example", token: "secret" };

/** A host reading prices from a server whose answer a test swaps. */
function host() {
	const env = { XDG_CACHE_HOME: tempDir() };
	const answers: number[] = [];
	const warnings: string[] = [];
	const server = { answer: (init?: RequestInit): Response => pricesResponse("one", init) };
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		expect(new URL(String(input)).pathname).toBe(INGEST_PRICES);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
		expect(init?.redirect).toBe("error");
		const response = server.answer(init);
		answers.push(response.status);
		return response;
	}) as typeof globalThis.fetch;
	const read = (target = TARGET) => fetchPrices({ env, fetch }, target, (line) => warnings.push(line));
	return { read, server, answers, warnings, dir: join(env.XDG_CACHE_HOME, "quest", "prices") };
}

test("the catalog is downloaded once, revalidated, and replaced when the server's changes", async () => {
	const { read, server, answers, warnings, dir } = host();
	const first = await read();
	expect(readFileSync(first.path, "utf8")).toBe("one");
	expect(await read()).toEqual(first);
	expect(answers).toEqual([200, 304]);

	// Cloudflare weakens the tag of a response it compresses.
	server.answer = () => new Response("two", { headers: { etag: `W/${pricesResponse("two").headers.get("etag")}` } });
	const second = await read();
	expect(readFileSync(second.path, "utf8")).toBe("two");
	expect(second.digest).not.toBe(first.digest);
	// Replaced in place, leaving no draft.
	expect(readdirSync(dir)).toHaveLength(1);
	expect(warnings).toEqual([]);
});

test("a damaged cache is downloaded again", async () => {
	const { read, answers } = host();
	const first = await read();
	writeFileSync(first.path, "on");
	expect(await read()).toEqual(first);
	expect(readFileSync(first.path, "utf8")).toBe("one");
	expect(answers).toEqual([200, 200]);
});

const outages: [string, () => Response][] = [
	[
		"no answer",
		() => {
			throw new TypeError("offline");
		},
	],
	["a 503", () => new Response("down", { status: 503 })],
	["a 429", () => new Response("slow", { status: 429 })],
];
test.each(outages)("%s falls back to the cached catalog with a warning, and fails without one", async (_, answer) => {
	const { read, server, warnings, dir } = host();
	const up = server.answer;
	server.answer = answer;
	await expect(read()).rejects.toThrow();
	expect(warnings).toEqual([]);
	server.answer = up;
	const cached = await read();
	server.answer = answer;
	expect(await read()).toEqual(cached);
	expect(warnings).toHaveLength(1);
	// Another server's catalog is no stand-in.
	await expect(read({ ...TARGET, url: "https://other.example" })).rejects.toThrow();
	expect(readdirSync(dir)).toHaveLength(1);
});

test("a refused or unknown request, and a body its ETag does not name, fail even with a cached catalog", async () => {
	const { read, server, warnings } = host();
	const cached = await read();
	for (const status of [401, 403]) {
		server.answer = () => new Response("", { status });
		await expect(read()).rejects.toBeInstanceOf(Refused);
	}
	server.answer = () => new Response("", { status: 404 });
	await expect(read()).rejects.toThrow("answered HTTP 404");
	for (const etag of [undefined, `"${"0".repeat(64)}"`]) {
		server.answer = () => new Response("<html>", { headers: etag ? { etag } : {} });
		await expect(read()).rejects.toThrow("does not match its ETag");
	}
	expect(readFileSync(cached.path, "utf8")).toBe("one");
	expect(warnings).toEqual([]);
});
