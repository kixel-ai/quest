import { beforeAll, afterAll, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

import { type Connection, insert } from "../src/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { access } from "../src/ui/access";
import { pages, panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { refresh } from "./fixture";
import { DAY, breakage, iso, pull, reviewRun, round, session, sha, snapshot } from "./seed";

let clickhouse: TestServer;
let db: Connection;
let server: ReturnType<typeof Bun.serve>;
let signer: CryptoKey;
let token: string;
let keyReads = 0;
const issuer = "https://test-team.cloudflareaccess.com";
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
async function data(id: string, query = "") {
	const response = await get(`/api/ui/${id}${query}`);
	expect(response.status, id).toBe(200);
	return (await response.json()) as {
		rows: Record<string, unknown>[];
		next: number | null;
		sql: string;
		observed: string | null;
		generation: string;
		failing: boolean;
		chart: { y: string[]; series: { name: unknown[]; x: number[]; y: unknown[][] }[] | null };
	};
}

beforeAll(async () => {
	clickhouse = await startClickHouse();
	db = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await refresh(db);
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
			query: { readonly: { ...db, user: READONLY_USER, password: "reader" }, tokens: [] },
			ingest: { db, tokens: [], oidc: null, now: Date.now },
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

test("every page, panel and asset verifies the Access application before serving content", async () => {
	for (const path of [
		...Object.keys(pages),
		...Object.keys(panels).map((id) => "/api/ui/" + id),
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
		const response = await get(path);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const html = await response.text();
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
});

test("the read-only panel catalogue handles an empty store", async () => {
	// The pulse is one row of totals, and each daily count chart lists the window's 8 dates (7 days back to today).
	const filled = ["spend", "escapes", "rework", "queue"];
	for (const id of Object.keys(panels)) {
		const result = await data(id);
		expect(result.rows.length, id).toBe(id === "pulse" ? 1 : filled.includes(id) ? 8 : 0);
		expect(result.next).toBeNull();
		expect(Date.now() - Date.parse(result.observed ?? ""), id).toBeLessThan(60_000);
		expect(result.failing, id).toBe(false);
	}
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
	]);
	await insert(db, "breakages", [
		breakage({ fix_repository: "kixel-ai/other", found: "reviewer", reviewer: "seat", at }),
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
	await insert(db, "host_metrics", [
		{ host: "build", hour: at, cores: 2, cpu_ms: 3600000, gate_runs: 2, gate_queue_ms: 400 },
	]);
	await insert(db, "cache_savings", [
		{ host: "cache-only", hour: at, cache: "tasks", hits: 2, misses: 1, saved_ms: 15000 },
	]);
	await insert(db, "quota_samples", [
		{ host: "build", person: "dev", resource: "core", at, limit: 5000, used: 1250, reset: at },
	]);
	await refresh(db);
	const filter = "?repo=kixel-ai%2Fquest&days=1";
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 5,
		escaped_bugs: 1,
		open_waiting_items: 2,
	});
	expect((await data("milestones", filter)).rows[0]).toMatchObject({ progress_pct: 50 });
	expect((await data("burndown", filter)).rows[0]).toMatchObject({ open_quests: 1 });
	expect((await data("quests", filter + "&state=ready")).rows).toEqual([]);
	expect((await data("quests", filter + "&milestone=m0&state=waiting")).rows[0]?.quest_url).toContain(quest);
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
	expect(day((await data("queue", filter)).rows, "landed")).toEqual([
		expect.objectContaining({ landed: 1, dropped: 1, mean_queue_ms: 3000 }),
	]);
	expect((await data("drops", filter)).rows[0]?.reason).toBe("failed");
	expect((await data("benchmarks", filter)).rows[0]?.change_pct).toBe(20);
	expect((await data("flakes", filter)).rows[0]?.flaky_pct).toBe(50);
	expect((await data("hosts")).rows[0]).toMatchObject({ cpu_pct: 50, gate_queue_ms_per_run: 200 });
	expect((await data("caches")).rows[0]).toMatchObject({ host: "cache-only", hits: 2, saved_seconds: 15 });
	expect((await data("quota")).rows[0]?.remaining_pct).toBe(75);
	expect((await data("quests", "?repo=%27%20OR%201%3D1")).rows).toEqual([]);
});

test("large result sets page in order within one refresh, and charts cover the whole window", async () => {
	const repository = "example/paged";
	const now = Date.now();
	const tree = snapshot(
		repository,
		1,
		now,
		Array.from({ length: 101 }, (_, i) => ({ path: `quest/m0/${String(i).padStart(3, "0")}.md` })),
	);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	await insert(
		db,
		"benchmarks",
		Array.from({ length: 150 }, (_, i) => ({
			repository,
			branch: "main",
			commit: sha(i),
			run_id: i + 1,
			attempt: 1,
			at: iso(now - (i + 1) * 60_000),
			benchmark: "read",
			measure: "latency",
			unit: "ms",
			value: i,
		})),
	);
	await refresh(db);
	const first = await data("quests", "?repo=example%2Fpaged");
	expect(first.rows).toHaveLength(100);
	expect(first.next).toBe(100);
	const later = (generation: string) => `/api/ui/quests?repo=example%2Fpaged&offset=100&generation=${generation}`;
	expect((await get(later("0"))).status).toBe(409);
	const last = (await (await get(later(first.generation))).json()) as typeof first;
	expect(last.rows).toHaveLength(1);
	expect(last.rows[0]?.quest_url).toContain("100.md");
	expect(last.next).toBeNull();
	expect(last.sql).toBe(first.sql);
	expect(last.sql).not.toContain("LIMIT");
	const benchmarks = await data("benchmarks", "?repo=example%2Fpaged&days=1");
	expect(benchmarks.rows).toHaveLength(100);
	expect(benchmarks.chart.series).toHaveLength(1);
	expect(benchmarks.chart.series![0]!.x).toHaveLength(150);
	expect(benchmarks.chart.series![0]!.x).toEqual([...benchmarks.chart.series![0]!.x].sort((a, b) => a - b));
});

test("landing, escape, claim and waiting rules", async () => {
	const repository = "example/rules";
	const now = Date.now();
	const tree = snapshot(repository, 1, now, [
		{
			path: "quest/m0/branch.md",
			claimed: true,
			claim_url: "https://github.com/example/rules/tree/quest/m0/branch",
		},
		{ path: "quest/m0/pr.md", claimed: true, claim_url: "https://github.com/example/rules/pull/3" },
		{ path: "quest/m0/parked.md", state: "parked", waits: ["later"] },
		{ path: "quest/m0/live.md", state: "waiting", waits: ["now"] },
	]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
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
	await insert(db, "breakages", [
		breakage({ repository, culprit: 1, culprit_merged: at, fix_repository: repository, fix: 4, at }),
		breakage({
			repository,
			culprit: 5,
			culprit_merged: at,
			fix_repository: repository,
			fix: 6,
			at: iso(now - 7_200_000),
		}),
	]);
	await insert(db, "sessions", [
		session({
			session: "split",
			repository,
			start: at,
			cost: 5,
			complete: false,
			models: [
				{
					model: "a",
					effort: "high",
					input: 0,
					cache_write: 0,
					cache_read: 0,
					output: 0,
					cost: 3,
					complete: true,
				},
			],
		}),
	]);
	await refresh(db);
	const filter = "?repo=example%2Frules&days=1";
	expect((await data("pulse", filter)).rows[0]).toMatchObject({
		merged_prs: 1,
		spend_usd: 5,
		incomplete_sessions: 1,
		escaped_bugs: 1,
		open_waiting_items: 1,
	});
	expect((await data("claims", filter)).rows.map((row) => row.quest)).toEqual([
		"quest/m0/branch.md",
		"quest/m0/pr.md",
	]);
	const models = (await data("breakdown", filter + "&dimension=model")).rows;
	expect(models.map((row) => [row.series, row.spend_usd])).toEqual([
		["a", 3],
		[null, 2],
	]);
});

test("panels serve the last refresh and its observation time until the next", async () => {
	const query = "?repo=example%2Fstale";
	const before = await data("escapes", query);
	const found = (result: typeof before) => result.rows.reduce((sum, row) => sum + Number(row.escaped_bugs), 0);
	expect(found(before)).toBe(0);
	await insert(db, "breakages", [breakage({ repository: "example/stale", at: iso(Date.now() - 1000) })]);
	expect(await data("escapes", query)).toEqual(before);
	await refresh(db);
	const after = await data("escapes", query);
	expect(found(after)).toBe(1);
	expect(Date.parse(after.observed!)).toBeGreaterThanOrEqual(Date.parse(before.observed!));
});
