// The whole pipeline in one pass: the canonical payloads server-skew varies per enum value, posted through the
// CLI's own clients where one posts a whole body, then HTTP, the real routes, live migrations and curated views, read
// back with `quest query`'s client as the read-only user, so a sender, parser, schema, auth, or view that drifts from
// the rest fails here before it deploys.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushHolds, holdEnds, recordHold, resumeHolds } from "@kixel-ai/quest-cli/pr/hold-owners";
import { sendReviews } from "@kixel-ai/quest-cli/review/queue";
import { QUERY_TOKEN, query as questQuery } from "@kixel-ai/quest-cli/telemetry/query";
import { postIngest } from "@kixel-ai/quest-cli/telemetry/send";
import { queueReporter } from "@kixel-ai/quest-land/land-events";
import { INGEST_TOKEN, INGEST_URL, SERVER_URL } from "@kixel-ai/quest-local/sys/ingest-target";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { QUERY_PATH } from "@kixel-ai/quest-protocol/query";
import { ingestTokens, queueSenders, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { type Connection, insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { concurrent, sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { admit, pricingCodes, repositoryId } from "@kixel-ai/quest-server/test/seed";
import { canonical as ciBodies } from "@kixel-ai/quest-server/test/wire/ci";
import { canonical as decisionsBodies } from "@kixel-ai/quest-server/test/wire/decisions";
import { canonical as heartbeatsBodies } from "@kixel-ai/quest-server/test/wire/heartbeats";
import { canonical as holdsBodies } from "@kixel-ai/quest-server/test/wire/holds";
import { canonical as hostMetricsBodies } from "@kixel-ai/quest-server/test/wire/host-metrics";
import { canonical as queueBodies } from "@kixel-ai/quest-server/test/wire/queue";
import { canonical as quotaBodies } from "@kixel-ai/quest-server/test/wire/quota";
import { canonical as recordsBodies } from "@kixel-ai/quest-server/test/wire/records";
import { canonical as reviewsBodies } from "@kixel-ai/quest-server/test/wire/reviews";
import { NOW, REPOSITORY_ID } from "@kixel-ai/quest-server/test/wire/shared";
import { canonical as taskCacheBodies } from "@kixel-ai/quest-server/test/wire/task-cache";
import { ENDPOINTS, type Endpoint } from "@kixel-ai/quest-server/wire";

const INGEST_SECRET = "laptop-token";
const DESKTOP_SECRET = "desktop-token";
const MALLORY_SECRET = "mallory-token";
const QUERY_SECRET = "query-token";
const CACHE_SECRET = "cache-token";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let db: Connection;
let server: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	// The payloads' repository, admitted under the ID they carry, as the App's seed records one.
	const at = "2000-01-01T00:00:00Z";
	await insert(db, "repository_names", [{ repository_id: REPOSITORY_ID, name: "kixel-ai/quest", at, source: "seed" }]);
	await insert(db, "app_repositories", [{ repository_id: REPOSITORY_ID, installation: 1, admitted: true, at }]);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: clickhouse.reader,
				tokens: tokenDigests(digest(QUERY_SECRET)),
			},
			ingest: {
				db,
				tokens: ingestTokens(
					`kixelated:1@laptop=${digest(INGEST_SECRET)}, kixelated:1@desktop=${digest(DESKTOP_SECRET)}, mallory:2@elsewhere=${digest(MALLORY_SECRET)}`,
				),
				taskCacheTokens: tokenDigests(digest(CACHE_SECRET)),
				queueSenders: queueSenders("kixelated@laptop"),
				canPush: async () => true,
				oidc: null,
				now: () => NOW,
			},
		}),
	});
	origin = server.url.origin;
});

afterAll(async () => {
	await server?.stop(true);
});

const post = (endpoint: Endpoint, body: unknown, token: string) =>
	fetch(origin + ENDPOINTS[endpoint].path, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

/** Rows `sql` returns through `quest query`, as the read-only user with the query token. */
async function read<T = Record<string, unknown>>(sql: string, token = QUERY_SECRET): Promise<T[]> {
	const env = { [SERVER_URL]: origin, [QUERY_TOKEN]: token };
	const text = await questQuery(sql, "json", { env, fetch });
	return text
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as T);
}

