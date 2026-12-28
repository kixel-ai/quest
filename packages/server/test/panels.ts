// The server the ui suites share: ingest and queries over a leased database, and the filters the dashboard binds.

import { afterAll, beforeAll, expect } from "bun:test";
import { createHash } from "node:crypto";
import { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";
import { parameters, type QueryId, queries } from "../dashboards/queries";
import { ingestTokens } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, send } from "../src/shared/clickhouse";
import { refreshViews, sharedClickHouse } from "./clickhouse";
import { admit } from "./seed";

/** Every stream ui_ingestion_health reports, as the stream freshness table lists them with none arrived: never-seen
 * streams by name, then the admitted repositories. */
export const STREAMS = [
	"alerts",
	"breakage_reports",
	"cache_savings",
	"ci_runs",
	"ci_stages",
	"decisions",
	"host_gate_runs",
	"pulls",
	"quest_trees",
	"queue_events",
	"queue_snapshots",
	"review_runs",
	"sessions",
	"workflow_jobs",
	"workflow_runs",
	"app_repositories",
];

export let db: Connection;
export let reader: Connection;
export let server: ReturnType<typeof Bun.serve>;
/** When the server takes a request to arrive, now unless a test sets it. */
export const clock: { at?: number } = {};
export const cacheToken = "cache-test-token";
export const HOST_TOKEN = "host-metrics-test-token";
export const SECOND_HOST_TOKEN = "second-host-metrics-test-token";

export const postCacheEvent = (body: unknown, token = cacheToken, path = TASK_CACHE_EVENTS_PATH) =>
	fetch(new URL(path, server.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});

/** Run the same filters and defaults the dashboard binds. */
export async function data(id: QueryId, query = "") {
	await refreshViews(db, queries[id].sql);
	const response = await send(reader, queries[id].sql, {
		...parameters(new URLSearchParams(query)),
		default_format: "JSONCompact",
		wait_end_of_query: "1",
	});
	const text = await response.text();
	expect(response.status, `${id}: ${text}`).toBe(200);
	const body = JSON.parse(text) as {
		meta: { name: string }[];
		data: unknown[][];
	};
	return {
		rows: body.data.map((row) => Object.fromEntries(body.meta.map(({ name }, i) => [name, row[i]]))),
	};
}

/** Start the server over clean tables before the calling file's tests, and stop it after them. */
export function servePanels(): void {
	beforeAll(async () => {
		const clickhouse = await sharedClickHouse();
		db = clickhouse.db;
		// Every repository a test's breakages name, as the App's seed admits them.
		await admit(
			db,
			...["kixel-ai/quest", "kixel-ai/other", "cost/lifetime", "cost/edges", "cost/spanning"],
			...["example/paged", "example/rules", "example/month", "example/edges", "example/stale"],
		);
		reader = clickhouse.reader;
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			...routes({
				query: { readonly: clickhouse.reader, tokens: [] },
				ingest: {
					db,
					tokens: ingestTokens(
						[
							`dev:1@ops-fixture=${new Bun.CryptoHasher("sha256").update(HOST_TOKEN).digest("hex")}`,
							`second:2@ops-fixture=${new Bun.CryptoHasher("sha256").update(SECOND_HOST_TOKEN).digest("hex")}`,
						].join(","),
					),
					taskCacheTokens: [createHash("sha256").update(cacheToken).digest()],
					canPush: async () => true,
					oidc: null,
					now: () => clock.at ?? Date.now(),
				},
			}),
		});
	});

	afterAll(async () => {
		await server?.stop(true);
	});
}
