// Health endpoints for external host monitoring, which polls them and alerts; the server itself never notifies anyone.
// - `GET /healthz`, unauthenticated: whether ClickHouse answers the read-only user, with no details.
// - `GET /api/health`, with a query token: structured freshness checks, HTTP 503 while any is degraded.

import { bearer, match } from "./auth";
import type { QueryConfig } from "./query";
import type { RedeliveryState } from "./redelivery";
import { type Connection, send } from "./shared/clickhouse";
import { json, text } from "./shared/http";

/** How long the health queries may take together. */
const TIMEOUT = 5_000;
/** The default age past which an expected host's latest heartbeat is stale. */
export const STALE_MINUTES = 120;
/** How long a queue may wait for progress or a fresh snapshot, in minutes. */
export const QUEUE_STALL_MINUTES = 60;
/** The longest staleness threshold a request may ask for: a week, the informational hosts' window. */
const MAX_STALE_MINUTES = 7 * 24 * 60;
/** The recent window a cache hit rate is compared against its baseline over. */
const RECENT_HOURS = 6;
/** Lookups both windows need before a drop counts, so a quiet night never degrades. */
export const MIN_LOOKUPS = 50;
/** A recent hit rate below this fraction of its baseline is a sharp drop. */
export const DROP_RATIO = 0.5;
/** How many unresolved delivery GUIDs the response lists; the count covers all. */
const GUID_LIMIT = 20;

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What the health endpoints need beyond the query configuration. */
export interface HealthConfig {
	/** Always-on hosts whose heartbeats must stay fresh; others are reported only. */
	expectedHosts: string[];
	/** The default staleness threshold in minutes. */
	staleMinutes: number;
	/** Independent of the heartbeat threshold and its request override. */
	queueStallMinutes?: number;
	redelivery: () => RedeliveryState;
}

/** Parse `QUEST_EXPECTED_HOSTS`: comma-separated host names. */
export function expectedHosts(list: string): string[] {
	const hosts = list
		.split(",")
		.map((host) => host.trim())
		.filter((host) => host !== "");
	for (const host of hosts) if (!HOST.test(host)) throw new Error(`${host} is not a host name`);
	return hosts;
}

/** Parse a staleness threshold in whole minutes, or null when it is not one within bounds. */
export function staleMinutes(value: string): number | null {
	if (!/^[1-9]\d{0,5}$/.test(value)) return null;
	const minutes = Number(value);
	return minutes <= MAX_STALE_MINUTES ? minutes : null;
}

/** One host's latest heartbeat. */
interface HostBeat {
	host: string;
	lastSeen: string | null;
	ageMinutes: number | null;
}

/** One cache's recent and baseline hit rates. */
interface CacheRate {
	recent: { lookups: number; hits: number; rate: number | null };
	baseline: { lookups: number; hits: number; rate: number | null };
	/** Whether both windows reached {@link MIN_LOOKUPS}, so a drop counts. */
	sampled: boolean;
	ok: boolean;
}

interface QueueCheck {
	ok: boolean;
	stallMinutes: number;
	stale: { repository: string; base: string; at: string }[];
	stalled: { repository: string; base: string; number: number; state: "queued" | "testing"; ageMinutes: number }[];
}

/** The `/api/health` body. */
export interface Health {
	ok: boolean;
	checkedAt: string;
	checks: {
		clickhouse: { ok: true } | { ok: false; error: string };
		heartbeats:
			| {
					ok: boolean;
					staleMinutes: number;
					expected: (HostBeat & { stale: boolean })[];
					/** Other hosts seen in the last week, never degrading. */
					informational: HostBeat[];
			  }
			/** A failed read degrades only when hosts are expected. */
			| { ok: boolean; error: string };
		webhookRedelivery:
			| { ok: boolean; status: "unconfigured" | "pending" }
			| {
					ok: boolean;
					status: "ok" | "error";
					sweptAt: string;
					failures?: number;
					error?: string;
					unresolvedDeliveries: number;
					unresolvedGuids: string[];
			  };
		cacheHitRate: { ok: boolean; remote: CacheRate; host: CacheRate } | { ok: false; error: string };
		queue: QueueCheck | { ok: false; error: string };
	};
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Run a read-only query to `JSONEachRow` rows, failing on any refusal. */
async function select<T>(
	readonly: Connection,
	sql: string,
	params: Record<string, string>,
	signal: AbortSignal,
): Promise<T[]> {
	const response = await send(
		readonly,
		sql,
		{ default_format: "JSONEachRow", wait_end_of_query: "1", ...params },
		signal,
	);
	const body = await response.text();
	if (!response.ok) throw new Error(`ClickHouse answered HTTP ${response.status}: ${body.trim().slice(0, 500)}`);
	return body
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as T);
}

