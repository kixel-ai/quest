// `GET /ingest/prices` as the CLI fetches it, and the catalog behind it against the models the CLI routes to.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { HarnessName } from "@kixel-ai/quest-cli/review/harness";
import { ADVICE, type Model, REVIEWS, WRITERS } from "@kixel-ai/quest-cli/review/models";
import { fetchPrices } from "@kixel-ai/quest-cli/telemetry/prices";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { type Catalog, priceCatalog } from "@kixel-ai/quest-server/prices";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

import { ingestServer, NOW, QUERY_TOKEN, TOKEN } from "./server";

const server = ingestServer();

test("the CLI caches the served catalog, then revalidates it, with an ingest token only", async () => {
	const statuses: number[] = [];
	const recorded = (async (input: string | URL | Request, init?: RequestInit) => {
		const response = await fetch(input, init);
		statuses.push(response.status);
		return response;
	}) as typeof globalThis.fetch;
	const env = { XDG_CACHE_HOME: tempDir() };
	const warnings: string[] = [];
	const read = (token: string) =>
		fetchPrices({ env, fetch: recorded }, { url: server.origin, token }, (line) => warnings.push(line));
	for (const token of ["wrong", QUERY_TOKEN]) await expect(read(token)).rejects.toThrow("answered HTTP 401");
	const first = await read(TOKEN);
	expect(readFileSync(first.path, "utf8") === priceCatalog(NOW).body).toBe(true);
	expect(await read(TOKEN)).toEqual(first);
	expect(statuses).toEqual([401, 401, 200, 304]);
	expect(warnings).toEqual([]);
	expect((await fetch(server.origin + INGEST_PRICES)).status).toBe(401);
});

/** The catalog provider token-max bills each harness's sessions to. */
const PROVIDERS: Record<HarnessName, string> = { claude: "anthropic", codex: "openai", agy: "google" };

const ROUTED: Model[] = [
	...Object.values(WRITERS).flat(),
	...Object.values(ADVICE).flat(),
	...Object.values(REVIEWS).flatMap((ladder) => ladder.models),
];

/** The routed models, as `provider/model`, that `catalog` lacks an input, output, or cache-read rate for. */
function unpriced(catalog: Catalog): string[] {
	const missing = ROUTED.filter(({ harness, model }) => {
		const cost = catalog[PROVIDERS[harness]]?.models[model]?.cost as Record<string, unknown> | undefined;
		return !["input", "output", "cache_read"].every((rate) => Number(cost?.[rate]) > 0);
	});
	return [...new Set(missing.map(({ harness, model }) => `${PROVIDERS[harness]}/${model}`))];
}

test("the served catalog prices every routed model", () => {
	const catalog = JSON.parse(priceCatalog(Date.now()).body) as Catalog;
	// On a failure, run `just prices`.
	expect(unpriced(catalog)).toEqual([]);
	const { harness, model } = WRITERS.XS[0]!;
	delete catalog[PROVIDERS[harness]]!.models[model];
	expect(unpriced(catalog)).toEqual([`${PROVIDERS[harness]}/${model}`]);
});
