// Estimate per-model subscription quota weights inside mixed pools: each pool's hourly weekly-quota burn (in
// full-capacity $, `v_subscription_quota.capacity_usd`) regressed by non-negative least squares on its sessions' per-model
// API list-price $ in the same hour. A model's weight is the subscription capacity $ one API $ of it burns, so its
// inverse is the measured API-value-per-$ multiplier `v_subscription_multipliers` publishes. Hours are noisy and models
// run together, so every weight carries its coverage and warnings; none is an exact per-PR cost.
//
// Read-only: `QUEST_INGEST_URL=https://... QUEST_QUERY_TOKEN=... bun packages/server/scripts/subscription-weights.ts
// [--days 28]` prints JSON.

import { QUERY_PATH } from "@kixel-ai/quest-protocol/query";
import { spendScale } from "../src/shared/spend";

/** One pool-hour as {@link hourlySql} returns it. */
export interface Hour {
	pool: string;
	/** Start of the hour, as ClickHouse prints it. */
	hour: string;
	/** Weekly-window capacity $ the pool's seats burned in the hour. */
	burn_usd: number;
	/** Whether a reading over a gap or an unknown burn (refund or ambiguous drop) touches the hour. */
	flagged: boolean;
	/** Whether a reading that burned quota had no seat price, leaving the hour's capacity $ unknown. */
	unpriced: boolean;
	/** Whether a session running in the hour had an incomplete API price. */
	incomplete: boolean;
	/** API list-price $ and tokens by model of the pool's sessions in the hour, prorated by overlap. */
	models: { model: string; api_usd: number; tokens: number }[];
}

/**
 * The hourly pool burn and per-model spend over the last `days` days, joined on pool and hour. Only whole hours that
 * have settled count: the current and previous hour may hold burn from turns whose sessions have not posted yet.
 */
