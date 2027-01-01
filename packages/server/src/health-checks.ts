import type { Health, HealthConfig } from "./health";
import { select } from "./health-query";
import type { RedeliveryState } from "./redelivery";
import { type Connection, stringArray } from "./shared/clickhouse";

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
/** Preserve the original one-hour default independently of the merge queue. */
const TREE_SYNC_STALL_MINUTES = 60;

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

/** One host's latest heartbeat. */
export interface HostBeat {
	host: string;
	lastSeen: string | null;
	ageMinutes: number | null;
}

/** One cache's recent and baseline hit rates. */
export interface CacheRate {
	recent: { lookups: number; hits: number; rate: number | null };
	baseline: { lookups: number; hits: number; rate: number | null };
	/** Whether both windows reached {@link MIN_LOOKUPS}, so a drop counts. */
	sampled: boolean;
	ok: boolean;
}

export type QueueCheck =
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

/** The stored views whose rows are out of date. */
export interface StoredViews {
	ok: boolean;
	/** `refreshedAt` is null when none has succeeded since ClickHouse started; `reason` is why the last one failed, or empty. */
	stale: { view: string; refreshedAt: string | null; reason: string }[];
}

/** Review rounds whose reviewer's session was never stored. */
export interface ReviewSessions {
	ok: boolean;
	/** How long after its round a session may still arrive, in minutes: the heartbeats' staleness threshold. */
	graceMinutes: number;
	/** The repositories missing any, worst first. */
	missing: { repository: string; sessions: number; missing: number; hosts: string[]; ok: boolean }[];
}

export async function heartbeats(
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

export async function reviewSessions(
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
export async function queue(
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

export async function cacheHitRate(
	readonly: Connection,
	signal: AbortSignal,
): Promise<Health["checks"]["cacheHitRate"]> {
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

/** Count even jobs backing off or blocked by another push. Only time since admission counts against the queue. */
export async function treeSyncs(
	db: Connection,
	at: number,
	stallMinutes = TREE_SYNC_STALL_MINUTES,
	signal: AbortSignal,
) {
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
export async function sessionAttribution(
	db: Connection,
	at: number,
	stallMinutes = REFRESH_STALE_MINUTES,
	signal: AbortSignal,
) {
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
 * succeeded just after startup or creation. Give it one window from the later of those unless it already failed.
 */
export async function storedViews(
	readonly: Connection,
	signal: AbortSignal,
	staleMinutes = REFRESH_STALE_MINUTES,
): Promise<StoredViews> {
	const stale = await select<{ view: string; refreshed: string | null; exception: string }>(
		readonly,
		`SELECT view, toUnixTimestamp(last_success_time) AS refreshed, exception FROM system.view_refreshes AS r
		LEFT JOIN system.tables AS t ON t.database = r.database AND t.name = r.view
		WHERE r.database = currentDatabase()
			AND if(last_success_time IS NULL,
				exception != '' OR (uptime() >= {minutes:UInt32} * 60 AND t.metadata_modification_time <= now() - toIntervalMinute({minutes:UInt32})),
				last_success_time <= now() - toIntervalMinute({minutes:UInt32}))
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

export function webhookRedelivery(state: RedeliveryState): Health["checks"]["webhookRedelivery"] {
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
