// Health endpoints for external host monitoring, which polls them and alerts; the server itself never notifies anyone.
// - `GET /healthz`, unauthenticated: whether ClickHouse answers the read-only user, with no details.
// - `GET /api/health`, with a query token: structured freshness checks, HTTP 503 while any is degraded.
// - `GET /api/runaways`, with a query token: the runaway sessions alone, for the CLI.
// Callers share each read through `sharedHealth`, so ClickHouse's load does not grow with them.

import { json, text } from "@kixel-ai/quest-protocol/http";
import { bearer, match } from "./auth";
import {
	type AlertEscalations,
	alertEscalations,
	type EscapeRate,
	escapeRate,
	type RunawaySessions,
	runawaySessions,
	type SpendAnomaly,
	spendAnomaly,
	type UnpricedModels,
	unpricedModels,
	type WorkflowRedStreaks,
	workflowRedStreaks,
} from "./health-analytics";
import {
	type CacheRate,
	cacheHitRate,
	type HostBeat,
	heartbeats,
	QUEUE_STALL_MINUTES,
	type QueueCheck,
	queue,
	type ReviewSessions,
	reviewSessions,
	type StoredViews,
	sessionAttribution,
	storedViews,
	treeSyncs,
	webhookRedelivery,
} from "./health-checks";
import { select } from "./health-query";
import type { QueryConfig } from "./query";
import type { RedeliveryState } from "./redelivery";
import { type Loop, repeat } from "./shared/background";
import { type Connection, stringArray } from "./shared/clickhouse";
import { memo } from "./shared/coalesce";
import { PoolFull, pool } from "./shared/limits";

export { escapeRate, PR_SPEND_ACTIVE_MINUTES, runawaySessions, workflowRedStreaks } from "./health-analytics";
export { MIN_LOOKUPS, QUEUE_STALL_MINUTES, storedViews } from "./health-checks";

/** How long the health queries may take together. */
const TIMEOUT = 5_000;

/** How long callers share one evaluation of the checks. */
const SHARED_MS = 60_000;

/** How long after one background evaluation the next starts: its slowest check still ends within {@link SHARED_MS}. */
const REFRESH_MS = SHARED_MS - TIMEOUT;

/** How many staleness thresholds' evaluations are kept. */
const SHARED_THRESHOLDS = 8;

/** The default age past which an expected host's latest heartbeat is stale. */
export const STALE_MINUTES = 120;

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
type Stream = (typeof STREAMS)[number];

/** The longest staleness threshold a request may ask for: a week, the informational hosts' window. */
const MAX_STALE_MINUTES = 7 * 24 * 60;

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What the health endpoints need beyond the query configuration. */
export interface HealthConfig {
	/** Always-on hosts whose heartbeats must stay fresh; others are reported only. */
	expectedHosts: string[];
	/** The default staleness threshold in minutes. */
	staleMinutes: number;
	/** Independent of the heartbeat threshold and its request override. */
	queueStallMinutes?: number;
	treeSyncStallMinutes?: number;
	attributionStaleMinutes?: number;
	/** Streams this deployment never receives, reported as disabled and never degrading. */
	disabledStreams?: Stream[];
	redelivery: () => RedeliveryState;
	/** The deadline an evaluation's queries share, by default {@link TIMEOUT} from its start. */
	signal?: () => AbortSignal;
}

const deadline = (config: HealthConfig): AbortSignal => config.signal?.() ?? AbortSignal.timeout(TIMEOUT);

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

/** A stream's status, gaps first: {@link classify} adds `stale` and `disabled` to `ui_ingestion_health`'s. */
export const STREAM_STATUSES = ["stale", "never-seen", "quiet", "fresh (empty)", "fresh", "disabled"] as const;

/** A stream's status. */
type StreamStatus = (typeof STREAM_STATUSES)[number];

/** The statuses Overview lists as gaps. */
export const GAPS: readonly StreamStatus[] = ["stale", "never-seen"];

