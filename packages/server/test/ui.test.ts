import { beforeAll, afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	HOST_METRICS_LIMITS,
	type HostGateRun,
	type HostMetricsUpload,
	TASK_CACHE_EVENTS_LIMIT,
	TASK_CACHE_EVENTS_PATH,
} from "@kixel-ai/quest-core/core";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

import { ingestTokens } from "../src/auth";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { access } from "../src/ui/access";
import { dashboard, type PanelResult } from "../src/ui/app";
import { Cache } from "../src/ui/cache";
import { pages, panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { DAY, admit, breakage, iso, pull, repositoryId, reviewRun, round, session, sha, snapshot } from "./seed";

let clickhouse: TestServer;
let db: Connection;
let server: ReturnType<typeof Bun.serve>;
let signer: CryptoKey;
let token: string;
let keyReads = 0;
let eventAt: number | undefined;
// Tests clear it after writing what a panel should show.
const cache = new Cache<PanelResult>();
const cacheToken = "cache-test-token";
const issuer = "https://test-team.cloudflareaccess.com";
const HOST_TOKEN = "host-metrics-test-token";
const SECOND_HOST_TOKEN = "second-host-metrics-test-token";
const sign = (extra: JWTPayload = {}) =>
	new SignJWT({
		iss: issuer,
		aud: ["dashboard"],
		sub: "user-id",
		email: "user@example.com",
		type: "app",
		exp: Math.floor(Date.now() / 1000) + 600,
		...extra,
	})
		.setProtectedHeader({ alg: "RS256", kid: "test-key" })
		.sign(signer);
const get = (path: string, assertion: string | null = token) =>
	fetch(new URL(path, server.url), {
		headers: assertion === null ? {} : { "Cf-Access-Jwt-Assertion": assertion },
	});
const postCacheEvent = (body: unknown, token = cacheToken, path = TASK_CACHE_EVENTS_PATH) =>
	fetch(new URL(path, server.url), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});
async function data(id: string, query = "") {
	const response = await get(`/api/ui/${id}${query}`);
	expect(response.status, id).toBe(200);
	const body = (await response.json()) as {
		columns: string[];
		chart?: { y: string[]; band?: string[] };
		rows: unknown[][];
		truncated: boolean;
		next: string | null;
		sql: string;
		observed: string;
	};
	return { ...body, rows: body.rows.map((row) => Object.fromEntries(body.columns.map((name, i) => [name, row[i]]))) };
}