test("every payload lands through the CLI's clients and the server, and reads back through quest query", async () => {
	const deps = { fetch, now: () => NOW, sleep: async () => {} };
	// The CLI's own clients, each posting a whole body as its sender builds one.
	for (const upload of recordsBodies) {
		const { response, oversized, refused } = await postIngest(
			fetch,
			origin + INGEST.records.path,
			INGEST_SECRET,
			upload,
		);
		expect({ status: response?.status, oversized: oversized.size, refused }).toEqual({
			status: 200,
			oversized: 0,
			refused: undefined,
		});
	}
	for (const upload of reviewsBodies) await sendReviews(`${origin}/ingest`, INGEST_SECRET, deps, upload);
	// The reporter posts in the background, once it has the repository's ID, so its fetch hands the response back.
	const answered = Promise.withResolvers<{ status: number; body: unknown }>();
	const report = queueReporter(
		"kixel-ai/quest",
		async () => REPOSITORY_ID,
		"main",
		{ [INGEST_URL]: origin, [INGEST_TOKEN]: INGEST_SECRET },
		{
			fetch: (async (url: string, init: RequestInit) => {
				const response = await fetch(url, init).catch((error: unknown) => {
					answered.reject(error);
					throw error;
				});
				answered.resolve({ status: response.status, body: await response.clone().json() });
				return response;
			}) as typeof fetch,
			now: () => NOW,
			warn: (line) => answered.reject(new Error(line)),
		},
	);
	report!(9, "9".repeat(40), "landed");
	expect(await answered.promise).toEqual({
		status: 200,
		body: { rows: { queue_events: 1, queue_landings: 1 } },
	});
	// The rest, whose senders post from a pass over host state, as their canonical bodies.
	const direct = {
		decisions: decisionsBodies,
		quota: quotaBodies,
		heartbeats: heartbeatsBodies,
		holds: holdsBodies,
		ci: ciBodies,
		queue: queueBodies,
		"host-metrics": hostMetricsBodies,
	};
	for (const [endpoint, bodies] of Object.entries(direct))
		for (const body of bodies) {
			const response = await post(endpoint as Endpoint, body, INGEST_SECRET);
			expect({ endpoint, status: response.status, body: await response.text() }).toMatchObject({
				endpoint,
				status: 200,
			});
		}
	for (const event of taskCacheBodies) expect((await post("task-cache", event, CACHE_SECRET)).status).toBe(204);

	// The dashboard's ui_* views window on the wall clock, and the payloads date from NOW, so windowed reads use tables.
	expect(
		await read(
			"SELECT session, host, pull_wait_ms, rules_version, unpriced_codes, catalog_revision FROM v_sessions ORDER BY session",
		),
	).toEqual([
		{
			session: "s1",
			host: "laptop",
			pull_wait_ms: 300000,
			unpriced_codes: ["missing_catalog_rate"],
			catalog_revision: "0123456789abcdef",
			rules_version: "v0.37.0",
		},
		{
			session: "s2",
			host: "laptop",
			pull_wait_ms: 0,
			unpriced_codes: [],
			catalog_revision: null,
			rules_version: "unknown",
		},
	]);
	// Gate runs, turn boundaries and passed-over models live only in the original record.
	const sessions = await read<{ raw: string }>("SELECT raw FROM sessions ORDER BY session");
	expect(sessions.map(({ raw }) => JSON.parse(raw))).toEqual(recordsBodies.flatMap<unknown>(({ records }) => records));
	expect(
		await read(
			`SELECT size, model, effort, arm, cohort, shell_groups
			FROM sessions WHERE session = 's1'`,
		),
	).toEqual([
		{
			size: "M",
			model: "claude-opus-5-5",
			effort: "high",
			arm: "A",
			cohort: "m-writer-effort",
			shell_groups: [
				{
					group_id: "a".repeat(64),
					cpu_ms: 250,
					shared: false,
					calls: [{ command: "git", start: "2030-03-04 12:15:00.000", end: "2030-03-04 12:16:00.000", exit: 0 }],
				},
			],
		},
	]);
	expect(await read("SELECT incident, culprit, found FROM v_reported_breakages ORDER BY incident")).toEqual([
		{ incident: "https://alerts.example/1", culprit: 0, found: "canary" },
		{ incident: "https://alerts.example/2", culprit: 5, found: "reviewer" },
	]);
	expect(await read("SELECT number, session, seat FROM v_review_rounds ORDER BY number")).toEqual([
		{ number: 7, session: "r1", seat: "pick" },
		{ number: 8, session: "r2", seat: "shadow" },
	]);
	expect(
		await read("SELECT carried_round, carried_finding FROM finding_supersessions WHERE session = 'previous'"),
	).toEqual([{ carried_round: "claude:r1:1", carried_finding: 1 }]);
	// The second run's finding has no outcome yet.
	expect(await read("SELECT session, outcome FROM v_finding_outcomes ORDER BY session")).toEqual([
		{ session: "r1", outcome: "fixed" },
		{ session: "r2", outcome: "" },
	]);
	expect(await read("SELECT number, title, answer FROM decisions ORDER BY session")).toEqual([
		{ number: 7, title: "Pick the wire table", answer: "agreed" },
		{ number: null, title: "Name the module", answer: null },
	]);
	expect(await read("SELECT resource, used FROM quota_samples ORDER BY resource")).toEqual([
		{ resource: "core", used: 10 },
		{ resource: "graphql", used: 0 },
	]);
	expect(await read("SELECT host, ended FROM heartbeats")).toEqual([
		{ host: "laptop", ended: heartbeatsBodies[0].ended },
	]);
	expect(await read("SELECT run_id, status FROM ci_runs")).toEqual([{ run_id: 1, status: "success" }]);
	expect(await read("SELECT base, length(entries) AS depth FROM queue_snapshots")).toEqual([
		{ base: "main", depth: 1 },
	]);
	expect(await read("SELECT number, state, failures.units AS units FROM queue_events ORDER BY number")).toEqual([
		{ number: 6, state: "dropped", units: [["test:packages/land"]] },
		{ number: 7, state: "landed", units: [] },
		{ number: 9, state: "landed", units: [] },
	]);
	expect(await read("SELECT context, exit, command FROM v_host_gate_runs ORDER BY context, command")).toEqual([
		...hostMetricsBodies[0].gateRuns
			.map(({ command }) => command)
			.sort()
			.map((command) => ({ context: "agent", exit: 0, command })),
		{ context: "manual", exit: 1, command: "bun" },
	]);
	expect(await read("SELECT task, lookups, hits FROM task_cache_events ORDER BY task")).toEqual([
		{ task: "test", lookups: 1, hits: 1 },
		{ task: "tsc", lookups: 1, hits: 0 },
	]);
});

