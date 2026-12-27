// `GET /ingest/prices` against the catalog the CLI still ships: the two must stay one catalog until the CLI fetches
// the server's.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { catalogFile } from "@kixel-ai/quest-cli/telemetry/prices";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { priceCatalog } from "@kixel-ai/quest-server/prices";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

import { ingestServer, NOW, QUERY_TOKEN, TOKEN } from "./server";

const server = ingestServer();

const get = (token: string | null, held?: string) =>
	fetch(server.origin + INGEST_PRICES, {
		headers: {
			...(token === null ? {} : { Authorization: `Bearer ${token}` }),
			...(held === undefined ? {} : { "If-None-Match": held }),
		},
	});

test("an ingest token reads the catalog the CLI prices with, then revalidates it", async () => {
	for (const token of [null, "wrong", QUERY_TOKEN]) expect((await get(token)).status).toBe(401);
	const response = await get(TOKEN);
	expect(response.status).toBe(200);
	expect(await response.text()).toBe(readFileSync(catalogFile({ XDG_CACHE_HOME: tempDir() }, NOW), "utf8"));
	const again = await get(TOKEN, response.headers.get("ETag")!);
	expect(again.status).toBe(304);
	expect(await again.text()).toBe("");
});

test("the CLI's copy is the server's, file by file and at every dated rate's end", () => {
	const [cli, own] = [
		new URL("../../../packages/cli/assets/prices/", import.meta.url),
		new URL("../../../packages/server/assets/prices/", import.meta.url),
	].map((url) => fileURLToPath(url)) as [string, string];
	expect(readdirSync(cli).sort()).toEqual(readdirSync(own).sort());
	// On a failure, edit the server's copy and copy it over the CLI's, as `just prices` does.
	for (const file of readdirSync(own))
		expect(readFileSync(cli + file, "utf8") === readFileSync(own + file, "utf8"), file).toBe(true);
	const env = { XDG_CACHE_HOME: tempDir() };
	const dated = JSON.parse(readFileSync(`${own}dated.json`, "utf8")) as { until: string }[];
	for (const at of dated.flatMap(({ until }) => [Date.parse(until) - 1, Date.parse(until)]))
		expect(readFileSync(catalogFile(env, at), "utf8") === priceCatalog(at).body).toBe(true);
});
