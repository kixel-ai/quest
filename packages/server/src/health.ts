// Health endpoints for external host monitoring, which polls them and alerts; the server itself never notifies anyone.
// - `GET /healthz`, unauthenticated: whether ClickHouse answers the read-only user, with no details.
// - `GET /api/health`, with a query token: structured freshness checks, HTTP 503 while any is degraded.
// - `GET /api/runaways`, with a query token: the runaway sessions alone, for the CLI.
// Callers share each read through `sharedHealth`, so ClickHouse's load does not grow with them.

import type { AlertSource } from "@kixel-ai/quest-core/alerts";
import { json, text } from "@kixel-ai/quest-protocol/http";
import { bearer, match } from "./auth";
import type { QueryConfig } from "./query";
import type { RedeliveryState } from "./redelivery";
import { type Loop, repeat } from "./shared/background";
import { type Connection, send, stringArray } from "./shared/clickhouse";
import { memo } from "./shared/coalesce";
import { PoolFull, pool } from "./shared/limits";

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
/** How long a queue may wait for progress or a fresh snapshot, in minutes; {@link classify} calls snapshots stale past it. */
export const QUEUE_STALL_MINUTES = 60;
/**
 * How many stall windows a queue that keeps testing may go without landing or dropping a PR. The land daemon's default
 * batch of 8 takes up to `ceil(log2(8)) + 1 = 4` builds to bisect down to one PR (`candidateFailure` and `nextPicks` in
 * `packages/land/src/land-queue-kernel.ts`), and a fifth covers one infrastructure retry. Each smaller batch may retry
 * once too, but this many builds last this long only if all run a full window, past which one already counts as stalled.
 */
const QUEUE_LIVELOCK_MULTIPLIER = 5;
/** How far back {@link queueProgress} reads, as long as `ui_queue_backlog` keeps a snapshot. */
const QUEUE_PROGRESS_DAYS = 7;
/** How long a stored view may go without a refresh, in minutes: many turns of the slowest, every five minutes. */
const REFRESH_STALE_MINUTES = 60;
/** How recently a high-spend open PR must have activity to be marked active in `/api/health`. */
export const PR_SPEND_ACTIVE_MINUTES = 60;
/** Rolling 24h spend ratio over the prior 7-day daily average that flags a spend spike (calibrated on 30d live history: steady days 0.57–1.79×, true spikes 2.51×/2.94×). */
const SPEND_SPIKE_RATIO = 2;
/** Minimum baseline active days required before flagging a spend spike. */
const SPEND_BASELINE_MIN_DAYS = 3;
/** Minimum merges in both recent (7d) and baseline (prior 21d) windows before flagging an escape-rate regression. */
const ESCAPE_MIN_MERGES = 20;
/** Minimum relative jump and percentage-point jump (0.03 = 3 pp) to flag an escape-rate regression. */
const ESCAPE_SPIKE_RATIO = 1.5;
const ESCAPE_MIN_DELTA = 0.03;
/** Consecutive failed runs that make a workflow's streak red; a release or deploy workflow needs only one. */
const RED_STREAK_RUNS = 2;
/** How recently a workflow must have finished a run to be reported, so a deleted or renamed one stops alerting. */
const RED_STREAK_ACTIVE_DAYS = 30;
/** How long an unresolved alert escalation stays active, so one a person fixed without a trace stops showing. */
const ESCALATION_ACTIVE_DAYS = 30;
/** How many active escalations the response lists; the count covers all. */
const ESCALATION_LIMIT = 50;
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
/** The recent window a cache hit rate is compared against its baseline over. */
const RECENT_HOURS = 6;
/** Lookups both windows need before a drop counts, so a quiet night never degrades. */
export const MIN_LOOKUPS = 50;
/** A recent hit rate below this fraction of its baseline is a sharp drop. */
const DROP_RATIO = 0.5;
/**
 * Percentage-point fall a sharp drop also needs, so a baseline near zero never degrades on an ordinary run of misses.
 * Over the 16 days to 2026-12-24 it dropped all 6 false remote episodes (3 points) and kept all 6 host ones (at least 14).
 */
const DROP_MIN_DELTA = 0.1;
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