export function hourlySql(days: number): string {
	if (!Number.isInteger(days) || days < 1 || days > 366)
		throw new Error(`days must be an integer in 1..366, not ${days}`);
	const since = `toStartOfHour(now64(3) - INTERVAL ${days} DAY)`;
	const until = "toStartOfHour(now64(3)) - INTERVAL 1 HOUR";
	return `WITH
	quota AS (
		SELECT pool, toStartOfHour(at) AS hour, sum(ifNull(capacity_usd, 0)) AS burn_usd,
			countIf(delta_percent > 0 AND monthly_usd IS NULL) > 0 AS unpriced
		FROM v_subscription_quota WHERE window = 'seven_day' AND at >= ${since} AND at < ${until}
		GROUP BY pool, hour
	),
	-- A gap's burn spans every hour since the previous reading, and an unknown burn has no size, so each hour they touch
	-- is out of the fit, including a gap closing after the window that reaches back into it.
	flagged AS (
		SELECT DISTINCT pool, arrayJoin(arrayMap(i -> toStartOfHour(at) - toIntervalHour(i),
			range(toUInt32(dateDiff('hour', toStartOfHour(at - toIntervalSecond(ifNull(interval_seconds, 0))), toStartOfHour(at)) + 1)))) AS hour
		FROM v_subscription_quota
		WHERE window = 'seven_day' AND at >= ${since} AND (gap OR (delta_percent IS NULL AND boundary != 'first'))
	),
	-- Each session's per-model cost spread over the hours it ran, by the time it spent outside timed waits (which burn
	-- no quota), and mapped to the pool its harness and model bill. Parts recording more than the session's cost scale
	-- down to it, as v_subscription_cost does; a session whose named parts leave cost unattributed is incompletely
	-- priced, and keeps a zero-spend row in each pool it may bill even with no named part.
	sessions AS (
		SELECT harness, start, end,
			-- Waits may overlap or nest (as core's sessionTiming unions them), so merge them into disjoint intervals
			-- clipped to the session before subtracting.
			arrayFold((acc, w) -> if(notEmpty(acc) AND tupleElement(acc[-1], 2) >= tupleElement(w, 1),
					arrayPushBack(arrayPopBack(acc), (tupleElement(acc[-1], 1), greatest(tupleElement(acc[-1], 2), tupleElement(w, 2)))),
					arrayPushBack(acc, w)),
				arraySort(w -> tupleElement(w, 1), arrayFilter(w -> tupleElement(w, 1) < tupleElement(w, 2),
					arrayMap(w -> (greatest(start, tupleElement(w, 'start')), least(end, tupleElement(w, 'end'))), waits))),
				CAST([], 'Array(Tuple(DateTime64(3, \\'UTC\\'), DateTime64(3, \\'UTC\\')))')) AS waited,
			arrayFilter(m -> tupleElement(m, 'model') IS NOT NULL, models) AS named,
			arraySum(m -> tupleElement(m, 'cost'), named) AS recorded,
			cost_complete AND cost <= recorded + 1e-9 AS complete, ${spendScale},
			dateDiff('millisecond', start, end) AS span,
			span - arraySum(w -> dateDiff('millisecond', tupleElement(w, 1), tupleElement(w, 2)), waited) AS active
		FROM v_priced_sessions
		WHERE harness IN ('codex', 'claude', 'agy') AND end >= ${since} AND start < ${until}
	),
	parts AS (
		SELECT pool, hour, model, api_usd, tokens, complete
		FROM (
			SELECT harness, complete, tupleElement(part, 1) AS model,
				arrayJoin(multiIf(harness IN ('codex', 'claude'), [harness], model IS NULL, ['gemini', 'antigravity_claude_gpt'],
					startsWith(model, 'gemini'), ['gemini'], ['antigravity_claude_gpt'])) AS pool,
				arrayJoin(arrayMap(i -> toStartOfHour(start) + toIntervalHour(i),
					range(toUInt32(dateDiff('hour', toStartOfHour(start), toStartOfHour(end)) + 1)))) AS hour,
				greatest(start, hour) AS lo, least(end, hour + INTERVAL 1 HOUR) AS hi,
				dateDiff('millisecond', lo, hi) - arraySum(w -> greatest(0, dateDiff('millisecond',
					greatest(lo, tupleElement(w, 1)), least(hi, tupleElement(w, 2)))), waited) AS here,
				-- A session with no active time (zero length, or all waits) spreads over its whole span.
				multiIf(active > 0, here / active, span > 0, dateDiff('millisecond', lo, hi) / span, 1) AS share,
				tupleElement(part, 2) * scale * share AS api_usd, tupleElement(part, 3) * share AS tokens
			FROM sessions
			ARRAY JOIN arrayConcat(
				arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'cost'),
					toFloat64(tupleElement(m, 'input') + tupleElement(m, 'cache_write') + tupleElement(m, 'cache_read')
						+ tupleElement(m, 'output'))), named),
				if(complete, [], [(NULL, 0., 0.)])) AS part
		)
		WHERE hour >= ${since} AND hour < ${until}
	),
	spend AS (
		SELECT pool, hour, min(complete) AS complete, groupArrayIf((assumeNotNull(model), api_usd, tokens), model IS NOT NULL) AS models
		FROM (
			SELECT pool, hour, model, sum(api_usd) AS api_usd, sum(tokens) AS tokens, min(complete) AS complete
			FROM parts GROUP BY pool, hour, model
		)
		GROUP BY pool, hour
	)
SELECT q.pool AS pool, toString(q.hour) AS hour, q.burn_usd AS burn_usd,
	(q.pool, q.hour) IN (SELECT pool, hour FROM flagged) AS flagged, q.unpriced AS unpriced,
	s.pool != '' AND NOT s.complete AS incomplete,
	if(s.pool = '', [], s.models) AS models
FROM quota AS q
LEFT JOIN spend AS s ON s.pool = q.pool AND s.hour = q.hour
ORDER BY pool, hour`;
}

/** Why an hour is out of a pool's fit, in the order an hour takes the first that applies. */
export const EXCLUSIONS = ["flagged", "unpriced", "incomplete"] as const;
export type Exclusion = (typeof EXCLUSIONS)[number];

/** A model's spend touches fewer hours than this in the fit: too few to separate it from noise. */
export const MIN_ACTIVE_HOURS = 12;
/** A model's spend this predictable from the others' (variance inflation factor) cannot be told apart from theirs. */
export const MAX_VIF = 10;
/** A pool with fewer fitted hours than this fits too little to trust any weight. */
export const MIN_POOL_HOURS = 24;