beforeAll(async () => {
	clickhouse = await startClickHouse();
	db = { ...clickhouse.admin, database: DATABASE };
	await clickhouse.phase("migrate", () => migrate(clickhouse.admin, "reader"));
	// Every repository a test's breakages name, as the App's seed admits them.
	await admit(
		db,
		...["kixel-ai/quest", "kixel-ai/other", "cost/lifetime", "cost/edges", "cost/spanning"],
		...["example/paged", "example/rules", "example/month", "example/edges", "example/stale"],
	);
	cache.clear();
	const pair = await generateKeyPair("RS256");
	signer = pair.privateKey;
	const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key" };
	const verify = access("test-team", "dashboard", (async (url) => {
		expect(String(url)).toBe(issuer + "/cdn-cgi/access/certs");
		keyReads++;
		return Response.json({ keys: [jwk] });
	}) as typeof fetch);
	token = await sign();
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: routes({
			access: verify,
			cache,
			query: { readonly: { ...db, user: READONLY_USER, password: "reader" }, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(
					[
						`dev:1@ops-fixture=${new Bun.CryptoHasher("sha256").update(HOST_TOKEN).digest("hex")}`,
						`second:2@ops-fixture=${new Bun.CryptoHasher("sha256").update(SECOND_HOST_TOKEN).digest("hex")}`,
					].join(","),
				),
				taskCacheTokens: [createHash("sha256").update(cacheToken).digest()],
				oidc: null,
				now: () => eventAt ?? Date.now(),
			},
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

test("a token Access's keys cannot settle is refused, and an unreachable key set is an outage", async () => {
	const keys = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
	const jwks = { keys: await Promise.all(keys.map(async (pair) => exportJWK(pair.publicKey))) };
	const request = (assertion: string) =>
		new Request("http://dashboard/", { headers: { "Cf-Access-Jwt-Assertion": assertion } });
	const unkeyed = await new SignJWT({ iss: issuer, aud: "dashboard", sub: "u", email: "u@example.com", type: "app" })
		.setProtectedHeader({ alg: "RS256" })
		.setExpirationTime("10m")
		.sign(keys[0].privateKey);
	const both = access("test-team", "dashboard", (async () => Response.json(jwks)) as unknown as typeof fetch);
	expect(await both(request(unkeyed))).toBe(false);
	const down = access(
		"test-team",
		"dashboard",
		(async () => new Response("", { status: 503 })) as unknown as typeof fetch,
	);
	await expect(down(request(unkeyed))).rejects.toThrow();
});

test("every page, panel and asset verifies the Access application before serving content", async () => {
	for (const path of [
		...Object.keys(pages),
		...Object.keys(panels).map((id) => "/api/ui/" + id),
		"/api/ui/benchmarks?read=catalog",
		"/api/ui/benchmarks?read=points",
		"/ui/dashboard.js",
		"/ui/dashboard.css",
		"/ui/uplot.js",
		"/ui/uplot.css",
	]) {
		expect((await get(path, null)).status, path).toBe(401);
	}
	for (const assertion of [
		"invalid",
		await sign({ iss: issuer + ".example" }),
		await sign({ aud: "other" }),
		await sign({ exp: 1 }),
		await sign({ nbf: Math.ceil(Date.now() / 1000) + 100 }),
		await sign({ type: "org" }),
		await sign({ email: undefined }),
		await sign({ exp: undefined }),
	]) {
		expect((await get("/api/ui/pulse", assertion)).status).toBe(401);
	}
	const forged = token.split(".");
	forged[2] = (forged[2]![0] === "A" ? "B" : "A") + forged[2]!.slice(1);
	expect((await get("/", forged.join("."))).status).toBe(401);
	for (const [path, page] of Object.entries(pages)) {
		const response = await get(path === "/" ? "/?pr=1" : path);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const html = await response.text();
		expect(html).toContain(`<title>${page.title.replaceAll("&", "&amp;")} · Quest</title>`);
		expect(html).toContain(">Loading…</div>");
		for (const id of page.panels) expect(html).toContain(`data-panel="${id}"`);
	}
	for (const file of ["dashboard.js", "dashboard.css", "uplot.js", "uplot.css"]) {
		const response = await get("/ui/" + file);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect((await response.text()).length).toBeGreaterThan(0);
	}
	expect(keyReads).toBe(1);
	expect((await get("/api/query")).status).toBe(405);
	expect(
		(
			await fetch(new URL("/api/query", server.url), {
				method: "POST",
				headers: { "Cf-Access-Jwt-Assertion": token },
				body: "SELECT 1",
			})
		).status,
	).toBe(401);
	expect((await get("/api/ui/toString")).status).toBe(404);
	expect((await get("/api/ui/pulse?days=400")).status).toBe(400);
	expect((await get("/api/ui/prBenchmark?pr=1%20OR%201")).status).toBe(400);
});

test("the read-only panel catalogue handles an empty store", async () => {
	// The pulse is one row of totals, and each daily count chart lists the window's 8 dates (7 days back to today).
	const filled = ["spend", "escapes", "rework", "queue"];
	for (const id of Object.keys(panels)) {
		const result = await data(id);
		expect(result.rows.length, id).toBe(id === "pulse" ? 1 : filled.includes(id) ? 8 : 0);
		expect(result.truncated).toBe(false);
		expect(Date.now() - Date.parse(result.observed), id).toBeLessThan(60_000);
	}
});

test("remote cache events roll up by UTC day and show weighted hit rates and saved time on /ops", async () => {
	const repo = "kixel-ai/quest";
	const event = {
		repository: repo,
		authenticated: true,
		units: [
			{ task: "check", seconds: 12.5 },
			{ task: "check", seconds: null },
			{ task: "check", seconds: 0 },
			{ task: "test", seconds: null },
		],
	};
	const post = postCacheEvent;
	expect((await post(event, "wrong")).status).toBe(401);
	expect((await post(event, cacheToken, "/ingest/records")).status).toBe(401);
	expect((await post({ ...event, authenticated: undefined })).status).toBe(400);
	expect((await post({ ...event, authenticated: "false" })).status).toBe(400);
	expect((await post({ ...event, units: [...event.units, { task: "bad", seconds: -1 }] })).status).toBe(400);
	expect((await post("x".repeat(TASK_CACHE_EVENTS_LIMIT))).status).toBe(413);

	const now = Date.now();
	try {
		eventAt = now - 2 * DAY;
		expect((await post({ ...event, units: [{ task: "check", seconds: 5 }] })).status).toBe(204);
		eventAt = now;
		const posts = await Promise.all([
			post(event),
			post({ ...event, repository: "moq-dev/moq", units: [{ task: "check", seconds: 900 }] }),
			post({ ...event, units: [{ task: "build", seconds: null }] }),
			post({
				...event,
				authenticated: false,
				units: Array.from({ length: 30 }, () => ({ task: "check", seconds: null })),
			}),
			...Array.from({ length: 19 }, () => post({ ...event, units: [{ task: "test", seconds: null }] })),
		]);
		expect(posts.map((response) => response.status)).toEqual(Array(23).fill(204));
	} finally {
		eventAt = undefined;
	}
	await exec(db, "OPTIMIZE TABLE task_cache_events FINAL");
	cache.clear();
	expect(
		await rows(
			db,
			`SELECT day, lookups, hits, saved_seconds FROM ui_task_cache WHERE days = 7
				AND repository = '${repo}' AND task = 'check' AND authenticated ORDER BY day`,
		),
	).toEqual([
		{ day: iso(now - 2 * DAY).slice(0, 10), lookups: 1, hits: 1, saved_seconds: 5 },
		{ day: iso(now).slice(0, 10), lookups: 3, hits: 2, saved_seconds: 12.5 },
	]);
	const filter = "?repo=kixel-ai%2Fquest";
	const tasks = await data("taskCacheTasks", filter);
	expect(tasks.rows).toEqual([
		{
			repository: repo,
			task: "test",
			lookups: 20,
			hits: 0,
			hit_pct: 0,
			estimated_wall_seconds_saved: 0,
			status: "Low hit rate",
		},
		{
			repository: repo,
			task: "check",
			lookups: 4,
			hits: 3,
			hit_pct: 75,
			estimated_wall_seconds_saved: 17.5,
			status: "",
		},
		{
			repository: repo,
			task: "build",
			lookups: 1,
			hits: 0,
			hit_pct: 0,
			estimated_wall_seconds_saved: 0,
			status: "",
		},
	]);
	expect((await data("taskCacheRepos", filter)).rows).toEqual([
		{ repository: repo, lookups: 25, hits: 3, hit_pct: 12, estimated_wall_seconds_saved: 17.5 },
	]);
	expect((await data("taskCacheRepos", filter + "&days=1")).rows[0]).toMatchObject({
		lookups: 24,
		hits: 2,
		estimated_wall_seconds_saved: 12.5,
	});
	expect((await data("taskCacheTasks", filter + "&lookups=authenticated")).rows).toEqual(tasks.rows);
	const all = filter + "&lookups=all";
	expect((await data("taskCacheRepos", all)).rows).toEqual([
		{ repository: repo, lookups: 55, hits: 3, hit_pct: 300 / 55, estimated_wall_seconds_saved: 17.5 },
	]);
	const allTasks = await data("taskCacheTasks", all);
	expect(allTasks.rows[0]).toEqual(tasks.rows[0]);
	expect(allTasks.rows[1]).toEqual({
		repository: repo,
		task: "check",
		lookups: 34,
		hits: 3,
		hit_pct: 300 / 34,
		estimated_wall_seconds_saved: 17.5,
		status: "",
	});
	expect((await get("/api/ui/taskCacheTasks?lookups=invalid")).status).toBe(400);
	const ops = await (await get("/ops" + all)).text();
	expect(ops).toContain("Estimated wall seconds saved come from the producing runs.");
	expect(ops).toContain('<option value="all" selected>');
});

test("anonymous remote cache events attribute proved pairs and share one bucket for unknown misses", async () => {
	const repository = "kixel-ai/cache-attribution";
	const hour = Math.floor((Date.now() - 12 * 3_600_000) / 3_600_000) * 3600;
	const post = async (
		repository: string,
		authenticated: boolean,
		units: { task: string; seconds: number | null }[],
	) => {
		const response = await postCacheEvent({ repository, authenticated, units });
		expect(response.status).toBe(204);
	};
	try {
		eventAt = hour * 1000;
		await post(repository, true, [{ task: "check", seconds: 5 }]);
		await post("kixel-ai/other-cache", true, [{ task: "build", seconds: null }]);
		await Promise.all([
			post(repository, false, [
				{ task: "check", seconds: null },
				{ task: "build", seconds: null },
				{ task: "lint", seconds: null },
				{ task: "lint", seconds: 2 },
			]),
			post("kixel-ai/arbitrary-repo", false, [{ task: "check", seconds: null }]),
		]);
		await post(repository, false, [
			{ task: "lint", seconds: null },
			{ task: "arbitrary-task", seconds: null },
		]);
		await post("kixel-ai/arbitrary-repo", false, [{ task: "lint", seconds: null }]);
		await post("kixel-ai/another-repo", false, [{ task: "test", seconds: 0 }]);
	} finally {
		eventAt = undefined;
	}
	await exec(db, "OPTIMIZE TABLE task_cache_events FINAL");
	expect(
		await rows(
			db,
			`SELECT repository, task, requests, lookups, hits, saved_seconds FROM task_cache_events
		WHERE NOT authenticated AND hour = toDateTime(${hour}) ORDER BY repository, task`,
		),
	).toEqual([
		{ repository: "Unattributed", task: "Unattributed", requests: 4, lookups: 4, hits: 0, saved_seconds: 0 },
		{ repository: "kixel-ai/another-repo", task: "test", requests: 1, lookups: 1, hits: 1, saved_seconds: 0 },
		{ repository, task: "check", requests: 1, lookups: 1, hits: 0, saved_seconds: 0 },
		{ repository, task: "lint", requests: 2, lookups: 3, hits: 1, saved_seconds: 2 },
	]);
	cache.clear();
	const all = "?lookups=all";
	const total = { repository: "Unattributed", lookups: 4, hits: 0, hit_pct: 0, estimated_wall_seconds_saved: 0 };
	expect((await data("taskCacheRepos", all)).rows).toContainEqual(total);
	expect((await data("taskCacheTasks", all)).rows).toContainEqual({ ...total, task: "Unattributed", status: "" });
	expect((await data("taskCacheRepos")).rows.some((row) => row.repository === total.repository)).toBe(false);
	const filter = `?repo=${encodeURIComponent(repository)}&lookups=all`;
	expect((await data("taskCacheRepos", filter)).rows).toEqual([
		{ repository, lookups: 5, hits: 2, hit_pct: 40, estimated_wall_seconds_saved: 7 },
	]);
	expect((await data("taskCacheTasks", filter)).rows).toContainEqual({
		repository,
		task: "lint",
		lookups: 3,
		hits: 1,
		hit_pct: 100 / 3,
		estimated_wall_seconds_saved: 2,
		status: "",
	});
	expect(
		(await data("taskCacheTasks", `?repo=${encodeURIComponent(repository)}`)).rows.map(({ task }) => task),
	).toEqual(["check"]);
});

test("panels agree with a seeded cross-repository fix, a partial review, and queue/CI samples", async () => {
	const repository = "kixel-ai/quest";
	const now = Date.now(),
		at = iso(now - 3600000),
		quest = "quest/m0/a.md";
	const seed = snapshot(repository, 2, now, [{ path: quest, state: "waiting", waits: ["choose"] }]);
	const past = snapshot(repository, 1, now - 8 * DAY, [{ path: quest }, { path: "quest/m0/b.md" }]);
	await insert(db, "quest_trees", [past.tree, seed.tree]);
	await insert(db, "quest_snapshots", [...past.quests, ...seed.quests]);
	await insert(db, "sessions", [
		session({ pulls: [1], quest, cost: 3, start: at, model: "writer" }),
		session({ session: "fix", repository: "kixel-ai/other", pulls: [2], cost: 2, start: at }),
		session({ session: "unclaimed", cost: 1, start: at }),
		session({ session: "review", harness: "codex", role: "reviewing", cost: 1, pulls: [1], start: at }),
	]);
	await insert(db, "pulls", [
		pull({ number: 1, quest, state: "merged", merged_at: at }),
		pull({
			repository: "kixel-ai/other",
			number: 2,
			state: "merged",
			merged_at: at,
			body: "This reverts commit " + sha(1),
		}),
		pull({ number: 3, quest, waits: ["review"] }),
		pull({ number: 4, state: "merged", merged_at: iso(now - 50 * DAY) }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ fix_repository: "kixel-ai/other", found: "reviewer", reviewer: "seat", at }),
		breakage({ culprit: 4, incident: "old", fix: 5, at: iso(now - 45 * DAY) }),
	]);
	await insert(db, "review_runs", [reviewRun({})]);
	await insert(db, "review_rounds", [round({ session: "review", seat: "shadow", findings: 1 })]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 1, harness: "codex", session: "review", round: 1, finding: 1, outcome: "fixed" },
	]);
	await insert(
		db,
		"queue_events",
		["testing", "landed", "dropped"].map((state, i) => ({
			repository,
			base: "main",
			number: i + 1,
			candidate: sha(i),
			state,
			at,
			duration_ms: i === 0 ? 3000 : null,
			reason: i === 2 ? "failed" : null,
		})),
	);
	await insert(
		db,
		"junit_results",
		["passed", "flaky", "skipped"].map((status, i) => ({
			repository,
			run_id: i + 1,
			attempt: 1,
			started_at: at,
			branch: "main",
			commit: sha(i),
			task: "ci",
			suite: "unit",
			test: "read",
			status,
		})),
	);
	await insert(
		db,
		"benchmarks",
		[10, 12].map((value, i) => ({
			repository,
			branch: "main",
			commit: sha(i),
			run_id: i + 1,
			attempt: 1,
			at: iso(now - (2 - i) * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value,
		})),
	);
	// Another job's sample between them, on another machine, which the change leaves out.
	await insert(db, "benchmarks", [
		{
			repository,
			branch: "main",
			commit: sha(0),
			run_id: 1,
			attempt: 1,
			job: "windows-ARM64",
			at: iso(now - 1.5 * 3600000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value: 100,
		},
	]);
	await insert(db, "host_metrics", [
		{ host: "build", hour: at, cores: 2, cpu_ms: 3600000, gate_runs: 2, gate_queue_ms: 400 },
	]);
	await insert(db, "quota_samples", [
		{ host: "build", person: "dev", resource: "core", at, limit: 5000, used: 1250, reset: at },
	]);
	cache.clear();
	const filter = "?repo=kixel-ai%2Fquest&days=1";
	const measured = (await data("prBenchmark", filter + "&pr=1")).rows;
	expect(measured).toHaveLength(1);
	expect(measured[0]).toMatchObject({
		number: 1,
		risk_tier: "medium",
		risk_reason: "touches the CLI",
		sessions: 2,
		sessions_without_turns: 2,
	});
	const reviews = (await data("prReviews", filter + "&pr=1")).rows;
	expect(reviews).toHaveLength(1);
	expect(reviews[0]).toMatchObject({ number: 1, seat: "shadow", model: "gpt", score: 8, findings: 1 });
	expect(reviews[0]).not.toHaveProperty("notes");
	expect((await data("prReviews", filter + "&pr=3")).rows).toEqual([]);
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 5,
		escaped_bugs: 1,
		open_waiting_items: 2,
	});
	expect((await data("milestones", filter)).rows[0]).toMatchObject({ progress_pct: 50 });
	expect((await data("burndown", filter)).rows[0]).toMatchObject({ open_quests: 1 });
	expect((await data("quests", filter + "&state=ready")).rows).toEqual([]);
	expect((await data("quests", filter + "&milestone=m0&state=claimed")).rows[0]?.quest_url).toContain(quest);
	expect((await data("claims", filter)).rows[0]?.claim_url).toContain("/pull/3");
	expect((await data("pulls", filter)).rows[0]?.waiting).toBe(1);
	// Daily count charts fill the window's quiet days with zeros.
	const day = (rows: Record<string, unknown>[], key: string) => rows.filter((row) => Number(row[key]) !== 0);
	const spend = (await data("spend", filter)).rows;
	expect(spend.length).toBeGreaterThanOrEqual(2);
	expect(day(spend, "attributed_usd")).toEqual([expect.objectContaining({ attributed_usd: 4, unclaimed_usd: 1 })]);
	expect((await data("breakdown", filter + "&dimension=role")).rows).toContainEqual(
		expect.objectContaining({ series: "implementing", spend_usd: 4 }),
	);
	expect((await data("models")).rows).toContainEqual(
		expect.objectContaining({ model: "writer", rounds_per_pull: 0, escape_pct: null }),
	);
	expect((await data("reviewers", filter)).rows[0]).toMatchObject({ seat: "shadow", fixed_pct: 100, per_fix_usd: 1 });
	for (const id of ["prCost", "questCost"])
		expect((await data(id, filter)).rows[0]).toMatchObject({ total_usd: 6, fix_usd: 2 });
	expect(day((await data("escapes", filter)).rows, "escaped_bugs")).toEqual([
		expect.objectContaining({ escaped_bugs: 1 }),
	]);
	expect((await data("culprits", filter)).rows[0]).toMatchObject({
		model: "writer",
		risk_tier: "medium",
		culprit_pct: 100,
	});
	expect((await data("finders", filter)).rows[0]?.reviewer).toBe("seat");
	expect(day((await data("rework", "?repo=kixel-ai%2Fother")).rows, "fixes")).toEqual([
		expect.objectContaining({ fixes: 1, reverts: 1 }),
	]);
	expect((await data("bugs", filter)).rows[0]).toMatchObject({
		culprit_url: "https://github.com/kixel-ai/quest/pull/1",
		fix_url: "https://github.com/kixel-ai/other/pull/2",
	});
	expect((await data("bugs", filter + "&pr=4")).rows).toEqual([expect.objectContaining({ incident: "old" })]);
	expect(day((await data("queue", filter)).rows, "landed")).toEqual([
		expect.objectContaining({ landed: 1, dropped: 1, mean_queue_ms: 3000 }),
	]);
	expect((await data("drops", filter)).rows[0]?.reason).toBe("failed");
	expect((await data("benchmarks", filter)).rows[0]?.change_pct).toBe(20);
	expect((await data("flakes", filter)).rows[0]?.flaky_pct).toBe(50);
	expect((await data("hosts")).rows[0]).toMatchObject({ cpu_pct: 50, gate_queue_ms_per_run: 200 });
	expect((await data("quota")).rows[0]?.remaining_pct).toBe(75);
	expect((await data("quests", "?repo=%27%20OR%201%3D1")).rows).toEqual([]);
});

test("lifetime prices preserve partial PR, quest, model and reviewer shares", async () => {
	const repository = "cost/lifetime";
	const quest = "quest/m0/original.md";
	const fallback = "quest/m0/unmatched.md";
	const model = "partially-priced";
	await insert(db, "pulls", [pull({ repository, number: 1, quest }), pull({ repository, number: 2 })]);
	await insert(db, "sessions", [
		session({ repository, session: "original", pulls: [1], cost: 4 }),
		session({
			repository,
			session: "partial",
			harness: "codex",
			model,
			pulls: [2, 3],
			quest: fallback,
			cost: 6,
			complete: false,
		}),
	]);
	await insert(
		db,
		"breakage_reports",
		[1, 4].map((culprit) => breakage({ repository, culprit, fix_repository: repository, fix: 2 })),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 2, session: "partial", model, findings: 1 }),
		round({ repository, number: 3, session: "partial", model }),
		round({ repository, number: 3, session: "missing", model }),
	]);
	await insert(db, "finding_outcomes", [
		{ repository, number: 2, harness: "codex", session: "partial", round: 1, finding: 1, outcome: "fixed" },
	]);
	cache.clear();
	const filter = "?repo=" + encodeURIComponent(repository);
	const prs = (await data("prCost", filter)).rows;
	const quests = (await data("questCost", filter)).rows;
	const original = {
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 1.5,
		fix_usd_complete: false,
		total_usd: 5.5,
		total_usd_complete: false,
	};
	expect(prs.find((r) => r.number === 1)).toMatchObject(original);
	expect(quests.find((r) => r.quest === quest)).toMatchObject(original);
	expect(prs.find((r) => r.number === 2)).toMatchObject({
		spend_usd: 3,
		spend_usd_complete: false,
		fix_usd: 0,
		fix_usd_complete: true,
	});
	expect(quests.find((r) => r.quest === fallback)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		total_usd_complete: false,
	});
	expect((await data("models")).rows.find((r) => r.model === model)).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
	});
	const reviews = (await data("reviewers", filter)).rows;
	expect(reviews.find((r) => r.size === "M")).toMatchObject({
		spend_usd: 6,
		spend_usd_complete: false,
		per_pr_usd: 3,
		per_pr_usd_complete: false,
		per_fix_usd: 6,
		per_fix_usd_complete: false,
	});
	expect(reviews.find((r) => r.size === null)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		per_fix_usd: null,
	});
});