/** The stored views whose rows are out of date. */
interface StoredViews {
	ok: boolean;
	/** `refreshedAt` is null when none has succeeded since ClickHouse started; `reason` is why the last one failed, or empty. */
	stale: { view: string; refreshedAt: string | null; reason: string }[];
}

/** One failure's latest unresolved escalation. */
interface AlertEscalation {
	repository: string;
	source: AlertSource;
	key: string;
	title: string;
	/** The host the alert is about, when it is about one. */
	host: string | null;
	threadId: string | null;
	pr: number | null;
	reason: string | null;
	escalatedAt: string;
}

/** Failures escalated and unresolved, latest first: all of them counted, and the first {@link ESCALATION_LIMIT} listed. */
type AlertEscalations = { ok: true; active: number; escalations: AlertEscalation[] } | { ok: true; error: string };

/** Each model the price catalog lacks and its sessions of the last 24 hours, most first. */
type UnpricedModels = { ok: true; models: { model: string; sessions: number }[] } | { ok: true; error: string };

/** Review rounds whose reviewer's session was never stored. */
interface ReviewSessions {
	ok: boolean;
	/** How long after its round a session may still arrive, in minutes: the heartbeats' staleness threshold. */
	graceMinutes: number;
	/** The repositories missing any, worst first. */
	missing: { repository: string; sessions: number; missing: number; hosts: string[]; ok: boolean }[];
}

/** One workflow failing on its repository's default branch since its last green run. */
interface WorkflowRedStreak {
	repository: string;
	workflow: string;
	event: "push" | "schedule";
	/** Consecutive failed runs; cancelled and skipped ones neither count nor break the streak. */
	failures: number;
	/** When the streak's first failed run finished. */
	redSince: string;
	/** The latest failed run. */
	url: string;
	/** Every open `red/` quest in the repository. None is known to own this streak: they are named after test suites. */
	redQuests: { path: string; title: string; url: string | null }[];
}

/** Workflows that are red now, longest red first. */
interface WorkflowRedStreaks {
	ok: true;
	status: "ok" | "red";
	streaks: WorkflowRedStreak[];
}

type SpendAnomaly =
	| {
			ok: true;
			status: "ok" | "elevated" | "insufficient-data";
			spikeRatio: number;
			recent24hUsd: number;
			baselineDailyUsd: number | null;
			ratio: number | null;
			topRepos: { repository: string; spendUsd: number }[];
			topPulls: {
				repository: string;
				number: number;
				size: string | null;
				spendUsd: number;
				active: boolean;
				url: string | null;
			}[];
	  }
	| { ok: true; error: string };

type EscapeRate =
	| {
			ok: true;
			status: "ok" | "degraded" | "insufficient-data";
			recent7d: { merged: number; escaped: number; rate: number | null };
			baseline21d: { merged: number; escaped: number; rate: number | null };
			topRepos: { repository: string; merged: number; escaped: number; rate: number | null }[];
	  }
	| { ok: true; error: string };

interface RunawaySession {
	harness: string;
	session: string;
	repository: string;
	host: string;
	model: string | null;
	role: string;
	costUsd: number;
	/** What `costUsd` reached: the shared p98 cost, or the role's own when higher, except for coordinating. */
	thresholdUsd: number;
	durationMs: number;
	cacheReadTokens: number;
	endedAt: string;
}

type RunawaySessions =
	| {
			ok: true;
			windowHours: number;
			thresholds: {
				/** The shared 7-day p98 cost across roles, null below 50 samples, when nothing is flagged. */
				costUsd: number | null;
				/** Each role's 28-day p98 cost, null below 50 samples. A role with no samples is absent. */
				roles: Record<string, { costUsd: number | null; sampleCount: number }>;
			};
			sessions: RunawaySession[];
	  }
	| { ok: true; error: string };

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
			param_expected: stringArray(config.expectedHosts),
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