/** Why a model's weight is not to be trusted on its own. */
export type ModelWarning =
	| { kind: "sparse"; active_hours: number }
	/** `with` names the model whose spend tracks it most closely, null when only the baseline does. */
	| { kind: "collinear"; vif: number | null; with: string | null }
	/** NNLS held the weight at zero: its burn is not resolved from the others', never measured as free. */
	| { kind: "pinned" };

/** Why a whole pool's fit is not to be trusted. */
export type PoolWarning = { kind: "thin"; hours: number };

/** One model's estimate in its pool. */
export interface ModelWeight {
	model: string;
	/** API list-price $ and tokens of its sessions over the fitted hours. */
	api_usd: number;
	tokens: number;
	/** Fitted hours with any of its spend. */
	active_hours: number;
	/** Weekly capacity $ one API $ of it burns. */
	weight: number;
	/** API $ per capacity $ (1 / weight), comparable to `v_subscription_multipliers`; null at weight zero. */
	multiplier: number | null;
	/** The capacity $ its fitted spend burned by its weight: its effective subscription cost over the fit. */
	capacity_usd: number;
	/** Variance inflation of its spend against the others'; null when they or the baseline fully determine it. */
	vif: number | null;
	warnings: ModelWarning[];
}

/** One pool's fit. */
export interface PoolFit {
	pool: string;
	/** Hours in the fit, and hours left out by reason. */
	hours: number;
	excluded: Record<Exclusion, number>;
	/** Capacity $ burned per hour that no recorded session explains (sessions outside telemetry, rounding). */
	baseline_usd_per_hour: number;
	/** Capacity $ burned over the fitted hours. */
	burn_usd: number;
	/** Share of burn variance the fit explains; null when burn never varies. */
	r2: number | null;
	/** Root mean squared hourly residual, capacity $. */
	rmse: number;
	models: ModelWeight[];
	warnings: PoolWarning[];
}

const sumSquares = (values: number[]) => values.reduce((sum, v) => sum + v * v, 0);

/** Least squares of `b` on the columns, dropping each column the earlier ones already span; dropped columns get 0. */
function leastSquares(columns: number[][], b: number[]): number[] {
	const rows = b.length;
	const q: number[][] = [];
	const kept: number[] = [];
	// R's entries by kept column: r[i][j] for kept rows i and kept columns j.
	const r: number[][] = [];
	for (const [j, column] of columns.entries()) {
		const v = [...column];
		const coefficients: number[] = [];
		for (const qi of q) {
			const dot = qi.reduce((sum, x, row) => sum + x * v[row]!, 0);
			coefficients.push(dot);
			for (let row = 0; row < rows; row++) v[row]! -= dot * qi[row]!;
		}
		const scale = Math.sqrt(sumSquares(column));
		const norm = Math.sqrt(sumSquares(v));
		if (scale === 0 || norm <= 1e-9 * scale) continue;
		q.push(v.map((x) => x / norm));
		kept.push(j);
		r.push([...coefficients, norm]);
	}
	const qb = q.map((qi) => qi.reduce((sum, x, row) => sum + x * b[row]!, 0));
	const solved = new Array<number>(kept.length).fill(0);
	for (let i = kept.length - 1; i >= 0; i--) {
		let sum = qb[i]!;
		for (let j = i + 1; j < kept.length; j++) sum -= r[j]![i]! * solved[j]!;
		solved[i] = sum / r[i]![i]!;
	}
	const x = new Array<number>(columns.length).fill(0);
	kept.forEach((j, i) => {
		x[j] = solved[i]!;
	});
	return x;
}

const residuals = (columns: number[][], x: number[], b: number[]) =>
	b.map((value, row) => value - columns.reduce((sum, column, j) => sum + column[row]! * x[j]!, 0));