test("unrecorded spend is a lower bound, reviewers carry their sub-agents, and quiet days plot as zero", async () => {
	const repository = "cost/edges";
	await insert(
		db,
		"pulls",
		[1, 2, 4].map((number) => pull({ repository, number })),
	);
	await insert(db, "sessions", [
		session({ repository, session: "culprit", pulls: [1], cost: 2 }),
		session({ repository, session: "fix", pulls: [4], cost: 1 }),
		session({ repository, session: "reviewer", harness: "codex", role: "reviewing", pulls: [1], cost: 1 }),
		session({ repository, session: "child", harness: "codex", parent: "reviewer", role: "reviewing", cost: 2 }),
		// A reviewer's child working on another PR is not the seat's spend.
		session({ repository, session: "elsewhere", harness: "codex", parent: "reviewer", pulls: [9], cost: 4 }),
		...[3, 1].map((ago) =>
			session({
				repository,
				session: `quiet-${ago}`,
				harness: "quiet",
				cost: 5,
				start: iso(Date.now() - ago * DAY),
			}),
		),
	]);
	// Fix 2 has no sessions on record yet; culprit 3 is known only through fix 4.
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 2 }),
		breakage({ repository, culprit: 3, fix_repository: repository, fix: 4 }),
	]);
	await insert(db, "review_rounds", [round({ repository, number: 1, session: "reviewer" })]);
	cache.clear();
	const filter = "?repo=" + encodeURIComponent(repository);
	const prs = (await data("prCost", filter)).rows;
	expect(prs.find((r) => r.number === 1)).toMatchObject({
		spend_usd_complete: true,
		fix_usd: 0,
		fix_usd_complete: false,
	});
	expect(prs.find((r) => r.number === 3)).toMatchObject({
		spend_usd: 0,
		spend_usd_complete: false,
		fix_usd: 1,
		fix_usd_complete: true,
	});
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ spend_usd: 3, spend_usd_complete: true }),
	]);
	const series = encodeURIComponent(JSON.stringify(["quiet"]));
	const quiet = await data("breakdown", filter + "&dimension=harness&read=points&series=" + series);
	expect(quiet.rows.map((row) => row.spend_usd)).toEqual([5, 0, 5]);
});