test("every curated view runs as the read-only user over the landed rows", async () => {
	const views = await read<{ name: string; query: string }>(
		`SELECT name, as_select AS query FROM system.tables
		WHERE database = currentDatabase() AND engine = 'View' AND match(name, '^(v|ui)_') ORDER BY name`,
	);
	expect(views.length).toBeGreaterThan(50);
	const failures: string[] = [];
	await concurrent(views, 4, async ({ name, query }) => {
		// Exercise parameterized views with a nonempty interval or enabled flags.
		const params = [...new Set([...query.matchAll(/\{(\w+):(\w+)\}/g)].map(([, param, type]) => `${param}:${type}`))];
		const args = params
			.map((param) => {
				const [key, type] = param.split(":");
				if (type === "Bool") return `${key} = true`;
				if (param === "from_ms:Int64") return "from_ms = 0";
				if (param === "until_ms:Int64") return "until_ms = 60000";
				throw new Error(`${name} takes a parameter this test cannot fill: ${param}`);
			})
			.join(", ");
		try {
			await read(`SELECT * FROM ${name}${params.length > 0 ? `(${args})` : ""} LIMIT 1`);
		} catch (error) {
			failures.push(`${name}: ${(error as Error).message.split("\n")[0]}`);
		}
	});
	expect(failures).toEqual([]);
});

test("each endpoint refuses a token issued for another", async () => {
	expect((await post("records", recordsBodies[0], "not-a-token")).status).toBe(401);
	expect((await post("records", recordsBodies[0], CACHE_SECRET)).status).toBe(401);
	expect((await post("task-cache", taskCacheBodies[0], INGEST_SECRET)).status).toBe(401);
	expect((await post("records", recordsBodies[0], QUERY_SECRET)).status).toBe(401);
	await expect(read("SELECT 1", INGEST_SECRET)).rejects.toThrow(`${QUERY_PATH}?format=json answered HTTP 401`);
});

const repositories = (token = INGEST_SECRET) =>
	fetch(`${origin}/ingest/repositories`, { headers: { authorization: `Bearer ${token}` } });

test("only an ingest token can list repositories", async () => {
	for (const token of [QUERY_SECRET, CACHE_SECRET, "wrong"]) expect((await repositories(token)).status).toBe(401);
	const wrongMethod = await fetch(`${origin}/ingest/repositories`, { method: "POST" });
	expect(wrongMethod.status).toBe(405);
	expect(wrongMethod.headers.get("Allow")).toBe("GET");
	const response = await repositories();
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ repositories: ["kixel-ai/quest"] });
});

