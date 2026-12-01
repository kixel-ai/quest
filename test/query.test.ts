import { expect, test } from "bun:test";

import { DEFAULT_SERVER, query, serverUrl } from "../packages/cli/src/query";

test("the server URL is an HTTPS origin, or HTTP only to this host", () => {
	expect(serverUrl({})).toBe(DEFAULT_SERVER);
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
	await expect(query("SELECT 1", "tsv", { env: {}, fetch: fake })).rejects.toThrow(/QUEST_QUERY_TOKEN is not set/);
	await expect(query(" ", "tsv", { env: { QUEST_QUERY_TOKEN: "t" }, fetch: fake })).rejects.toThrow(/empty/);
	expect(await query("SELECT 1", "markdown", { env: { QUEST_QUERY_TOKEN: "t" }, fetch: fake })).toBe("a\n1\n");
	expect(sent).toHaveLength(1);
	expect(sent[0]!.url).toBe(`${DEFAULT_SERVER}/api/query?format=markdown`);
	expect(sent[0]!.init.redirect).toBe("error");
	expect((sent[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer t");
});
