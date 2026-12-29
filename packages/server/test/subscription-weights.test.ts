// The per-model quota-weight estimator (scripts/subscription-weights.ts): NNLS against brute force, synthetic mixed-pool
// hours (separable, collinear, sparse, and excluded), and its hourly SQL through `/api/query` against seeded readings.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { estimate, type Hour, MIN_ACTIVE_HOURS, nnls, report } from "../scripts/subscription-weights";
import { ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, insert } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { session } from "./seed";

/** A deterministic uniform [0, 1) generator (mulberry32). */
function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const sse = (columns: number[][], x: number[], b: number[]) =>
	b.reduce((sum, value, row) => {
		const r = value - columns.reduce((s, column, j) => s + column[row]! * x[j]!, 0);
		return sum + r * r;
	}, 0);

/** The NNLS optimum by trying every subset of free columns with unconstrained least squares (normal equations). */
function bruteForce(columns: number[][], b: number[]): number {
	const k = columns.length;
	let best = sse(columns, new Array(k).fill(0), b);
	for (let mask = 1; mask < 1 << k; mask++) {
		const free = [...Array(k).keys()].filter((j) => mask & (1 << j));
		const gram = free.map((i) => free.map((j) => columns[i]!.reduce((s, v, r) => s + v * columns[j]![r]!, 0)));
		const rhs = free.map((i) => columns[i]!.reduce((s, v, r) => s + v * b[r]!, 0));
		const solved = gauss(gram, rhs);
		if (solved === null || solved.some((v) => v < 0)) continue;
		const x = new Array<number>(k).fill(0);
		free.forEach((j, i) => {
			x[j] = solved[i]!;
		});
		best = Math.min(best, sse(columns, x, b));
	}
	return best;
}

function gauss(a: number[][], b: number[]): number[] | null {
	const n = b.length;
	const m = a.map((row, i) => [...row, b[i]!]);
	for (let c = 0; c < n; c++) {
		let pivot = c;
		for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[pivot]![c]!)) pivot = r;
		if (Math.abs(m[pivot]![c]!) < 1e-9) return null;
		[m[c], m[pivot]] = [m[pivot]!, m[c]!];
		for (let r = 0; r < n; r++) {
			if (r === c) continue;
			const f = m[r]![c]! / m[c]![c]!;
			for (let k = c; k <= n; k++) m[r]![k]! -= f * m[c]![k]!;
		}
	}
	return m.map((row, i) => row[n]! / row[i]!);
}

describe("nnls", () => {
	test("reaches the brute-force optimum, never negative, on seeded problems with signs, duplicates, and zeros", () => {
		const next = random(1864);
		for (let trial = 0; trial < 300; trial++) {
			const k = 1 + Math.floor(next() * 4);
			const n = k + Math.floor(next() * 8);
			const columns = Array.from({ length: k }, () => Array.from({ length: n }, () => next() * 4 - 1));
			// Some trials repeat or zero a column, which the solver must neither cycle on nor split negatively.
			if (k > 1 && trial % 5 === 0) columns[1] = [...columns[0]!];
			if (trial % 7 === 0) columns[0] = new Array(n).fill(0);
			const b = Array.from({ length: n }, () => next() * 6 - 2);
			const x = nnls(columns, b);
			expect(x.every((v) => v >= 0)).toBe(true);
			expect(sse(columns, x, b)).toBeLessThanOrEqual(bruteForce(columns, b) + 1e-8);
		}
	});

	test("recovers exact non-negative weights", () => {
		const columns = [
			[1, 0, 2, 3],
			[0, 1, 1, 0],
		];
		const b = columns[0]!.map((v, i) => 0.5 * v + 2 * columns[1]![i]!);
		const [x0, x1] = nnls(columns, b);
		expect(x0).toBeCloseTo(0.5, 9);
		expect(x1).toBeCloseTo(2, 9);
	});
});

/** Synthetic pool-hours: each model's hourly API $ from `spend`, burn their weighted sum plus `baseline` and noise. */
function hours(
	pool: string,
	count: number,
	weights: Record<string, number>,
	spend: (model: string, hour: number, next: () => number) => number,
	{ baseline = 0, noise = 0, seed = 1 } = {},
): Hour[] {
	const next = random(seed);
	return Array.from({ length: count }, (_, h) => {
		const models = Object.keys(weights).map((model) => {
			const api_usd = spend(model, h, next);
			return { model, api_usd, tokens: api_usd * 1e5 };
		});
		const burn = models.reduce((sum, m) => sum + weights[m.model]! * m.api_usd, baseline);
		return {
			pool,
			hour: `2033-01-01 ${h}`,
			burn_usd: Math.max(0, burn + (next() - 0.5) * noise),
			flagged: false,
			unpriced: false,
			incomplete: false,
			models,
		};
	});
}