test("records and reviews bind the posted name to its admitted ID", async () => {
	const other = "kixel-ai/other";
	await admit(db, other);
	const records = recordsBodies[0];
	const reviews = reviewsBodies[0];
	const wrong = repositoryId(other);
	expect((await post("records", { ...records, repositoryId: wrong }, INGEST_SECRET)).status).toBe(422);
	expect((await post("records", { ...records, repositoryId: wrong, records: [] }, INGEST_SECRET)).status).toBe(422);
	expect((await post("reviews", { ...reviews, repositoryId: wrong }, INGEST_SECRET)).status).toBe(422);
	expect(await read(`SELECT 1 FROM sessions WHERE repository_id = ${wrong}`)).toEqual([]);
	expect(await read(`SELECT 1 FROM breakage_reports WHERE repository_id = ${wrong}`)).toEqual([]);
	expect(await read(`SELECT 1 FROM review_runs WHERE repository_id = ${wrong}`)).toEqual([]);
});

test("revocation after preflight blocks retries and every outcome before inserting any rows", async () => {
	const repository = "kixel-ai/revoked";
	const id = repositoryId(repository);
	await admit(db, repository);
	const records = {
		repositoryId: id,
		records: [{ ...recordsBodies[0].records[0], repository, session: "retry" }],
		breakages: [],
	};
	const reviews = {
		repositoryId: id,
		runs: [{ ...reviewsBodies[2].runs[0], repository }],
		outcomes: [],
	};
	const outcome = { ...reviewsBodies[0].outcomes[0], repository, session: "outside" };
	const mixed = {
		repositoryId: REPOSITORY_ID,
		runs: [{ ...reviewsBodies[2].runs[0], number: 71 }],
		outcomes: [outcome],
	};
	const listing = async () => ((await (await repositories()).json()) as { repositories: string[] }).repositories;
	expect(await listing()).toContain(repository);
	expect((await post("records", records, INGEST_SECRET)).status).toBe(200);
	expect((await post("reviews", reviews, INGEST_SECRET)).status).toBe(200);
	expect((await post("reviews", mixed, INGEST_SECRET)).status).toBe(200);
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: false, at: new Date(NOW).toISOString() },
	]);
	// A refusal of the post's own repository is a 422 naming no outcomes, which the records sender retries with
	// backoff rather than taking for a revoked token as it does a 403.
	const whole = await post("records", records, INGEST_SECRET);
	expect({ status: whole.status, body: await whole.json() }).toEqual({
		status: 422,
		body: { error: expect.stringContaining(repository) },
	});
	const sent = await postIngest(fetch, origin + INGEST.records.path, INGEST_SECRET, records);
	expect({ status: sent.response?.status, refused: sent.refused }).toEqual({ status: 422, refused: undefined });
	expect((await post("reviews", reviews, INGEST_SECRET)).status).toBe(422);
	expect(await listing()).not.toContain(repository);
	// Outcomes on an uncovered repository's rounds are refused alone and named, so the sender posts again without them.
	const refusal = await post("reviews", mixed, INGEST_SECRET);
	expect({ status: refusal.status, outcomes: ((await refusal.json()) as { outcomes: unknown }).outcomes }).toEqual({
		status: 422,
		outcomes: [outcome],
	});
	const foreign = { ...outcome, session: "denied", outcome: "superseded" as const };
	const denied = {
		...mixed,
		runs: [{ ...mixed.runs[0], number: 72 }],
		outcomes: [...reviewsBodies[0].outcomes, foreign],
	};
	const deps = { fetch, now: () => NOW, sleep: async () => {} };
	for (const upload of [denied, { ...denied, runs: [] }]) {
		const error = await sendReviews(`${origin}/ingest`, INGEST_SECRET, deps, upload).catch((e: unknown) => e);
		expect((error as { refused: unknown }).refused).toEqual([foreign]);
	}
	expect(await read("SELECT 1 FROM review_runs WHERE number = 72")).toEqual([]);
	expect(await read("SELECT 1 FROM finding_supersessions WHERE session = 'denied'")).toEqual([]);
	const admitted = { ...denied, outcomes: denied.outcomes.filter((each) => each !== foreign) };
	await sendReviews(`${origin}/ingest`, INGEST_SECRET, deps, admitted);
	expect(await read("SELECT 1 AS stored FROM review_runs WHERE number = 72")).toEqual([{ stored: 1 }]);
	expect(await read("SELECT 1 FROM finding_supersessions WHERE session = 'denied'")).toEqual([]);
});

