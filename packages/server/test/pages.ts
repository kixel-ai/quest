// Measure the actual server route against a generated 90-day ClickHouse store.
// bun packages/server/test/pages.ts [scale] [runs]
import { dashboard } from "../dashboards/server";
import { pages } from "../dashboards/pages";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { startClickHouse } from "./clickhouse";
import { populate } from "./fixture";

const clickhouse = await startClickHouse();
try {
	const db = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await populate(db, Number(process.argv[2] ?? 1));
	let at = Date.now();
	const serve = dashboard(
		async () => "user",
		{ ...db, user: READONLY_USER, password: "reader" },
		{ expectedHosts: [], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) },
		() => at,
	);
	for (const page of Object.keys(pages)) {
		const load = async () => {
			const start = performance.now();
			const response = await serve(
				new Request("http://local/dashboard/" + page + (page === "project" ? "?repo=kixel-ai/quest" : "")),
			);
			if (!response.ok) throw new Error(await response.text());
			const bytes = (await response.arrayBuffer()).byteLength;
			return { ms: Math.round(performance.now() - start), bytes };
		};
		for (let i = 0; i < Number(process.argv[3] ?? 1); i++) {
			at += 60_000;
			console.log(page, { cold: await load(), cached: await load() });
		}
	}
} finally {
	await clickhouse.stop();
}
