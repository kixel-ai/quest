import type { AlertSource } from "@kixel-ai/quest-core/alerts";
import { select } from "./health-query";
import { type Connection, stringArray } from "./shared/clickhouse";
import { openPullSpend } from "./shared/spend";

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
export type AlertEscalations =
	| { ok: true; active: number; escalations: AlertEscalation[] }
	| { ok: true; error: string };

/** Each model the price catalog lacks and its sessions of the last 24 hours, most first. */
export type UnpricedModels = { ok: true; models: { model: string; sessions: number }[] } | { ok: true; error: string };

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
export interface WorkflowRedStreaks {
	ok: true;
	status: "ok" | "red";
	streaks: WorkflowRedStreak[];
}

export type SpendAnomaly =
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

export type EscapeRate =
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

export type RunawaySessions =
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

export async function spendAnomaly(readonly: Connection, at: number, signal: AbortSignal): Promise<SpendAnomaly> {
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
			`${openPullSpend}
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
			AND end <= parseDateTime64BestEffort({cutoff:String})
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
export async function unpricedModels(readonly: Connection, at: number, signal: AbortSignal): Promise<UnpricedModels> {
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
export async function alertEscalations(
	readonly: Connection,
	at: number,
	signal: AbortSignal,
): Promise<AlertEscalations> {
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