test("admitting a new holder of a name does not authorize outcomes on a revoked holder's rounds", async () => {
	const repository = "kixel-ai/reused";
	const id = repositoryId(repository);
	await admit(db, repository);
	const review = reviewsBodies[0];
	const upload = {
		repositoryId: id,
		runs: [{ ...review.runs[0], repository }],
		outcomes: [],
	};
	expect((await post("reviews", upload, INGEST_SECRET)).status).toBe(200);
	const at = new Date(NOW).toISOString();
	await insert(db, "repository_names", [{ repository_id: id + 1, name: repository, at, source: "seed" }]);
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: false, at },
		{ repository_id: id + 1, installation: 1, admitted: true, at },
	]);
	const late = {
		repositoryId: REPOSITORY_ID,
		runs: [],
		outcomes: [{ ...reviewsBodies[2].outcomes[0], repository }],
	};
	const refusal = await post("reviews", late, INGEST_SECRET);
	expect({ status: refusal.status, outcomes: ((await refusal.json()) as { outcomes: unknown }).outcomes }).toEqual({
		status: 422,
		outcomes: late.outcomes,
	});
	expect(await read(`SELECT 1 FROM finding_outcomes WHERE repository = '${repository}'`)).toEqual([]);
});

test("pricing gaps survive ingest once per session per reason", async () => {
	const catalogRevision = "0123456789abcdef";
	const base = recordsBodies[0].records[0];
	const model = { ...base.models[0], complete: false };
	const record = {
		...base,
		session: "gaps",
		complete: false,
		catalogRevision,
		models: [
			{ ...model, unpricedCodes: pricingCodes },
			{ ...model, model: "other", unpricedCodes: ["missing_usage"] },
		],
	};
	const upload = (r: unknown) =>
		post("records", { repositoryId: REPOSITORY_ID, records: [r], breakages: [] }, INGEST_SECRET);
	expect((await upload(record)).status).toBe(200);
	expect(await read("SELECT unpriced_codes, catalog_revision FROM v_sessions WHERE session = 'gaps'")).toEqual([
		{ unpriced_codes: pricingCodes, catalog_revision: catalogRevision },
	]);
	for (const unpricedCodes of ["missing_usage", [false], ["bad code"], ["missing_usage", "missing_usage"]])
		expect((await upload({ ...record, models: [{ ...model, unpricedCodes }] })).status).toBe(400);
	expect((await upload({ ...record, catalogRevision: "unknown" })).status).toBe(400);
});

test("Codex empty polls distinguish unmeasured records from measured zero", async () => {
	const base = { ...recordsBodies[0].records[0], harness: "codex" };
	const upload = (records: unknown[]) =>
		post("records", { repositoryId: REPOSITORY_ID, records, breakages: [] }, INGEST_SECRET);
	expect(
		(
			await upload([
				{ ...base, session: "poll-old", emptyPolls: undefined },
				{ ...base, session: "poll-zero", emptyPolls: { turns: 0, tokens: 0 } },
				{ ...base, session: "poll-many", emptyPolls: { turns: 2, tokens: 35 } },
			])
		).status,
	).toBe(200);
	for (const view of ["v_sessions", "v_priced_sessions", "v_sized_sessions"])
		expect(
			await read(
				`SELECT session, toString(empty_poll_turns) AS n, toString(empty_poll_tokens) AS tokens FROM ${view} WHERE session LIKE 'poll-%' ORDER BY session`,
			),
		).toEqual([
			{ session: "poll-many", n: "2", tokens: "35" },
			{ session: "poll-old", n: null, tokens: null },
			{ session: "poll-zero", n: "0", tokens: "0" },
		]);
	for (const emptyPolls of [
		{ turns: 1 },
		{ turns: -1, tokens: 2 },
		{ turns: 0, tokens: 2 },
		{ turns: 1, tokens: 1.5 },
		{ turns: 1, tokens: 2, extra: true },
	])
		expect((await upload([{ ...base, session: "bad-poll", emptyPolls }])).status).toBe(400);
});

