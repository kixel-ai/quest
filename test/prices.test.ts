import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { HarnessName } from "../packages/cli/src/harness";
import { ADVICE, type Model, REVIEWS, WRITERS } from "../packages/cli/src/models";

/** The parts of token-max's catalog that price a model, by provider and then model. */
type Catalog = Record<string, { models: Record<string, { cost?: Record<string, unknown> }> }>;

/** The catalog provider token-max bills each harness's sessions to. */
const PROVIDERS: Record<HarnessName, string> = { claude: "anthropic", codex: "openai", agy: "google" };

const ROUTED: Model[] = [
	...Object.values(WRITERS).flat(),
	...[REVIEWS, ADVICE].flatMap((ladders) => Object.values(ladders).flatMap((ladder) => ladder.models)),
];

/** The routed models, as `provider/model`, that `catalog` lacks an input, output, or cache-read rate for. */
function unpriced(catalog: Catalog): string[] {
	const missing = ROUTED.filter(({ harness, model }) => {
		const cost = catalog[PROVIDERS[harness]]?.models[model]?.cost;
		return !["input", "output", "cache_read"].every((rate) => Number(cost?.[rate]) > 0);
	});
	return [...new Set(missing.map(({ harness, model }) => `${PROVIDERS[harness]}/${model}`))];
}

// The dev shells set TOKEN_MAX_PRICES to the pinned catalog. Without Nix nothing pins one, so there is none to check.
test.skipIf(!process.env.IN_NIX_SHELL)("the pinned token-max prices every routed model", () => {
	const path = process.env.TOKEN_MAX_PRICES;
	if (!path) throw new Error("TOKEN_MAX_PRICES is unset; run this in the flake's test or default dev shell");
	const catalog: Catalog = JSON.parse(readFileSync(path, "utf8"));
	// On a failure, bump the flake's token-max lock to a revision that prices the model.
	expect(unpriced(catalog)).toEqual([]);

	const { harness, model } = WRITERS.XS[0]!;
	delete catalog[PROVIDERS[harness]]!.models[model];
	expect(unpriced(catalog)).toEqual([`${PROVIDERS[harness]}/${model}`]);
});
