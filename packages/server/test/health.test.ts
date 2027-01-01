import { beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { tokenDigests } from "../src/auth";
import {
	escapeRate,
	type Health,
	type HealthConfig,
	handleHealth,
	MIN_LOOKUPS,
	runawaySessions,
	sharedHealth,
	storedViews,
	workflowRedStreaks,
} from "../src/health";
import { routes } from "../src/main";
import { recovery } from "../src/redelivery";
import { type Connection, exec, insert } from "../src/shared/clickhouse";
import { storeTree } from "../src/shared/tree";
import { refreshViews, sharedClickHouse } from "./clickhouse";
import { admit, breakage, pull } from "./seed";

const TOKEN = "query-token";
const tokens = tokenDigests(createHash("sha256").update(TOKEN).digest("hex"));
const HOUR = 3_600_000;

let db: Connection;
let readonly: Connection;

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	readonly = clickhouse.reader;
	const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
	await insert(db, "heartbeats", [
		{ host: "always", at: ago(10 * 60_000), ended: [] },
		{ host: "always", at: ago(30 * HOUR), ended: [] },
		{ host: "stale", at: ago(3 * HOUR), ended: [] },
		{ host: "laptop", at: ago(5 * HOUR), ended: [] },
		{ host: "gone", at: ago(10 * 24 * HOUR), ended: [] },
	]);
	// A live, empty queue, so only the tests that mean to degrade the queue check do.
	await insert(db, "queue_snapshots", [
		{ repository_id: 2, repository: "org/idle", base: "main", at: ago(0), entries: [] },
	]);
});

const unconfigured = () => ({ status: "unconfigured" }) as const;
// Never expires, so a busy host cannot fail a check by outlasting the real deadline.
const signal = () => new AbortController().signal;

const app = (health: Partial<HealthConfig> = {}, connection = readonly) =>
	routes({
		query: { readonly: connection, tokens },
		health: {
			expectedHosts: [],
			staleMinutes: 120,
			redelivery: unconfigured,
			signal,
			...health,
		},
		ingest: { db, tokens: [], oidc: null, now: Date.now },
	});

const get = async (handler: ReturnType<typeof routes>, path: string, token: string | null = TOKEN) => {
	const request = new Request(`http://server${path}`, {
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
	});
	return handler.fetch(request);
};

test("/healthz answers ok without authentication, and unavailable with no details when ClickHouse is down", async () => {
	const up = await get(app(), "/healthz", null);
	expect(up.status).toBe(200);
	expect(up.headers.get("Cache-Control")).toBe("no-store");
	expect(await up.text()).toBe("ok\n");
	const down = await get(app({}, { ...readonly, url: "http://127.0.0.1:1" }), "/healthz", null);
	expect(down.status).toBe(503);
	expect(await down.text()).toBe("unavailable\n");
	// A wrong read-only password is an outage too.
	expect((await get(app({}, { ...readonly, password: "wrong" }), "/healthz", null)).status).toBe(503);
	// So is a deadline that expired.
	expect((await get(app({ signal: () => AbortSignal.abort() }), "/healthz", null)).status).toBe(503);
});

test("/api/health reports a query still pending at the deadline, degrading only the checks that alert", async () => {
	const controller = new AbortController();
	using hung = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			controller.abort(new Error("deadline reached"));
			return new Promise<Response>(() => {});
		},
	});
	const connection = { ...readonly, url: `http://127.0.0.1:${hung.port}` };
	const response = await get(app({ signal: () => controller.signal }, connection), "/api/health");
	expect(response.status).toBe(503);
	const { ok, checks } = (await response.json()) as Health;
	expect(ok).toBe(false);
	const error = expect.stringContaining("deadline reached");
	expect(checks.workflowRedStreaks).toEqual({ ok: true, error });
	expect(checks.clickhouse).toEqual({ ok: false, error });
	expect(checks.spendAnomaly).toEqual({ ok: true, error });
	expect(checks.escapeRate).toEqual({ ok: true, error });
	expect(checks.unpricedModels).toEqual({ ok: true, error });
	expect(checks.alertEscalations).toEqual({ ok: true, error });
});

test("/api/health stops waiting for its informational checks once ClickHouse does not answer", async () => {
	let ping = true;
	using unanswering = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const sql = await request.text();
			if (sql === "SELECT 1") return new Response(null, { status: ping ? 200 : 500 });
			if (!sql.includes("ui_merges")) return new Response("");
			// Unanswered once ClickHouse is down, and no deadline here ever passes.
			return ping ? new Response("") : new Promise<Response>(() => {});
		},
	});
	const read = async () => {
		const response = await get(app({}, { ...readonly, url: `http://127.0.0.1:${unanswering.port}` }), "/api/health");
		return ((await response.json()) as Health).checks;
	};
	expect((await read()).escapeRate).toMatchObject({ ok: true, status: "insufficient-data" });
	ping = false;
	const checks = await read();
	expect(checks.clickhouse).toMatchObject({ ok: false });
	expect(checks.escapeRate).toEqual({ ok: true, error: expect.stringContaining("HTTP 500") });
});

test("/api/health needs a query token", async () => {
	for (const token of [null, "wrong"]) {
		const response = await get(app(), "/api/health", token);
		expect(response.status).toBe(401);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	}
	expect((await get(app(), "/api/health?stale=0")).status).toBe(400);
	expect((await get(app(), "/api/health?stale=99999")).status).toBe(400);
});

/** ClickHouse behind a proxy that records each query, and answers 500 while `down`. */
function recorded() {
	const queries: string[] = [];
	const state = { down: false, pings: 0, mostPings: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch: async (request) => {
			const { pathname, search } = new URL(request.url);
			const sql = await request.text();
			queries.push(sql);
			if (state.down) return new Response("down", { status: 500 });
			const headers = new Headers(request.headers);
			headers.delete("host");
			if (sql === "SELECT 1") state.mostPings = Math.max(state.mostPings, ++state.pings);
			const answer = await fetch(new URL(pathname + search, readonly.url), { method: "POST", headers, body: sql });
			// The body arrives decompressed, so its original headers no longer describe it.
			const body = await answer.text();
			if (sql === "SELECT 1") state.pings--;
			return new Response(body, { status: answer.status });
		},
	});
	return {
		queries,
		state,
		connection: { ...readonly, url: `http://127.0.0.1:${server.port}` },
		[Symbol.dispose]: () => void server.stop(true),
	};
}

test("simultaneous health and runaway requests share one evaluation, and each threshold has its own", async () => {
	using clickhouse = recorded();
	const { queries, connection } = clickhouse;
	const expected = { expectedHosts: ["stale"] };
	await get(app(expected, connection), "/api/health");
	const single = [...queries].sort();
	queries.length = 0;

	const handler = app(expected, connection);
	const many = (path: string) => Promise.all(Array.from({ length: 20 }, () => get(handler, path)));
	const [health, runaways] = await Promise.all([many("/api/health"), many("/api/runaways")]);
	expect([...queries].sort()).toEqual(single);
	expect(new Set(health.map((response) => response.status))).toEqual(new Set([503]));
	for (const response of runaways) expect(await response.json()).toEqual({ count: 0, sessions: [] });
	await many("/api/health?stale=120");
	expect(queries).toHaveLength(single.length);

	// A looser threshold is judged by its own evaluation, whatever the default one found.
	const loose = await many("/api/health?stale=240");
	expect(new Set(loose.map((response) => response.status))).toEqual(new Set([200]));
	expect(queries).toHaveLength(2 * single.length);
	expect((await get(handler, "/api/health")).status).toBe(503);
	expect(queries).toHaveLength(2 * single.length);
});