test("a reviewer session spanning PRs charges each sub-agent once", async () => {
	const repository = "cost/spanning";
	const reviewing = { repository, harness: "codex", parent: "spanning", role: "reviewing" };
	await insert(db, "sessions", [
		session({ repository, session: "spanning", harness: "codex", role: "reviewing", pulls: [1, 2], cost: 3 }),
		// One PR's child splits over that PR's one round; an unscoped child over all three.
		session({ ...reviewing, session: "first", pulls: [1], cost: 4 }),
		session({ ...reviewing, session: "anywhere", cost: 6 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "spanning" }),
		round({ repository, number: 2, session: "spanning" }),
		round({ repository, number: 2, session: "spanning", round: 2 }),
	]);
	cache.clear();
	const filter = "?repo=" + encodeURIComponent(repository);
	expect((await data("reviewers", filter)).rows).toEqual([
		expect.objectContaining({ prs: 2, spend_usd: 13, spend_usd_complete: true }),
	]);
});

test("a panel returns its whole result up to a bound, with the whole filtered query available for drill-down", async () => {
	const repository = "example/paged";
	const now = Date.now();
	const tree = snapshot(repository, 1, now, []);
	await insert(db, "quest_trees", [tree.tree]);
	await exec(
		db,
		`INSERT INTO quest_snapshots (repository, repository_id, commit, pushed_at, path, milestone, title, size, kind,
			state_after_schedule, requires, waits, claimed, claim_url)
		SELECT '${repository}', ${repositoryId(repository)}, '${sha(1)}', fromUnixTimestamp64Milli(toInt64(${now}), 'UTC'),
			concat('quest/m0/', leftPad(toString(number), 5, '0'), '.md'), 'm0', 'A quest', 'M', 'quest', 'ready', [], [],
			false, NULL
		FROM numbers(10001)`,
	);
	cache.clear();
	const all = await data("quests", "?repo=example%2Fpaged");
	expect(all.rows).toHaveLength(10000);
	expect(all.truncated).toBe(true);
	expect(all.rows.at(-1)?.quest_url).toContain("09999.md");
	expect(all.sql).not.toContain("LIMIT");
	const none = await data("quests", "?repo=example%2Fpaged&state=waiting");
	expect(none.rows).toEqual([]);
	expect(none.truncated).toBe(false);
});

test("milestone panels sort milestones in path order, numbers by value", async () => {
	const repository = "example/milestones";
	const milestones = ["m10", "m9", "backlog", "0.23.0", "0.22.x", "0.3.0"];
	const tree = snapshot(
		repository,
		1,
		Date.now(),
		milestones.map((milestone) => ({ path: `quest/${milestone}/a.md`, milestone })),
	);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	cache.clear();
	const sorted = ["0.3.0", "0.22.x", "0.23.0", "backlog", "m9", "m10"];
	for (const id of ["milestones", "quests"])
		expect((await data(id, "?repo=example%2Fmilestones")).rows.map((row) => row.milestone)).toEqual(sorted);
});

