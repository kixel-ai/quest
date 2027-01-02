import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { INGEST_PRICES } from "@kixel-ai/quest-protocol/ingest";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

import { brokerTokens, ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { views } from "../src/migrate";
import { applyRates, type Catalog, type DatedRate, priceCatalog } from "../src/prices";
import { rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const asset = <T>(name: string): T =>
	JSON.parse(readFileSync(new URL(`../assets/prices/${name}`, import.meta.url), "utf8")) as T;
const shipped = () => asset<Catalog>("models.json");
const DATED = asset<DatedRate[]>("dated.json");
const cost = (catalog: Catalog, { provider, model }: { provider: string; model: string }) =>
	catalog[provider]?.models[model]?.cost;

describe("applyRates", () => {
	const END = Date.parse("2030-01-01T00:00:00Z");
	const rate = { provider: "google", model: "new", until: "2030-01-01T00:00:00Z", cost: { input: 1 } };
	const catalog = (): Catalog => ({
		google: { models: { "gemini-4-hydrogen": { cost: { input: 4 } }, new: { cost: { input: 2, output: 3 } } } },
	});

	test("a dated rate replaces the whole cost until the moment it ends", () => {
		expect(cost(applyRates(catalog(), [rate], END - 1), rate)).toEqual({ input: 1 });
		expect(cost(applyRates(catalog(), [rate], END), rate)).toEqual({ input: 2, output: 3 });
	});

	test("a rate in force for a model the catalog lacks fails, and an ended one does not", () => {
		const gone = { ...rate, model: "gone" };
		expect(() => applyRates(catalog(), [gone], END - 1)).toThrow("prices google/gone, which models.json lacks");
		expect(() => applyRates(catalog(), [gone], END)).not.toThrow();
	});

	test("an alias shares its model's row unless the catalog has its own", () => {
		const alias = { provider: "google", model: "gemini-4-hydrogen-tiered" };
		expect(cost(applyRates(catalog(), [], END), alias)).toEqual({ input: 4 });
		const own = catalog();
		own.google!.models[alias.model] = { cost: { input: 5 } };
		expect(cost(applyRates(own, [], END), alias)).toEqual({ input: 5 });
		expect(() => applyRates({ google: { models: {} } }, [], END)).toThrow("targets missing model gemini-4-hydrogen");
	});

	test("upstream Grok 5 rows take precedence over the local list price and alias", () => {
		const list = () => ({ "grok-5": { cost: { input: 3 } } });
		const beta = { provider: "xai", model: "grok-5-beta" };
		const aliased = applyRates({ ...catalog(), xai: { models: list() } }, [], END);
		expect(cost(aliased, beta)).toEqual({ input: 3 });
		const models = { ...list(), "grok-5-beta": { cost: { input: 1 } } };
		const own = applyRates({ ...catalog(), xai: { models } }, [], END);
		expect(cost(own, { provider: "xai", model: "grok-5" })).toEqual({ input: 3 });
		expect(cost(own, beta)).toEqual({ input: 1 });
	});
});

test("both Grok 5 IDs serve list prices with long context starting at 256k prompt tokens", () => {
	const catalog = JSON.parse(priceCatalog(Date.parse("2027-01-01T00:00:00Z")).body) as Catalog;
	for (const model of ["grok-5", "grok-5-beta"]) {
		// A refresh may add fields. Recheck changes to the billing rates or the inclusive threshold.
		expect(cost(catalog, { provider: "xai", model })).toMatchObject({
			input: 2,
			cache_read: 0.2,
			output: 6,
			tiers: [{ tier: { type: "context", size: 255_999 }, input: 4, cache_read: 0.4, output: 12 }],
		});
	}
});

test("the shipped dated rates each hold until they end, then the catalog's own do, under another tag", () => {
	for (const rate of DATED) {
		const end = Date.parse(rate.until);
		const [before, after] = [priceCatalog(end - 1), priceCatalog(end)];
		expect(cost(JSON.parse(before.body), rate)).toEqual(rate.cost);
		expect(cost(JSON.parse(after.body), rate)).toEqual(cost(shipped(), rate));
		expect(before.etag).not.toBe(after.etag);
		// The catalog kept from the last request never answers for another time.
		expect(priceCatalog(end - 1)).toEqual(before);
	}
});

test("ui_prompt_cache saves list input less cached input for every priced model", async () => {
	const { db } = await sharedClickHouse();
	// Run the view's rate expression in ClickHouse. Enumerate its map, plus the dated models priced outside it.
	const view = views().find(({ name }) => name === "ui_prompt_cache")!;
	const [rates] = view.sql.match(/\bWITH\b[\s\S]+? AS saved\b/)!;
	// Derive both lists from SQL so pruning expired catalog entries cannot silently drop coverage.
	const [, flash] = rates.match(/\bmodel IN \(([^)]+)\)/)!;
	const cutoffs = new Set([Date.UTC(2027, 0, 1), ...DATED.map(({ until }) => Date.parse(until))]);
	for (const at of [...cutoffs].flatMap((end) => [end - 1, end])) {
		const catalog = JSON.parse(priceCatalog(at).body) as Catalog;
		const savings = await rows<{ model: string; rate: number }>(
			db,
			`${rates}
			SELECT arrayJoin(arrayConcat(mapKeys(rates), [${flash}])) AS model,
				saved(model, fromUnixTimestamp64Milli(${at})) AS rate`,
		);
		expect(savings.length).toBeGreaterThan(0);
		expect(new Set(savings.map(({ model }) => model)).size).toBe(savings.length);
		for (const { model, rate } of savings) {
			const source = ["openai", "anthropic", "google", "xai"].filter((provider) => catalog[provider]?.models[model]);
			expect(source, model).toHaveLength(1);
			const price = cost(catalog, { provider: source[0]!, model }) as { input: number; cache_read: number };
			expect(rate, `${model} at ${new Date(at).toISOString()}`).toBeCloseTo(price.input - price.cache_read, 12);
		}
	}
});

describe("GET /ingest/prices", () => {
	const tokens = ingestTokens(`ada:1@desk=${sha256("ingest")}`);
	// The route reads no database and asks GitHub nothing, so neither is served.
	const db = { url: "http://127.0.0.1:1", user: "none", password: "" };
	let now = 0;
	const { fetch } = routes({
		query: { readonly: db, tokens: tokenDigests(sha256("query")) },
		ingest: {
			db,
			tokens,
			brokerTokens: brokerTokens(`ada:1@desk=${sha256("broker")}`, tokens),
			oidc: null,
			canPush: async () => {
				throw new Error("unexpected canPush");
			},
			now: () => now,
		},
	});
	const get = (headers: Record<string, string> = {}, method = "GET") =>
		fetch(
			new Request(`http://quest${INGEST_PRICES}`, { method, headers: { Authorization: "Bearer ingest", ...headers } }),
		);

	test("refuses every credential but an ingest token, and every method but GET", async () => {
		const missing = await fetch(new Request(`http://quest${INGEST_PRICES}`));
		expect(missing.status).toBe(401);
		expect(missing.headers.get("WWW-Authenticate")).toBe("Bearer");
		const { etag } = priceCatalog(now);
		// Nor does holding the catalog spare a caller the token.
		for (const token of ["wrong", "query", "broker", "job.test.signature"])
			expect((await get({ Authorization: `Bearer ${token}`, "If-None-Match": etag })).status, token).toBe(401);
		const posted = await get({}, "POST");
		expect(posted.status).toBe(405);
		expect(posted.headers.get("Allow")).toBe("GET");
	});

	test("answers the catalog under the strong tag of its own bytes", async () => {
		const response = await get();
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/json");
		expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
		const body = await response.text();
		expect(response.headers.get("ETag")).toBe(`"${sha256(body)}"`);
		expect(Object.keys(JSON.parse(body))).toEqual(Object.keys(shipped()));
	});

	test("answers 304 with no body only to a caller naming the current tag", async () => {
		const { etag } = priceCatalog(now);
		for (const held of [etag, `W/${etag}`, `"other", ${etag}`, `"other",W/${etag}`, "*"]) {
			const response = await get({ "If-None-Match": held });
			expect(response.status, held).toBe(304);
			expect(response.headers.get("ETag")).toBe(etag);
			expect(await response.text()).toBe("");
		}
		for (const held of ['"other"', etag.slice(1, -1), ""])
			expect((await get({ "If-None-Match": held })).status, held).toBe(200);
	});

	test.skipIf(DATED.length === 0)("a tag from before a dated rate ended no longer matches", async () => {
		const end = Date.parse(DATED[0]!.until);
		now = end - 1;
		const etag = (await get()).headers.get("ETag")!;
		expect((await get({ "If-None-Match": etag })).status).toBe(304);
		now = end;
		expect((await get({ "If-None-Match": etag })).status).toBe(200);
	});
});

// Each case merges into the expected models.json and retired.json, or fails with each line of its `error`.
describe.skipIf(process.platform === "win32")("just prices-merge", () => {
	const cases = join(import.meta.dirname, "fixtures/prices");
	for (const name of readdirSync(cases))
		test(name, () => {
			const dir = join(cases, name);
			const out = tempDir();
			const ran = spawnSync("just", ["prices-merge", dir, join(dir, "api.json"), out], {
				cwd: join(import.meta.dirname, "../../.."),
				encoding: "utf8",
			});
			if (ran.error) throw ran.error;
			const error = join(dir, "error");
			if (existsSync(error)) {
				expect(ran.status).not.toBe(0);
				for (const line of readFileSync(error, "utf8").trimEnd().split("\n")) expect(ran.stderr).toContain(line);
				return;
			}
			expect(ran.stderr).toBe("");
			for (const file of ["models.json", "retired.json"])
				expect(readFileSync(join(out, file), "utf8")).toBe(readFileSync(join(dir, "expect", file), "utf8"));
		});
});
