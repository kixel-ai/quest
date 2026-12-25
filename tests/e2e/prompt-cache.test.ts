// Every model `quest` runs, and every one the server holds a subscription multiplier for, has a cache-read saving.

import { expect, test } from "bun:test";
import { REVIEWS, WRITER_MODELS, WRITERS } from "@kixel-ai/quest-cli/review/models";
import { insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { session } from "@kixel-ai/quest-server/test/seed";

test("ui_prompt_cache prices every shipped and subscribed model", async () => {
	const { db, reader } = await sharedClickHouse();
	const shipped = [
		...Object.values(WRITERS).flat(),
		...Object.values(REVIEWS).flatMap((ladder) => ladder.models),
		...Object.values(WRITER_MODELS).flatMap((arms) => Object.values(arms)),
	].map(({ model }) => model);
	const subscribed = await rows<{ model: string }>(
		reader,
		"SELECT arrayJoin(mapKeys(multipliers)) AS model FROM v_subscription_multipliers",
	);
	// `gemini-4` names a family, which Google sells at no one price.
	const models = new Set([...shipped, ...subscribed.map(({ model }) => model)]);
	models.delete("gemini-4");
	expect(models.size).toBeGreaterThan(20);
	await insert(
		db,
		"sessions",
		[...models].map((model) =>
			session({
				harness: "agy",
				session: model,
				models: [{ model, effort: null, input: 0, cache_write: 0, cache_read: 1, output: 0, cost: 0, complete: true }],
			}),
		),
	);
	expect(
		await rows(reader, "SELECT model FROM ui_prompt_cache WHERE days = 7 AND NOT estimated_savings_usd_complete"),
	).toEqual([]);
	expect(await rows(reader, "SELECT model FROM ui_prompt_cache WHERE days = 7")).toHaveLength(models.size);
});