test("landing, escape, claim, waiting, spend and tier rules", async () => {
	const repository = "example/rules";
	const now = Date.now();
	const tree = snapshot(repository, 1, now, [
		{ path: "quest/m0/branch#1.md" },
		{ path: "quest/m0/pr.md" },
		{ path: "quest/m0/parked.md", state: "parked", waits: ["later"] },
		{ path: "quest/m0/live.md", state: "waiting", waits: ["now"] },
	]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: repositoryId(repository),
			head_ref: "quest/m0/branch#1",
			head_sha: sha(2),
			version: 1,
		},
	]);
	const at = iso(now - 3_600_000);
	await insert(db, "pulls", [
		// Closed by the merge queue after it landed the PR on the base itself.
		pull({ repository, number: 1, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 2, state: "closed", closed_at: at, updated_at: at }),
		pull({ repository, number: 3, quest: "quest/m0/pr.md" }),
	]);
	await insert(db, "queue_events", [
		{
			repository,
			base: "main",
			number: 1,
			candidate: sha(1),
			state: "landed",
			at,
			duration_ms: null,
			reason: null,
		},
	]);
	await insert(db, "queue_landings", [
		{ repository, repository_id: repositoryId(repository), base: "main", number: 1, candidate: sha(1), at },
	]);
	// The queue landed PR 1's head as a base merge it prepared, so no review names that head.
	await insert(db, "review_runs", [reviewRun({ repository, number: 1, head: sha(9), tier: "high" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: at, fix_repository: repository, fix: 4, at }),
		// Found before the queue landed it, which GitHub's missing merge time cannot show.
		breakage({
			repository,
			culprit: 1,
			culprit_merged: null,
			fix_repository: repository,
			fix: 7,
			at: iso(now - 7_200_000),
		}),
		breakage({
			repository,
			culprit: 5,
			culprit_merged: at,
			fix_repository: repository,
			fix: 6,
			at: iso(now - 7_200_000),
		}),
	]);
	const part = (model: string, cost: number, complete: boolean) => ({
		model,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete,
	});
	await insert(db, "sessions", [
		// $3 on a, an unpriced request on b, and $2 no recorded model explains.
		session({
			session: "split",
			repository,
			start: at,
			cost: 5,
			complete: false,
			models: [part("a", 3, true), part("b", 0, false)],
		}),
		session({
			session: "other",
			repository,
			start: at,
			cost: 1,
			complete: false,
			models: [part("a", 1, false), part("free", 0, true)],
		}),
	]);
	cache.clear();
	const filter = "?repo=example%2Frules&days=1";
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 6,
		incomplete_sessions: 2,
		escaped_bugs: 1,
		open_waiting_items: 1,
	});
	const branch = (await data("quests", filter)).rows.find((row) => String(row.claim_url).includes("/tree/"));
	expect(branch?.quest_url).toEndWith("/quest/m0/branch%231.md");
	expect((await data("claims", filter)).rows.map((row) => [row.quest, row.claim_url])).toEqual([
		["quest/m0/branch#1.md", "https://github.com/example/rules/tree/quest/m0/branch%231"],
		["quest/m0/pr.md", "https://github.com/example/rules/pull/3"],
	]);
	const models = (await data("breakdown", filter + "&dimension=model")).rows;
	expect(models.map((row) => [row.series, row.sessions, row.spend_usd, row.incomplete_costs])).toEqual([
		["a", 2, 4, 1],
		["b", 1, 0, 1],
		["free", 1, 0, 0],
		[null, 1, 2, 0],
	]);
	const unknown = await data("breakdown", filter + "&dimension=model&read=points&series=%5Bnull%5D");
	expect(unknown.rows.map((row) => row.spend_usd)).toEqual([2]);
	expect((await data("breakdown", filter)).rows).toEqual([
		expect.objectContaining({ series: repository, sessions: 2, spend_usd: 6, incomplete_costs: 2 }),
	]);
	expect((await data("culprits", filter)).rows).toEqual([
		expect.objectContaining({ risk_tier: null, merged_prs: 1, culprits: 1 }),
	]);
});

test("the monthly benchmark range covers every run, including days beyond the per-run row limit", async () => {
	const repository = "example/month";
	const latest = new Date(Date.now() - 60_000).toISOString();
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', leftPad(toString(number), 40, '0'), number, 1,
			parseDateTime64BestEffort('${latest}', 3, 'UTC') - toIntervalDay(intDiv(number, 400)),
			toString(number % 10), 'latency', 'ms', intDiv(number % 400, 10)
		FROM numbers(11200)`,
	);
	cache.clear();
	const filter = "?repo=example%2Fmonth&days=";
	const daily = await data("benchmarks", filter + "30");
	expect(daily.truncated).toBe(false);
	expect(daily.rows).toHaveLength(28 * 10);
	expect(daily.chart).toMatchObject({ y: ["median"], band: ["maximum", "minimum"] });
	for (const row of daily.rows) expect(row).toMatchObject({ minimum: 0, median: 19.5, maximum: 39 });
	for (const days of [1, 7]) {
		const runs = await data("benchmarks", filter + days);
		expect(runs.chart?.y).toEqual(["value"]);
		expect(runs.chart?.band).toBeUndefined();
		expect(runs.rows.filter((row) => String(row.at).startsWith(latest.slice(0, 10)))).toHaveLength(400);
		expect(runs.rows[0]).toHaveProperty("change_pct");
	}
});

test("chart reads cover the full catalog and window beyond the bounded benchmark table", async () => {
	const repo = "example/catalog";
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repo}', 'main', repeat('0', 40), number, 1,
			now64(3) - toIntervalDay(intDiv(number, 400)), toString(number % 400), 'latency', 'ms', number % 400
		FROM numbers(12000)
		UNION ALL SELECT '${repo}', 'old', repeat('1', 40), 0, 1, now64(3) - INTERVAL 29 DAY, '399', 'latency', 'ms', -1`,
	);
	cache.clear();
	const filter = "?days=30&repo=" + encodeURIComponent(repo);
	const table = await data("benchmarks", filter);
	expect(table.rows).toHaveLength(10000);
	expect(table.truncated).toBe(true);
	expect(table.rows.some((row) => row.branch === "old")).toBe(false);
	const groups = new Set<string>();
	let cursor: string | null = null;
	do {
		const page = await data(
			"benchmarks",
			filter + "&read=catalog" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
		);
		for (const row of page.rows) groups.add(JSON.stringify(Object.values(row)));
		if (!cursor) cache.clear();
		cursor = page.next;
	} while (cursor);
	expect(groups.size).toBe(401);
	const search = await data("benchmarks", filter + "&read=catalog&search=OLD");
	expect(search.rows.map((row) => row.branch)).toEqual(["old"]);
	for (const branch of ["main", "old"]) {
		const key = JSON.stringify([repo, branch, "", "399", "latency", "ms"]);
		expect(groups.has(key)).toBe(true);
		const points = await data("benchmarks", filter + "&read=points&series=" + encodeURIComponent(key));
		expect(points.rows).toHaveLength(branch === "main" ? 30 : 1);
		for (const row of points.rows) {
			const value = branch === "main" ? 399 : -1;
			expect(row).toMatchObject({ median: value, minimum: value, maximum: value });
		}
	}
});