/** Serve `GET /healthz`: 200 while ClickHouse answers the read-only user, else 503, with no details either way. */
export async function handleHealthz(request: Request, readonly: Connection): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return text(405, "use GET", { Allow: "GET, HEAD" });
	const headers = { "Cache-Control": "no-store" };
	try {
		await select(readonly, "SELECT 1", {}, AbortSignal.timeout(TIMEOUT));
		return text(200, "ok", headers);
	} catch {
		return text(503, "unavailable", headers);
	}
}

async function heartbeats(
	readonly: Connection,
	config: HealthConfig,
	threshold: number,
	now: number,
	signal: AbortSignal,
): Promise<Health["checks"]["heartbeats"]> {
	const seen = await select<{ host: string; latest: string }>(
		readonly,
		`SELECT host, toUnixTimestamp64Milli(max(at)) AS latest FROM heartbeats
		WHERE at >= now64(3) - INTERVAL 7 DAY OR has({expected:Array(String)}, host)
		GROUP BY host ORDER BY host`,
		{
			param_expected: `[${config.expectedHosts.map((host) => `'${host}'`).join(",")}]`,
		},
		signal,
	);
	const latest = new Map(seen.map((row) => [row.host, Number(row.latest)]));
	const beat = (host: string): HostBeat => {
		const at = latest.get(host);
		return at === undefined
			? { host, lastSeen: null, ageMinutes: null }
			: {
					host,
					lastSeen: new Date(at).toISOString(),
					ageMinutes: Math.floor((now - at) / 60_000),
				};
	};
	const expected = config.expectedHosts.map((host) => {
		const b = beat(host);
		return { ...b, stale: b.ageMinutes === null || b.ageMinutes >= threshold };
	});
	const informational = [...latest.keys()].filter((host) => !config.expectedHosts.includes(host)).map(beat);
	return {
		ok: expected.every((e) => !e.stale),
		staleMinutes: threshold,
		expected,
		informational,
	};
}

async function queue(
	readonly: Connection,
	stallMinutes = QUEUE_STALL_MINUTES,
	now: number,
	signal: AbortSignal,
): Promise<QueueCheck> {
	const snapshots = await select<{
		repository: string;
		base: string;
		at: string;
		candidates: [number, string, string | null][];
	}>(
		readonly,
		`SELECT repository, base, toUnixTimestamp64Milli(at) AS at,
		arrayMap(e -> (e.number, toUnixTimestamp64Milli(e.enqueued_at), toUnixTimestamp64Milli(e.testing_since)), entries) AS candidates
		FROM ui_queue_backlog ORDER BY repository, base`,
		{},
		signal,
	);
	const stale: QueueCheck["stale"] = [];
	const stalled: QueueCheck["stalled"] = [];
	const cutoff = now - stallMinutes * 60_000;
	for (const { repository, base, at, candidates } of snapshots) {
		// Once the daemon falls silent we no longer know which candidates are still in the queue.
		if (Number(at) < cutoff) {
			stale.push({ repository, base, at: new Date(Number(at)).toISOString() });
			continue;
		}
		for (const [number, enqueued, testing] of candidates) {
			const since = Number(testing ?? enqueued);
			if (since < cutoff)
				stalled.push({
					repository,
					base,
					number,
					state: testing === null ? "queued" : "testing",
					ageMinutes: Math.floor((now - since) / 60_000),
				});
		}
	}
	return { ok: stale.length === 0 && stalled.length === 0, stallMinutes, stale, stalled };
}

const rate = (lookups: number, hits: number) => ({
	lookups,
	hits,
	rate: lookups === 0 ? null : hits / lookups,
});

function compare(row: { recent_lookups: string; recent_hits: string; base_lookups: string; base_hits: string }) {
	const recent = rate(Number(row.recent_lookups), Number(row.recent_hits));
	const baseline = rate(Number(row.base_lookups), Number(row.base_hits));
	const sampled = recent.lookups >= MIN_LOOKUPS && baseline.lookups >= MIN_LOOKUPS;
	const ok = !sampled || recent.rate! >= baseline.rate! * DROP_RATIO;
	return { recent, baseline, sampled, ok };
}

