import { bounded, json } from "@kixel-ai/quest-protocol/http";
import {
	parseTaskCacheEvent,
	TASK_CACHE_EVENTS_LIMIT,
	TASK_CACHE_EVENTS_PATH,
	type TaskCacheEvent,
} from "@kixel-ai/quest-protocol/task-cache";
import type { IngestConfig } from "../admission";
import { bearer, match } from "../auth";
import { budgeted, type Connection, insert, rows } from "../shared/clickhouse";

export const path = TASK_CACHE_EVENTS_PATH;
export const admission = "cache-token";
export const rateLimit = "none" as const;

/** The cache Worker's lookup events. */
export const parse = (body: unknown) => parseTaskCacheEvent(body);

/** A metrics bucket outside the accepted owner/repository name space. */
export const UNATTRIBUTED = "Unattributed";

async function knownTasks(db: Connection, event: TaskCacheEvent): Promise<Set<string>> {
	// A hit proves the pair even for misses in the same lookup. Anonymous misses alone cannot establish it.
	const known = new Set(event.units.filter(({ seconds }) => seconds !== null).map(({ task }) => task));
	const tasks = [...new Set(event.units.map(({ task }) => task))].filter((task) => !known.has(task));
	if (tasks.length === 0) return known;
	const retained = await rows<{ task: string }>(
		db,
		`SELECT DISTINCT task FROM task_cache_events
		WHERE repository = {repository:String} AND task IN {tasks:Array(String)} AND (authenticated OR hits > 0)`,
		{ param_repository: event.repository, param_tasks: `[${tasks.map((task) => `'${task}'`).join(",")}]` },
	);
	for (const { task } of retained) known.add(task);
	return known;
}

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
		event = parse(JSON.parse(body));
	} catch (error) {
		return json(400, { error: (error as Error).message });
	}
	const hour = Math.floor(now / 3_600_000) * 3600;
	const db = budgeted(config.db);
	try {
		const known = event.authenticated ? undefined : await knownTasks(db, event);
		const tasks = new Map<string | null, { lookups: number; hits: number; saved_seconds: number }>();
		for (const { task, seconds } of event.units) {
			const bucket = known === undefined || known.has(task) ? task : null;
			const counts = tasks.get(bucket) ?? { lookups: 0, hits: 0, saved_seconds: 0 };
			counts.lookups++;
			if (seconds !== null) {
				counts.hits++;
				counts.saved_seconds += seconds;
			}
			tasks.set(bucket, counts);
		}
		// Many small POSTs share a flush so each request does not add a ClickHouse part.
		await insert(
			db,
			"task_cache_events",
			Array.from(tasks, ([task, counts]) => ({
				hour,
				repository: task === null ? UNATTRIBUTED : event.repository,
				task: task ?? UNATTRIBUTED,
				authenticated: event.authenticated,
				requests: 1,
				...counts,
			})),
		);
	} catch (error) {
		console.error("task cache event recording failed", error);
		return json(502, { error: "the database could not record the lookup" });
	}
	return new Response(null, { status: 204 });
}