/** Non-negative least squares (Lawson–Hanson) of `b` on the columns. */
export function nnls(columns: number[][], b: number[]): number[] {
	const k = columns.length;
	const x = new Array<number>(k).fill(0);
	const passive = new Array<boolean>(k).fill(false);
	// A column the passive ones already span cannot lower the residual, however positive its gradient rounds.
	const spanned = new Array<boolean>(k).fill(false);
	const largest = (values: number[]) => values.reduce((max, v) => Math.max(max, Math.abs(v)), 1);
	const scale = largest(b) * columns.reduce((max, column) => Math.max(max, largest(column)), 1);
	const tolerance = 1e-10 * scale * Math.max(1, b.length);
	for (let outer = 0; outer < 3 * k + 3; outer++) {
		const residual = residuals(columns, x, b);
		const gradient = columns.map((column) => column.reduce((sum, value, row) => sum + value * residual[row]!, 0));
		let best = -1;
		for (let j = 0; j < k; j++)
			if (!passive[j] && !spanned[j] && gradient[j]! > tolerance && (best < 0 || gradient[j]! > gradient[best]!))
				best = j;
		if (best < 0) return x;
		passive[best] = true;
		for (let inner = 0; inner <= k; inner++) {
			// The entering column goes last, so it is the one least squares drops if the others span it; one that then
			// gets no positive coefficient would only re-enter forever.
			const indices = [...passive.keys()].filter((j) => passive[j] && j !== best);
			if (passive[best]) indices.push(best);
			const solved = leastSquares(
				indices.map((j) => columns[j]!),
				b,
			);
			const s = new Array<number>(k).fill(0);
			indices.forEach((j, i) => {
				s[j] = solved[i]!;
			});
			if (inner === 0 && s[best]! <= 0) {
				passive[best] = false;
				spanned[best] = true;
				break;
			}
			if (inner === 0) spanned.fill(false);
			if (indices.every((j) => s[j]! > 0)) {
				for (let j = 0; j < k; j++) x[j] = s[j]!;
				break;
			}
			let alpha = 1;
			for (const j of indices) if (s[j]! <= 0) alpha = Math.min(alpha, x[j]! / (x[j]! - s[j]!));
			for (let j = 0; j < k; j++) x[j]! += alpha * (s[j]! - x[j]!);
			for (const j of indices)
				if (x[j]! <= 1e-12 * scale) {
					x[j] = 0;
					passive[j] = false;
				}
		}
	}
	throw new Error("NNLS did not converge");
}

const centered = (values: number[]) => {
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	return values.map((v) => v - mean);
};
const correlation = (a: number[], b: number[]) => {
	const [x, y] = [centered(a), centered(b)];
	const denominator = Math.sqrt(sumSquares(x) * sumSquares(y));
	return denominator === 0 ? 0 : x.reduce((sum, v, i) => sum + v * y[i]!, 0) / denominator;
};

/** Each pool's fit over its hours, flagged, unpriced, and incompletely priced hours left out. */
export function estimate(hours: Hour[]): PoolFit[] {
	const byPool = new Map<string, Hour[]>();
	for (const h of hours) {
		const list = byPool.get(h.pool);
		if (list) list.push(h);
		else byPool.set(h.pool, [h]);
	}
	return [...byPool.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([pool, all]) => fitPool(pool, all));
}