describe("estimate", () => {
	test("separates two models that run independently, inverting each weight to its multiplier", () => {
		const fixture = hours("claude", 96, { "claude-opus-5-5": 0.02, "claude-sonnet-5-5": 0.01 }, (_, __, next) =>
			next() < 0.3 ? 0 : next() * 10,
		);
		const [fit] = estimate(fixture);
		expect(fit!.warnings).toEqual([]);
		expect(fit!.r2).toBeCloseTo(1, 9);
		const [opus, sonnet] = fit!.models;
		expect(opus).toMatchObject({ model: "claude-opus-5-5", warnings: [] });
		expect(opus!.weight).toBeCloseTo(0.02, 9);
		expect(opus!.multiplier).toBeCloseTo(50, 6);
		expect(sonnet!.multiplier).toBeCloseTo(100, 6);
		expect(opus!.capacity_usd).toBeCloseTo(opus!.api_usd * 0.02, 9);
	});

	test("recovers weights and baseline through noise within tolerance", () => {
		const fixture = hours(
			"codex",
			200,
			{ "gpt-6.3-astra": 1 / 45, "gpt-6.2-sol": 1 / 20 },
			(_, __, next) => next() * 8,
			{ baseline: 0.05, noise: 0.02, seed: 7 },
		);
		const [fit] = estimate(fixture);
		const [sol, astra] = fit!.models;
		expect(astra!.multiplier!).toBeGreaterThan(40);
		expect(astra!.multiplier!).toBeLessThan(50);
		expect(sol!.multiplier!).toBeGreaterThan(18);
		expect(sol!.multiplier!).toBeLessThan(22);
		expect(fit!.baseline_usd_per_hour).toBeCloseTo(0.05, 2);
	});

	test("flags models whose spend always moves together as collinear instead of splitting them", () => {
		const fixture = hours("claude", 96, { "claude-opus-5-5": 0.02, "claude-sonnet-5-5": 0.01 }, (model, h, next) =>
			// Sonnet always runs at half Opus's spend, as a writer and its fixed reviewer would.
			model === "claude-opus-5-5" ? (h % 2) * 4 + next() : 0,
		);
		for (const h of fixture) h.models[1]!.api_usd = h.models[0]!.api_usd / 2;
		const [fit] = estimate(fixture);
		for (const [m, other] of [
			[fit!.models[0]!, "claude-sonnet-5-5"],
			[fit!.models[1]!, "claude-opus-5-5"],
		] as const)
			expect(m.warnings).toContainEqual({ kind: "collinear", vif: null, with: other });
		// Exactly collinear spend leaves one weight unresolved at zero, never a split presented as measured.
		expect(fit!.models.filter((m) => m.warnings.some((w) => w.kind === "pinned"))).toHaveLength(1);
	});

	test("warns on a model too sparse to separate, a pool too thin to trust, and a weight held at zero", () => {
		const fixture = hours(
			"gemini",
			20,
			{ "gemini-4-neon": 0.02, "gemini-4-carbon": 0.01, "gemini-4": 0 },
			(model, h, next) => (model === "gemini-4-carbon" && h >= 3 ? 0 : next() * 5),
			{ noise: 0.01, seed: 3 },
		);
		const [fit] = estimate(fixture);
		expect(fit!.warnings).toEqual([{ kind: "thin", hours: 20 }]);
		const byName = Object.fromEntries(fit!.models.map((m) => [m.model, m]));
		expect(byName["gemini-4-carbon"]!.warnings).toContainEqual({ kind: "sparse", active_hours: 3 });
		expect(MIN_ACTIVE_HOURS).toBeGreaterThan(3);
		expect(byName["gemini-4-neon"]!.warnings).toEqual([]);
		// A free model's noise-driven fit may land at zero or slightly above; at zero it says unresolved, not free.
		const free = byName["gemini-4"]!;
		if (free.weight === 0) expect(free.warnings).toContainEqual({ kind: "pinned" });
		expect(free.weight).toBeLessThan(0.002);
	});

	test("leaves flagged, unpriced, and incompletely priced hours out of the fit, counting each once", () => {
		const clean = hours(
			"claude",
			60,
			{ "claude-opus-5-5": 0.02, "claude-sonnet-5-5": 0.01 },
			(_, __, next) => next() * 6,
		);
		// A gap or unknown burn dumps hours of burn into one hour; the other flags leave burn or spend unknown.
		const polluted = (h: Hour, flags: Partial<Hour>): Hour => ({ ...h, burn_usd: h.burn_usd + 50, ...flags });
		const dirty = [
			...clean,
			polluted(clean[0]!, { flagged: true }),
			polluted(clean[1]!, { flagged: true, unpriced: true }),
			polluted(clean[2]!, { unpriced: true }),
			polluted(clean[3]!, { incomplete: true }),
		];
		const [fit] = estimate(dirty);
		const [cleanFit] = estimate(clean);
		expect(fit!.hours).toBe(60);
		expect(fit!.excluded).toEqual({ flagged: 2, unpriced: 1, incomplete: 1 });
		expect(fit!.models.map((m) => m.weight)).toEqual(cleanFit!.models.map((m) => m.weight));
	});

	test("fits pools separately and reports a pool with no usable hours without weights", () => {
		const fits = estimate([
			...hours("codex", 30, { "gpt-6.3-astra": 0.02 }, (_, __, next) => next()),
			{ ...hours("claude", 1, { "claude-opus-5-5": 0.02 }, () => 1)[0]!, flagged: true },
		]);
		expect(fits.map((f) => [f.pool, f.hours, f.models.length])).toEqual([
			["claude", 0, 0],
			["codex", 30, 1],
		]);
		expect(fits[0]!.r2).toBeNull();
	});
});