async function cacheHitRate(readonly: Connection, signal: AbortSignal): Promise<Health["checks"]["cacheHitRate"]> {
	// The baseline is the week before the recent window, so a fresh drop never dilutes its own baseline.
	const windows = (lookups: string, hits: string) => `
		sumIf(${lookups}, hour >= now() - INTERVAL ${RECENT_HOURS} HOUR) AS recent_lookups,
		sumIf(${hits}, hour >= now() - INTERVAL ${RECENT_HOURS} HOUR) AS recent_hits,
		sumIf(${lookups}, hour < now() - INTERVAL ${RECENT_HOURS} HOUR) AS base_lookups,
		sumIf(${hits}, hour < now() - INTERVAL ${RECENT_HOURS} HOUR) AS base_hits`;
	const range = `hour >= now() - INTERVAL 7 DAY - INTERVAL ${RECENT_HOURS} HOUR AND hour <= now()`;
	// Sums arrive as JSON strings (64-bit integers are quoted by default).
	type Row = {
		recent_lookups: string;
		recent_hits: string;
		base_lookups: string;
		base_hits: string;
	};
	const [[remote], [host]] = await Promise.all([
		// Anonymous public lookups miss for reasons builds never see, as the remote task cache panels' default filter assumes.
		select<Row>(
			readonly,
			`SELECT ${windows("lookups", "hits")} FROM task_cache_events WHERE authenticated AND ${range}`,
			{},
			signal,
		),
		// Hosts that opted in to metrics count one hit or miss per task unit.
		select<Row>(
			readonly,
			`SELECT ${windows("hits + misses", "hits")} FROM cache_savings WHERE cache = 'tasks' AND ${range}`,
			{},
			signal,
		),
	]);
	const r = compare(remote!);
	const h = compare(host!);
	return { ok: r.ok && h.ok, remote: r, host: h };
}

function webhookRedelivery(state: RedeliveryState): Health["checks"]["webhookRedelivery"] {
	switch (state.status) {
		case "unconfigured":
		case "pending":
			return { ok: true, status: state.status };
		case "ok":
		case "error":
			return {
				ok: state.status === "ok" && state.unresolved.length === 0,
				status: state.status,
				sweptAt: state.sweptAt,
				...(state.status === "error" && {
					failures: state.failures,
					error: state.error,
				}),
				unresolvedDeliveries: state.unresolved.length,
				unresolvedGuids: state.unresolved.slice(0, GUID_LIMIT),
			};
	}
}

/** Serve `GET /api/health` for a holder of a query token. */
export async function handleHealth(
	request: Request,
	query: QueryConfig,
	config: HealthConfig,
	now = Date.now,
): Promise<Response> {
	const headers = { "Cache-Control": "no-store" };
	if (request.method !== "GET") return text(405, "use GET", { Allow: "GET", ...headers });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null || match(token, query.tokens) < 0)
		return text(401, "a valid query token is required as `Authorization: Bearer <token>`", {
			"WWW-Authenticate": "Bearer",
			...headers,
		});
	const param = new URL(request.url).searchParams.get("stale");
	const threshold = param === null ? config.staleMinutes : staleMinutes(param);
	if (threshold === null) return text(400, `stale is whole minutes from 1 to ${MAX_STALE_MINUTES}`, headers);
	const signal = AbortSignal.timeout(TIMEOUT);
	const at = now();
	const failed = (error: unknown) => ({
		ok: false as const,
		error: message(error),
	});
	const [clickhouse, beats, caches, backlog] = await Promise.all([
		select(query.readonly, "SELECT 1", {}, signal).then(() => ({ ok: true as const }), failed),
		heartbeats(query.readonly, config, threshold, at, signal).catch((error: unknown) => ({
			...failed(error),
			ok: config.expectedHosts.length === 0,
		})),
		cacheHitRate(query.readonly, signal).catch(failed),
		queue(query.readonly, config.queueStallMinutes, at, signal).catch(failed),
	]);
	const checks: Health["checks"] = {
		clickhouse,
		heartbeats: beats,
		webhookRedelivery: webhookRedelivery(config.redelivery()),
		cacheHitRate: caches,
		queue: backlog,
	};
	const ok = Object.values(checks).every((check) => check.ok);
	const body: Health = { ok, checkedAt: new Date(at).toISOString(), checks };
	return json(ok ? 200 : 503, body, headers);
}