/** What classifying a stream depends on in this deployment. */
interface StreamPolicy {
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
					/** Deliveries lately given up as lost, which never degrade. */
					expiredCount: number;
			  };
		treeSync: { ok: boolean; pending: number; stuck: number; oldest: string | null } | { ok: false; error: string };
		/** When sessions were last matched to PRs, null when none has needed it. */
		sessionAttribution: { ok: boolean; refreshedAt: string | null } | { ok: false; error: string };
		/** Stored views past {@link REFRESH_STALE_MINUTES} without a refresh, which still answer with their last rows. */
		storedViews: StoredViews | { ok: false; error: string };
		cacheHitRate: { ok: boolean; remote: CacheRate; host: CacheRate } | { ok: false; error: string };
		/**
		 * Reviewer sessions the last day's review rounds name but no host sent, though one flush posts both. Degrades
		 * once a repository is missing more than half, from several hosts: a reporting gap can take a whole repository
		 * while the others keep the sessions stream fresh, but one host's may only be asleep or backing off.
		 */
		reviewSessions: ReviewSessions | { ok: false; error: string };
		queue: QueueCheck | { ok: false; error: string };
		/**
		 * Informational: default-branch push and scheduled workflows whose latest completed runs failed. A streak can
		 * outlast days, and degrading on it would hide a real outage from the monitor.
		 */
		workflowRedStreaks: WorkflowRedStreaks | { ok: true; error: string };
		/** Informational: rolling 24h API spend vs prior 7d daily baseline plus highest-spend active PRs. */
		spendAnomaly: SpendAnomaly;
		/** Informational: 7d escape rate regression against the prior 21d baseline. */
		escapeRate: EscapeRate;
		/** Informational: the queue check alone degrades on queue snapshots. */
		streams: { ok: true; streams: StreamReport[] } | { ok: true; error: string };
		/** Informational: top-level target-role sessions reaching the shared 7-day cost p98 and, unless coordinating, their role's 28-day one. */
		runawaySessions: RunawaySessions;
		/** Informational: models whose last day's sessions cost $0 for want of a catalog price, hiding them from spend checks. */
		unpricedModels: UnpricedModels;
		/** Informational: alerts automated remediation handed to a person that nothing has resolved since. */
		alertEscalations: AlertEscalations;
	};
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Serve `GET /healthz`: 200 while ClickHouse answers the read-only user, else 503, with no details either way. */
export async function handleHealthz(request: Request, readonly: Connection, config: HealthConfig): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return text(405, "use GET", { Allow: "GET, HEAD" });
	const headers = { "Cache-Control": "no-store" };
	try {
		await select(readonly, "SELECT 1", {}, deadline(config));
		return text(200, "ok", headers);
	} catch {
		return text(503, "unavailable", headers);
	}
}

async function streams(readonly: Connection, policy: StreamPolicy, signal: AbortSignal): Promise<StreamReport[]> {
	const rows = await select<{
		stream: Stream;
		status: Exclude<StreamStatus, "stale" | "disabled">;
		reason: string;
		latest_at: string | null;
		observed_at: string | null;
		events: string;
	}>(
		readonly,
		`SELECT stream, status, reason, toUnixTimestamp64Milli(latest_at) AS latest_at,
		toUnixTimestamp64Milli(observed_at) AS observed_at, events
		FROM ui_ingestion_health WHERE days = 1 AND has({streams:Array(String)}, stream) ORDER BY stream`,
		{ param_streams: stringArray(STREAMS) },
		signal,
	);
	const at = (ms: string | null) => (ms === null ? null : new Date(Number(ms)).toISOString());
	return rows.map((row) => ({
		stream: row.stream,
		...classify(row.stream, { ...row, observedAt: row.observed_at === null ? null : Number(row.observed_at) }, policy),
		latestAt: at(row.latest_at),
		observedAt: at(row.observed_at),
		events: Number(row.events),
	}));
}

/** One evaluation of every check that reads ClickHouse. */
interface Evaluation {
	at: number;
	checks: Omit<Health["checks"], "webhookRedelivery">;
}

async function evaluate(
	readonly: Connection,
	config: HealthConfig,
	threshold: number,
	at: number,
	readRunaways: (signal: AbortSignal) => Promise<RunawaySessions>,
): Promise<Evaluation> {
	const signal = deadline(config);
	const unanswered = new AbortController();
	const informational = AbortSignal.any([signal, unanswered.signal]);
	const failed = (error: unknown) => ({ ok: false as const, error: message(error) });
	const unread = (error: unknown) => ({ ok: true as const, error: message(error) });
	const policy = streamPolicy(config, at);
	const [
		clickhouse,
		beats,
		caches,
		reviewed,
		backlog,
		streaks,
		spend,
		escapes,
		reports,
		runaway,
		unpriced,
		escalated,
		treeSync,
		attribution,
		stored,
	] = await Promise.all([
		select(readonly, "SELECT 1", {}, signal).then(
			() => ({ ok: true as const }),
			(error: unknown) => {
				// Nothing slower will answer either, so report the outage now.
				unanswered.abort(error);
				return failed(error);
			},
		),
		heartbeats(readonly, config, threshold, at, signal).catch((error: unknown) => ({
			...failed(error),
			ok: config.expectedHosts.length === 0,
		})),
		cacheHitRate(readonly, signal).catch(failed),
		reviewSessions(readonly, threshold, at, signal).catch(failed),
		policy.disabled.includes("queue_snapshots")
			? { ok: true as const, status: "disabled" as const }
			: queue(readonly, config.queueStallMinutes, at, signal).catch(failed),
		workflowRedStreaks(readonly, at, informational).catch(unread),
		spendAnomaly(readonly, at, informational).catch(unread),
		escapeRate(readonly, at, informational).catch(unread),
		streams(readonly, policy, informational).then((list) => ({ ok: true as const, streams: list }), unread),
		readRunaways(informational),
		unpricedModels(readonly, at, informational).catch(unread),
		alertEscalations(readonly, at, informational).catch(unread),
		treeSyncs(readonly, at, config.treeSyncStallMinutes, signal).catch(failed),
		sessionAttribution(readonly, at, config.attributionStaleMinutes, signal).catch(failed),
		storedViews(readonly, signal).catch(failed),
	]);
	const checks = {
		clickhouse,
		heartbeats: beats,
		cacheHitRate: caches,
		reviewSessions: reviewed,
		queue: backlog,
		workflowRedStreaks: streaks,
		spendAnomaly: spend,
		escapeRate: escapes,
		streams: reports,
		runawaySessions: runaway,
		unpricedModels: unpriced,
		alertEscalations: escalated,
		treeSync,
		sessionAttribution: attribution,
		storedViews: stored,
	};
	// Report read failures once per evaluation, even when no dashboard is open.
	for (const [name, check] of Object.entries(clickhouse.ok ? checks : { clickhouse })) {
		if ("error" in check) console.error(`Health ${name} read failed`, check.error);
	}
	return { at, checks };
}

