// `GET /ingest/prices`: the model price catalog in `packages/server/assets/prices/`, which `quest records flush`
// passes to `token-max --prices-file`. It takes no post, so it has no module in src/endpoints/, whose every module the
// `server-skew` check pairs with the bodies its senders post.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** A models.dev catalog, by provider and then model, as far as merging rates into it reads. */
export type Catalog = Record<string, { models: Record<string, { cost?: object }> }>;

/** Rates that end at `until`, when the catalog's own undated rates replace them. */
export interface DatedRate {
	provider: string;
	model: string;
	until: string;
	cost: object;
}

const ALIASES = [
	// Antigravity ACP reports this label for the model that `agy models` calls gemini-4-hydrogen.
	{ provider: "google", alias: "gemini-4-hydrogen-tiered", model: "gemini-4-hydrogen" },
	{ provider: "xai", alias: "grok-5-beta", model: "grok-5" },
];

const active = (dated: readonly DatedRate[], now: number) => dated.filter(({ until }) => now < Date.parse(until));

/** Fill missing list prices, apply rates in force at `now` (epoch ms), then fill missing aliases. */
export function applyRates(catalog: Catalog, dated: readonly DatedRate[], now: number): Catalog {
	// https://models.dev/api.json lacks both Grok 5 IDs (2027-01-01). Use list prices until it adds them.
	// https://docs.grok.com/developers/pricing (2027-01-01) gives no beta discount end time.
	// Long context starts at 256,000 prompt tokens inclusive. token-max selects tiers by input > size.
	catalog.xai ??= { models: {} };
	catalog.xai.models["grok-5"] ??= {
		cost: {
			input: 2,
			cache_read: 0.2,
			output: 6,
			tiers: [{ tier: { type: "context", size: 255_999 }, input: 4, cache_read: 0.4, output: 12 }],
		},
	};
	for (const { provider, model, cost } of active(dated, now)) {
		const row = catalog[provider]?.models[model];
		if (row === undefined)
			throw new Error(`packages/server/assets/prices/dated.json prices ${provider}/${model}, which models.json lacks`);
		row.cost = cost;
	}
	for (const { provider, alias, model } of ALIASES) {
		const models = catalog[provider]?.models;
		if (models?.[alias] !== undefined) continue;
		const row = models?.[model];
		if (!models || !row) throw new Error(`Price alias ${provider}/${alias} targets missing model ${model}`);
		models[alias] = row;
	}
	return catalog;
}

/** The catalog as served: its JSON and the strong `ETag` naming those bytes by their SHA-256. */
export interface ServedCatalog {
	body: string;
	etag: string;
}

let dated: DatedRate[] | undefined;
/** The catalog last served, by the dated rates in force in it, since only their ending changes it while a server runs. */
let served: (ServedCatalog & { key: string }) | undefined;

/** The shipped catalog with the rates in force at `now`, epoch ms. */
export function priceCatalog(now: number): ServedCatalog {
	dated ??= JSON.parse(readFileSync(new URL("../assets/prices/dated.json", import.meta.url), "utf8")) as DatedRate[];
	const key = JSON.stringify(active(dated, now));
	if (served?.key !== key) {
		const models = readFileSync(new URL("../assets/prices/models.json", import.meta.url), "utf8");
		const body = JSON.stringify(applyRates(JSON.parse(models) as Catalog, dated, now));
		served = { key, body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
	}
	return served;
}

/**
 * Whether an `If-None-Match` header names `etag`. The comparison is weak, as RFC 9110 section 13.1.2 has it, since
 * Cloudflare weakens the tag of a response it compresses.
 */
const names = (header: string, etag: string) =>
	header
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === "*" || tag === etag);

/** Answer an authorized `GET /ingest/prices` with the catalog as of `now`, or a 304 when the caller holds it. */
export function answerPrices(request: Request, now: number): Response {
	const { body, etag } = priceCatalog(now);
	const headers = { ETag: etag, "Cache-Control": "private, no-cache" };
	const held = request.headers.get("If-None-Match");
	if (held !== null && names(held, etag)) return new Response(null, { status: 304, headers });
	return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
}
