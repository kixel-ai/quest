// Health endpoints for external host monitoring, which polls them and alerts; the server itself never notifies anyone.
// - `GET /healthz`, unauthenticated: whether ClickHouse answers the read-only user, with no details.
// - `GET /api/health`, with a query token: structured freshness checks, HTTP 503 while any is degraded.

import { DEFAULT_PR_SPEND_CAP, PR_SPEND_CAP } from "@kixel-ai/quest-core/core";
import { bearer, match } from "./auth";
import type { QueryConfig } from "./query";
import type { RedeliveryState } from "./redelivery";
import { type Connection, send } from "./shared/clickhouse";

import { json, text } from "@kixel-ai/quest-protocol/http";

/** How long the health queries may take together. */
const TIMEOUT = 5_000;
/** The default age past which an expected host's latest heartbeat is stale. */
export const STALE_MINUTES = 120;
/** How long a queue may wait for progress or a fresh snapshot, in minutes; {@link classify} calls snapshots stale past it. */
export const QUEUE_STALL_MINUTES = 60;
/** How recently an over-cap open PR must have non-coordinator activity before `/api/health` degrades. */
export const PR_SPEND_ACTIVE_MINUTES = 60;
/** The ClickHouse-owned streams whose freshness `/api/health` reports from `ui_ingestion_health`. */
export const STREAMS = [
	"queue_snapshots",
	"ci_stages",
	"ci_runs",
	"host_gate_runs",
	"cache_savings",
	"workflow_jobs",
	"workflow_runs",
] as const;
/** A ClickHouse-owned stream. */
export type Stream = (typeof STREAMS)[number];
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
	/** Streams this deployment never receives, reported as disabled and never degrading. */
	disabledStreams?: Stream[];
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

/** Parse `QUEST_DISABLED_STREAMS`: comma-separated stream names from {@link STREAMS}. */
export function disabledStreams(list: string): Stream[] {
	const streams = list
		.split(",")
		.map((stream) => stream.trim())
		.filter((stream) => stream !== "");
	for (const stream of streams)
		if (!(STREAMS as readonly string[]).includes(stream))
			throw new Error(`${stream} is not one of ${STREAMS.join(", ")}`);
	return streams as Stream[];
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

type QueueCheck =
	| { ok: true; status: "disabled" }
	/** No queue posted a snapshot in the last week, so nothing shows the land daemon is alive. */
	| { ok: false; status: "never-seen"; stallMinutes: number }
	| {
			ok: boolean;
			status: "reported";
			stallMinutes: number;
			/** Queues with a snapshot in the last week, and those among them whose latest fresh poll was empty. */
			queues: number;
			empty: number;
			stale: { repository: string; base: string; at: string }[];
			stalled: {
				repository: string;
				base: string;
				number: number;
				state: "queued" | "testing";
				ageMinutes: number;
			}[];
	  };

/** A stream's status, gaps first: {@link classify} adds `stale` and `disabled` to `ui_ingestion_health`'s. */
export const STREAM_STATUSES = [
	"stale",
	"never-seen",
	"partial",
	"quiet",
	"fresh (empty)",
	"fresh",
	"disabled",
] as const;
/** A stream's status. */
export type StreamStatus = (typeof STREAM_STATUSES)[number];
/** The statuses Overview lists as gaps. */
export const GAPS: readonly StreamStatus[] = ["stale", "never-seen", "partial"];

/** What classifying a stream depends on in this deployment. */
export interface StreamPolicy {
	stallMinutes: number;
	disabled: readonly string[];
	now: number;
}

/** The policy {@link HealthConfig} sets at `now`. */
export function streamPolicy(config: HealthConfig, now: number): StreamPolicy {
	return {
		stallMinutes: config.queueStallMinutes ?? QUEUE_STALL_MINUTES,
		disabled: config.disabledStreams ?? [],
		now,
	};
}

/** Apply the deployment's queue stall window and disabled streams to a `ui_ingestion_health` status. */
export function classify(
	stream: string,
	view: { status: Exclude<StreamStatus, "stale" | "disabled">; reason: string; observedAt: number | null },
	policy: StreamPolicy,
): { status: StreamStatus; reason: string } {
	if (policy.disabled.includes(stream)) return { status: "disabled", reason: "This deployment never receives it" };
	if (
		stream === "queue_snapshots" &&
		view.observedAt !== null &&
		view.observedAt < policy.now - policy.stallMinutes * 60_000
	)
		return { status: "stale", reason: `No observation in the last ${policy.stallMinutes} minutes` };
	return { status: view.status, reason: view.reason };
}

/** One ClickHouse-owned stream's freshness over the last day. */
interface StreamReport {
	stream: Stream;
	status: StreamStatus;
	/** Why the stream is not plainly fresh, or empty. */
	reason: string;
	/** The latest live arrival at the server. */
	latestAt: string | null;
	/** The latest observation among live arrivals, so a delayed upload of old data never reads as fresh. */
	observedAt: string | null;
	/** Arrivals in the last day. */
	events: number;
	/** For `ci_runs`, the last day's non-skipped jobs and those that sent stage resources. */
	coverage?: { covered: number; expected: number };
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
		/** Informational: open PRs whose non-coordinator lifetime API spend reached their size cap. */
		prSpend:
			| {
					ok: true;
					activeMinutes: number;
					exceeded: {
						repository: string;
						number: number;
						size: string | null;
						spendUsd: number;
						capUsd: number;
						active: boolean;
						url: string | null;
					}[];
			  }
			| { ok: true; error: string };
		/** Informational: the queue check alone degrades on queue snapshots. */
		streams: { ok: true; streams: StreamReport[] } | { ok: true; error: string };
		/** Informational per-model throughput degradation. */
		modelThroughput: { ok: true; models: ModelThroughput[] } | { ok: true; error: string };
		/** Informational: top-level target-role sessions crossing the measured seven-day cost p98. */
		runawaySessions: RunawaySessions;
	};
}