test("dense per-run chart pages preserve tied timestamps and reject an expired snapshot", async () => {
	const repo = "example/dense";
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repo}', 'main', repeat('0', 40), 9007199254740993 + intDiv(number, 3), number % 3 + 1,
			now64(3) - INTERVAL 1 HOUR, 'build', 'time', 'ms', number FROM numbers(10003)`,
	);
	cache.clear();
	for (const days of [1, 7]) {
		const query =
			"?" +
			new URLSearchParams({
				days: String(days),
				repo,
				read: "points",
				series: JSON.stringify([repo, "main", "", "build", "time", "ms"]),
			});
		let page = await data("benchmarks", query);
		expect(page.next).toBeTruthy();
		const second = query + "&cursor=" + encodeURIComponent(page.next!);
		const values = page.rows.map((row) => row.value);
		while (page.next) {
			page = await data("benchmarks", query + "&cursor=" + encodeURIComponent(page.next));
			values.push(...page.rows.map((row) => row.value));
		}
		expect(values).toEqual(Array.from({ length: 10003 }, (_, i) => i));
		cache.clear();
		expect((await get("/api/ui/benchmarks" + second)).status).toBe(409);
	}
});

test("quest spend retains only the unmatched PR shares, windows exclude future runs, and CRLF reverts count", async () => {
	const repository = "example/edges";
	const recorded = "quest/m0/recorded.md";
	const claimed = "quest/m0/claimed.md";
	const ambiguous = ["quest/m0/candidate-a.md", "quest/m0/candidate-b.md"];
	const at = iso(Date.now() - 3600000);
	await insert(db, "sessions", [
		session({ repository, session: "split-quest", quest: recorded, pulls: [1, 2], cost: 8, start: at }),
		session({ repository, session: "same-quest", quest: recorded, pulls: [2], cost: 0 }),
		session({ repository, session: "followup", pulls: [3], cost: 3, complete: false }),
		session({ repository, session: "ambiguous-followup", pulls: [6], cost: 2 }),
		...ambiguous.map((quest) => session({ repository, session: quest, quest, pulls: [5], cost: 1 })),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 2, fix_repository: repository, fix: 3, at }),
		breakage({ repository, culprit: 5, fix_repository: repository, fix: 6, at }),
		breakage({ repository, culprit: 1, fix_repository: repository, fix: 8, at: iso(Date.now() + DAY) }),
		breakage({ repository, culprit: 9, fix_repository: repository, fix: 1, at: iso(Date.now() + DAY) }),
	]);
	const now = Date.now();
	const midnight = Math.floor(now / DAY) * DAY;
	const first = snapshot(repository, 1, midnight, [{ path: claimed }]);
	const last = snapshot(repository, 2, Math.max(now, midnight + 1), [{ path: claimed }, { path: recorded }]);
	await insert(db, "quest_trees", [first.tree, last.tree]);
	await insert(db, "quest_snapshots", [...first.quests, ...last.quests]);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			quest: claimed,
			state: "merged",
			merged_at: at,
			body: "reverts example/edges#9\r\n\r\nDetails",
		}),
	]);
	await exec(
		db,
		`INSERT INTO benchmarks (repository, branch, commit, run_id, attempt, at, benchmark, measure, unit, value)
		SELECT '${repository}', 'main', repeat('0',40), 1, 1, now64(3) + INTERVAL 1 HOUR, 'future', 'time', 'ms', 1`,
	);
	cache.clear();
	const query = "?repo=" + encodeURIComponent(repository);
	const burndown = await data("burndown", query);
	// The day's last push sets its count.
	expect(burndown.rows[0]?.open_quests).toBe(2);
	expect((await data("culprits", query)).rows[0]?.culprits).toBe(0);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.fixes), 0)).toBe(0);
	const costs = (await data("questCost", query)).rows;
	expect(costs.find((r) => r.quest === claimed)).toMatchObject({ spend_usd: 4, total_usd: 4 });
	for (const quest of ambiguous)
		expect(costs.find((r) => r.quest === quest)).toMatchObject({
			spend_usd: 1,
			spend_usd_complete: true,
			fix_usd: 0,
			fix_usd_complete: false,
			total_usd_complete: false,
		});
	expect(costs.find((r) => r.quest === recorded)).toMatchObject({
		spend_usd: 4,
		spend_usd_complete: true,
		fix_usd: 3,
		fix_usd_complete: false,
		total_usd: 7,
		total_usd_complete: false,
	});
	for (const days of [1, 7, 30]) expect((await data("benchmarks", query + "&days=" + days)).rows).toEqual([]);
	expect((await data("rework", query)).rows.reduce((n, r) => n + Number(r.reverts), 0)).toBe(1);
});

test("30-day operations panels roll up hourly samples within each UTC day", async () => {
	const host = "daily-test";
	const midnight = Date.parse(new Date(Date.now() - DAY).toISOString().slice(0, 10) + "T00:00:00Z");
	const hours = [iso(midnight + 3_600_000), iso(midnight + 7_200_000)];
	await insert(
		db,
		"host_metrics",
		hours.map((hour, i) => ({
			host,
			hour,
			cores: 2,
			cpu_ms: i * 7_200_000,
			memory_bytes: 100,
			memory_avg_bytes: i * 80,
			gate_runs: i ? 3 : 1,
			gate_queue_ms: i ? 120 : 80,
			admit_waits: i,
			admit_wait_ms: i * 50,
		})),
	);
	await insert(
		db,
		"quota_samples",
		hours.map((at, i) => ({ host, at, person: "dev", resource: "core", limit: 100, used: 25 + i * 50, reset: at })),
	);
	cache.clear();
	for (const [id, expected] of Object.entries({
		hosts: { cpu_pct: 50, memory_pct: 40, gate_queue_ms_per_run: 50, admit_ms_per_wait: 50 },
		quota: { remaining_pct: 25 },
	})) {
		expect((await data(id, "?days=7")).rows.filter((row) => row.host === host)).toHaveLength(2);
		expect((await data(id, "?days=30")).rows.filter((row) => row.host === host)).toEqual([
			expect.objectContaining({ hour: iso(midnight).slice(0, 19).replace("T", " "), ...expected }),
		]);
	}
});

test("panels serve a cached read and its observation time until the cache lets it go", async () => {
	const query = "?repo=example%2Fstale";
	const before = await data("escapes", query);
	const found = (result: typeof before) => result.rows.reduce((sum, row) => sum + Number(row.escaped_bugs), 0);
	expect(found(before)).toBe(0);
	await insert(db, "breakage_reports", [breakage({ repository: "example/stale", at: iso(Date.now() - 1000) })]);
	expect(await data("escapes", query)).toEqual(before);
	cache.clear();
	const after = await data("escapes", query);
	expect(found(after)).toBe(1);
	expect(Date.parse(after.observed)).toBeGreaterThanOrEqual(Date.parse(before.observed));
});

test("concurrent panel reads share one query, an expired read queries again, and a failure is not kept", async () => {
	let queries = 0;
	let fail = false;
	let arrived = () => {};
	let gate = Promise.resolve();
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			queries++;
			arrived();
			await gate;
			if (fail) return new Response("Code: 241. DB::Exception: Memory limit exceeded", { status: 500 });
			return Response.json({ meta: [{ name: "merged_prs" }], data: [[queries]], statistics: { elapsed: 0.001 } });
		},
	});
	let now = 1_000_000;
	const clickhouse = { url: upstream.url.href, user: "reader", password: "" };
	const reader = (cache: Cache<PanelResult>) => {
		const app = dashboard(clickhouse, async () => true, cache);
		return async (path = "/api/ui/pulse") => {
			const response = await app.request(path);
			return { status: response.status, body: response.ok ? await response.json() : null };
		};
	};
	try {
		// Nothing outlives its read here, so only readers waiting on the same query in flight share it.
		const uncached = reader(new Cache({ ttl: 0, bytes: 1024 * 1024 }, () => now));
		let release = () => {};
		gate = new Promise((resolve) => (release = resolve));
		const started = new Promise<void>((resolve) => (arrived = resolve));
		const burst = Promise.all(Array.from({ length: 8 }, () => uncached()));
		// The query reaches the server only after every reader's synchronous path to the cache has run.
		await started;
		release();
		for (const result of await burst)
			expect(result).toEqual({
				status: 200,
				body: expect.objectContaining({ rows: [[1]], observed: new Date(now).toISOString() }),
			});
		expect(queries).toBe(1);
		expect((await uncached()).body).toMatchObject({ rows: [[2]] });

		const read = reader(new Cache({ ttl: 60_000, bytes: 1024 * 1024 }, () => now));
		expect((await read()).body).toMatchObject({ rows: [[3]] });
		now += 59_999;
		expect((await read()).body).toMatchObject({ rows: [[3]] });
		now += 1;
		expect((await read()).body).toMatchObject({ rows: [[4]], observed: new Date(now).toISOString() });
		// Another filter is another query.
		expect((await read("/api/ui/pulse?days=1")).body).toMatchObject({ rows: [[5]] });
		fail = true;
		now += 60_000;
		expect((await read()).status).toBe(502);
		expect((await read()).status).toBe(502);
		expect(queries).toBe(7);
		fail = false;
		expect((await read()).body).toMatchObject({ rows: [[8]] });
	} finally {
		await upstream.stop(true);
	}
});

test("chart pages read one snapshot and refuse a cursor once it is gone", async () => {
	let queries = 0;
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			queries++;
			return Response.json({
				meta: [{ name: "at" }, { name: "value" }],
				data: Array.from({ length: 2500 }, (_, i) => ["2026-01-01 00:00:00", queries * 10_000 + i]),
				statistics: { elapsed: 0.001 },
			});
		},
	});
	let now = 0;
	try {
		const shared = new Cache<PanelResult>({ ttl: 60_000, bytes: 1024 * 1024 }, () => now);
		const app = dashboard({ url: upstream.url.href, user: "reader", password: "" }, async () => true, shared);
		const series = encodeURIComponent(JSON.stringify(["r", "main", "", "b", "m", "ms"]));
		const url = `/api/ui/benchmarks?read=points&series=${series}`;
		const page = async (cursor?: string) => {
			const response = await app.request(url + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
			return {
				status: response.status,
				body: (response.ok ? await response.json() : null) as { rows: number[][]; next: string | null },
			};
		};
		const values = [];
		let cursor: string | undefined;
		const cursors = [];
		do {
			const { body } = await page(cursor);
			values.push(...body.rows.map((row) => row[1]));
			cursor = body.next ?? undefined;
			if (cursor) cursors.push(cursor);
			// A different reader's fresh read of the same series meanwhile shares the snapshot.
			await page();
		} while (cursor);
		expect(values).toEqual(Array.from({ length: 2500 }, (_, i) => 10_000 + i));
		expect(queries).toBe(1);
		now += 60_000;
		expect((await page(cursors[0])).status).toBe(409);
		await page();
		// A new snapshot does not resume an old one's cursor.
		expect((await page(cursors[0])).status).toBe(409);
		for (const bad of ["[1, 1000]", '["x", 0]', '["x", 1.5]', "nope"])
			expect((await page(bad)).status, bad).toBe(400);
	} finally {
		await upstream.stop(true);
	}
});

test("host uploads, late events and record retries reach the distilled operations panels", async () => {
	const now = Date.now();
	const hour = Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000;
	const start = iso(hour + 1000);
	const end = iso(hour + 2000);
	const repository = "example/host-metrics";
	const sessionId = crypto.randomUUID();
	const post = async (kind: string, body: unknown, token = HOST_TOKEN) => {
		const response = await fetch(new URL(`/ingest/${kind}`, server.url), {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	};
	const manual: HostGateRun = {
		kind: "gate",
		context: "manual",
		repository,
		command: "cargo test",
		recipe: "check",
		task: "test",
		crate: "foo",
		start,
		admitted: iso(hour + 1500),
		end,
		waitReason: "load",
		exit: 1,
		cancelled: false,
		cpuMs: 3_600_000,
		peakMemBytes: 1000,
		ioReadBytes: 4,
		ioWriteBytes: 6,
		cpuUserMs: null,
		cpuSystemMs: null,
		cpuThrottledMs: null,
		peakSwapBytes: null,
		oomKills: null,
		memHighEvents: null,
		ioReadOps: null,
		ioWriteOps: null,
		psiCpuMs: 70,
		psiMemMs: 80,
		psiIoMs: 90,
	};
	const upload: HostMetricsUpload = {
		host: "untrusted-host-label",
		at: iso(now),
		spec: {
			host: "untrusted-host-label",
			os: "linux",
			arch: "x64",
			cpuModel: "test CPU",
			physicalCores: 1,
			logicalCores: 2,
			memTotalBytes: 1000,
			diskTotalBytes: 4000,
			isBattery: false,
		},
		rollups: [
			{
				start: iso(hour),
				end: iso(hour + 3_600_000),
				samples: 60,
				cpu: {
					userMs: 600,
					systemMs: 400,
					iowaitMs: 0,
					idleMs: 3000,
					stealMs: 0,
					load1mMean: 1,
					load1mMax: 3,
					groups: {
						land: {
							cpuMs: 250,
							memMeanBytes: 250,
							memMaxBytes: 400,
							ioReadBytes: 6,
							ioWriteBytes: 7,
							psiCpuSomeMs: 10,
							psiCpuFullMs: null,
							psiMemSomeMs: 20,
							psiMemFullMs: 0,
							psiIoSomeMs: 30,
							psiIoFullMs: 0,
						},
					},
				},
				memory: {
					usedMeanBytes: 400,
					usedP95Bytes: 450,
					usedMaxBytes: 500,
					availMinBytes: 500,
					swapUsedMaxBytes: 20,
					majorFaults: 2,
					oomKills: 1,
				},
				psi: { cpuSome: 36_000, cpuFull: 0, memSome: 10_000, memFull: 100, ioSome: 320, ioFull: 40 },
				disk: {
					freeMinBytes: 1000,
					totalBytes: 4000,
					readBytes: 2,
					writeBytes: 4,
					ioTimeMs: 8,
					caches: { questTasksBytes: 50, nixStoreBytes: 200 },
				},
				network: {
					overlayRxBytes: 25,
					overlayTxBytes: 30,
					physicalRxBytes: 100,
					physicalTxBytes: 110,
					rxDrops: 0,
					txDrops: 0,
				},
				slots: { activeAgentsMax: 4, activeGatesMax: 2, queuedGatesMax: 3 },
			},
		],
		gateRuns: [manual],
		admitWaits: [{ kind: "agent-admit", harness: "codex", session: sessionId, start, end, waitReason: "memory" }],
		cacheSavings: [],
		cacheScrapes: [{ kind: "scrape", source: "mbx", start, end, counters: { actionHits: 7, packBlobsMissing: 3 } }],
	};
	const model = {
		model: "gpt-6.2-sol",
		effort: "high",
		input: 1,
		cacheWrite: 0,
		cacheRead: 1_000_000,
		output: 1,
		cost: 1,
		complete: true,
	};
	const measured = { command: "git status", start, end, exit: 3 };
	const identified = { groupId: "a".repeat(64), calls: [measured], cpu: 130, shared: true };
	const historical = { calls: [{ command: "git diff", start, end }], cpu: 200, shared: true };
	const older = { ...historical, calls: [{ command: "git diff", start: iso(hour + 1100), end }], cpu: 300 };
	const record = (session: string, parent: string | null, shell: unknown[], models: unknown[] = []) => ({
		harness: "codex",
		session,
		parent,
		repository,
		branch: "main",
		quest: null,
		pulls: [17],
		role: "implementing",
		models,
		cost: models.length,
		complete: true,
		start,
		end,
		waits: [],
		gated: [],
		shell,
		split: null,
		routing: null,
		rulesVersion: "dev",
	});
	const records = {
		repositoryId: 1,
		records: [
			record(sessionId, null, [identified, historical], [model]),
			record("middle", sessionId, []),
			record("child", "middle", [
				{ ...identified, calls: [{ ...measured, start: iso(hour + 1200), exit: null }] },
				historical,
				older,
			]),
			record("unrelated", null, [historical], [{ ...model, model: "unmatched-model", cacheRead: 125 }]),
			{ ...record("claude-session", null, [], [{ ...model, model: "claude-opus-5-5" }]), harness: "claude" },
		],
		breakages: [],
	};
	expect((await post("records", records)).status).toBe(200);
	expect((await post("records", records)).status).toBe(200);

	const unit = (
		task: string,
		outcome: "hit-local" | "hit-remote" | "skipped-diff" | "ran",
		baselineProvenance: "local" | "remote" | null,
		cpu = 7200,
	) => ({
		unit: task,
		task,
		crate: null,
		outcome,
		baselineProvenance,
		seconds: cpu / 1000,
		cpuMs: cpu,
		peakMemBytes: null,
		savedSeconds: 7,
		savedCpuMs: 7200,
		savedPeakMemBytes: null,
		remoteLatencyMs: null,
		reportBytes: null,
	});
	const summary = (at: string, units: HostMetricsUpload["cacheSavings"][number]["units"]) => ({
		kind: "run" as const,
		at,
		repository,
		tier: "gate" as const,
		devShellEvalMs: null,
		devShellCaptureMs: null,
		nix: null,
		units,
	});
	const cargoTasks = ["build", "clippy", "docs", "test"];
	const cratesPerTask = HOST_METRICS_LIMITS.units / cargoTasks.length;
	upload.cacheSavings.push(
		{
			...summary(end, [
				unit("local-lookup", "hit-local", "remote"),
				unit("remote-lookup", "hit-remote", "local"),
				unit("no-producer", "hit-remote", null),
				...cargoTasks.map((task) => unit(task, "skipped-diff", null)),
			]),
			nix: { substituters: { "cache.example": { paths: 5, downloadBytes: 144 } }, builds: 0 },
		},
		{
			...summary(
				iso(hour - DAY),
				cargoTasks.flatMap((task) =>
					Array.from({ length: cratesPerTask }, (_, i) => ({
						...unit(task, "ran", null, 6),
						unit: `${task}:crate-${i}`,
						crate: `crate-${i}`,
					})),
				),
			),
			cargoBaselines: cargoTasks.map((task) => ({ task, cpuMs: 3000, seconds: 3 })),
		},
		{
			...summary(iso(hour - DAY + 1000), [
				{ ...unit("build", "ran", null, 3000), unit: "build:a", crate: "a" },
				{ ...unit("build", "ran", null, 4000), unit: "build:b", crate: "b" },
			]),
			cargoBaselines: [{ task: "build", cpuMs: 7000, seconds: 7 }],
		},
		summary(iso(hour - DAY + 2000), [{ ...unit("build", "ran", null, 100), unit: "build:a", crate: "a" }]),
	);
	expect((await post("host-metrics", upload, "wrong")).status).toBe(401);
	expect((await post("host-metrics", { ...upload, rollups: [{ ...upload.rollups[0], start }] })).status).toBe(400);
	expect((await post("host-metrics", upload)).status).toBe(200);
	expect((await post("host-metrics", upload)).status).toBe(200);
	expect(
		(
			await post("host-metrics", {
				...upload,
				rollups: [],
				cacheSavings: [],
				cacheScrapes: [],
				admitWaits: [],
				gateRuns: [
					{
						...manual,
						command: "bun test",
						context: "agent",
						repository: null,
						harness: "codex",
						session: sessionId,
						exit: 0,
						waitReason: "queue",
					},
					{
						...manual,
						context: "agent",
						repository: "example/other",
						harness: "codex",
						session: sessionId,
						start: iso(hour - 3_600_000),
						admitted: iso(hour - 3_599_000),
						end: iso(hour - 3_598_000),
					},
				],
			})
		).status,
	).toBe(200);
	expect(
		await rows(
			db,
			`SELECT host, cpu_utilization, gate_runs, gate_queue_ms, admit_waits
			 FROM v_host_health WHERE host = 'ops-fixture' ORDER BY hour DESC`,
		),
	).toEqual([
		{ host: "ops-fixture", cpu_utilization: 0.25, gate_runs: 2, gate_queue_ms: 1000, admit_waits: 1 },
		{ host: "ops-fixture", cpu_utilization: null, gate_runs: 1, gate_queue_ms: 1000, admit_waits: 0 },
	]);
	expect(
		await rows(
			db,
			`SELECT task, sum(misses) AS misses FROM cache_savings FINAL
			 WHERE host = 'ops-fixture' AND outcome = 'ran' GROUP BY task ORDER BY task`,
		),
	).toEqual(cargoTasks.map((task) => ({ task, misses: cratesPerTask + (task === "build" ? 3 : 0) })));

	cache.clear();
	const filter = "?host=ops-fixture";
	expect(await get("/ops" + filter).then((response) => response.text())).toContain("Host saturation");
	expect((await data("saturation", filter)).rows).toEqual([
		expect.objectContaining({
			host: "ops-fixture",
			person: "dev",
			cpu_pct: 25,
			peak_ram_pct: 50,
			peak_load_per_core: 1.5,
			cpu_stall_pct: 1,
			overlay_rx_bytes: 25,
			physical_rx_bytes: 100,
			queued_gates: 3,
		}),
	]);
	expect((await data("saturation", "?host=untrusted-host-label")).rows).toEqual([]);
	expect((await data("workloads", filter)).rows[0]).toMatchObject({ workload: "land", host_cpu_share_pct: 25 });
	expect((await data("hostCommands", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				context: "manual",
				command: "cargo test",
				crate: "foo",
				recipe: "check",
				runs: 1,
				cpu_hours: 1,
				failures: 1,
				failed_cpu_hours: 1,
			}),
			expect.objectContaining({
				context: "agent",
				command: "bun test",
				repository,
				pulls: [17],
				failed_cpu_hours: null,
			}),
			expect.objectContaining({ context: "agent", repository: "example/other", pulls: [] }),
		]),
	);
	expect((await data("hostWaits", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ context: "manual", kind: "gate-queue", reason: "load", wait_seconds: 0.5 }),
			expect.objectContaining({ context: "agent", kind: "gate-queue", reason: "queue", wait_seconds: 0.5 }),
			expect.objectContaining({
				context: "agent",
				kind: "agent-admit",
				repository,
				reason: "memory",
				wait_seconds: 1,
			}),
		]),
	);
	expect((await data("shellCpu", filter)).rows).toEqual([
		expect.objectContaining({
			attribution: "deduplicated",
			groups: 2,
			recorded_copies: 4,
			cpu_hours: 330 / 3_600_000,
		}),
		expect.objectContaining({
			attribution: "historical shared (ambiguous)",
			groups: 2,
			recorded_copies: 2,
			cpu_hours: 500 / 3_600_000,
		}),
	]);
	expect((await data("shellExits", filter)).rows[0]).toMatchObject({
		command: "git status",
		calls: 2,
		measured_exits: 1,
		nonzero_exits: 1,
	});
	expect((await data("hostCacheEstimates", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				lookup_or_skip: "hit-local",
				baseline: "remote",
				hits_or_skips: 1,
				estimated_wall_seconds: 7,
			}),
			expect.objectContaining({
				lookup_or_skip: "hit-remote",
				baseline: "local",
				hits_or_skips: 1,
				estimated_cpu_hours: 0.002,
			}),
			expect.objectContaining({
				task: "no-producer",
				hits_or_skips: 1,
				baseline: null,
				estimated_cpu_hours: null,
				estimated_wall_seconds: null,
			}),
			...cargoTasks.map((task) =>
				expect.objectContaining({
					task,
					lookup_or_skip: "skipped-diff",
					baseline: "historical median",
					estimated_wall_seconds: task === "build" ? 5 : 3,
				}),
			),
		]),
	);
	expect((await data("hostCacheCounts", filter)).rows).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ cache: "mbx", counter: "actionHits", count: 7, downloaded_bytes: null }),
			expect.objectContaining({ cache: "nix-substitute", counter: "paths", count: 5, downloaded_bytes: 144 }),
		]),
	);
	expect((await data("promptCache", filter)).rows).toEqual([
		expect.objectContaining({
			model: "claude-opus-5-5",
			cache_read_tokens: 1_000_000,
			unpriced_cache_read_tokens: 0,
			estimated_savings_usd: 3.8,
		}),
		expect.objectContaining({
			model: "gpt-6.2-sol",
			cache_read_tokens: 1_000_000,
			unpriced_cache_read_tokens: 0,
			estimated_savings_usd: 1.9,
		}),
		expect.objectContaining({
			model: "unmatched-model",
			cache_read_tokens: 125,
			unpriced_cache_read_tokens: 125,
			estimated_savings_usd: null,
		}),
	]);
	expect((await post("host-metrics", upload, SECOND_HOST_TOKEN)).status).toBe(200);
	expect(
		await rows(
			db,
			`SELECT person, sum(gate_runs) AS gate_runs, sum(cache_hits) AS cache_hits
			 FROM v_host_health WHERE host = 'ops-fixture' GROUP BY person ORDER BY person`,
		),
	).toEqual([
		{ person: "dev", gate_runs: 3, cache_hits: 3 },
		{ person: "second", gate_runs: 1, cache_hits: 3 },
	]);
});
