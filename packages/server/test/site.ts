// The dashboard the pages suites share, over a populated store.

import { beforeAll, expect } from "bun:test";
import { dashboard } from "../dashboards/server";
import { sharedHealth } from "../src/health";
import type { Connection } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { populate } from "./fixture";
import { repositoryId } from "./seed";

export let db: Connection;
export const META_REPO = "tooling/meta";
export let site: ReturnType<typeof dashboard>;
/** The dashboard's time, which a test moves past its cached pages. */
export const clock = { at: Date.now() };
export const repository = "kixel-ai/quest";
export const id = repositoryId(repository);

/** Serve the dashboard over a newly populated store before the calling file's tests. */
export function servePages(): void {
	beforeAll(async () => {
		const clickhouse = await sharedClickHouse();
		db = clickhouse.db;
		await populate(db, 0.25, 16);
		const now = () => clock.at;
		const health = sharedHealth(
			clickhouse.reader,
			{ expectedHosts: ["absent"], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) },
			now,
		);
		site = dashboard(async () => "user", { db: clickhouse.reader, health, metaRepos: [META_REPO], now });
	});
}

export async function get<Row = { cpu_hours: number }>(path: string) {
	const res = await site(new Request(`http://dashboard${path}`));
	expect(res.status, path).toBe(200);
	return (await res.json()) as {
		data: Record<string, unknown[]> & {
			repoSummary: { r: string; seeded: unknown; imports: number | null }[];
		};
		more: boolean;
		rows: Row[];
	};
}