test("different staleness overrides are evaluated one at a time", async () => {
	using clickhouse = recorded();
	const handler = app({}, clickhouse.connection);
	await Promise.all([30, 60, 90].map((stale) => get(handler, `/api/health?stale=${stale}`)));
	// Each evaluation pings ClickHouse once.
	expect(clickhouse.queries.filter((sql) => sql === "SELECT 1")).toHaveLength(3);
	expect(clickhouse.state.mostPings).toBe(1);
});

test("more overrides than cached thresholds cannot start a second default evaluation", async () => {
	using clickhouse = recorded();
	const handler = app({}, clickhouse.connection);
	const overrides = Array.from({ length: 9 }, (_, i) => `/api/health?stale=${i + 1}`);
	await Promise.all(["/api/health", ...overrides, "/api/health"].map((path) => get(handler, path)));
	expect(clickhouse.queries.filter((sql) => sql === "SELECT 1")).toHaveLength(1 + overrides.length);
});

test("/api/runaways needs a query token and reads nothing but the runaway sessions", async () => {
	using clickhouse = recorded();
	const { queries, state, connection } = clickhouse;
	const handler = app({}, connection);
	expect((await get(handler, "/api/runaways", null)).status).toBe(401);
	expect((await get(handler, "/api/runaways", "wrong")).status).toBe(401);
	expect(queries).toEqual([]);
	expect(await (await get(handler, "/api/runaways")).json()).toEqual({ count: 0, sessions: [] });
	expect(queries).toHaveLength(1);
	state.down = true;
	const recovering = app({}, connection);
	const down = await get(recovering, "/api/runaways");
	expect(down.status).toBe(503);
	expect(await down.text()).toContain("HTTP 500");
	// One failed read is not remembered.
	state.down = false;
	expect((await get(recovering, "/api/runaways")).status).toBe(200);
});

test("an evaluation is shared for a minute, but never one that could not read an alerting check", async () => {
	using clickhouse = recorded();
	const { queries, state, connection } = clickhouse;
	let at = Date.now();
	const health = sharedHealth(
		connection,
		{ expectedHosts: [], staleMinutes: 120, redelivery: unconfigured, signal },
		() => at,
	);
	// The background loop evaluates before anyone asks.
	health.loop.start();
	await health.loop.stop();
	const single = queries.length;
	expect(single).toBeGreaterThan(0);
	const first = await health.evaluation();
	at += 59_999;
	expect(await health.evaluation()).toBe(first);
	expect(queries).toHaveLength(single);
	at += 1;
	state.down = true;
	expect((await health.evaluation()).checks.clickhouse.ok).toBe(false);
	state.down = false;
	expect((await health.evaluation()).checks.clickhouse.ok).toBe(true);
});

