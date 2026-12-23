import { expect, test } from "bun:test";

import { query, serverUrl } from "../packages/cli/src/telemetry/query";
import { tempDir } from "./fixture";

test("the server URL is required, and an HTTPS origin or HTTP only to this host", () => {
	expect(() => serverUrl({})).toThrow(/QUEST_INGEST_URL is not set/);
	expect(() => serverUrl({ QUEST_INGEST_URL: "" })).toThrow(/QUEST_INGEST_URL is not set/);
	expect(serverUrl({ QUEST_INGEST_URL: "https://kixel.quest" })).toBe("https://kixel.quest");
	expect(serverUrl({ QUEST_INGEST_URL: "http://127.0.0.1:8080" })).toBe("http://127.0.0.1:8080");
	expect(() => serverUrl({ QUEST_INGEST_URL: "http://example.com" })).toThrow(/not an HTTPS URL/);
	expect(() => serverUrl({ QUEST_INGEST_URL: "https://example.com/api" })).toThrow(/not an origin/);
	expect(() => serverUrl({ QUEST_INGEST_URL: "nope" })).toThrow(/not a URL/);
});

test("a query needs SQL and the token, and sends the token to the server alone", async () => {
	const sent: { url: string; init: RequestInit }[] = [];
	const fake = (async (url: string, init: RequestInit) => {
		sent.push({ url, init });
		return new Response("a\n1\n");
	}) as unknown as typeof fetch;
	await expect(query("SELECT 1", "tsv", { env: { XDG_CONFIG_HOME: tempDir() }, fetch: fake })).rejects.toThrow(
		/QUEST_QUERY_TOKEN is not set/,
	);
	const env = { QUEST_INGEST_URL: "https://quest.example", QUEST_QUERY_TOKEN: "t" };
	await expect(query("SELECT 1", "tsv", { env: { QUEST_QUERY_TOKEN: "t" }, fetch: fake })).rejects.toThrow(
		/QUEST_INGEST_URL is not set/,
	);
	await expect(query(" ", "tsv", { env, fetch: fake })).rejects.toThrow(/empty/);
	expect(await query("SELECT 1", "markdown", { env, fetch: fake })).toBe("a\n1\n");
	expect(sent).toHaveLength(1);
	expect(sent[0]!.url).toBe("https://quest.example/api/query?format=markdown");
	expect(sent[0]!.init.redirect).toBe("manual");
	expect(new Headers(sent[0]!.init.headers).get("authorization")).toBe("Bearer t");
});