test("a hold can be taken over only once its own session's host has found that session gone", async () => {
	const state = mkdtempSync(join(tmpdir(), "quest-holds-"));
	const children: ReturnType<typeof Bun.spawn>[] = [];
	let clock = NOW;
	/** One person's host: its records, ingest token, and running sessions. */
	const host = (name: string, token: string) => {
		const env = { XDG_STATE_HOME: join(state, name), [INGEST_URL]: origin, [INGEST_TOKEN]: token };
		const deps = { env, fetch, now: () => (clock += 1000) };
		return {
			/** Start a session whose process lives until `end`. */
			session(id: string) {
				const child = Bun.spawn(["sleep", "600"]);
				children.push(child);
				return {
					hold: (key: string, options: { handOff?: boolean; shared?: boolean } = {}) =>
						recordHold({ repository: "Kixel-AI/quest", repositoryId: REPOSITORY_ID, number: 70, key }, deps, {
							handOff: options.handOff,
							session: { harness: "claude", session: id, pid: options.shared ? null : child.pid },
						}),
					resume: () => resumeHolds({ harness: "claude", session: id, pid: child.pid }, deps),
					async end() {
						child.kill();
						await child.exited;
					},
				};
			},
			flush: () => flushHolds(deps),
		};
	};
	const end = async (key: string, login: string | null = "Kixelated", viewer = "kixelated") => {
		const token = viewer === "mallory" ? MALLORY_SECRET : INGEST_SECRET;
		const env = { [INGEST_URL]: origin, [INGEST_TOKEN]: token };
		const [found] = await holdEnds(
			{ env, fetch },
			async () => viewer,
		)([{ repositoryId: REPOSITORY_ID, number: 70, key, login }]);
		return "ended" in found! ? `${found.ended.session}@${found.ended.host}` : found!.unknown;
	};
	try {
		const laptop = host("laptop", INGEST_SECRET);
		const desktop = host("desktop", DESKTOP_SECRET);
		const unproven = expect.stringContaining("has not been found gone");

		expect(await end("LE_none")).toContain("no session is recorded");

		// Live, then exited. A starter hold differs only in its key.
		const starter = "5".repeat(40);
		const one = laptop.session("one");
		await one.hold("LE_a");
		await one.hold(starter);
		await laptop.flush();
		expect(await end("LE_a")).toEqual(unproven);
		await one.end();
		expect(await end("LE_a")).toEqual(unproven);
		await laptop.flush();
		expect(await end("LE_a")).toBe("one@laptop");
		expect(await end(starter)).toBe("one@laptop");
		// Taken again under a new event, only the old hold is known to have ended.
		await desktop.session("two").hold("LE_b");
		expect(await end("LE_b")).toEqual(unproven);

		// Resumed in a new process, it is at work again until that one ends too.
		const again = laptop.session("one");
		await again.resume();
		await laptop.flush();
		expect(await end("LE_a")).toEqual(unproven);
		expect(await end(starter)).toEqual(unproven);
		await again.end();
		await laptop.flush();
		expect(await end("LE_a")).toBe("one@laptop");

		// Neither another person's session nor a hold GitHub says another account took, whatever a host posted.
		expect(await end("LE_a", "mallory", "mallory")).toContain("is kixelated's, not yours");
		expect(await end("LE_a", "victim")).toContain("GitHub says victim took it, not you");
		expect(await end("LE_a", null)).toContain("a deleted account");
		const mallory = host("elsewhere", MALLORY_SECRET);
		const forged = mallory.session("one");
		await forged.hold("LE_b");
		await forged.end();
		await mallory.flush();
		expect(await end("LE_b", "kixelated", "mallory")).toContain("GitHub says kixelated took it, not you");
		expect(await end("LE_b")).toContain("is mallory's, not yours");

		// A coordinator hands its token over and exits before its worker starts, then the worker outlives it.
		const coordinator = laptop.session("coordinator");
		const worker = desktop.session("worker");
		await coordinator.hold("LE_c");
		await coordinator.hold("LE_c", { handOff: true });
		await coordinator.end();
		await laptop.flush();
		expect(await end("LE_c")).toEqual(unproven);
		await worker.hold("LE_c");
		await laptop.flush();
		await desktop.flush();
		expect(await end("LE_c")).toEqual(unproven);
		await worker.end();
		await desktop.flush();
		expect(await end("LE_c")).toBe("worker@desktop");

		// A process serving several sessions says nothing of one's end.
		const shared = laptop.session("shared");
		await shared.hold("LE_d", { shared: true });
		await shared.end();
		await laptop.flush();
		expect(await end("LE_d")).toEqual(unproven);
	} finally {
		for (const child of children) child.kill();
		rmSync(state, { recursive: true, force: true });
	}
});
