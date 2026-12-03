import { TASK_CACHE_EVENTS_LIMIT, parseTaskCacheEvent, type TaskCacheEvent } from "@kixel-ai/quest-core/core";

import { bearer, match } from "./auth";
import { insert } from "./clickhouse";
import { bounded, json } from "./http";
import type { IngestConfig } from "./ingest";

/** Record the remote cache's answer to one completed lookup, without caller identities or cache keys. */
export async function taskCacheEvent(request: Request, config: IngestConfig): Promise<Response> {
	if (request.method !== "POST") return json(405, { error: "use POST with the JSON body" }, { Allow: "POST" });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null || match(token, config.taskCacheTokens ?? []) < 0)
		return json(401, { error: "a cache events token is required" }, { "WWW-Authenticate": "Bearer" });
	const now = config.now();
	const body = await bounded(request, TASK_CACHE_EVENTS_LIMIT);
	if (body === null) return json(413, { error: `the body is over ${TASK_CACHE_EVENTS_LIMIT} bytes` });
	let event: TaskCacheEvent;
	try {
		event = parseTaskCacheEvent(JSON.parse(body));
	} catch (error) {
		return json(400, { error: (error as Error).message });
	}
	const hour = Math.floor(now / 3_600_000) * 3600;
	const tasks = Map.groupBy(event.units, ({ task }) => task);
	const rows = Array.from(tasks, ([task, units]) => {
		let hits = 0;
		let saved = 0;
		for (const { seconds } of units) {
			if (seconds === null) continue;
			hits++;
			saved += seconds;
		}
		return {
			hour,
			repository: event.repository,
			task,
			authenticated: event.authenticated,
			requests: 1,
			lookups: units.length,
			hits,
			saved_seconds: saved,
		};
	});
	try {
		// Many small POSTs share a flush so each request does not add a ClickHouse part.
		await insert(config.db, "task_cache_events", rows, true);
	} catch (error) {
		console.error("task cache event insert failed", error);
		return json(502, { error: "the database refused or did not answer the insert" });
	}
	return new Response(null, { status: 204 });
}