describe("the hourly query through /api/query", () => {
	const TOKEN = "weights-query";
	const digest = (token: string) => createHash("sha256").update(token).digest("hex");
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	const iso = (ms: number) => new Date(ms).toISOString();
	// Recent enough for the default window, whole hours so the buckets are known.
	const H0 = Math.floor((Date.now() - 3 * 24 * HOUR) / HOUR) * HOUR;
	let db: Connection;
	let server: ReturnType<typeof Bun.serve>;

	beforeAll(async () => {
		const shared = await sharedClickHouse();
		db = shared.db;
		server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			...routes({
				query: { readonly: shared.reader, tokens: tokenDigests(digest(TOKEN)) },
				ingest: {
					db,
					tokens: ingestTokens(`kixelated:1@desktop=${digest("ingest")}`),
					oidc: null,
					now: Date.now,
				},
			}),
		});
	});

	afterAll(async () => {
		await server?.stop(true);
	});

	const reading = (at: number, used: number) => ({
		person: "kixelated",
		host: "desktop",
		provider: "claude",
		pool: "claude",
		account: "seat",
		window: "seven_day",
		at: iso(at),
		used_percent: used,
		resets_at: iso(H0 + 5 * 24 * HOUR),
		monthly_usd: 200,
		share_of_weekly: null,
		grant: null,
		grant_result: null,
		grant_at: null,
	});

	const part = (model: string, cost: number, tokens = 0) => ({
		model,
		effort: "high",
		input: tokens,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete: true,
	});

	test("buckets burn and per-model spend prorated over active time by hour, flagging gap-spanned and unpriced hours", async () => {
		// Readings every five minutes, 0.1% each, through hours 0–1, none from 2:00 until 3:30 (a gap back into hour 1),
		// then on through hour 4.
		const times = [
			...Array.from({ length: 24 }, (_, i) => H0 + i * 5 * MINUTE),
			...Array.from({ length: 18 }, (_, i) => H0 + 3 * HOUR + 30 * MINUTE + i * 5 * MINUTE),
		];
		await insert(
			db,
			"subscription_quota_samples",
			times.map((at, i) => reading(at, i * 0.1)),
		);
		await insert(db, "sessions", [
			// It runs from 0:30 to 1:30 but waits from 0:45 on (overlapping waits count once), so all its spend lands in hour 0.
			session({
				session: "w-opus",
				cost: 2,
				models: [part("claude-opus-5-5", 2, 1000)],
				start: iso(H0 + 30 * MINUTE),
				end: iso(H0 + 90 * MINUTE),
				waits: [
					{ kind: "pull", start: iso(H0 + 45 * MINUTE), end: iso(H0 + 90 * MINUTE), until: null },
					{ kind: "gate-run", start: iso(H0 + 50 * MINUTE), end: iso(H0 + 80 * MINUTE), until: null },
				],
			}),
			session({
				session: "w-sonnet",
				model: "claude-sonnet-5-5",
				cost: 1,
				models: [part("claude-sonnet-5-5", 1, 400)],
				start: iso(H0 + 10 * MINUTE),
				end: iso(H0 + 20 * MINUTE),
			}),
			// Its cost names no model, so hour 4's API $ is incomplete.
			session({
				session: "w-unnamed",
				cost: 2,
				models: [],
				start: iso(H0 + 4 * HOUR + 5 * MINUTE),
				end: iso(H0 + 4 * HOUR + 10 * MINUTE),
			}),
		]);
		const result = await report({ url: server.url.origin, token: TOKEN }, 7);
		const [claude] = result.pools;
		expect(result.pools.map((p) => p.pool)).toEqual(["claude"]);
		// Hour 0 fits; hours 1 and 3 are flagged by the gap (hour 2 has no reading), hour 4 incomplete.
		expect(claude!.hours).toBe(1);
		expect(claude!.excluded).toEqual({ flagged: 2, unpriced: 0, incomplete: 1 });
		expect(claude!.burn_usd).toBeCloseTo((1.1 / 100) * (200 / 4.33), 9);
		const byName = Object.fromEntries(claude!.models.map((m) => [m.model, m]));
		expect(byName["claude-opus-5-5"]).toMatchObject({ api_usd: 2, tokens: 1000 });
		expect(byName["claude-sonnet-5-5"]).toMatchObject({ api_usd: 1, tokens: 400 });
		for (const m of claude!.models) expect(m.published_multiplier).toBeGreaterThan(0);
	});
});