function fitPool(pool: string, all: Hour[]): PoolFit {
	const excluded = Object.fromEntries(EXCLUSIONS.map((e) => [e, 0])) as Record<Exclusion, number>;
	const fitted = all.filter((h) => {
		const reason = EXCLUSIONS.find((e) => h[e]);
		if (reason !== undefined) excluded[reason]++;
		return reason === undefined;
	});
	const names = [...new Set(fitted.flatMap((h) => h.models.filter((m) => m.api_usd > 0).map((m) => m.model)))].sort();
	const spend = names.map((name) => fitted.map((h) => h.models.find((m) => m.model === name)?.api_usd ?? 0));
	const burn = fitted.map((h) => h.burn_usd);
	const columns = [...spend, burn.map(() => 1)];
	const x = fitted.length === 0 ? columns.map(() => 0) : nnls(columns, burn);
	const residual = residuals(columns, x, burn);
	const sse = sumSquares(residual);
	const sst = sumSquares(centered(burn));
	const models = names.map((model, j): ModelWeight => {
		const column = spend[j]!;
		const active = column.filter((v) => v > 0).length;
		const weight = x[j]!;
		const api = column.reduce((a, b) => a + b, 0);
		const others = spend.filter((_, i) => i !== j).map(centered);
		const own = centered(column);
		const ownSst = sumSquares(own);
		const fit = leastSquares(others, own);
		const r2 = ownSst === 0 ? 1 : 1 - sumSquares(residuals(others, fit, own)) / ownSst;
		const vif = r2 >= 1 - 1e-9 ? null : 1 / (1 - r2);
		const warnings: ModelWarning[] = [];
		if (active < MIN_ACTIVE_HOURS) warnings.push({ kind: "sparse", active_hours: active });
		if (vif === null || vif > MAX_VIF) {
			const closest = names
				.map((name, i) => ({ name, r: i === j ? 0 : Math.abs(correlation(column, spend[i]!)) }))
				.filter((c) => c.r > 0)
				.sort((a, b) => b.r - a.r)[0];
			warnings.push({ kind: "collinear", vif, with: closest?.name ?? null });
		}
		if (weight === 0) warnings.push({ kind: "pinned" });
		return {
			model,
			api_usd: api,
			tokens: fitted.reduce((sum, h) => sum + (h.models.find((m) => m.model === model)?.tokens ?? 0), 0),
			active_hours: active,
			weight,
			multiplier: weight > 0 ? 1 / weight : null,
			capacity_usd: weight * api,
			vif,
			warnings,
		};
	});
	return {
		pool,
		hours: fitted.length,
		excluded,
		baseline_usd_per_hour: x[names.length]!,
		burn_usd: burn.reduce((a, b) => a + b, 0),
		r2: sst === 0 ? null : 1 - sse / sst,
		rmse: fitted.length === 0 ? 0 : Math.sqrt(sse / fitted.length),
		models,
		warnings: fitted.length < MIN_POOL_HOURS ? [{ kind: "thin", hours: fitted.length }] : [],
	};
}

/** A row of {@link hourlySql} as `/api/query?format=json` prints it. */
export function parseHour(line: string): Hour {
	const row = JSON.parse(line) as Omit<Hour, "models"> & { models: [string, number, number][] };
	return { ...row, models: row.models.map(([model, api_usd, tokens]) => ({ model, api_usd, tokens })) };
}

/** The visibility server and a read-only query token for it. */
export interface Target {
	url: string;
	token: string;
}

/** The JSON rows of one read-only statement through `/api/query`. */
async function query(target: Target, sql: string): Promise<string[]> {
	const response = await fetch(new URL(`${QUERY_PATH}?format=json`, target.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${target.token}` },
		body: sql,
	});
	const body = await response.text();
	if (!response.ok) throw new Error(`${QUERY_PATH} returned HTTP ${response.status}: ${body.trim()}`);
	return body.split("\n").filter((line) => line.trim() !== "");
}

/** Each pool's fit over the last `days` days, each model beside the multiplier `v_subscription_multipliers` publishes. */
export async function report(target: Target, days: number) {
	const fits = estimate((await query(target, hourlySql(days))).map(parseHour));
	const [published] = await query(target, "SELECT multipliers FROM v_subscription_multipliers");
	if (published === undefined) throw new Error("v_subscription_multipliers returned no row");
	const multipliers = (JSON.parse(published) as { multipliers: Record<string, number> }).multipliers;
	return {
		days,
		pools: fits.map((fit) => ({
			...fit,
			models: fit.models.map((m) => ({ ...m, published_multiplier: multipliers[m.model] ?? null })),
		})),
	};
}

if (import.meta.main) {
	const url = process.env.QUEST_INGEST_URL?.trim();
	const token = process.env.QUEST_QUERY_TOKEN?.trim();
	if (!url || !token) throw new Error("set QUEST_INGEST_URL and QUEST_QUERY_TOKEN (query.json is not read)");
	const flag = process.argv.indexOf("--days");
	const days = flag < 0 ? 28 : Number(process.argv[flag + 1]);
	console.log(JSON.stringify(await report({ url, token }, days), null, "\t"));
}