async function reviewSessions(
	readonly: Connection,
	graceMinutes: number,
	at: number,
	signal: AbortSignal,
): Promise<ReviewSessions> {
	const rows = await select<{ repository: string; sessions: string; missing: string; hosts: string[] }>(
		readonly,
		`SELECT repository, count() AS sessions, countIf(lost) AS missing,
			arraySort(groupUniqArrayIf(host, lost AND host != '')) AS hosts
		FROM (
			SELECT harness, session, any(r.repository) AS repository, any(runs.host) AS host,
				(harness, session) NOT IN (SELECT harness, session FROM sessions) AS lost
			FROM review_rounds AS r FINAL
			LEFT JOIN (SELECT repository, run, any(host) AS host FROM review_runs FINAL GROUP BY repository, run) AS runs
				ON r.repository = runs.repository AND r.run = runs.run
			WHERE r.ingested_at > fromUnixTimestamp64Milli({until:Int64}) - INTERVAL 1 DAY
				AND r.ingested_at <= fromUnixTimestamp64Milli({until:Int64})
			GROUP BY harness, session
		)
		GROUP BY repository HAVING missing > 0 ORDER BY missing DESC, repository`,
		{ param_until: String(at - graceMinutes * 60_000) },
		signal,
	);
	const missing = rows.map((row) => {
		const [sessions, lost] = [Number(row.sessions), Number(row.missing)];
		const ok = lost * 2 <= sessions || row.hosts.length < 2;
		return { repository: row.repository, sessions, missing: lost, hosts: row.hosts, ok };
	});
	return { ok: missing.every((each) => each.ok), graceMinutes, missing };
}

export async function workflowRedStreaks(
	readonly: Connection,
	at: number,
	signal: AbortSignal,
): Promise<WorkflowRedStreaks> {
	const rows = await select<{
		repository: string;
		workflow: string;
		event: WorkflowRedStreak["event"];
		failures: string;
		red_since: string;
		url: string;
		quests: [string, string, string | null][];
	}>(
		readonly,
		`SELECT s.repository AS repository, s.workflow AS workflow, s.event AS event, s.failures AS failures,
			toUnixTimestamp64Milli(s.red_since) AS red_since, s.url AS url, q.quests AS quests
		FROM workflow_red_streaks AS s
		LEFT JOIN (
			SELECT repository_id, arraySort(groupArray((path, title, url))) AS quests FROM v_quests
			WHERE kind = 'quest' AND position(path, '/red/') > 0 GROUP BY repository_id
		) AS q ON q.repository_id = s.repository_id
		WHERE (s.failures >= {runs:UInt32} OR s.ships)
			AND s.latest_at >= fromUnixTimestamp64Milli({at:Int64}) - toIntervalDay({days:UInt32})
		ORDER BY s.red_since, repository, workflow, event`,
		{ param_at: String(at), param_runs: String(RED_STREAK_RUNS), param_days: String(RED_STREAK_ACTIVE_DAYS) },
		signal,
	);
	return {
		ok: true,
		status: rows.length === 0 ? "ok" : "red",
		streaks: rows.map((row) => ({
			repository: row.repository,
			workflow: row.workflow,
			event: row.event,
			failures: Number(row.failures),
			redSince: new Date(Number(row.red_since)).toISOString(),
			url: row.url,
			redQuests: row.quests.map(([path, title, url]) => ({ path, title, url })),
		})),
	};
}

/** When each queue of `repositories` last posted an event, and last landed or dropped a PR (0 if never), by {@link queueKey}. */
async function queueProgress(
	readonly: Connection,
	repositories: string[],
	now: number,
	signal: AbortSignal,
): Promise<Map<string, { event: number; outcome: number }>> {
	const rows = await select<{ id: string; base: string; event: string; outcome: string }>(
		readonly,
		// An event without an ID belongs to whichever repository held its name then, as in `ui_queue`.
		`WITH (SELECT aliases FROM v_alias_lookup) AS aliases
		SELECT toString(if(repository_id != 0, repository_id,
				tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2))) AS id,
			base, toUnixTimestamp64Milli(max(at)) AS event,
			toUnixTimestamp64Milli(maxIf(at, state IN ('landed', 'dropped'))) AS outcome
		FROM queue_events FINAL
		WHERE at BETWEEN fromUnixTimestamp64Milli({now:Int64}) - toIntervalDay({days:UInt32})
			AND fromUnixTimestamp64Milli({now:Int64})
			AND has({repositories:Array(String)}, id)
		GROUP BY id, base`,
		{
			param_now: String(now),
			param_days: String(QUEUE_PROGRESS_DAYS),
			param_repositories: `[${repositories.map((id) => `'${id}'`).join(",")}]`,
		},
		signal,
	);
	return new Map(
		rows.map(({ id, base, event, outcome }) => [
			queueKey(id, base),
			{ event: Number(event), outcome: Number(outcome) },
		]),
	);
}