/** The health checks every endpoint and the dashboard share. */
export interface SharedHealth {
	config: HealthConfig;
	/** The latest evaluation under a staleness threshold in minutes, by default the configured one. */
	evaluation(threshold?: number): Promise<Evaluation>;
	/** The latest runaway sessions, without waiting for the other checks. */
	runaways(): Promise<RunawaySessions>;
	/** Keeps the configured threshold's evaluation fresh in the background. */
	loop: Loop;
}

/**
 * Evaluate the health checks once for all callers, keeping each evaluation for {@link SHARED_MS}. One in which an
 * alerting check could not be read is not kept, so an outage clears as soon as ClickHouse answers, and runaway sessions
 * that could not be read are not kept for `/api/runaways`. At most one evaluation of the configured threshold and one of
 * any other run at a time.
 */
export function sharedHealth(readonly: Connection, config: HealthConfig, now = Date.now): SharedHealth {
	const evaluations = memo<Evaluation>({
		ttl: SHARED_MS,
		max: SHARED_THRESHOLDS,
		keep: ({ checks }) => !Object.values(checks).some((check) => !check.ok && "error" in check),
		now,
	});
	const runaways = memo<RunawaySessions>({ ttl: SHARED_MS, max: 1, keep: (check) => !("error" in check), now });
	const readRunaways = (signal: AbortSignal) =>
		runawaySessions(readonly, signal, now()).catch((error: unknown) => ({
			ok: true as const,
			error: message(error),
		}));
	const run = (threshold: number) =>
		evaluate(readonly, config, threshold, now(), (signal) => runaways.refresh("", () => readRunaways(signal)));
	const override = pool(1, SHARED_THRESHOLDS);
	const load = () => run(config.staleMinutes);
	return {
		config,
		evaluation: (threshold = config.staleMinutes) =>
			evaluations.get(
				String(threshold),
				threshold === config.staleMinutes ? load : () => override(() => run(threshold)),
			),
		runaways: () => runaways.get("", () => readRunaways(deadline(config))),
		loop: repeat(async () => {
			await evaluations.refresh(String(config.staleMinutes), load);
			return REFRESH_MS;
		}),
	};
}

const HEADERS = { "Cache-Control": "no-store" };

/** The refusal of a request that is not a GET from a holder of a query token, or null. */
function refuse(request: Request, query: QueryConfig): Response | null {
	if (request.method !== "GET") return text(405, "use GET", { Allow: "GET", ...HEADERS });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null || match(token, query.tokens) < 0)
		return text(401, "a valid query token is required as `Authorization: Bearer <token>`", {
			"WWW-Authenticate": "Bearer",
			...HEADERS,
		});
	return null;
}

/** Serve `GET /api/health` for a holder of a query token. */
export async function handleHealth(request: Request, query: QueryConfig, health: SharedHealth): Promise<Response> {
	const refused = refuse(request, query);
	if (refused) return refused;
	const param = new URL(request.url).searchParams.get("stale");
	const threshold = param === null ? health.config.staleMinutes : staleMinutes(param);
	if (threshold === null) return text(400, `stale is whole minutes from 1 to ${MAX_STALE_MINUTES}`, HEADERS);
	let evaluation: Evaluation;
	try {
		evaluation = await health.evaluation(threshold);
	} catch (error) {
		if (error instanceof PoolFull) return text(503, "health checks busy", HEADERS);
		throw error;
	}
	// The sweeps' state is already in memory, so it is always current.
	const checks = { ...evaluation.checks, webhookRedelivery: webhookRedelivery(health.config.redelivery()) };
	const ok = Object.values(checks).every((check) => check.ok);
	const body: Health = { ok, checkedAt: new Date(evaluation.at).toISOString(), checks };
	return json(ok ? 200 : 503, body, HEADERS);
}

/** Serve `GET /api/runaways` for a holder of a query token: the runaway sessions, or 503 when they could not be read. */
export async function handleRunaways(request: Request, query: QueryConfig, health: SharedHealth): Promise<Response> {
	const refused = refuse(request, query);
	if (refused) return refused;
	const check = await health.runaways();
	if ("error" in check) return text(503, check.error, HEADERS);
	return json(200, { count: check.sessions.length, sessions: check.sessions }, HEADERS);
}
