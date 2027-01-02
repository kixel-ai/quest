// `POST /ingest/subscription-quota` and the views over it, against synthetic seats and prices: a seat two hosts observe,
// retried posts, a weekly reset, a mid-window Fable refund, an unexplained drop, a tier price change, a seat shared by
// two pools, missing intervals, and an unpriced seat.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseSubscriptionQuota } from "@kixel-ai/quest-core/subscription-quota";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";

import { hourlySql } from "../scripts/subscription-weights";
import { ingestTokens } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { subscriptionPools } from "../src/shared/spend";
import { sharedClickHouse } from "./clickhouse";
import { session } from "./seed";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Days no other suite writes, so their sessions stay out of these pools' API $.
const D0 = Date.parse("2033-06-14T00:00:00Z");
const D1 = D0 + 24 * HOUR;
const NOW = D1 + 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const PATH = INGEST["subscription-quota"].path;

let db: Connection;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	db = (await sharedClickHouse()).db;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: db, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:1@desktop=${digest("desktop")}, kixelated:1@fedora=${digest("fedora")}`),
				oidc: null,
				now: () => NOW,
			},
		}),
	});
});

afterAll(async () => {
	await server?.stop(true);
});

type Sample = Record<string, unknown>;

/** A seven-day Codex reading, priced at $200, with `fields` over it. */
const sample = (at: number, used: number, fields: Sample = {}): Sample => ({
	at: iso(at),
	provider: "codex",
	pool: "codex",
	account: "shared",
	window: "seven_day",
	used_percent: used,
	resets_at: iso(D0 + 5 * 24 * HOUR),
	monthly_usd: 200,
	share_of_weekly: null,
	...fields,
});

const post = (samples: Sample[], host = "desktop") =>
	fetch(server.url.origin + PATH, {
		method: "POST",
		headers: { Authorization: `Bearer ${host}`, "Content-Type": "application/json" },
		body: JSON.stringify({ samples }),
	});

async function posted(samples: Sample[], host = "desktop") {
	const response = await post(samples, host);
	expect(response.status, await response.clone().text()).toBe(200);
}

interface Reading {
	at: string;
	used_percent: number;
	boundary: string;
	gap: boolean;
	delta_percent: number | null;
	capacity_usd: number | null;
}

const readings = (account: string, window = "seven_day", pool?: string) =>
	rows<Reading>(
		db,
		`SELECT toString(at) AS at, used_percent, boundary, gap, delta_percent, capacity_usd
		FROM v_subscription_quota WHERE account = {account:String} AND window = {window:String}
			AND ({pool:String} = '' OR pool = {pool:String})
		ORDER BY at`,
		{ param_account: account, param_window: window, param_pool: pool ?? "" },
	);

interface Pool {
	pool: string;
	accounts: number;
	weekly_burn_percent: number;
	capacity_usd: number | null;
	seat_usd: number | null;
	api_usd: number;
	api_complete: boolean;
	api_per_usd: number | null;
	gaps: number;
	unknown_intervals: number;
}

const pools = (day: number) =>
	rows<Pool>(
		db,
		`SELECT pool, accounts, weekly_burn_percent, capacity_usd, seat_usd, api_usd, api_complete, api_per_usd, gaps,
			unknown_intervals
		FROM v_subscription_cost WHERE day = toDate({day:String}) ORDER BY pool`,
		{ param_day: iso(day).slice(0, 10), output_format_json_quote_64bit_integers: "0" },
	);

describe("the parser", () => {
	const parse = (samples: Sample[]) => () => parseSubscriptionQuota({ samples }, NOW);

	test("takes a fable reading's share and grant claim, and reads a missing claim as none", () => {
		const fable = sample(D0, 40, {
			provider: "claude",
			pool: "claude",
			window: "fable",
			share_of_weekly: 0.5,
			grant_claim: { grant: "fable-reset", result: "claimed", at: iso(D0 - MINUTE) },
		});
		const { samples } = parseSubscriptionQuota({ samples: [fable, sample(D0, 1)] }, NOW);
		expect(samples[0]).toMatchObject({
			window: "fable",
			share_of_weekly: 0.5,
			grant_claim: { grant: "fable-reset" },
		});
		expect(samples[1]!.grant_claim).toBeNull();
	});

	test.each([
		["a pool another provider supplies", { pool: "gemini" }, "pool is not one of codex's"],
		["an unknown provider", { provider: "openai" }, "provider"],
		["an unknown window", { window: "monthly" }, "window"],
		["a negative use", { used_percent: -1 }, "used_percent"],
		["a share outside a fable window", { share_of_weekly: 0.5 }, "set on a window other than fable"],
		["a zero share", { window: "fable", share_of_weekly: 0 }, "share_of_weekly"],
		["a negative price", { monthly_usd: -5 }, "monthly_usd"],
		["an offset instant", { at: "2033-06-14T00:00:00+00:00" }, "at"],
		["a reading older than 90 days", { at: iso(NOW - 91 * 24 * HOUR) }, "last 90 days"],
		["a reading from the future", { at: iso(NOW + HOUR) }, "last 90 days"],
		["a multi-line account", { account: "a\nb" }, "account"],
		["an unknown field", { host: "desktop" }, "unknown field host"],
		["a claim after its reading", { grant_claim: { grant: "g", result: "r", at: iso(D0 + HOUR) } }, "after its sample"],
	])("refuses %s", (_, fields, message) => {
		expect(parse([sample(D0, 1, fields)])).toThrow(message);
	});

	test("refuses a missing nullable field, a repeated reading, and an empty post", () => {
		const { resets_at: _, ...partial } = sample(D0, 1);
		expect(parse([partial])).toThrow("resets_at is missing");
		expect(parse([sample(D0, 1), sample(D0, 2)])).toThrow("samples[1] appears twice");
		expect(parse([])).toThrow("samples is empty");
	});
});

describe("ingest", () => {
	test("refuses a malformed post whole, storing none of it", async () => {
		const response = await post([sample(D0, 1, { account: "refused" }), sample(D0, -1, { account: "refused" })]);
		expect(response.status).toBe(400);
		expect(await readings("refused")).toEqual([]);
	});

	test("counts a seat two hosts observe once, through retries, rounding, and a gap", async () => {
		const desktop = [sample(D0, 10), sample(D0 + 10 * MINUTE, 12), sample(D0 + 20 * MINUTE, 14)];
		await posted(desktop);
		await posted(desktop);
		// Fedora reads the same seat between Desktop's ticks, once a little below Desktop's last reading.
		await posted(
			[sample(D0 + 5 * MINUTE, 11.4), sample(D0 + 15 * MINUTE, 11.8), sample(D0 + 20 * MINUTE, 14)],
			"fedora",
		);
		await posted([sample(D0 + 60 * MINUTE, 20)]);
		const stored = await rows<{ n: number }>(
			db,
			"SELECT count() AS n FROM subscription_quota_samples WHERE account = 'shared'",
			{ output_format_json_quote_64bit_integers: "0" },
		);
		// Retries replace their own rows once merged; the views never wait for that.
		expect(stored[0]!.n).toBeGreaterThanOrEqual(7);
		const seat = await readings("shared");
		expect(seat.map((r) => [r.boundary, r.delta_percent, r.gap])).toEqual([
			["first", null, false],
			["", expect.closeTo(1.4) as unknown as number, false],
			["", expect.closeTo(0.6) as unknown as number, false],
			["", 0, false],
			["", 2, false],
			["", 6, true],
		]);
		const sum = seat.reduce((s, r) => s + (r.delta_percent ?? 0), 0);
		expect(sum).toBeCloseTo(10);
		expect(seat.reduce((s, r) => s + (r.capacity_usd ?? 0), 0)).toBeCloseTo((10 / 100) * (200 / 4.33));
	});

	test("starts a period at a weekly reset or a refund, and invents no burn from jitter or an unexplained drop", async () => {
		const claude = { provider: "claude", pool: "claude", account: "claude-a" };
		const reset = D0 + 12 * HOUR;
		await posted([
			sample(D0 + 10 * HOUR, 90, { ...claude, resets_at: iso(reset) }),
			sample(D0 + 11 * HOUR + 55 * MINUTE, 95, { ...claude, resets_at: iso(reset) }),
			sample(reset + 5 * MINUTE, 2, { ...claude, resets_at: iso(reset + 7 * 24 * HOUR) }),
			sample(reset + 10 * MINUTE, 3, { ...claude, resets_at: iso(reset + 7 * 24 * HOUR) }),
		]);
		expect((await readings("claude-a")).map((r) => [r.boundary, r.delta_percent])).toEqual([
			["first", null],
			["", 5],
			["reset", 2],
			["", 1],
		]);
		// A reset time that has passed but moved under an hour is jitter: the stale 95% is no new period's burn.
		const jitter = { ...claude, account: "claude-jitter" };
		await posted([
			sample(reset - 2 * MINUTE, 95, { ...jitter, resets_at: iso(reset) }),
			sample(reset + MINUTE, 95, { ...jitter, resets_at: iso(reset + MINUTE) }),
			sample(reset + 6 * MINUTE, 2, { ...jitter, resets_at: iso(reset + 7 * 24 * HOUR) }),
		]);
		expect((await readings("claude-jitter")).map((r) => [r.boundary, r.delta_percent])).toEqual([
			["first", null],
			["", 0],
			["reset", 2],
		]);
		const fable = (at: number, used: number, fields: Sample = {}) =>
			sample(D0 + at * MINUTE, used, {
				...claude,
				window: "fable",
				share_of_weekly: 0.5,
				resets_at: iso(D0 + 3 * 24 * HOUR),
				...fields,
			});
		const claim = { grant: "fable-reset", result: "claimed", at: iso(D0 + 8 * MINUTE) };
		await posted([
			fable(0, 50),
			fable(5, 60),
			fable(10, 5, { grant_claim: claim }),
			// The sender repeats its last claim on later readings; only a claim since the previous reading refunds.
			fable(15, 8, { grant_claim: claim }),
			fable(20, 2, { grant_claim: claim }),
			fable(25, 2.5, { grant_claim: claim }),
			fable(30, 9, { grant_claim: claim }),
		]);
		expect((await readings("claude-a", "fable")).map((r) => [r.boundary, r.delta_percent, r.capacity_usd])).toEqual([
			["first", null, null],
			["", 10, null],
			["refund", null, null],
			["", 3, null],
			["ambiguous", null, null],
			// After an unexplained drop, use counts again only past the period's earlier high of 8%.
			["", 0, null],
			["", 1, null],
		]);
		// Fable stays out of the weekly burn and its unknown intervals.
		const [pool] = (await pools(D0)).filter((p) => p.pool === "claude");
		// No session ran on the pool that day: zero API $, none of it unpriced.
		expect(pool).toMatchObject({
			accounts: 2,
			weekly_burn_percent: 10,
			unknown_intervals: 0,
			api_usd: 0,
			api_complete: true,
		});
	});

	test("prices a tier change at each reading, counts a shared seat once, and keeps an unpriced seat unknown", async () => {
		const gemini = { provider: "antigravity", pool: "gemini", account: "workstation" };
		const other = { ...gemini, pool: "antigravity_claude_gpt" };
		await posted([
			sample(D1, 0, gemini),
			sample(D1 + 6 * HOUR, 10, gemini),
			sample(D1 + 12 * HOUR, 30, { ...gemini, monthly_usd: 250 }),
			sample(D1, 0, other),
			sample(D1 + 12 * HOUR, 10, { ...other, monthly_usd: 250 }),
			sample(D1, 0, { account: "unpriced", monthly_usd: null }),
			sample(D1 + 5 * MINUTE, 4, { account: "unpriced", monthly_usd: null }),
		]);
		await insert(db, "sessions", [
			session({ harness: "codex", session: "sq-codex", cost: 5, start: iso(D1 + HOUR), end: iso(D1 + 2 * HOUR) }),
			session({
				harness: "agy",
				session: "sq-agy",
				cost: 6,
				models: [part("gemini-4-neon", 3), part("claude-opus-5-5", 2)],
				start: iso(D1 + HOUR),
				end: iso(D1 + 2 * HOUR),
			}),
		]);
		const day = await pools(D1);
		const seat = (220 / 30) as number;
		expect(day.map((p) => p.pool)).toEqual(["antigravity_claude_gpt", "codex", "gemini"]);
		const [shared, codex, gem] = day as [Pool, Pool, Pool];
		expect(gem.weekly_burn_percent).toBe(30);
		expect(gem.capacity_usd).toBeCloseTo((0.1 * 200 + 0.2 * 250) / 4.33);
		expect(shared.capacity_usd).toBeCloseTo((0.1 * 250) / 4.33);
		// One $220 average day of a 30-day month, split 3:1 by burn, never once per pool.
		expect(gem.seat_usd! + shared.seat_usd!).toBeCloseTo(seat);
		expect(gem.seat_usd).toBeCloseTo(seat * 0.75);
		expect(gem.gaps).toBe(2);
		// The agy session's unattributed remainder names no model family, so neither pool takes it...
		// ... and marks both pools' API $ incomplete.
		expect([gem.api_usd, shared.api_usd, gem.api_complete, shared.api_complete]).toEqual([3, 2, false, false]);
		expect(gem.api_per_usd).toBeCloseTo(3 / (seat * 0.75));
		expect(codex).toMatchObject({
			weekly_burn_percent: 4,
			capacity_usd: null,
			seat_usd: null,
			api_usd: 5,
			api_per_usd: null,
		});
	});
});

test("Grok 5 sessions use X Ultra multipliers but contribute full API dollars only to the Grok pool", async () => {
	const day = D0 - 24 * HOUR;
	const start = iso(day + HOUR);
	const models = ["grok-5", "grok-5-beta"];
	await insert(db, "sessions", [
		...models.map((model) =>
			session({ harness: "grok", session: model, start, model, cost: 45.5, models: [part(model, 45.5)] }),
		),
		session({ harness: "codex", session: "sq-other", start, cost: 5 }),
	]);
	// The multiplier applies before the first quota reading arrives.
	expect(
		await rows(
			db,
			"SELECT model, sub_spend_usd FROM ui_models WHERE model IN ('grok-5', 'grok-5-beta') ORDER BY model",
		),
	).toEqual(models.map((model) => ({ model, sub_spend_usd: 1 })));
	expect(await pools(day)).toEqual([]);

	// Seed the future pool directly. Grok quota collection and its wire format are separate work.
	await insert(db, "subscription_quota_samples", [
		sample(day, 0, { provider: "grok", pool: "grok", account: "ultra" }),
		sample(day, 0, { account: "other" }),
	]);
	const [codex, grok] = await pools(day);
	expect(codex).toMatchObject({ pool: "codex", api_usd: 5, api_complete: true });
	expect(grok).toMatchObject({ pool: "grok", api_usd: 91, api_complete: true });
});

test("pool mapping handles Grok and rejects unknown harnesses even before the session filters", async () => {
	expect(
		await rows(
			db,
			`SELECT harness, tuple(model) AS part,
				${subscriptionPools("daily")} AS daily, ${subscriptionPools("hourly")} AS hourly
			FROM values('harness String, model Nullable(String)',
				('grok', 'grok-5'), ('other', 'gpt-6.3-astra'), ('other', 'gemini-4-neon'), ('other', NULL))
			ORDER BY harness, model NULLS LAST`,
		),
	).toEqual([
		{ harness: "grok", part: ["grok-5"], daily: ["grok"], hourly: ["grok"] },
		{ harness: "other", part: ["gemini-4-neon"], daily: [], hourly: [] },
		{ harness: "other", part: ["gpt-6.3-astra"], daily: [], hourly: [] },
		{ harness: "other", part: [null], daily: [], hourly: [] },
	]);
});

test("daily cost drops unnamed agy spend, but both candidate pools lose that hour from the fit", async () => {
	const day = D0 - 2 * 24 * HOUR;
	const start = iso(day + HOUR);
	const poolsWithReadings = ["codex", "claude", "gemini", "antigravity_claude_gpt", "grok"];
	await insert(
		db,
		"subscription_quota_samples",
		poolsWithReadings.flatMap((pool) => {
			const provider = pool === "gemini" || pool === "antigravity_claude_gpt" ? "antigravity" : pool;
			return [115, 120].map((minute) => sample(day + minute * MINUTE, 0, { provider, pool, account: "split" }));
		}),
	);
	const run = (harness: string, model: string, cost: number) =>
		session({ harness, session: `split-${model}`, start, model, cost, models: [part(model, cost)] });
	await insert(db, "sessions", [
		run("codex", "gpt-6.3-astra", 1),
		run("claude", "claude-opus-5-6", 2),
		run("agy", "gemini-4-neon", 3),
		run("agy", "claude-sonnet-5-6", 4),
		run("grok", "grok-5", 5),
		session({ harness: "agy", session: "split-unnamed", start: iso(day + 2 * HOUR), model: null, cost: 6 }),
	]);

	const daily = await pools(day);
	const hourly = await rows(db, hourlySql(1).replaceAll("now64(3)", `fromUnixTimestamp64Milli(${day + 24 * HOUR})`));
	expect(daily.map(({ pool, api_usd, api_complete }) => [pool, api_usd, api_complete])).toEqual([
		["antigravity_claude_gpt", 4, true],
		["claude", 2, true],
		["codex", 1, true],
		["gemini", 3, true],
		["grok", 5, true],
	]);
	expect(hourly.map(({ pool, incomplete, models }) => [pool, incomplete, models])).toEqual([
		["antigravity_claude_gpt", false, [["claude-sonnet-5-6", 4, 0]]],
		["antigravity_claude_gpt", true, []],
		["claude", false, [["claude-opus-5-6", 2, 0]]],
		["claude", false, []],
		["codex", false, [["gpt-6.3-astra", 1, 0]]],
		["codex", false, []],
		["gemini", false, [["gemini-4-neon", 3, 0]]],
		["gemini", true, []],
		["grok", false, []],
		["grok", false, []],
	]);
});

function part(model: string, cost: number) {
	return { model, effort: "high", input: 0, cache_write: 0, cache_read: 0, output: 0, cost, complete: true };
}