export interface RunawaySession {
	harness: string;
	session: string;
	repository: string;
	host: string;
	model: string | null;
	role: string;
	costUsd: number;
	durationMs: number;
	cacheReadTokens: number;
	endedAt: string;
}

export type RunawaySessions =
	| {
			ok: true;
			windowHours: number;
			thresholds: { costUsd: number | null };
			sessions: RunawaySession[];
	  }
	| { ok: true; error: string };

export interface ModelThroughput {
	model: string;
	status: "ok" | "degraded" | "insufficient-data";
	degradedSince: string | null;
	recent: { sessions: number; throughput: number | null; p50DurationMs: number | null };
	baseline: { sessions: number; throughput: number | null; p50DurationMs: number | null };
	topHosts: string[];
	freshness: string | null;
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
	if (snapshots.length === 0) return { ok: false, status: "never-seen", stallMinutes };
	const stale: { repository: string; base: string; at: string }[] = [];
	const stalled: Extract<QueueCheck, { status: "reported" }>["stalled"] = [];
	const cutoff = now - stallMinutes * 60_000;
	let empty = 0;
	for (const { repository, base, at, candidates } of snapshots) {
		// Once the daemon falls silent we no longer know which candidates are still in the queue.
		if (Number(at) < cutoff) {
			stale.push({ repository, base, at: new Date(Number(at)).toISOString() });
			continue;
		}
		if (candidates.length === 0) empty++;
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
	return {
		ok: stale.length === 0 && stalled.length === 0,
		status: "reported",
		stallMinutes,
		queues: snapshots.length,
		empty,
		stale,
		stalled,
	};
}

async function streams(readonly: Connection, policy: StreamPolicy, signal: AbortSignal): Promise<StreamReport[]> {
	const rows = await select<{
		stream: Stream;
		status: Exclude<StreamStatus, "stale" | "disabled">;
		reason: string;
		latest_at: string | null;
		observed_at: string | null;
		events: string;
		covered: string | null;
		expected: string | null;
	}>(
		readonly,
		`SELECT stream, status, reason, toUnixTimestamp64Milli(latest_at) AS latest_at,
		toUnixTimestamp64Milli(observed_at) AS observed_at, events, covered, expected
		FROM ui_ingestion_health WHERE days = 1 AND has({streams:Array(String)}, stream) ORDER BY stream`,
		{ param_streams: `[${STREAMS.map((stream) => `'${stream}'`).join(",")}]` },
		signal,
	);
	const at = (ms: string | null) => (ms === null ? null : new Date(Number(ms)).toISOString());
	return rows.map((row) => ({
		stream: row.stream,
		...classify(
			row.stream,
			{ ...row, observedAt: row.observed_at === null ? null : Number(row.observed_at) },
			policy,
		),
		latestAt: at(row.latest_at),
		observedAt: at(row.observed_at),
		events: Number(row.events),
		...(row.covered !== null &&
			row.expected !== null && { coverage: { covered: Number(row.covered), expected: Number(row.expected) } }),
	}));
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

async function prSpend(readonly: Connection, at: number, signal: AbortSignal): Promise<Health["checks"]["prSpend"]> {
	type Row = {
		repository: string;
		number: string | number;
		size: string | null;
		spend_usd: string | number;
		cap_usd: string | number;
		active: number | boolean;
		url: string | null;
	};
	const cutoff = at - PR_SPEND_ACTIVE_MINUTES * 60_000;
	const found = await select<Row>(
		readonly,
		`WITH (SELECT names FROM v_repository_lookup) AS names,
			(SELECT holders FROM v_repository_lookup) AS holders,
			spend AS (
				SELECT
					lower(multiIf(
						repository_id = 0, repository,
						mapContains(names, repository_id), names[repository_id],
						holders[repository] IN (0, repository_id), repository,
						concat(repository, ' (id ', toString(repository_id), ')')
					)) AS repo,
					number,
					sum(cost) AS spend_usd,
					max(end) AS latest_end
				FROM v_session_pulls
				WHERE role != 'coordinating'
				GROUP BY repo, number
			)
		SELECT
			p.repository AS repository,
			p.number AS number,
			p.size AS size,
			round(s.spend_usd, 2) AS spend_usd,
			multiIf(
				p.size = 'XS', ${PR_SPEND_CAP.XS},
				p.size = 'S', ${PR_SPEND_CAP.S},
				p.size = 'M', ${PR_SPEND_CAP.M},
				p.size = 'L', ${PR_SPEND_CAP.L},
				p.size = 'XL', ${PR_SPEND_CAP.XL},
				${DEFAULT_PR_SPEND_CAP}
			) AS cap_usd,
			toUnixTimestamp64Milli(s.latest_end) >= {cutoff:Int64} AS active,
			p.url AS url
		FROM v_open_prs AS p
		INNER JOIN spend AS s ON lower(p.repository) = s.repo AND p.number = s.number
		WHERE round(s.spend_usd, 2) >= cap_usd
		ORDER BY active DESC, s.spend_usd DESC, p.repository, p.number
		LIMIT 50`,
		{ param_cutoff: String(cutoff) },
		signal,
	);
	const exceeded = found.map((row) => ({
		repository: row.repository,
		number: Number(row.number),
		size: row.size,
		spendUsd: Number(row.spend_usd),
		capUsd: Number(row.cap_usd),
		active: Boolean(Number(row.active)),
		url: row.url,
	}));
	return { ok: true, activeMinutes: PR_SPEND_ACTIVE_MINUTES, exceeded };
}

async function runawaySessions(readonly: Connection, signal: AbortSignal, at: number): Promise<RunawaySessions> {
	type Row = {
		harness: string;
		session: string;
		repository: string;
		host: string;
		model: string | null;
		role: string;
		cost: string | number;
		duration_ms: string | number;
		cache_read_tokens: string | number;
		ended_at: string | number;
	};
	type Threshold = { sample_count: string | number; cost: string | number | null };
	const cutoff = new Date(at).toISOString();
	const thresholds = (
		await select<Threshold>(
			readonly,
			`SELECT count() AS sample_count, quantileExactInclusiveOrNull(0.98)(cost) AS cost
		FROM (SELECT harness, host, repository, role, start, end, cost, duration_ms, cache_read_tokens, session FROM v_sessions
			WHERE parent IS NULL AND role IN ('coordinating','planning','implementing','interactive')
			AND end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 7 DAY - INTERVAL 1 HOUR
			AND end < parseDateTime64BestEffort({cutoff:String}) - INTERVAL 1 HOUR
			QUALIFY row_number() OVER (PARTITION BY harness, host, repository, role, start ORDER BY end DESC, cost DESC, session DESC) = 1)`,
			{ param_cutoff: cutoff },
			signal,
		)
	)[0]!;
	const count = Number(thresholds.sample_count);
	const cost = Number(thresholds.cost ?? 0);
	if (count < 50 || cost <= 0) return { ok: true, windowHours: 1, thresholds: { costUsd: null }, sessions: [] };
	const rows = await select<Row>(
		readonly,
		`SELECT harness,session,repository,host,model,role,cost,duration_ms,cache_read_tokens,toUnixTimestamp64Milli(end) AS ended_at
		FROM (SELECT harness, host, repository, role, start, end, cost, duration_ms, cache_read_tokens, session, model FROM v_sessions
			WHERE parent IS NULL AND role IN ('coordinating','planning','implementing','interactive')
			AND end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 1 HOUR
			QUALIFY row_number() OVER (PARTITION BY harness, host, repository, role, start ORDER BY end DESC, cost DESC, session DESC) = 1)
		WHERE cost >= {cost:Float64} ORDER BY cost DESC,ended_at DESC LIMIT 50`,
		{ param_cutoff: cutoff, param_cost: String(cost) },
		signal,
	);
	return {
		ok: true,
		windowHours: 1,
		thresholds: { costUsd: cost },
		sessions: rows.map((row) => ({
			harness: row.harness,
			session: row.session,
			repository: row.repository,
			host: row.host,
			model: row.model,
			role: row.role,
			costUsd: Number(row.cost),
			durationMs: Number(row.duration_ms),
			cacheReadTokens: Number(row.cache_read_tokens),
			endedAt: new Date(Number(row.ended_at)).toISOString(),
		})),
	};
}

async function modelThroughput(
	readonly: Connection,
	signal: AbortSignal,
): Promise<Health["checks"]["modelThroughput"]> {
	type Row = {
		model: string;
		status: ModelThroughput["status"];
		degraded_since: string | null;
		recent_sessions: string;
		baseline_sessions: string;
		recent_throughput: number | null;
		baseline_throughput: number | null;
		recent_p50: number | null;
		baseline_p50: number | null;
		top_hosts: string[];
		latest_at: string | null;
	};
	const rows = await select<Row>(
		readonly,
		`SELECT model,status,toUnixTimestamp(degraded_since) * 1000 degraded_since,recent_sessions,baseline_sessions,recent_throughput,baseline_throughput,recent_p50,baseline_p50,top_hosts,toUnixTimestamp64Milli(latest_at) latest_at FROM v_model_throughput ORDER BY model`,
		{},
		signal,
	);
	return {
		ok: true,
		models: rows.map((row) => ({
			model: row.model,
			status: row.status,
			degradedSince: row.degraded_since === null ? null : new Date(Number(row.degraded_since)).toISOString(),
			recent: {
				sessions: Number(row.recent_sessions),
				throughput: row.recent_throughput,
				p50DurationMs: row.recent_p50,
			},
			baseline: {
				sessions: Number(row.baseline_sessions),
				throughput: row.baseline_throughput,
				p50DurationMs: row.baseline_p50,
			},
			topHosts: row.top_hosts,
			freshness: row.latest_at === null ? null : new Date(Number(row.latest_at)).toISOString(),
		})),
	};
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
	const policy = streamPolicy(config, at);
	const [clickhouse, beats, caches, backlog, spend, reports, throughput, runaway] = await Promise.all([
		select(query.readonly, "SELECT 1", {}, signal).then(() => ({ ok: true as const }), failed),
		heartbeats(query.readonly, config, threshold, at, signal).catch((error: unknown) => ({
			...failed(error),
			ok: config.expectedHosts.length === 0,
		})),
		cacheHitRate(query.readonly, signal).catch(failed),
		policy.disabled.includes("queue_snapshots")
			? { ok: true as const, status: "disabled" as const }
			: queue(query.readonly, config.queueStallMinutes, at, signal).catch(failed),
		prSpend(query.readonly, at, signal).catch((error: unknown) => ({ ok: true as const, error: message(error) })),
		streams(query.readonly, policy, signal).then(
			(list) => ({ ok: true as const, streams: list }),
			(error: unknown) => ({ ok: true as const, error: message(error) }),
		),
		modelThroughput(query.readonly, signal).catch((error: unknown) => ({
			ok: true as const,
			error: message(error),
		})),
		runawaySessions(query.readonly, signal, at).catch((error: unknown) => ({
			ok: true as const,
			error: message(error),
		})),
	]);
	const checks: Health["checks"] = {
		clickhouse,
		heartbeats: beats,
		webhookRedelivery: webhookRedelivery(config.redelivery()),
		cacheHitRate: caches,
		queue: backlog,
		prSpend: spend,
		streams: reports,
		modelThroughput: throughput,
		runawaySessions: runaway,
	};
	const ok = Object.values(checks).every((check) => check.ok);
	const body: Health = { ok, checkedAt: new Date(at).toISOString(), checks };
	return json(ok ? 200 : 503, body, headers);
}