test("unpriced models names each model without a catalog price in the last day, without degrading health", async () => {
	const models = (...list: [model: string | null, ...codes: string[]][]) =>
		JSON.stringify({ models: list.map(([model, ...unpricedCodes]) => ({ model, unpricedCodes })) });
	const add = (session: string, hours: number, codes: string[], raw: string, fields = {}) =>
		insert(db, "sessions", [
			{
				harness: "test",
				session,
				repository: "kixel-ai/quest",
				role: "implementing",
				start: new Date(Date.now() - (hours + 1) * 3_600_000).toISOString(),
				end: new Date(Date.now() - hours * 3_600_000).toISOString(),
				unpriced_codes: codes,
				raw,
				...fields,
			},
		]);
	try {
		// A resume repeats its earlier snapshot's gaps, and prices one the catalog has since learned.
		const start = new Date(Date.now() - 6 * 3_600_000).toISOString();
		const copied = models(["resumed", "missing_catalog_rate"], ["learned", "missing_catalog_rate"]);
		await add("before", 3, ["missing_catalog_rate"], copied, { harness: "claude", start });
		const known = models(["resumed", "missing_catalog_rate"], ["learned"]);
		await add("after", 2, ["missing_catalog_rate"], known, { harness: "claude", start });
		await add("both", 1, ["missing_catalog_rate"], models(["new", "missing_catalog_rate"], ["priced"]));
		await add("again", 2, ["missing_catalog_rate"], models(["new", "missing_catalog_rate"]));
		await add("unnamed", 2, ["missing_catalog_rate"], models([null, "missing_catalog_rate"]));
		await add("other-gap", 1, ["missing_usage"], models(["new", "missing_usage"]));
		await add("old", 25, ["missing_catalog_rate"], models(["old", "missing_catalog_rate"]));
		const response = await get(app(), "/api/health");
		expect(response.status).toBe(200);
		expect(((await response.json()) as Health).checks.unpricedModels).toEqual({
			ok: true,
			models: [
				{ model: "new", sessions: 2 },
				{ model: "resumed", sessions: 1 },
				{ model: "unknown", sessions: 1 },
			],
		});
	} finally {
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("runaway sessions reports recent p98 crossings without degrading health", async () => {
	try {
		await exec(
			db,
			`INSERT INTO sessions (harness,session,repository,role,model,models,input_tokens,cache_write_tokens,cache_read_tokens,output_tokens,cost,complete,start,end,waits,host,raw)
		 SELECT 'test', concat('runaway-', toString(number)), 'kixel-ai/quest', 'coordinating', 'runaway-model', [], 0, 0,
			if(number = 99, 100000000, 100), 100, if(number = 99, 100, 1), true,
			if(number = 99, now64(3) - INTERVAL 1 MINUTE, now64(3) - INTERVAL 3 DAY - toIntervalMinute(number)),
			if(number = 99, now64(3), now64(3) - INTERVAL 3 DAY - toIntervalMinute(number) + INTERVAL 1 SECOND),
			[], 'host', '{}'
		 FROM numbers(100)`,
		);
		const response = await get(app(), "/api/health");
		expect(response.status).toBe(200);
		const body = (await response.json()) as Health;
		const check = body.checks.runawaySessions;
		if (!check.ok || "error" in check) throw new Error("runaway session query failed");
		expect(check.thresholds).toEqual({ costUsd: 1, roles: { coordinating: { costUsd: 1, sampleCount: 99 } } });
		expect(check.sessions).toEqual([
			{
				harness: "test",
				session: "runaway-99",
				repository: "kixel-ai/quest",
				host: "host",
				model: "runaway-model",
				role: "coordinating",
				costUsd: 100,
				thresholdUsd: 1,
				durationMs: 60_000,
				cacheReadTokens: 100_000_000,
				endedAt: expect.any(String),
			},
		]);
	} finally {
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("runaway sessions must reach the shared 7-day p98 and, unless coordinating, their role's 28-day p98", async () => {
	// Coordinating's baseline all predates the 7-day window, so the shared p98 is interactive's $20, not $50.
	// Planning has a 50th session, but on day 29.
	const insert = (role: string, sessions: number, cost: number, end: string) =>
		exec(
			db,
			`INSERT INTO sessions (harness,session,repository,role,model,models,input_tokens,cache_write_tokens,cache_read_tokens,output_tokens,cost,complete,start,end,waits,host,raw)
		 SELECT 'test', concat('${role}-${cost}-', toString(number)), 'kixel-ai/quest', '${role}', 'm', [], 0, 0, 1, 1, ${cost}, true,
			${end} - INTERVAL 1 MINUTE, ${end}, [], 'host', '{}'
		 FROM numbers(${sessions})`,
		);
	const spread = (day: number, minutes: number) =>
		`now64(3) - INTERVAL ${day} DAY - toIntervalMinute(number * ${minutes})`;
	try {
		await insert("coordinating", 60, 50, spread(8, 400));
		await insert("implementing", 60, 2, spread(1, 600));
		await insert("planning", 49, 1, spread(8, 400));
		await insert("planning", 1, 3, "now64(3) - INTERVAL 29 DAY");
		await insert("coordinating", 1, 70, "now64(3) - INTERVAL 5 MINUTE");
		// Under 50 sessions of any role in the last 7 days: no shared p98, so nothing is flagged.
		expect(await runawaySessions(readonly, signal(), Date.now())).toMatchObject({
			thresholds: { costUsd: null },
			sessions: [],
		});

		await insert("interactive", 60, 20, spread(1, 100));
		await insert("coordinating", 1, 40, "now64(3)"); // Above the shared p98, below its own, which its runaways set.
		await insert("implementing", 1, 10, "now64(3)"); // Above its own p98, below the shared one.
		await insert("implementing", 1, 25, "now64(3) - INTERVAL 5 MINUTE");
		await insert("planning", 1, 500, "now64(3)");
		await insert("coordinating", 1, 900, "now64(3) + INTERVAL 1 DAY");
		const response = await get(app(), "/api/health");
		expect(response.status).toBe(200);
		const check = ((await response.json()) as Health).checks.runawaySessions;
		if ("error" in check) throw new Error(check.error);
		expect(check.thresholds).toEqual({
			costUsd: 20,
			roles: {
				coordinating: { costUsd: 50, sampleCount: 60 },
				implementing: { costUsd: 2, sampleCount: 60 },
				interactive: { costUsd: 20, sampleCount: 60 },
				planning: { costUsd: null, sampleCount: 49 },
			},
		});
		expect(check.sessions.map((x) => [x.role, x.costUsd, x.thresholdUsd])).toEqual([
			["coordinating", 70, 20],
			["coordinating", 40, 20],
			["implementing", 25, 20],
		]);
	} finally {
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("runaway sessions counts parallel sessions apart and a resumed one once", async () => {
	try {
		await exec(
			db,
			`INSERT INTO sessions (harness,session,repository,role,start,end,cost,host)
			SELECT 'test', concat('usual-', toString(number)), 'kixel-ai/quest', 'coordinating',
				(now64(3) - INTERVAL 1 DAY - toIntervalMinute(number)) AS began, began + INTERVAL 1 MINUTE, 1, 'host' FROM numbers(60)`,
		);
		const start = Date.now() - 600_000;
		const add = (harness: string, session: string, minutes: number, cost: number, resume_lineage = "") => ({
			...{ harness, session, resume_lineage, cost, repository: "kixel-ai/quest", role: "coordinating", host: "host" },
			...{ start: new Date(start).toISOString(), end: new Date(start + minutes * 60_000).toISOString() },
			output_tokens: cost,
		});
		await insert(db, "sessions", [
			add("agy", "agy-1", 5, 90),
			add("agy", "agy-2", 6, 80),
			add("claude", "lineage-a", 5, 70, "a"),
			add("claude", "lineage-b", 6, 60, "b"),
			add("claude", "resumed-1", 7, 40, "c"),
			add("claude", "resumed-2", 8, 50, "c"),
		]);
		const check = await runawaySessions(readonly, signal(), Date.now());
		if (!check.ok || "error" in check) throw new Error("runaway session query failed");
		expect(check.sessions.map(({ session }) => session)).toEqual([
			"agy-1",
			"agy-2",
			"lineage-a",
			"lineage-b",
			"resumed-2",
		]);
	} finally {
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("only an expected host's stale or missing heartbeat degrades, and other hosts stay informational", async () => {
	const healthy = await get(app({ expectedHosts: ["always"] }), "/api/health");
	expect(healthy.status).toBe(200);
	// Silent past the threshold, but not expected, and a host silent for over a week is left out.
	expect(await healthy.json()).toMatchObject({
		ok: true,
		checks: {
			clickhouse: { ok: true },
			webhookRedelivery: { ok: true, status: "unconfigured" },
			heartbeats: {
				ok: true,
				expected: [{ host: "always", ageMinutes: 10, stale: false }],
				informational: [{ host: "laptop" }, { host: "stale" }],
			},
		},
	});

	const unset = await get(app(), "/api/health");
	expect(unset.status).toBe(200);

	const stale = await get(app({ expectedHosts: ["always", "stale", "missing", "gone"] }), "/api/health");
	expect(stale.status).toBe(503);
	expect(await stale.json()).toMatchObject({
		ok: false,
		checks: {
			heartbeats: {
				ok: false,
				expected: [
					{ host: "always", stale: false },
					{ host: "stale", ageMinutes: 180, stale: true },
					{ host: "missing", lastSeen: null, stale: true },
					{ host: "gone", stale: true },
				],
				informational: [{ host: "laptop" }],
			},
		},
	});

	// A looser threshold, from the request or the configuration, clears the stale host.
	expect((await get(app({ expectedHosts: ["stale"] }), "/api/health?stale=240")).status).toBe(200);
	expect((await get(app({ expectedHosts: ["stale"], staleMinutes: 240 }), "/api/health")).status).toBe(200);
});

test("webhook redelivery degrades on a failed sweep or an unresolved failure until a later sweep sees it succeed", async () => {
	const delivered_at = new Date().toISOString();
	let deliveries: {
		guid: string;
		id: number;
		status: string;
		delivered_at: string;
	}[] = [];
	let listing = 200;
	let retries = 0;
	let clock = Date.now();
	let refuse = false;
	const sweeps = recovery(
		async (_path, method) => {
			if (method === "POST") {
				retries++;
				return new Response(null, { status: refuse ? 502 : 202 });
			}
			return listing === 200 ? Response.json(deliveries) : new Response(null, { status: listing });
		},
		() => clock,
	);
	const handler = app({ redelivery: sweeps.state });
	const check = async () => {
		const response = await get(handler, "/api/health");
		return {
			status: response.status,
			redelivery: ((await response.json()) as Health).checks.webhookRedelivery,
		};
	};
	expect(await check()).toEqual({
		status: 200,
		redelivery: { ok: true, status: "pending" },
	});

	listing = 500;
	await sweeps.sweep();
	await sweeps.sweep();
	expect(await check()).toMatchObject({
		status: 503,
		redelivery: {
			ok: false,
			status: "error",
			failures: 2,
			error: "list deliveries: HTTP 500",
			unresolvedDeliveries: 0,
		},
	});

	// GitHub accepts the retry, but accepting only enqueues it.
	listing = 200;
	deliveries = [{ guid: "lost", id: 1, status: "Invalid HTTP Response: 500", delivered_at }];
	await sweeps.sweep();
	expect(retries).toBe(1);
	expect(await check()).toMatchObject({
		status: 503,
		redelivery: {
			ok: false,
			status: "ok",
			unresolvedDeliveries: 1,
			unresolvedGuids: ["lost"],
		},
	});

	// The retry has not run yet, so the window holds no attempt for the GUID, which stays unresolved.
	deliveries = [];
	await sweeps.sweep();
	expect(await check()).toMatchObject({ status: 503, redelivery: { status: "ok", unresolvedGuids: ["lost"] } });

	// A refused retry fails the sweep but still records the GUID it found, and an hour later the window still holds it.
	refuse = true;
	clock += HOUR;
	deliveries = [{ guid: "other", id: 3, status: "Invalid HTTP Response: 500", delivered_at }];
	await sweeps.sweep();
	expect(await check()).toMatchObject({
		status: 503,
		redelivery: { status: "error", failures: 1, unresolvedGuids: ["lost", "other"] },
	});

	// The next sweep lists the refused GUID's old attempt again and retries it.
	refuse = false;
	const before = retries;
	await sweeps.sweep();
	expect(retries - before).toBe(1);

	deliveries = [
		{ guid: "lost", id: 4, status: "OK", delivered_at: new Date(clock).toISOString() },
		{ guid: "other", id: 5, status: "OK", delivered_at: new Date(clock).toISOString() },
	];
	await sweeps.sweep();
	expect(await check()).toMatchObject({
		status: 200,
		redelivery: { ok: true, status: "ok", unresolvedDeliveries: 0, unresolvedGuids: [], expiredCount: 0 },
	});
});

test("a failed heartbeat read degrades only when hosts are expected", async () => {
	const broken = { ...readonly, database: "missing" };
	// The ClickHouse ping needs no database, so only the table reads fail.
	const body = async (expectedHosts: string[]) => {
		const response = await get(app({ expectedHosts }, broken), "/api/health");
		return (await response.json()) as Health;
	};
	expect((await body([])).checks.heartbeats).toMatchObject({ ok: true, error: expect.any(String) });
	expect((await body(["always"])).checks.heartbeats).toMatchObject({ ok: false, error: expect.any(String) });
	expect((await body([])).checks.queue).toMatchObject({ ok: false, error: expect.any(String) });
});

test("the queue threshold applies to time in state, independently of the heartbeat override", async () => {
	const now = Date.now();
	await insert(db, "queue_snapshots", [
		{
			repository_id: 1,
			repository: "org/repo",
			base: "main",
			at: new Date(now).toISOString(),
			entries: [{ number: 7, enqueued_at: new Date(now - 15 * 60_000).toISOString(), testing_since: null }],
		},
	]);
	const check = (at: number) =>
		handleHealth(
			new Request("http://server/api/health?stale=120", {
				headers: { Authorization: `Bearer ${TOKEN}` },
			}),
			{ readonly, tokens },
			sharedHealth(
				readonly,
				{ expectedHosts: [], staleMinutes: 120, queueStallMinutes: 15, redelivery: unconfigured, signal },
				() => at,
			),
		);
	expect((await check(now)).status).toBe(200);
	expect((await check(now + 1)).status).toBe(503);
});

test("PRs behind a live build degrade the queue only once it stops landing and dropping", async () => {
	const now = Date.now();
	// Minutes ago, under a 60-minute stall window and so a 300-minute livelock bound.
	const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
	type Entry = [number: number, enqueued: number, testing: number | null];
	type Event = [number: number, state: string, at: number, post?: { repository?: string; repository_id?: number }];
	const check = async (entries: Entry[], events: Event[], polled = 0) => {
		await exec(db, "TRUNCATE TABLE queue_snapshots");
		await exec(db, "TRUNCATE TABLE queue_events");
		await insert(db, "queue_snapshots", [
			{
				repository_id: 31,
				repository: "bisect/new",
				base: "main",
				at: ago(polled),
				entries: entries.map(([number, enqueued, testing]) => ({
					number,
					enqueued_at: ago(enqueued),
					testing_since: testing === null ? null : ago(testing),
				})),
			},
		]);
		await insert(
			db,
			"queue_events",
			events.map(([number, state, at, post]) => ({
				repository: "bisect/new",
				repository_id: 31,
				base: "main",
				number,
				candidate: String(number).padStart(40, "0"),
				state,
				at: ago(at),
				duration_ms: null,
				reason: null,
				...post,
			})),
		);
		const config = { expectedHosts: [], staleMinutes: 120, queueStallMinutes: 60, redelivery: unconfigured, signal };
		const response = await handleHealth(
			new Request("http://server/api/health", { headers: { Authorization: `Bearer ${TOKEN}` } }),
			{ readonly, tokens },
			sharedHealth(readonly, config, () => now),
		);
		const { queue } = ((await response.json()) as Health).checks;
		if (!("stalled" in queue)) throw new Error(`unexpected queue check: ${JSON.stringify(queue)}`);
		expect(response.status).toBe(queue.ok ? 200 : 503);
		return {
			ok: queue.ok,
			stale: queue.stale.length,
			stalled: queue.stalled.map((each) => [each.number, each.state, each.ageMinutes]),
		};
	};
	const healthy = { ok: true, stale: 0, stalled: [] };
	const stalled = (...entries: [number, "queued" | "testing", number][]) => ({ ok: false, stale: 0, stalled: entries });
	const batch: Entry[] = [
		[1, 300, 20],
		[2, 300, null],
	];

	// A long bisection, up to the bound since its PRs joined, or since an outcome.
	expect(await check(batch, [[1, "testing", 20]])).toEqual(healthy);
	const older: Entry[] = [
		[1, 301, 20],
		[2, 301, null],
	];
	const late = stalled([1, "testing", 301], [2, "queued", 301]);
	expect(await check(older, [[1, "testing", 20]])).toEqual(late);
	for (const outcome of ["landed", "dropped"]) {
		expect(
			await check(older, [
				[1, "testing", 20],
				[9, outcome, 300],
			]),
		).toEqual(healthy);
		expect(
			await check(older, [
				[1, "testing", 20],
				[9, outcome, 301],
			]),
		).toEqual(late);
	}
	// PRs armed again after an old drop get a full bound.
	expect(
		await check(batch, [
			[1, "dropped", 2_000],
			[1, "testing", 20],
		]),
	).toEqual(healthy);

	// Nothing builds, or the build itself is stuck.
	expect(
		await check(
			[
				[1, 61, null],
				[2, 59, null],
			],
			[[9, "landed", 1]],
		),
	).toEqual(stalled([1, "queued", 61]));
	expect(
		await check(
			[
				[1, 90, 61],
				[2, 90, null],
			],
			[[9, "landed", 1]],
		),
	).toEqual(stalled([1, "testing", 61], [2, "queued", 90]));

	// A stuck build beside a live one is reported alone while the queue progresses.
	expect(
		await check(
			[
				[1, 90, 61],
				[2, 90, null],
				[3, 90, 5],
			],
			[[3, "testing", 5]],
		),
	).toEqual(stalled([1, "testing", 61]));

	// A livelock keeps restarting the same build, even a lone PR's, or keeps admitting new PRs.
	const restarts: Event[] = [400, 300, 200, 100, 5].map((at) => [1, "testing", at]);
	expect(await check([[1, 400, 5]], restarts)).toEqual(stalled([1, "testing", 400]));
	expect(
		await check(
			[
				[1, 400, 5],
				[2, 400, null],
			],
			restarts,
		),
	).toEqual(stalled([1, "testing", 400], [2, "queued", 400]));
	expect(
		await check(
			[
				[1, 400, null],
				[3, 30, 5],
			],
			[
				[1, "testing", 390],
				[2, "testing", 100],
				[3, "testing", 5],
			],
		),
	).toEqual(stalled([1, "queued", 400]));

	// A silent daemon is stale, whatever its last snapshot held.
	expect(await check(batch, [[1, "testing", 20]], 61)).toEqual({ ok: false, stale: 1, stalled: [] });

	// Without events since the PRs joined, an outcome could be missing too. Another base's or repository's do not count.
	const blind = stalled([1, "testing", 300], [2, "queued", 300]);
	expect(await check(batch, [])).toEqual(blind);
	expect(await check(batch, [[1, "testing", 301]])).toEqual(blind);
	expect(await check(batch, [[1, "testing", 20, { repository_id: 32 }]])).toEqual(blind);

	// Events posted under an old name count for the repository that held it, by their own ID or the name's history.
	await insert(db, "repository_names", [
		{ repository_id: 31, name: "bisect/old", at: ago(20_000), source: "seed" },
		{ repository_id: 31, name: "bisect/new", at: ago(10), source: "repository.renamed" },
		{ repository_id: 32, name: "bisect/old", at: ago(10), source: "repository.renamed" },
	]);
	const old = { repository: "bisect/old" };
	expect(await check(older, [[1, "landed", 20, old]])).toEqual(healthy);
	expect(await check(older, [[1, "landed", 20, { ...old, repository_id: 0 }]])).toEqual(healthy);
	// The name's next holder keeps its own.
	expect(await check(older, [[1, "landed", 5, { ...old, repository_id: 0 }]])).toEqual(late);

	await exec(db, "TRUNCATE TABLE queue_events");
	await exec(db, "TRUNCATE TABLE queue_snapshots");
	await insert(db, "queue_snapshots", [
		{ repository_id: 2, repository: "org/idle", base: "main", at: ago(0), entries: [] },
	]);
});

test("a sharp cache hit-rate drop degrades only when sampled enough and large", async () => {
	const hour = (ago: number) => new Date(Math.floor(Date.now() / HOUR) * HOUR - ago).toISOString();
	const fill = async (remote: [number, number], host: [number, number], base: [number, number] = [100, 90]) => {
		await exec(db, "TRUNCATE TABLE task_cache_events");
		await exec(db, "TRUNCATE TABLE cache_savings");
		await insert(db, "task_cache_events", [
			{
				hour: hour(48 * HOUR),
				repository: "r",
				task: "t",
				authenticated: true,
				requests: base[0],
				lookups: base[0],
				hits: base[1],
			},
			{
				hour: hour(HOUR),
				repository: "r",
				task: "t",
				authenticated: true,
				requests: remote[0],
				lookups: remote[0],
				hits: remote[1],
			},
			// Anonymous public misses never count.
			{
				hour: hour(HOUR),
				repository: "r",
				task: "t",
				authenticated: false,
				requests: 999,
				lookups: 999,
				hits: 0,
			},
		]);
		await insert(db, "cache_savings", [
			{
				host: "build",
				hour: hour(48 * HOUR),
				cache: "tasks",
				hits: 80,
				misses: 20,
				event_id: "a",
			},
			{
				host: "build",
				hour: hour(HOUR),
				cache: "tasks",
				hits: host[1],
				misses: host[0] - host[1],
				event_id: "b",
			},
		]);
		const response = await get(app(), "/api/health");
		return {
			status: response.status,
			caches: ((await response.json()) as Health).checks.cacheHitRate,
		};
	};

	const healthy = await fill([100, 85], [100, 75]);
	expect(healthy.status).toBe(200);
	expect(healthy.caches).toMatchObject({
		ok: true,
		remote: {
			recent: { lookups: 100, hits: 85, rate: 0.85 },
			baseline: { lookups: 100, rate: 0.9 },
			sampled: true,
		},
		host: { recent: { rate: 0.75 }, baseline: { rate: 0.8 }, sampled: true },
	});

	const remoteDrop = await fill([100, 10], [100, 75]);
	expect(remoteDrop.status).toBe(503);
	expect(remoteDrop.caches).toMatchObject({
		ok: false,
		remote: { ok: false },
		host: { ok: true },
	});

	const hostDrop = await fill([100, 85], [100, 5]);
	expect(hostDrop.status).toBe(503);
	expect(hostDrop.caches).toMatchObject({
		ok: false,
		remote: { ok: true },
		host: { ok: false },
	});

	// A near-zero baseline: an ordinary run of misses is not a drop.
	const lowBaseline = await fill([61, 0], [100, 75], [640, 18]);
	expect(lowBaseline.status).toBe(200);
	expect(lowBaseline.caches).toMatchObject({ ok: true, remote: { ok: true, sampled: true } });

	// However many lookups miss, a drop under ten points is too small to degrade.
	expect((await fill([5000, 0], [100, 75], [100, 9])).caches).toMatchObject({ remote: { ok: true } });
	expect((await fill([5000, 0], [100, 75], [100, 11])).caches).toMatchObject({ remote: { ok: false } });

	// The host rate more than halving over thousands of lookups still degrades.
	const largeDrop = await fill([100, 85], [7000, 2000]);
	expect(largeDrop.status).toBe(503);
	expect(largeDrop.caches).toMatchObject({ remote: { ok: true }, host: { ok: false } });

	// A quiet night: every lookup missed, but too few to count.
	const quiet = await fill([MIN_LOOKUPS - 1, 0], [MIN_LOOKUPS - 1, 0]);
	expect(quiet.status).toBe(200);
	expect(quiet.caches).toMatchObject({
		ok: true,
		remote: { sampled: false },
		host: { sampled: false },
	});
});

test("spendAnomaly detects 24h spend spikes against the 7d baseline and surfaces top active PRs without caps", async () => {
	const now = Date.now();
	const DAY = 24 * HOUR;
	const iso = (ms: number) => new Date(ms).toISOString();
	await exec(db, "TRUNCATE TABLE pulls");
	await exec(db, "TRUNCATE TABLE sessions");
	await exec(db, "TRUNCATE TABLE cache_savings");
	await exec(db, "TRUNCATE TABLE task_cache_events");
	try {
		await insert(db, "pulls", [
			{
				repository_id: 99,
				repository: "org/app",
				number: 10,
				title: "Active PR",
				state: "open",
				draft: false,
				author: "kixelated",
				head_ref: "feat/a",
				head_sha: "a".repeat(40),
				base: "main",
				size: "S",
				opened_at: iso(now - 3 * HOUR),
				updated_at: iso(now - 5 * 60_000),
			},
			{
				repository_id: 99,
				repository: "org/app",
				number: 11,
				title: "Coordinator only",
				state: "open",
				draft: false,
				author: "kixelated",
				head_ref: "feat/b",
				head_sha: "b".repeat(40),
				base: "main",
				size: "XS",
				opened_at: iso(now - 3 * HOUR),
				updated_at: iso(now - 5 * 60_000),
			},
			{
				repository_id: 99,
				repository: "org/app",
				number: 12,
				title: "Older high-spend PR",
				state: "open",
				draft: false,
				author: "kixelated",
				head_ref: "feat/c",
				head_sha: "c".repeat(40),
				base: "main",
				size: "S",
				opened_at: iso(now - 5 * HOUR),
				updated_at: iso(now - 3 * HOUR),
			},
		]);
		// 7 baseline days averaging $100/day ($700 total over prior 7d), then $310 in the last 24h (3.1x -> elevated).
		const baseline = Array.from({ length: 7 }, (_, i) => ({
			harness: "codex",
			session: `base-${i}`,
			repository_id: 99,
			repository: "org/app",
			named_at: iso(now - (i + 2) * DAY + 10 * 60_000),
			pulls: [],
			role: "implementing",
			cost: 100,
			complete: true,
			start: iso(now - (i + 2) * DAY),
			end: iso(now - (i + 2) * DAY + 10 * 60_000),
			host: "fedora",
		}));
		await insert(db, "sessions", [
			...baseline,
			{
				harness: "claude",
				session: "coord-11",
				repository_id: 99,
				repository: "org/app",
				named_at: iso(now - 10 * 60_000),
				pulls: [11],
				role: "coordinating",
				cost: 200,
				complete: true,
				start: iso(now - 20 * 60_000),
				end: iso(now - 10 * 60_000),
				host: "fedora",
			},
			{
				harness: "codex",
				session: "iter-10",
				repository_id: 99,
				repository: "org/app",
				named_at: iso(now - 10 * 60_000),
				pulls: [10],
				role: "iterating",
				cost: 30,
				complete: true,
				start: iso(now - 20 * 60_000),
				end: iso(now - 10 * 60_000),
				host: "fedora",
			},
			{
				harness: "codex",
				session: "iter-12",
				repository_id: 99,
				repository: "org/app",
				named_at: iso(now - 3 * HOUR),
				pulls: [12],
				role: "iterating",
				cost: 80,
				complete: true,
				start: iso(now - 4 * HOUR),
				end: iso(now - 3 * HOUR),
				host: "fedora",
			},
		]);
		const check = (at: number) =>
			handleHealth(
				new Request("http://server/api/health", {
					headers: { Authorization: `Bearer ${TOKEN}` },
				}),
				{ readonly, tokens },
				sharedHealth(
					readonly,
					{
						expectedHosts: [],
						staleMinutes: 120,
						disabledStreams: ["queue_snapshots"],
						redelivery: unconfigured,
						signal,
					},
					() => at,
				),
			);
		const active = await check(now);
		expect(active.status).toBe(200);
		const activeBody = (await active.json()) as Health;
		expect(activeBody.checks.spendAnomaly).toEqual({
			ok: true,
			status: "elevated",
			spikeRatio: 2,
			recent24hUsd: 310,
			baselineDailyUsd: 100,
			ratio: 3.1,
			topRepos: [{ repository: "org/app", spendUsd: 310 }],
			topPulls: [
				{
					repository: "org/app",
					number: 10,
					size: "S",
					spendUsd: 30,
					active: true,
					url: "https://github.com/org/app/pull/10",
				},
				{
					repository: "org/app",
					number: 12,
					size: "S",
					spendUsd: 80,
					active: false,
					url: "https://github.com/org/app/pull/12",
				},
			],
		});
		expect(activeBody.checks.escapeRate).toEqual({
			ok: true,
			status: "insufficient-data",
			recent7d: { merged: 0, escaped: 0, rate: null },
			baseline21d: { merged: 0, escaped: 0, rate: null },
			topRepos: [],
		});
		// Once PR #10 has been idle for over an hour, both are idle and ordered by spend_usd DESC.
		const idle = await check(now + 2 * HOUR);
		expect(idle.status).toBe(200);
		const idleBody = (await idle.json()) as Health;
		expect(idleBody.checks.spendAnomaly).toMatchObject({
			ok: true,
			topPulls: [
				{ repository: "org/app", number: 12, active: false },
				{ repository: "org/app", number: 10, active: false },
			],
		});
	} finally {
		await exec(db, "TRUNCATE TABLE pulls");
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("escapeRate totals every repository per window and ranks the five with the most recent escapes", async () => {
	const now = Date.now();
	// Noon UTC, so each row sits well inside its day, and today's rows, which never count, are not in the future.
	const midnight = Math.floor(now / (24 * HOUR)) * 24 * HOUR;
	const on = (day: number) => new Date(day === 0 ? midnight : midnight - (day - 0.5) * 24 * HOUR).toISOString();
	// Per repository, how many days ago each PR merged and each escape was found.
	const seeds: Record<string, { merged: number[]; escaped: number[] }> = {
		"escape/quiet": { merged: [...Array(15).fill(7), ...Array(38).fill(8), 28, 29, 0], escaped: [] },
		"escape/base": { merged: [3], escaped: [8, 28, 29, 0] },
		"escape/f": { merged: [2, 2, 2], escaped: [1] },
		"escape/e": { merged: [2], escaped: [1, 9] },
		"escape/d": { merged: [], escaped: [7] },
		"escape/c": { merged: [], escaped: [1] },
		"escape/b": { merged: [], escaped: [1, 2] },
		"escape/a": { merged: [], escaped: [1] },
		"escape/z": { merged: [2, 2, 2], escaped: [1, 2, 7] },
	};
	const read = () => escapeRate(readonly, now, signal());
	try {
		await admit(db, ...Object.keys(seeds));
		expect(await read()).toEqual({
			ok: true,
			status: "insufficient-data",
			recent7d: { merged: 0, escaped: 0, rate: null },
			baseline21d: { merged: 0, escaped: 0, rate: null },
			topRepos: [],
		});
		const all = Object.entries(seeds);
		await insert(
			db,
			"pulls",
			all.flatMap(([repository, { merged }]) =>
				merged.map((day, i) => pull({ repository, number: i + 1, state: "merged", merged_at: on(day) })),
			),
		);
		await insert(
			db,
			"breakage_reports",
			all.flatMap(([repository, { escaped }]) =>
				escaped.map((day, i) =>
					breakage({ repository, culprit: 1000 + i, fix_repository: repository, fix: 2000 + i, at: on(day) }),
				),
			),
		);
		expect(await read()).toEqual({
			ok: true,
			status: "degraded",
			recent7d: { merged: 23, escaped: 10, rate: 0.4348 },
			baseline21d: { merged: 39, escaped: 3, rate: 0.0769 },
			// Ties rank by name, so escape/e and escape/f are left out.
			topRepos: [
				{ repository: "escape/z", merged: 3, escaped: 3, rate: 1 },
				{ repository: "escape/b", merged: 0, escaped: 2, rate: null },
				{ repository: "escape/a", merged: 0, escaped: 1, rate: null },
				{ repository: "escape/c", merged: 0, escaped: 1, rate: null },
				{ repository: "escape/d", merged: 0, escaped: 1, rate: null },
			],
		});
	} finally {
		for (const table of ["pulls", "breakage_reports", "repository_names", "app_repositories"])
			await exec(db, `TRUNCATE TABLE ${table}`);
	}
});

test("review rounds whose sessions never arrived degrade once most of a repository's are missing", async () => {
	const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
	const round = (repository: string, session: string, hours: number) => ({
		repository,
		repository_id: 1,
		named_at: ago(hours * HOUR),
		number: 1,
		head: "a".repeat(40),
		run: session,
		harness: "codex",
		session,
		round: 1,
		model: "m",
		effort: "high",
		seat: "pick",
		findings: 0,
		notes: 0,
		ingested_at: ago(hours * HOUR),
	});
	const sent = (...sessions: string[]) =>
		exec(
			db,
			`INSERT INTO sessions (harness,session,repository,role,models,input_tokens,cache_write_tokens,cache_read_tokens,output_tokens,cost,complete,start,end,waits,host,raw)
			SELECT 'codex', arrayJoin(['${sessions.join("','")}']), 'org/sent', 'reviewing', [], 0, 0, 0, 0, 0, true, now64(3), now64(3), [], 'host', '{}'`,
		);
	const read = async (path = "/api/health") => {
		const response = await get(app(), path);
		return { status: response.status, check: ((await response.json()) as Health).checks.reviewSessions };
	};
	try {
		await insert(db, "review_rounds", [
			round("org/sent", "s1", 3),
			round("org/sent", "s2", 3),
			round("org/lost", "l1", 3),
			round("org/lost", "l2", 4),
			round("org/lost", "l3", 5),
			// One host's gap may only be that host asleep.
			round("org/asleep", "a1", 3),
			round("org/asleep", "a2", 3),
			// Its flush may still be running, and an old gap no longer pages.
			round("org/fresh", "f1", 1),
			round("org/old", "o1", 30),
		]);
		const hosts: Record<string, string> = { s2: "a", l2: "a", l3: "b", a1: "c", a2: "c" };
		await insert(
			db,
			"review_runs",
			Object.entries(hosts).map(([run, host]) => ({
				repository: run.startsWith("s") ? "org/sent" : run.startsWith("l") ? "org/lost" : "org/asleep",
				repository_id: 1,
				named_at: ago(3 * HOUR),
				number: 1,
				head: "a".repeat(40),
				run,
				base_ref: "main",
				base_sha: "b".repeat(40),
				tier: "M",
				classified: "M",
				risk_reason: "",
				outcome: "passed",
				disputes: "[]",
				host,
				ingested_at: ago(3 * HOUR),
			})),
		);
		await sent("s1", "l1");
		expect(await read()).toEqual({
			status: 503,
			check: {
				ok: false,
				graceMinutes: 120,
				missing: [
					{ repository: "org/asleep", sessions: 2, missing: 2, hosts: ["c"], ok: true },
					{ repository: "org/lost", sessions: 3, missing: 2, hosts: ["a", "b"], ok: false },
					{ repository: "org/sent", sessions: 2, missing: 1, hosts: ["a"], ok: true },
				],
			},
		});
		// The same threshold a request sets for heartbeats decides how late a session may be.
		const { check } = await read("/api/health?stale=30");
		expect("missing" in check && check.missing.map((each) => each.repository)).toContain("org/fresh");
		await sent("l2");
		expect(await read()).toMatchObject({ status: 200, check: { ok: true } });
	} finally {
		await exec(db, "TRUNCATE TABLE review_rounds");
		await exec(db, "TRUNCATE TABLE review_runs");
		await exec(db, "TRUNCATE TABLE sessions");
	}
});

test("a default-branch or scheduled workflow stays red until a green run, whatever red quests are open", async () => {
	const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
	const [ACTIVE, ARCHIVED, STRANGER] = [8101, 8102, 8103];
	let id = 9000;
	const tables = [
		"workflow_jobs",
		"workflow_runs",
		"workflow_red_streaks",
		"repository_names",
		"app_repositories",
		"quest_trees",
		"quest_changes",
		"quest_current",
		"quest_daily_counts",
	];
	/**
	 * Store one attempt of a run and its jobs' conclusions, and return its run ID. Without its own `conclusion`, it is a
	 * row from before those were recorded.
	 */
	const run = async (
		workflow: string,
		conclusions: string[],
		{
			repository = ACTIVE,
			event = "schedule",
			branch = "trunk",
			hours = 1,
			status = "completed",
			attempt = 1,
			run_id = ++id,
			conclusion = null as string | null,
			path = `.github/workflows/${workflow}.yml`,
		} = {},
	) => {
		const common = { repository_id: repository, run_id, run_attempt: attempt, head_branch: branch, delivery: "d" };
		await insert(db, "workflow_runs", [
			{
				...common,
				workflow_path: path,
				event,
				status,
				created_at: ago(hours),
				...(conclusion && {
					conclusion,
					name: workflow,
					url: `https://github.com/red/active/actions/runs/${run_id}`,
					updated_at: ago(hours),
				}),
			},
		]);
		await insert(
			db,
			"workflow_jobs",
			conclusions.map((conclusion, job) => ({
				...common,
				job_id: run_id * 100 + attempt * 10 + job,
				workflow_name: workflow,
				job_name: `job-${job}`,
				status: "completed",
				conclusion,
				created_at: ago(hours),
				completed_at: ago(hours),
				labels: [],
				html_url: `https://github.com/red/active/actions/runs/${run_id}/job/${job}`,
			})),
		);
		return run_id;
	};
	const read = async () => {
		await refreshViews(db, "workflow_red_streaks");
		return workflowRedStreaks(readonly, Date.now(), signal());
	};
	const names = async () => (await read()).streaks.map((streak) => streak.workflow);
	try {
		const repositories = { active: ACTIVE, archived: ARCHIVED, stranger: STRANGER };
		await insert(
			db,
			"repository_names",
			Object.entries(repositories).map(([name, repository_id]) => ({
				repository_id,
				name: `red/${name}`,
				at: ago(1000),
				source: "seed",
				default_branch: "trunk",
			})),
		);
		await insert(
			db,
			"app_repositories",
			Object.values(repositories).map((repository_id) => ({
				repository_id,
				installation: 1,
				admitted: repository_id !== STRANGER,
				archived: repository_id === ARCHIVED,
				at: ago(1000),
			})),
		);

		// Two failures make a streak, dated from its first, and neither a cancelled nor a skipped run ends it.
		await run("nightly", ["success"], { hours: 90 });
		await run("nightly", ["success", "failure"], { hours: 80 });
		await run("nightly", ["cancelled", "success"], { hours: 70 });
		const latest = await run("nightly", ["timed_out", "cancelled"], { hours: 60 });
		await run("nightly", ["skipped"], { hours: 50 });
		await run("nightly", ["cancelled"], { hours: 40 });
		// One failed release or deploy is enough, and one failure elsewhere is not.
		await run("Release npm", ["failure"], { event: "push", hours: 30 });
		await run("flaky", ["success"], { hours: 30 });
		await run("flaky", ["failure"], { hours: 20 });
		// Each event has its own streak: a green push says nothing about the schedule.
		await run("nightly", ["success"], { event: "push" });
		// Never reported: another branch, another event, a long-finished workflow, and repositories archived or not admitted.
		for (let i = 0; i < 2; i++) {
			await run("branch", ["failure"], { event: "push", branch: "topic" });
			await run("manual", ["failure"], { event: "workflow_dispatch" });
			await run("deleted", ["failure"], { hours: 31 * 24 });
			await run("archived", ["failure"], { repository: ARCHIVED });
			await run("stranger", ["failure"], { repository: STRANGER });
		}
		// A streak is reported without degrading health.
		await refreshViews(db, "workflow_red_streaks");
		const response = await get(app(), "/api/health");
		expect(response.status).toBe(200);
		const found = ((await response.json()) as Health).checks.workflowRedStreaks;
		if (!("streaks" in found)) throw new Error(found.error);
		expect(found.status).toBe("red");
		expect(found.streaks).toMatchObject([
			{
				repository: "red/active",
				workflow: "nightly",
				event: "schedule",
				failures: 2,
				url: `https://github.com/red/active/actions/runs/${latest}`,
				redQuests: [],
			},
			{ workflow: "Release npm", event: "push", failures: 1 },
		]);
		expect(Math.round((Date.now() - Date.parse(found.streaks[0]!.redSince)) / HOUR)).toBe(80);

		// An open red quest is listed beside every streak in its repository and hides none.
		const commit = "c".repeat(40);
		await storeTree(
			db,
			{ id: ACTIVE, name: "red/active" },
			commit,
			ago(1),
			["m0/red/unrelated.md", "m0/red/README.md", "m0/redo.md"].map((path) => ({
				path: `quest/${path}`,
				milestone: "m0",
				title: path,
				size: null,
				kind: path.endsWith("README.md") ? "epic" : "quest",
				state: "ready",
				state_after_schedule: "ready",
				scheduled_until: null,
				requires: [],
				waits: [],
				wait_items: [],
			})),
		);
		const listed = await read();
		expect(listed.streaks).toHaveLength(2);
		for (const { redQuests } of listed.streaks)
			expect(redQuests).toEqual([
				{
					path: "quest/m0/red/unrelated.md",
					title: "m0/red/unrelated.md",
					url: `https://github.com/red/active/blob/${"c".repeat(40)}/quest/m0/red/unrelated.md`,
				},
			]);

		// A rerun clears the streak only once it finishes green.
		const rerun = { run_id: latest, attempt: 2 };
		await run("nightly", ["success"], { ...rerun, status: "in_progress" });
		expect(await names()).toContain("nightly");
		await run("nightly", ["success"], rerun);
		expect(await names()).toEqual(["Release npm"]);
		await run("Release npm", ["success", "skipped"], { event: "push" });
		expect(await read()).toEqual({ ok: true, status: "ok", streaks: [] });

		// A recorded conclusion decides over the jobs: a tolerated failure is green, and a run needs no job to be red.
		await run("tolerant", ["success", "failure"], { conclusion: "success" });
		await run("tolerant", ["success", "failure"], { conclusion: "success" });
		await run("invalid", [], { conclusion: "startup_failure", hours: 9 });
		await run("invalid", [], { conclusion: "cancelled" });
		await run("invalid", [], { conclusion: "skipped" });
		const invalid = await run("invalid", [], { conclusion: "failure", hours: 8 });
		expect((await read()).streaks).toMatchObject([
			{ workflow: "invalid", failures: 2, url: `https://github.com/red/active/actions/runs/${invalid}` },
		]);
		// Only a completed rerun replaces the conclusion, even when the attempt it reran is delivered last.
		await run("invalid", ["success"], { run_id: invalid, attempt: 2, status: "in_progress" });
		expect(await names()).toEqual(["invalid"]);
		await run("invalid", ["success"], { run_id: invalid, attempt: 2, conclusion: "success" });
		await run("invalid", [], { run_id: invalid, conclusion: "failure" });
		expect(await names()).toEqual([]);

		// An invalid file fails on pushes its workflow never runs on, so a green run of any event clears it, but only it.
		for (const conclusions of [[], ["failure"]]) {
			const workflow = conclusions.length ? "Release tests" : "Release tag";
			await run(workflow, conclusions, { event: "push", conclusion: "failure", hours: 5 });
			expect(await names()).toEqual([workflow]);
			await run(workflow, ["success"], { event: "push", branch: "v1.0.0", conclusion: "success" });
			expect(await names()).toEqual(conclusions.length ? [workflow] : []);
		}
		await run("Release tests", ["success"], { event: "push", conclusion: "success" });

		// A streak follows the workflow's path across a rename and from rows without conclusions to rows with them.
		const path = ".github/workflows/moved.yml";
		await run("before", ["failure"], { path, hours: 7 });
		await run("after", ["failure"], { path, hours: 6, conclusion: "timed_out" });
		// Workflows sharing a name are apart, so neither one's single failure makes a streak.
		await run("shared", ["failure"], { path: ".github/workflows/a.yml", conclusion: "failure" });
		await run("shared", ["failure"], { path: ".github/workflows/b.yml", conclusion: "failure" });
		expect((await read()).streaks).toMatchObject([{ workflow: "after", failures: 2 }]);
	} finally {
		for (const table of tables) await exec(db, `TRUNCATE TABLE ${table}`);
	}
});

test("tree sync and attribution age independently of queue stalls and each other", async () => {
	const at = new Date(Date.now() - HOUR / 2).toISOString();
	try {
		await insert(db, "pending_tree_syncs", [{ repository_id: 1, queued_at: at }]);
		await insert(db, "session_attribution", [{ harness: "test", session: "s", refreshed_at: at }]);
		const check = async (config: Partial<HealthConfig>) => {
			const response = await get(app(config), "/api/health");
			const { treeSync, sessionAttribution } = ((await response.json()) as Health).checks;
			return [treeSync.ok, sessionAttribution.ok];
		};
		expect(await check({ queueStallMinutes: 1 })).toEqual([true, true]);
		expect(await check({ treeSyncStallMinutes: 1 })).toEqual([false, true]);
		expect(await check({ attributionStaleMinutes: 1 })).toEqual([true, false]);
	} finally {
		await exec(db, "TRUNCATE TABLE pending_tree_syncs");
		await exec(db, "TRUNCATE TABLE session_attribution");
	}
});

test("a stopped refresh of sessions' PRs degrades, and one with nothing to store yet does not", async () => {
	const check = async () => {
		const response = await get(app(), "/api/health");
		return { status: response.status, check: ((await response.json()) as Health).checks.sessionAttribution };
	};
	const refreshed = async (minutes: number) => {
		await exec(db, "TRUNCATE TABLE session_attribution");
		const refreshed_at = new Date(Date.now() - minutes * 60_000).toISOString();
		const row = { harness: "claude", session: "s", pulls: [1], role: "iterating", refreshed_at };
		await insert(db, "session_attribution", [row]);
		return refreshed_at;
	};
	try {
		expect(await check()).toEqual({ status: 200, check: { ok: true, refreshedAt: null } });
		const fresh = await refreshed(2);
		expect(await check()).toEqual({ status: 200, check: { ok: true, refreshedAt: fresh } });
		const stale = await refreshed(24 * 60);
		expect(await check()).toEqual({ status: 503, check: { ok: false, refreshedAt: stale } });
	} finally {
		await exec(db, "TRUNCATE TABLE session_attribution");
	}
});

test("a stored view that stops refreshing, or never succeeds, is named with why", async () => {
	await refreshViews(db);
	expect(await storedViews(readonly, signal())).toEqual({ ok: true, stale: [] });
	const { ok, stale } = await storedViews(readonly, signal(), 0);
	expect(ok).toBe(false);
	expect(stale.map(({ view }) => view)).toEqual([
		"session_attribution_refresh",
		"spend_windows_refresh",
		"stream_freshness_refresh",
		"workflow_red_streaks_refresh",
	]);
	for (const { refreshedAt } of stale) expect(Date.now() - Date.parse(refreshedAt!)).toBeLessThan(HOUR);
	await exec(
		db,
		"CREATE MATERIALIZED VIEW waiting_refresh REFRESH EVERY 1 YEAR ENGINE = Memory EMPTY AS SELECT 1 AS x",
	);
	try {
		expect(await storedViews(readonly, signal())).toEqual({ ok: true, stale: [] });
		expect((await storedViews(readonly, signal(), 0)).stale).toContainEqual({
			view: "waiting_refresh",
			refreshedAt: null,
			reason: "",
		});
	} finally {
		await exec(db, "DROP VIEW waiting_refresh SYNC");
	}
	await exec(
		db,
		"CREATE MATERIALIZED VIEW broken_refresh REFRESH EVERY 1 YEAR ENGINE = Memory AS SELECT throwIf(1, 'out of order') AS x",
	);
	try {
		await expect(exec(db, "SYSTEM WAIT VIEW broken_refresh")).rejects.toThrow("out of order");
		const broken = await storedViews(readonly, signal());
		expect(broken).toMatchObject({ ok: false, stale: [{ view: "broken_refresh", refreshedAt: null }] });
		expect(broken.stale[0]!.reason).toContain("out of order");
	} finally {
		await exec(db, "DROP VIEW broken_refresh SYNC");
	}
});