const queueKey = (repositoryId: string, base: string) => `${repositoryId} ${base}`;

/**
 * Whether each queue's daemon polls and makes progress. PRs waiting behind a live build are healthy however long they
 * wait, until the queue goes {@link QUEUE_LIVELOCK_MULTIPLIER} windows without an outcome or its events stop arriving.
 */
async function queue(
	readonly: Connection,
	stallMinutes = QUEUE_STALL_MINUTES,
	now: number,
	signal: AbortSignal,
): Promise<QueueCheck> {
	const snapshots = await select<{
		id: string;
		repository: string;
		base: string;
		at: string;
		candidates: [number, string, string | null][];
	}>(
		readonly,
		`SELECT toString(repository_id) AS id, repository, base, toUnixTimestamp64Milli(at) AS at,
		arrayMap(e -> (e.number, toUnixTimestamp64Milli(e.enqueued_at), toUnixTimestamp64Milli(e.testing_since)), entries) AS candidates
		FROM ui_queue_backlog ORDER BY repository, base`,
		{},
		signal,
	);
	if (snapshots.length === 0) return { ok: false, status: "never-seen", stallMinutes };
	const stale: { repository: string; base: string; at: string }[] = [];
	const stalled: Extract<QueueCheck, { status: "reported" }>["stalled"] = [];
	const cutoff = now - stallMinutes * 60_000;
	const waiting: { key: string; id: string; oldest: number; aged: typeof stalled }[] = [];
	let empty = 0;
	for (const { id, repository, base, at, candidates } of snapshots) {
		// Once the daemon falls silent we no longer know which candidates are still in the queue.
		if (Number(at) < cutoff) {
			stale.push({ repository, base, at: new Date(Number(at)).toISOString() });
			continue;
		}
		if (candidates.length === 0) empty++;
		const aged: typeof stalled = [];
		let active = false;
		for (const [number, enqueued, testing] of candidates) {
			const state = testing === null ? "queued" : "testing";
			const entry = (since: number) =>
				({
					repository,
					base,
					number,
					state,
					ageMinutes: Math.floor((now - since) / 60_000),
				}) as const;
			if (testing !== null && Number(testing) < cutoff) {
				stalled.push(entry(Number(testing)));
				continue;
			}
			if (testing !== null) active = true;
			if (Number(enqueued) < cutoff) aged.push(entry(Number(enqueued)));
		}
		if (!active) stalled.push(...aged);
		else if (aged.length > 0) {
			const oldest = Math.min(...candidates.map(([, enqueued]) => Number(enqueued)));
			waiting.push({ key: queueKey(id, base), id, oldest, aged });
		}
	}
	if (waiting.length > 0) {
		const progress = await queueProgress(readonly, [...new Set(waiting.map(({ id }) => id))], now, signal);
		for (const { key, oldest, aged } of waiting) {
			const seen = progress.get(key);
			// Only an outcome restarts the clock: a livelocked queue keeps testing, and new PRs keep joining its batch.
			const since = Math.max(oldest, seen?.outcome ?? 0);
			// Every build posts an event, so none since the oldest PR joined means we cannot see outcomes either.
			const blind = seen === undefined || seen.event < oldest;
			if (blind || now - since > stallMinutes * QUEUE_LIVELOCK_MULTIPLIER * 60_000) stalled.push(...aged);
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

const rate = (lookups: number, hits: number) => ({
	lookups,
	hits,
	rate: lookups === 0 ? null : hits / lookups,
});

function compare(row: { recent_lookups: string; recent_hits: string; base_lookups: string; base_hits: string }) {
	const recent = rate(Number(row.recent_lookups), Number(row.recent_hits));
	const baseline = rate(Number(row.base_lookups), Number(row.base_hits));
	const sampled = recent.lookups >= MIN_LOOKUPS && baseline.lookups >= MIN_LOOKUPS;
	const ok = !sampled || recent.rate! >= baseline.rate! * DROP_RATIO || baseline.rate! - recent.rate! < DROP_MIN_DELTA;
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

async function spendAnomaly(readonly: Connection, at: number, signal: AbortSignal): Promise<SpendAnomaly> {
	type TotalsRow = {
		recent_24h_usd: string | number;
		baseline_usd: string | number;
		baseline_days: string | number;
	};
	type RepoRow = { repository: string; spend_usd: string | number };
	type PullRow = {
		repository: string;
		number: string | number;
		size: string | null;
		spend_usd: string | number;
		active: number | boolean;
		url: string | null;
	};
	const cutoffIso = new Date(at).toISOString();
	const activeCutoff = at - PR_SPEND_ACTIVE_MINUTES * 60_000;
	const [[totals], repoRows, pullRows] = await Promise.all([
		select<TotalsRow>(
			readonly,
			`SELECT
				round(sumIf(cost, end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 24 HOUR), 2) AS recent_24h_usd,
				round(sumIf(cost, end < parseDateTime64BestEffort({cutoff:String}) - INTERVAL 24 HOUR), 2) AS baseline_usd,
				uniqExactIf(toDate(end), end < parseDateTime64BestEffort({cutoff:String}) - INTERVAL 24 HOUR) AS baseline_days
			FROM v_sessions
			WHERE end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 8 DAY
				AND end <= parseDateTime64BestEffort({cutoff:String})`,
			{ param_cutoff: cutoffIso },
			signal,
		),
		select<RepoRow>(
			readonly,
			`WITH (SELECT names FROM v_repository_lookup) AS names
			SELECT
				if(repository_id != 0 AND mapContains(names, repository_id), names[repository_id], repository) AS repository,
				round(sum(cost), 2) AS spend_usd
			FROM v_sessions
			WHERE end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 24 HOUR
				AND end <= parseDateTime64BestEffort({cutoff:String})
				AND cost > 0
			GROUP BY repository
			ORDER BY spend_usd DESC, repository
			LIMIT 5`,
			{ param_cutoff: cutoffIso },
			signal,
		),
		select<PullRow>(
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
				toUnixTimestamp64Milli(s.latest_end) >= {activeCutoff:Int64} AS active,
				p.url AS url
			FROM v_open_prs AS p
			INNER JOIN spend AS s ON lower(p.repository) = s.repo AND p.number = s.number
			WHERE s.spend_usd > 0
			ORDER BY active DESC, s.spend_usd DESC, p.repository, p.number
			LIMIT 5`,
			{ param_activeCutoff: String(activeCutoff) },
			signal,
		),
	]);
	const recent24hUsd = Number(totals?.recent_24h_usd ?? 0);
	const baselineDays = Number(totals?.baseline_days ?? 0);
	const baselineDailyUsd =
		baselineDays >= SPEND_BASELINE_MIN_DAYS ? Math.round((Number(totals?.baseline_usd ?? 0) / 7) * 100) / 100 : null;
	const ratio =
		baselineDailyUsd !== null && baselineDailyUsd > 0
			? Math.round((recent24hUsd / baselineDailyUsd) * 100) / 100
			: null;
	const status: "ok" | "elevated" | "insufficient-data" =
		baselineDailyUsd === null || baselineDailyUsd <= 0
			? "insufficient-data"
			: recent24hUsd >= baselineDailyUsd * SPEND_SPIKE_RATIO
				? "elevated"
				: "ok";
	return {
		ok: true,
		status,
		spikeRatio: SPEND_SPIKE_RATIO,
		recent24hUsd,
		baselineDailyUsd,
		ratio,
		topRepos: repoRows.map((row) => ({ repository: row.repository, spendUsd: Number(row.spend_usd) })),
		topPulls: pullRows.map((row) => ({
			repository: row.repository,
			number: Number(row.number),
			size: row.size,
			spendUsd: Number(row.spend_usd),
			active: Boolean(Number(row.active)),
			url: row.url,
		})),
	};
}

export async function escapeRate(readonly: Connection, at: number, signal: AbortSignal): Promise<EscapeRate> {
	type Row = {
		repository: string;
		recent_merged: string | number;
		recent_escaped: string | number;
		base_merged: string | number;
		base_escaped: string | number;
	};
	// One read serves the totals and the top repositories: ui_merges and ui_bugs are costly to plan and scan.
	const rows = await select<Row>(
		readonly,
		`WITH toDate({today:String}) AS d
		SELECT
			repository,
			sumIf(merged, day >= d - 7) AS recent_merged,
			sumIf(escaped, day >= d - 7) AS recent_escaped,
			sumIf(merged, day < d - 7) AS base_merged,
			sumIf(escaped, day < d - 7) AS base_escaped
		FROM (
			SELECT repository, day, merged, toUInt64(0) AS escaped FROM ui_merges WHERE days = 30 AND day >= d - 28 AND day < d
			UNION ALL
			SELECT repository, toDate(found_at), toUInt64(0), toUInt64(1) FROM ui_bugs WHERE days = 30 AND toDate(found_at) >= d - 28 AND toDate(found_at) < d
		)
		GROUP BY repository
		ORDER BY recent_escaped DESC, repository`,
		{ param_today: new Date(at).toISOString().slice(0, 10) },
		signal,
	);
	const repositories = rows.map((row) => ({
		repository: row.repository,
		merged: Number(row.recent_merged),
		escaped: Number(row.recent_escaped),
		baseMerged: Number(row.base_merged),
		baseEscaped: Number(row.base_escaped),
	}));
	const total = (key: "merged" | "escaped" | "baseMerged" | "baseEscaped") =>
		repositories.reduce((sum, each) => sum + each[key], 0);
	const [rm, re, bm, be] = [total("merged"), total("escaped"), total("baseMerged"), total("baseEscaped")];
	const recentRate = rm > 0 ? re / rm : null;
	const baseRate = bm > 0 ? be / bm : null;
	const status: "ok" | "degraded" | "insufficient-data" =
		rm < ESCAPE_MIN_MERGES || bm < ESCAPE_MIN_MERGES || recentRate === null || baseRate === null
			? "insufficient-data"
			: recentRate >= baseRate * ESCAPE_SPIKE_RATIO && recentRate - baseRate >= ESCAPE_MIN_DELTA
				? "degraded"
				: "ok";
	return {
		ok: true,
		status,
		recent7d: {
			merged: rm,
			escaped: re,
			rate: recentRate === null ? null : Math.round(recentRate * 10000) / 10000,
		},
		baseline21d: { merged: bm, escaped: be, rate: baseRate === null ? null : Math.round(baseRate * 10000) / 10000 },
		topRepos: repositories
			.filter(({ escaped }) => escaped > 0)
			.slice(0, 5)
			.map(({ repository, merged, escaped }) => ({
				repository,
				merged,
				escaped,
				rate: merged > 0 ? Math.round((escaped / merged) * 10000) / 10000 : null,
			})),
	};
}

/**
 * Sessions of the last hour whose cost reached both their role's p98 over the prior 28 days and the p98 across roles
 * over the prior 7. A role needs 28 days for enough samples; the shared p98 stays at 7 so no role is flagged more
 * than under that p98 alone. Coordinating answers to the shared p98 only: its own tail is the runaway sessions
 * themselves, so it would hide the next one.
 */
export async function runawaySessions(readonly: Connection, signal: AbortSignal, at: number): Promise<RunawaySessions> {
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
	type Baseline = {
		role: string;
		sample_count: string | number;
		p98: string | number | null;
		week_count: string | number;
		week_p98: string | number | null;
	};
	const cutoff = new Date(at).toISOString();
	// The rollup's total row has an empty role.
	const baselines = await select<Baseline>(
		readonly,
		`SELECT role, count() AS sample_count, quantileExactInclusiveOrNull(0.98)(cost) AS p98,
			countIf(week) AS week_count, quantileExactInclusiveOrNullIf(0.98)(cost, week) AS week_p98
		FROM (SELECT role, cost,
			end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 7 DAY - INTERVAL 1 HOUR AS week FROM v_sessions
			WHERE parent IS NULL AND role IN ('coordinating','planning','implementing','interactive')
			AND end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 28 DAY - INTERVAL 1 HOUR
			AND end < parseDateTime64BestEffort({cutoff:String}) - INTERVAL 1 HOUR)
		GROUP BY ROLLUP(role) ORDER BY role`,
		{ param_cutoff: cutoff },
		signal,
	);
	const baseline = (count: string | number, cost: string | number | null) =>
		Number(count) >= 50 && Number(cost) > 0 ? Number(cost) : null;
	const total = baselines.find((row) => row.role === "");
	const shared = total ? baseline(total.week_count, total.week_p98) : null;
	const roles: Record<string, { costUsd: number | null; sampleCount: number }> = {};
	/** What a session of each role must reach. */
	const applied = new Map<string, number>();
	for (const row of baselines) {
		if (row.role === "") continue;
		const costUsd = baseline(row.sample_count, row.p98);
		roles[row.role] = { costUsd, sampleCount: Number(row.sample_count) };
		if (shared !== null && costUsd !== null && row.role !== "coordinating")
			applied.set(row.role, Math.max(shared, costUsd));
	}
	if (shared !== null) applied.set("coordinating", shared);
	const thresholds = { costUsd: shared, roles };
	if (applied.size === 0) return { ok: true, windowHours: 1, thresholds, sessions: [] };
	const rows = await select<Row>(
		readonly,
		`SELECT harness,session,repository,host,model,role,cost,duration_ms,cache_read_tokens,toUnixTimestamp64Milli(end) AS ended_at
		FROM v_sessions
		WHERE parent IS NULL AND role IN ('coordinating','planning','implementing','interactive')
			AND end >= parseDateTime64BestEffort({cutoff:String}) - INTERVAL 1 HOUR
			AND cost >= transform(role, {roles:Array(String)}, {costs:Array(Float64)}, inf)
		ORDER BY cost DESC,ended_at DESC LIMIT 50`,
		{
			param_cutoff: cutoff,
			param_roles: stringArray(applied.keys()),
			param_costs: `[${[...applied.values()].join(",")}]`,
		},
		signal,
	);
	return {
		ok: true,
		windowHours: 1,
		thresholds,
		sessions: rows.map((row) => ({
			harness: row.harness,
			session: row.session,
			repository: row.repository,
			host: row.host,
			model: row.model,
			role: row.role,
			costUsd: Number(row.cost),
			thresholdUsd: applied.get(row.role)!,
			durationMs: Number(row.duration_ms),
			cacheReadTokens: Number(row.cache_read_tokens),
			endedAt: new Date(Number(row.ended_at)).toISOString(),
		})),
	};
}

/** The models whose sessions of the last 24 hours the price catalog could not price. */
async function unpricedModels(readonly: Connection, at: number, signal: AbortSignal): Promise<UnpricedModels> {
	const rows = await select<{ model: string; sessions: string }>(
		readonly,
		`SELECT coalesce(nullIf(m.model, ''), 'unknown') AS model, uniqExact(harness, session) AS sessions
		FROM v_sessions ARRAY JOIN model_unpriced_codes AS m
		WHERE end > fromUnixTimestamp64Milli({until:Int64}) - INTERVAL 1 DAY
			AND end <= fromUnixTimestamp64Milli({until:Int64}) AND has(m.codes, 'missing_catalog_rate')
		GROUP BY model ORDER BY sessions DESC, model`,
		{ param_until: String(at) },
		signal,
	);
	return { ok: true, models: rows.map((row) => ({ model: row.model, sessions: Number(row.sessions) })) };
}

/** The failures alert remediation escalated to a person that nothing has resolved since. */
async function alertEscalations(readonly: Connection, at: number, signal: AbortSignal): Promise<AlertEscalations> {
	const rows = await select<{
		repository: string;
		source: AlertSource;
		key: string;
		title: string;
		host: string | null;
		thread_id: string | null;
		pr: number | null;
		escalation_reason: string | null;
		at: string;
		active: string;
	}>(
		readonly,
		`SELECT repository, source, key, title, host, thread_id, pr, escalation_reason,
			toUnixTimestamp64Milli(assumeNotNull(escalated_at)) AS at, count() OVER () AS active
		FROM (
			SELECT * FROM v_alert_funnel
			WHERE active_escalation AND escalated_at > fromUnixTimestamp64Milli({at:Int64}) - toIntervalDay({days:UInt32})
			ORDER BY escalated_at DESC LIMIT 1 BY repository, key
		)
		ORDER BY at DESC, repository, key LIMIT {limit:UInt32}`,
		{ param_at: String(at), param_days: String(ESCALATION_ACTIVE_DAYS), param_limit: String(ESCALATION_LIMIT) },
		signal,
	);
	return {
		ok: true,
		active: Number(rows[0]?.active ?? 0),
		escalations: rows.map((row) => ({
			repository: row.repository,
			source: row.source,
			key: row.key,
			title: row.title,
			host: row.host,
			threadId: row.thread_id,
			pr: row.pr,
			reason: row.escalation_reason,
			escalatedAt: new Date(Number(row.at)).toISOString(),
		})),
	};
}

/** Count even jobs backing off or blocked by another push. Only time since admission counts against the queue. */
async function treeSyncs(db: Connection, at: number, stallMinutes: number, signal: AbortSignal) {
	const [row] = await select<{ pending: string; stuck: string; oldest: string | null }>(
		db,
		`SELECT count() AS pending, countIf(queued_at < fromUnixTimestamp64Milli({cutoff:Int64})) AS stuck,
			toUnixTimestamp64Milli(minOrNull(queued_at)) AS oldest FROM pending_tree_syncs FINAL`,
		{ param_cutoff: String(at - stallMinutes * 60_000) },
		signal,
	);
	const stuck = Number(row?.stuck ?? 0);
	return {
		ok: stuck === 0,
		pending: Number(row?.pending ?? 0),
		stuck,
		oldest: row?.oldest == null ? null : new Date(Number(row.oldest)).toISOString(),
	};
}

/** A refresh that fails keeps the last one's rows, so only their age shows it. */
async function sessionAttribution(db: Connection, at: number, stallMinutes: number, signal: AbortSignal) {
	const [row] = await select<{ refreshed: string | null }>(
		db,
		"SELECT toUnixTimestamp64Milli(maxOrNull(refreshed_at)) AS refreshed FROM session_attribution",
		{},
		signal,
	);
	const refreshed = row?.refreshed == null ? null : Number(row.refreshed);
	return {
		ok: refreshed === null || at - refreshed < stallMinutes * 60_000,
		refreshedAt: refreshed === null ? null : new Date(refreshed).toISOString(),
	};
}

/**
 * ClickHouse's own word on each refresh, since a stored view may rightly hold no rows to tell its age by. None has
 * succeeded for a moment after ClickHouse starts either, when only a failure tells.
 */
export async function storedViews(
	readonly: Connection,
	signal: AbortSignal,
	staleMinutes = REFRESH_STALE_MINUTES,
): Promise<StoredViews> {
	const stale = await select<{ view: string; refreshed: string | null; exception: string }>(
		readonly,
		`SELECT view, toUnixTimestamp(last_success_time) AS refreshed, exception FROM system.view_refreshes
		WHERE database = currentDatabase()
			AND if(last_success_time IS NULL, exception != '', last_success_time <= now() - toIntervalMinute({minutes:UInt32}))
		ORDER BY view`,
		{ param_minutes: String(staleMinutes) },
		signal,
	);
	return {
		ok: stale.length === 0,
		stale: stale.map(({ view, refreshed, exception }) => ({
			view,
			refreshedAt: refreshed === null ? null : new Date(Number(refreshed) * 1000).toISOString(),
			reason: exception.slice(0, 500),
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
				expiredCount: state.expiredCount,
			};
	}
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
		treeSyncs(readonly, at, policy.stallMinutes, signal).catch(failed),
		sessionAttribution(readonly, at, policy.stallMinutes, signal).catch(failed),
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
