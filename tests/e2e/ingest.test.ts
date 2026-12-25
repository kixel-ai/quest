import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ciPost as questCiPost } from "@kixel-ai/quest-cli/ci/ci-post";
import { postedLevel } from "@kixel-ai/quest-cli/review/size";
import { reviewedPull } from "@kixel-ai/quest-cli/telemetry/pr-state";
import { heartbeat } from "@kixel-ai/quest-cli/telemetry/send";
import { INGEST, PR_STATE, parsePrStateResponse, parseReviews } from "@kixel-ai/quest-core";
import { CI_AUDIENCE, OIDC_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";

import { ingestTokens, tokenDigests } from "@kixel-ai/quest-server/auth";
import { ACTIONS_HOST } from "@kixel-ai/quest-server/ingest";
import { owners, routes } from "@kixel-ai/quest-server/main";
import { ISSUER, verifier } from "@kixel-ai/quest-server/oidc";
import { type Connection, exec, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { admit, repositoryId } from "@kixel-ai/quest-server/test/seed";

const TOKEN = "laptop-token";
const READER_TOKEN = "reader-token";
const OUTAGE_TOKEN = "outage-token";
const QUEUE_TOKEN = "land-token";
const QUERY_TOKEN = "query-token";
// A static token shaped like a JWT is still a static token.
const DOTTED_TOKEN = "aa.bb.cc";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

const NOW = Date.parse("2030-03-04T12:30:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (n: number) => String(n).padStart(40, "0");

let db: Connection;
let server: ReturnType<typeof Bun.serve>;
let origin: string;
let key: CryptoKeyPair;
let jwksReads = 0;

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	await admit(db, "kixel-ai/quest");
	key = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
	// GitHub's keys, served without the network.
	const github = (async (url: string | URL | Request) => {
		expect(String(url)).toBe(`${ISSUER}/.well-known/jwks`);
		jwksReads++;
		return Response.json({ keys: [{ ...jwk, kid: "k1" }] });
	}) as typeof fetch;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: {
				readonly: clickhouse.reader,
				tokens: tokenDigests(digest(QUERY_TOKEN)),
			},
			ingest: {
				db,
				tokens: ingestTokens(
					`reader:2@reader=${digest(READER_TOKEN)}, error:3@error=${digest(OUTAGE_TOKEN)}, kixelated:1@laptop=${digest(TOKEN)}, kixelated:1@land=${digest(QUEUE_TOKEN)}, kixelated:1@dotted=${digest(DOTTED_TOKEN)}`,
				),
				canPush: async ({ installation, repository, sender }) => {
					expect(installation).toBe(1);
					expect(repository).toBe(QUEST_ID);
					if (sender === 3) throw new Error("GitHub unavailable");
					return sender === 1;
				},
				oidc: { verify: verifier({ fetch: github, now: () => NOW }), owners: owners("Kixel-AI") },
				now: () => NOW,
			},
		}),
	});
	origin = server.url.origin;
});

afterAll(async () => {
	await server?.stop(true);
});

const post = (path: string, body: unknown, token: string | null = TOKEN) =>
	fetch(`${origin}${path}`, {
		method: "POST",
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});

/** Post `body` twice, as a retry would, expecting both to land. */
async function postTwice(path: string, body: unknown, token = TOKEN): Promise<unknown> {
	const first = await post(path, body, token);
	expect(first.status).toBe(200);
	const second = await post(path, body, token);
	expect(second.status).toBe(200);
	return second.json();
}

const select = <T = Record<string, unknown>>(sql: string) => rows<T>(db, sql);

const read = async (sql: string): Promise<Record<string, unknown>[]> => {
	const response = await fetch(`${origin}/api/query?format=json`, {
		method: "POST",
		headers: { Authorization: `Bearer ${QUERY_TOKEN}` },
		body: sql,
	});
	expect(response.status).toBe(200);
	const text = await response.text();
	return text === ""
		? []
		: text
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
};

const record = (fields: Record<string, unknown> = {}) => ({
	harness: "claude",
	session: "s1",
	parent: null,
	repository: "kixel-ai/quest",
	branch: "quest/m0/a",
	quest: "quest/m0/a.md",
	pulls: [7],
	role: "implementing",
	models: [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 10,
			cacheWrite: 20,
			cacheRead: 30,
			output: 40,
			cost: 1.25,
			complete: true,
		},
		{
			model: "claude-haiku-5-5",
			effort: null,
			input: 1,
			cacheWrite: 2,
			cacheRead: 3,
			output: 4,
			cost: 0.25,
			complete: false,
		},
	],
	cost: 1.5,
	complete: false,
	start: iso(NOW - 3_600_000),
	end: iso(NOW - 60_000),
	waits: [{ kind: "pull", start: iso(NOW - 600_000), end: iso(NOW - 300_000), until: "checks:passed" }],
	gated: null,
	shell: null,
	split: null,
	routing: {
		size: "L",
		picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
		arm: "A",
		cohort: "m-writer-effort",
		passed: [],
	},
	rulesVersion: "v0.37.0",
	...fields,
});

/** kixel-ai/quest's ID, as admitted. */
const QUEST_ID = repositoryId("kixel-ai/quest");

test("records land as sessions and breakages under the token's host, and a retry replaces them", async () => {
	const incident = {
		repository: "kixel-ai/quest",
		culprit: null,
		fix: null,
		incident: "https://alerts.example/1",
		found: "canary",
		at: iso(NOW - 120_000),
	};
	expect(
		await postTwice(INGEST.records.path, { repositoryId: QUEST_ID, records: [record()], breakages: [incident] }),
	).toEqual({
		rows: { sessions: 1, breakage_reports: 1 },
	});
	const [session] = await select("SELECT * EXCEPT (ingested_at, raw), raw FROM sessions FINAL");
	expect(await select("SELECT count() AS n FROM sessions FINAL")).toEqual([{ n: 1 }]);
	expect(session).toMatchObject({
		harness: "claude",
		session: "s1",
		repository: "kixel-ai/quest",
		repository_id: QUEST_ID,
		pulls: [7],
		size: "L",
		model: "claude-opus-5-5",
		effort: "high",
		arm: "A",
		cohort: "m-writer-effort",
		rules_version: "v0.37.0",
		breaker_verdict: null,
		input_tokens: 11,
		cache_write_tokens: 22,
		cache_read_tokens: 33,
		output_tokens: 44,
		cost: 1.5,
		complete: false,
		host: "laptop",
		start: "2030-03-04 11:30:00.000",
		waits: [{ kind: "pull", start: "2030-03-04 12:20:00.000", end: "2030-03-04 12:25:00.000", until: "checks:passed" }],
	});
	expect(JSON.parse(session!.raw as string)).toEqual(record());
	expect(await select("SELECT repository, culprit, fix_repository, fix, incident, found FROM v_breakages")).toEqual([
		{
			repository: "kixel-ai/quest",
			culprit: 0,
			fix_repository: "",
			fix: 0,
			incident: "https://alerts.example/1",
			found: "canary",
		},
	]);
	const culprit = { merged: null, tier: null, size: null, writers: [], reviewers: [] };
	// Only a signed merge attributes a fix: a post naming one, or a fix it replaced, lands nothing at all.
	for (const claim of [
		{ ...incident, culprit: { ...culprit, number: 1 }, fix: 3 },
		{ ...incident, incident: "https://alerts.example/2", culprit: { ...culprit, number: 1 }, replaces: 2 },
	]) {
		const refused = await post(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ session: "claim" })],
			breakages: [claim],
		});
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("cannot name a fix");
	}
	expect(await select("SELECT count() AS n FROM breakage_reports FINAL")).toEqual([{ n: 1 }]);
	expect(await select("SELECT count() AS n FROM sessions WHERE session = 'claim'")).toEqual([{ n: 0 }]);
	// An unrouted interactive session leaves its routing columns null.
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "s2", role: "interactive", routing: null })],
		breakages: [],
	});
	expect(await select("SELECT role, size, model, arm FROM v_priced_sessions WHERE session = 's2'")).toEqual([
		{ role: "interactive", size: null, model: null, arm: null },
	]);
});

test("a breaking session lands with its outcome, read back through v_priced_sessions", async () => {
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [
			record({ session: "b1", role: "breaking", breakerVerdict: "reproduced" }),
			record({ session: "b2", role: "breaking", breakerVerdict: "clean" }),
			record({ session: "b3", role: "breaking" }),
		],
		breakages: [],
	});
	expect(
		await select(
			"SELECT session, role, breaker_verdict FROM v_priced_sessions WHERE session LIKE 'b_' ORDER BY session",
		),
	).toEqual([
		{ session: "b1", role: "breaking", breaker_verdict: "reproduced" },
		{ session: "b2", role: "breaking", breaker_verdict: "clean" },
		{ session: "b3", role: "breaking", breaker_verdict: null },
	]);
	const refused = await post(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "b4", breakerVerdict: "clean" })],
		breakages: [],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("breakerVerdict is set on role implementing");
});

test("a writing session's plan-advice draw lands in its routing and reads back as the PR's draw", async () => {
	const routing = (planAdvice: unknown) => ({ ...record().routing, planAdvice });
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "pa1", pulls: [71], routing: routing(false) })],
		breakages: [],
	});
	expect(
		await select(
			`SELECT plan_advice, advice_size FROM ui_writer_pulls WHERE repository_id = ${QUEST_ID} AND number = 71`,
		),
	).toEqual([{ plan_advice: false, advice_size: "L" }]);
	const refused = await post(INGEST.records.path, {
		repositoryId: QUEST_ID,
		records: [record({ session: "pa2", routing: routing("yes") })],
		breakages: [],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("routing.planAdvice is not a boolean");
});

test("per-PR query shares session measurements and keeps historical time unknown", async () => {
	const at = (ms: number) => iso(NOW + ms);
	const interval = (start: number, end: number) => ({ start: at(start), end: at(end) });
	const newer = record({
		session: "benchmark",
		repository: "acme/benchmark",
		pulls: [41, 42],
		...interval(0, 10_000),
		turns: [interval(1000, 7000), interval(6000, 8000), interval(9500, 9800)],
		waits: [
			{ kind: "gate-run", ...interval(2000, 4000), until: null },
			{ kind: "pull", ...interval(3500, 6000), until: "checks:passed" },
			{ kind: "person", ...interval(8500, 9000), until: null },
		],
		gated: [{ command: "just check", ...interval(1900, 4000), admitted: at(2000), cpu: 3000.5 }],
		shell: [
			{ calls: [{ command: "git status", ...interval(6500, 6501) }], cpu: 13, shared: true },
			{ calls: [{ command: "rg", ...interval(6600, 6603) }], cpu: 2, shared: false },
		],
	});
	const historical = record({
		session: "benchmark-old",
		repository: "acme/benchmark",
		pulls: [42],
		...interval(0, 100),
		// Turns whose waits are unknown, as Antigravity's, cannot be called active.
		turns: [interval(0, 40), interval(60, 100)],
		waits: null,
	});
	await admit(db, "acme/benchmark");
	const upload = { repositoryId: repositoryId("acme/benchmark"), records: [newer, historical], breakages: [] };
	expect(await postTwice(INGEST.records.path, upload)).toEqual({
		rows: { sessions: 2, breakage_reports: 0 },
	});
	const result = await select(`SELECT number, input_tokens, active_ms, wait_ms, idle_ms, unknown_ms, observed_cpu_ms,
		sessions_without_turns, sessions_without_waits, waits_by_kind_ms
		FROM v_pr_benchmark WHERE repository = 'acme/benchmark' ORDER BY number`);
	expect(result).toEqual([
		{
			number: 41,
			input_tokens: 5.5,
			active_ms: 1650,
			wait_ms: 2250,
			idle_ms: 500,
			unknown_ms: 600,
			observed_cpu_ms: 1501.25,
			sessions_without_turns: 0,
			sessions_without_waits: 0,
			waits_by_kind_ms: { "gate-run": 1000, pull: 1250, person: 250 },
		},
		{
			number: 42,
			input_tokens: 16.5,
			active_ms: 1650,
			wait_ms: 2250,
			idle_ms: 520,
			unknown_ms: 680,
			observed_cpu_ms: 1501.25,
			sessions_without_turns: 1,
			sessions_without_waits: 1,
			waits_by_kind_ms: { "gate-run": 1000, pull: 1250, person: 250 },
		},
	]);
});

test("only admitted runs require a push decision and a failed lookup writes nothing", async () => {
	const run = {
		repository: "kixel-ai/quest",
		number: 71,
		head: sha(71),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		rounds: [],
		carried: { from: sha(70), reason: "same diff" },
	};
	const body = { repositoryId: QUEST_ID, runs: [run], outcomes: [] };
	const send = (value: unknown) => post(INGEST.reviews.path, value, OUTAGE_TOKEN);
	expect((await send({ ...body, runs: [] })).status).toBe(200);
	expect((await send({ ...body, repositoryId: 1 })).status).toBe(422);
	expect((await send({ ...body, runs: [{ ...run, pushVerified: true }] })).status).toBe(400);
	const response = await send(body);
	expect(response.status).toBe(503);
	expect(response.headers.get("Retry-After")).toBe("60");
	expect(await read("SELECT number FROM v_review_runs WHERE number = 71")).toEqual([]);
	await postTwice(INGEST.reviews.path, body, READER_TOKEN);
	expect(await read("SELECT push_verified FROM v_review_runs WHERE number = 71")).toEqual([{ push_verified: false }]);
});

test("only current writers recover verified decisions scoped to an admitted PR", async () => {
	const get = (token: string, id = QUEST_ID, number = 73, query = "") =>
		fetch(`${origin}/ingest/review-decisions?repositoryId=${id}&number=${number}${query}`, {
			headers: { Authorization: `Bearer ${token}` },
		});
	expect((await get(QUERY_TOKEN)).status).toBe(401);
	expect((await get(READER_TOKEN)).status).toBe(403);
	expect((await get(OUTAGE_TOKEN)).status).toBe(503);
	expect((await get(TOKEN, 1)).status).toBe(403);
	expect((await get(TOKEN, QUEST_ID, 0)).status).toBe(400);
	expect((await get(TOKEN, QUEST_ID, 73, "&unrecorded=0")).status).toBe(400);
	for (const statuses of ["", "a,", "a'b", "a b", "a".repeat(129), Array(101).fill("a").join(",")])
		expect((await get(TOKEN, QUEST_ID, 73, `&statuses=${encodeURIComponent(statuses)}`)).status).toBe(400);
	const decisions = [{ path: "a.ts", start: 1, end: 1, title: "Default", body: "Choose.", seats: ["pick"] }];
	const run = {
		repository: "kixel-ai/quest",
		number: 73,
		head: sha(73),
		base: { ref: "main", sha: sha(1) },
		outcome: "findings accepted",
		rounds: [],
		carried: { from: sha(70), reason: "same diff" },
	};
	const send = (status: string, fields: object, token = TOKEN) =>
		postTwice(
			INGEST.reviews.path,
			{ repositoryId: QUEST_ID, runs: [{ ...run, status, ...fields }], outcomes: [] },
			token,
		);
	for (const fields of [
		{ decisions: [], coveredStatuses: [""] },
		{ decisions: [], coveredStatuses: ["a", "a"] },
		{ coveredStatuses: ["a"] },
	]) {
		const response = await post(INGEST.reviews.path, {
			repositoryId: QUEST_ID,
			runs: [{ ...run, status: "invalid", ...fields }],
			outcomes: [],
		});
		expect(response.status).toBe(400);
		await response.arrayBuffer();
	}
	await send("private", { decisions }, READER_TOKEN);
	await send("old", {});
	await send("propagated", { decisions: [], coveredStatuses: ["propagated-status"] });
	await send("known", { decisions, coveredStatuses: ["known-status"] });
	await send("other", { number: 74, decisions });
	// Existing CLIs omit `unrecorded=1` and never see pre-upload rows.
	const response = await get(TOKEN);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual([
		{ number: 73, head: run.head, status: "propagated", decisions: [], coveredStatuses: ["propagated-status"] },
		{ number: 73, head: run.head, status: "known", decisions, coveredStatuses: ["known-status"] },
	]);
	// Upgraded CLIs pass `unrecorded=1` to also see pre-upload verified rows.
	const withHistorical = await get(TOKEN, QUEST_ID, 73, "&unrecorded=1");
	expect(withHistorical.headers.get("Cache-Control")).toBe("no-store");
	expect(await withHistorical.json()).toEqual([
		{ number: 73, head: run.head, status: "old", decisions: null, coveredStatuses: [] },
		{ number: 73, head: run.head, status: "propagated", decisions: [], coveredStatuses: ["propagated-status"] },
		{ number: 73, head: run.head, status: "known", decisions, coveredStatuses: ["known-status"] },
	]);
	// Named statuses also find the repository's other PRs, for writers only and never an unverified post.
	const named = `&statuses=${["other", "private", "absent", ...Array(97).fill("b".repeat(128))].join(",")}`;
	expect(await (await get(TOKEN, QUEST_ID, 72, named)).json()).toEqual([
		{ number: 74, head: run.head, status: "other", decisions, coveredStatuses: [] },
	]);
	expect(await (await get(TOKEN, QUEST_ID, 73, "&statuses=other")).json()).toHaveLength(3);
	expect((await get(READER_TOKEN, QUEST_ID, 72, named)).status).toBe(403);
	expect((await get(TOKEN, 1, 72, named)).status).toBe(403);
});

test("merge picks are explicit, admitted by name and ID, and replaced in pick order", async () => {
	const path = INGEST.merges.path;
	const pick = { repository: "kixel-ai/quest", number: 7, head: sha(7), mode: "auto_merge", at: iso(NOW) };
	const send = (...picks: unknown[]) => post(path, { repositoryId: QUEST_ID, picks });
	expect((await send({ ...pick, mode: "unknown" })).status).toBe(400);
	expect((await send({ ...pick, repository: "other/repo" })).status).toBe(422);
	expect((await send(pick, { ...pick, repository: "other/repo" })).status).toBe(400);
	expect((await send({ ...pick, mode: "manual", at: iso(NOW + 1), rulesVersion: "v2" })).status).toBe(200);
	expect((await send(pick)).status).toBe(200);
	expect(await read("SELECT mode,rules_version FROM merge_picks WHERE number=7")).toEqual([
		{ mode: "manual", rules_version: "v2" },
	]);
});

describe("hold owners", () => {
	const hold = (key: string, fields: Record<string, unknown> = {}) => ({
		number: 7,
		key,
		harness: "claude",
		session: "a",
		at: iso(NOW),
		goneAt: null,
		...fields,
	});
	const send = (token: string, ...holds: unknown[]) =>
		post(INGEST.holds.path, { repositoryId: QUEST_ID, holds }, token);
	const owners = (prefix: string) =>
		read(`SELECT number, key, session, person, host, gone_at FROM v_hold_owners
			WHERE repository_id = ${QUEST_ID} AND startsWith(key, '${prefix}') ORDER BY key`);
	const owner = (key: string, session: string, host: string, gone_at: string | null = null) => ({
		number: 7,
		key,
		session,
		person: "kixelated",
		host,
		gone_at,
	});

	test("a hold taken, handed off, gone, and taken again reads each key's newest owner", async () => {
		const [label, retaken, starter] = ["cycle-1", "cycle-2", `cycle-${sha(9)}`];
		expect((await send(TOKEN, hold(label), hold(starter))).status).toBe(200);
		expect(await owners("cycle-")).toEqual([owner(starter, "a", "laptop"), owner(label, "a", "laptop")]);
		// The coordinator hands its token to a worker on another host, then ends.
		expect((await send(QUEUE_TOKEN, hold(label, { session: "b", at: iso(NOW + 1000) }))).status).toBe(200);
		expect((await send(TOKEN, hold(label, { goneAt: iso(NOW + 2000) }))).status).toBe(200);
		expect(await owners(label)).toEqual([owner(label, "b", "land")]);
		const gone = hold(label, { session: "b", at: iso(NOW + 1000), goneAt: iso(NOW + 3000) });
		expect((await send(QUEUE_TOKEN, gone)).status).toBe(200);
		expect(await owners(label)).toEqual([owner(label, "b", "land", "2030-03-04 12:30:03.000")]);
		expect((await send(TOKEN, hold(retaken, { at: iso(NOW + 4000) }))).status).toBe(200);
		expect(await owners("cycle-")).toEqual([
			owner(starter, "a", "laptop"),
			owner(label, "b", "land", "2030-03-04 12:30:03.000"),
			owner(retaken, "a", "laptop"),
		]);
	});

	test("posts out of order, retried, settle on the same owner", async () => {
		// `a` takes the hold, hands it to `b` and ends; `b` ends, resumes the hold, and ends again.
		const posts: [string, Record<string, unknown>][] = [
			[TOKEN, {}],
			[TOKEN, { goneAt: iso(NOW + 9000) }],
			[QUEUE_TOKEN, { session: "b", at: iso(NOW + 1000), goneAt: iso(NOW + 2000) }],
			[QUEUE_TOKEN, { session: "b", at: iso(NOW + 3000) }],
		];
		// In order, each session's posts swapped, the two sessions interleaved, and reversed, sorted by key.
		const all = [
			[0, 1, 2, 3],
			[1, 0, 3, 2],
			[2, 0, 3, 1],
			[3, 2, 1, 0],
		];
		for (const order of all)
			for (const i of [...order, order[0]!]) {
				const [token, fields] = posts[i]!;
				expect((await send(token, hold(`order-${order.join("")}`, fields))).status).toBe(200);
			}
		// `b` resumed after it was found gone, so its process is unknown again.
		expect(await owners("order-")).toEqual(all.map((order) => owner(`order-${order.join("")}`, "b", "land")));
	});

	test("only the session's host reports it gone", async () => {
		expect((await send(TOKEN, hold("host-1"))).status).toBe(200);
		const goneAt = iso(NOW + 1000);
		// The refusal lands none of the post.
		const refused = await send(QUEUE_TOKEN, hold("host-2"), hold("host-1", { goneAt }));
		expect(refused.status).toBe(422);
		expect(await refused.text()).toContain("only the host of session a can report it gone");
		expect(await owners("host-")).toEqual([owner("host-1", "a", "laptop")]);
		// One that arrives before the take cannot be told apart yet, but never marks the owner.
		expect((await send(TOKEN, hold("host-3", { goneAt }))).status).toBe(200);
		expect((await send(QUEUE_TOKEN, hold("host-3"))).status).toBe(200);
		expect(await owners("host-3")).toEqual([owner("host-3", "a", "land")]);
	});

	test("malformed, unadmitted, and far-future holds are refused", async () => {
		const status = async (fields: Record<string, unknown>) => (await send(TOKEN, hold("bad", fields))).status;
		expect(await status({ goneAt: undefined })).toBe(400);
		expect(await status({ goneAt: iso(NOW - 1) })).toBe(400);
		expect(await status({ host: "land" })).toBe(400);
		expect(await status({ number: 0 })).toBe(400);
		expect(await status({ at: iso(NOW + 301_000) })).toBe(400);
		expect(await status({ goneAt: iso(NOW + 301_000) })).toBe(400);
		expect((await send(TOKEN)).status).toBe(400);
		const other = await post(INGEST.holds.path, { repositoryId: 999_999, holds: [hold("bad")] });
		expect(other.status).toBe(422);
		expect(await owners("bad")).toEqual([]);
	});
});

test("reviews land as runs, rounds, findings, notes, and outcomes", async () => {
	const finding = (title: string, severity = "high") => ({
		path: "src/a.ts",
		start: 3,
		end: 5,
		severity,
		title,
		body: "why",
	});
	const checkpoint = {
		round: 2,
		locked: true,
		remaining: 0,
		afkUnlocked: true,
		scores: { pick: 6 },
		answered: ["codex:r1:1"],
	};
	const run = {
		repository: "kixel-ai/quest",
		number: 7,
		head: sha(7),
		decisions: [{ path: "src/a.ts", start: 3, end: 5, title: "Choose", body: "Which?", seats: ["pick", "second"] }],
		authorAccess: "read",
		changedRules: true,
		changedGithub: false,
		changedCodeowners: true,
		base: { ref: "main", sha: sha(1) },
		risk: { tier: "medium", reason: "touches the CLI", classified: "low", classifier: null, riskFile: "none" },
		outcome: "findings open",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: "r1",
				round: 2,
				score: 6,
				rationale: "one bug",
				findings: [finding("a bug"), finding("carried forward"), finding("still open")],
				notes: [finding("a nit", "low")],
			},
		],
		level: "M",
	};
	const outcome = {
		repository: "kixel-ai/quest",
		number: 7,
		harness: "codex",
		session: "r1",
		round: 2,
		finding: 1,
		outcome: "fixed",
		reason: "fixed in the next head",
	};
	const superseded = {
		...outcome,
		finding: 2,
		outcome: "superseded",
		reason: "Carried to the next round.",
		carriedTo: { harness: "codex", session: "r1", round: 3, finding: 1 },
	};
	expect(
		await postTwice(INGEST.reviews.path, {
			repositoryId: QUEST_ID,
			runs: [
				{ ...run, outcome: "findings accepted", checkpoint, status: "SC_test" },
				{
					repository: run.repository,
					number: run.number,
					head: sha(9),
					base: { ref: "main", sha: sha(2) },
					outcome: "findings accepted",
					status: "SC_test",
					rounds: [],
					carried: { from: run.head, reason: "trivial change" },
				},
			],
			outcomes: [outcome, superseded],
		}),
	).toEqual({
		rows: {
			review_runs: 2,
			verified_review_runs: 2,
			review_rounds: 1,
			review_findings: 4,
			review_round_orders: 0,
			finding_outcomes: 1,
			finding_supersessions: 1,
		},
	});
	for (const table of ["v_review_runs", "verified_review_runs"]) {
		expect(
			await read(
				`SELECT decisions,author_access,changed_rules,changed_github,changed_codeowners FROM ${table} WHERE number = 7 AND carried_from IS NULL`,
			),
		).toEqual([
			{
				decisions: JSON.stringify(run.decisions),
				author_access: "read",
				changed_rules: true,
				changed_github: false,
				changed_codeowners: true,
			},
		]);
	}
	expect(
		await read(
			"SELECT repository_id, run, tier, classified, level, risk_file, host FROM v_review_runs WHERE number = 7 AND carried_from IS NULL",
		),
	).toEqual([
		{
			repository_id: QUEST_ID,
			run: "codex:r1:2",
			tier: "medium",
			classified: "low",
			level: "M",
			risk_file: "none",
			host: "laptop",
		},
	]);
	expect(
		await read(
			"SELECT head, base_sha, carried_from, checkpoint, review_status, push_verified FROM v_review_runs WHERE number = 7 ORDER BY head",
		),
	).toEqual([
		{
			head: run.head,
			base_sha: run.base.sha,
			carried_from: null,
			checkpoint: JSON.stringify(checkpoint),
			review_status: "SC_test",
			push_verified: true,
		},
		{
			head: sha(9),
			base_sha: sha(2),
			carried_from: run.head,
			checkpoint: null,
			review_status: "SC_test",
			push_verified: true,
		},
	]);
	expect(await select("SELECT repository_id, run, findings, notes, score FROM review_rounds FINAL")).toEqual([
		{ repository_id: QUEST_ID, run: "codex:r1:2", findings: 3, notes: 1, score: 6 },
	]);
	expect(
		await select("SELECT note, finding, title, line_start FROM review_findings FINAL ORDER BY note, finding"),
	).toEqual([
		{ note: false, finding: 1, title: "a bug", line_start: 3 },
		{ note: false, finding: 2, title: "carried forward", line_start: 3 },
		{ note: false, finding: 3, title: "still open", line_start: 3 },
		{ note: true, finding: 1, title: "a nit", line_start: 3 },
	]);
	// A late supersession of the fixed finding, as a replay may send, never replaces its verdict.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [],
		outcomes: [{ ...outcome, outcome: "superseded", reason: "An older checkout carried it." }],
	});
	await exec(db, "OPTIMIZE TABLE finding_supersessions FINAL");
	const effective = (number: number) =>
		select(`SELECT session, round, finding, outcome FROM v_finding_outcomes WHERE number = ${number}
			ORDER BY session, round, finding`);
	expect(await effective(7)).toEqual([
		{ session: "r1", round: 2, finding: 1, outcome: "fixed" },
		{ session: "r1", round: 2, finding: 2, outcome: "superseded" },
		{ session: "r1", round: 2, finding: 3, outcome: "" },
	]);
	// A carried finding names its carrier as a dispute names its round; a supersession naming none stores null.
	expect(
		await select(
			"SELECT finding, carried_round, carried_finding FROM finding_supersessions FINAL WHERE number = 7 ORDER BY finding",
		),
	).toEqual([
		{ finding: 1, carried_round: null, carried_finding: null },
		{ finding: 2, carried_round: "codex:r1:3", carried_finding: 1 },
	]);
	// Only a supersession has a carrier, so a verdict naming one is refused whole.
	const refused = await post(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [],
		outcomes: [{ ...outcome, carriedTo: superseded.carriedTo }],
	});
	expect(refused.status).toBe(400);
	expect(await refused.text()).toContain("carriedTo is set on an outcome other than superseded");
	expect(
		await select(`SELECT countIf(outcome = 'fixed') AS fixed, countIf(outcome IN ('fixed', 'refuted')) AS judged,
			countIf(outcome = '') AS open FROM v_finding_outcomes WHERE number = 7`),
	).toEqual([{ fixed: 1, judged: 1, open: 1 }]);

	// One person's newer ordered session in a seat replaces their older one's open findings, whichever arrives first;
	// another person's, or a round with no order, replaces nothing.
	const seated = (session: string, order: number | undefined, titles: string[]) => ({
		...run,
		number: 8,
		...(order !== undefined && { order }),
		rounds: [{ ...run.rounds[0], session, round: 1, findings: titles.map((title) => finding(title)), notes: [] }],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("newer", 200, ["kept"])],
		outcomes: [],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("older", 100, ["replaced", "fixed"])],
		outcomes: [{ ...outcome, number: 8, session: "older", round: 1, finding: 2 }],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [seated("unordered", undefined, ["open"])],
		outcomes: [],
	});
	// An acceptance gives no order, so neither the older round repeated later nor an unordered one accepted moves.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("unordered", 400, ["open"]), outcome: "findings accepted" }],
		outcomes: [],
	});
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("older", 300, ["replaced", "fixed"]), outcome: "findings accepted" }],
		outcomes: [],
	});
	expect(await read("SELECT DISTINCT checkpoint, review_status FROM v_review_runs WHERE number = 8")).toEqual([
		{ checkpoint: null, review_status: null },
	]);
	expect(await effective(8)).toEqual([
		{ session: "newer", round: 1, finding: 1, outcome: "" },
		{ session: "older", round: 1, finding: 1, outcome: "superseded" },
		{ session: "older", round: 1, finding: 2, outcome: "fixed" },
		{ session: "unordered", round: 1, finding: 1, outcome: "" },
	]);
	const [newer] = await select<Record<string, unknown>>(
		"SELECT * EXCEPT ingested_at FROM review_round_orders FINAL WHERE number = 8 AND session = 'newer'",
	);
	await insert(db, "review_round_orders", [{ ...newer, session: "someone", review_order: 400, github_id: 2 }]);
	expect((await effective(8))[0]).toEqual({ session: "newer", round: 1, finding: 1, outcome: "" });
	// The same round replayed through a Worker backfill names the same GitHub user, at the backfill's century-old
	// version, so it reads once and the older round it replaced stays superseded.
	await insert(db, "review_round_orders", [{ ...newer, ingested_at: "1930-01-01 00:00:00.000" }]);
	expect(await effective(8)).toEqual([
		{ session: "newer", round: 1, finding: 1, outcome: "" },
		{ session: "older", round: 1, finding: 1, outcome: "superseded" },
		{ session: "older", round: 1, finding: 2, outcome: "fixed" },
		{ session: "unordered", round: 1, finding: 1, outcome: "" },
	]);

	// The advisor can accept an earlier revision after dismissing every finding. No deferral names it.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("resolved", 500, ["dismissed"]), outcome: "findings accepted", status: "SC_resolved" }],
		outcomes: [{ ...outcome, number: 8, session: "resolved", round: 1, outcome: "refuted" }],
	});
	expect(await read("SELECT review_order FROM verified_review_runs FINAL WHERE review_status = 'SC_resolved'")).toEqual(
		[{ review_order: 500 }],
	);
	expect((await effective(8)).find((row) => row.session === "newer")).toMatchObject({ outcome: "superseded" });

	// Quoting advisor advice in --accept doesn't make it an advisor acceptance.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [{ ...seated("manual", undefined, ["deferred"]), outcome: "findings accepted", status: "SC_manual" }],
		outcomes: [
			{
				...outcome,
				number: 8,
				session: "manual",
				round: 1,
				outcome: "deferred",
				reason: "Advisor (Accept): benign.",
			},
		],
	});
	expect(
		await read(
			"SELECT review_status, accepted_by FROM v_review_runs WHERE number = 8 AND review_status IS NOT NULL ORDER BY review_status",
		),
	).toEqual([
		{ review_status: "SC_manual", accepted_by: "maintainer" },
		{ review_status: "SC_resolved", accepted_by: "advisor" },
	]);

	// A sender's explicit acceptor wins over the order the fallback infers from.
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [
			{
				...seated("explicit-maintainer", 600, ["deferred"]),
				outcome: "findings accepted",
				acceptedBy: "maintainer",
				status: "SC_explicit_maintainer",
			},
			{
				...seated("explicit-advisor", undefined, ["dismissed"]),
				outcome: "findings accepted",
				acceptedBy: "advisor",
				status: "SC_explicit_advisor",
			},
		],
		outcomes: [],
	});
	expect(
		await read(
			"SELECT review_status, accepted_by FROM v_review_runs WHERE review_status LIKE 'SC_explicit_%' ORDER BY review_status",
		),
	).toEqual([
		{ review_status: "SC_explicit_advisor", accepted_by: "advisor" },
		{ review_status: "SC_explicit_maintainer", accepted_by: "maintainer" },
	]);
});

test("a run's calibration fields and disputes read back through /api/query, its own refutation passing it", async () => {
	const finding = {
		path: "src/b.ts",
		start: 2,
		end: 2,
		severity: "medium",
		title: "Races",
		body: "Two writers race.",
	};
	const note = { path: "src/b.ts", start: null, end: null, severity: "low", title: "Name it", body: "Clearer." };
	const dispute = {
		roundId: "codex:cal:1",
		finding: 1,
		path: finding.path,
		start: finding.start,
		end: finding.end,
		title: finding.title,
		body: finding.body,
		writer: null,
		peer: {
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			session: "peer",
			refutation: "A lock holds.",
		},
		ruling: {
			harness: "claude",
			model: "claude-fable-5-2",
			effort: "high",
			session: "tiebreak",
			verdict: "dismiss",
			irreversible: false,
			closed: true,
			reason: "The lock at src/b.ts:1 serializes them.",
		},
	};
	const round = (harness: string, session: string, score: number, findings: unknown[]) => ({
		harness,
		model: harness === "codex" ? "gpt-5" : "claude-opus-5-5",
		effort: "high",
		seat: harness === "codex" ? "pick" : "second",
		session,
		round: 1,
		score,
		rationale: `Scored ${score}.`,
		findings,
		notes: [note],
	});
	// The run passed with its one finding only because its own post refutes it; nothing of it was stored before.
	const run = {
		repository: "kixel-ai/quest",
		number: 9,
		head: sha(9),
		base: { ref: "main", sha: sha(1) },
		risk: { tier: "medium", reason: "touches the CLI", classified: "medium", classifier: null, riskFile: "none" },
		outcome: "passed",
		rounds: [round("codex", "cal", 8, [finding]), round("claude", "cal2", 9, [])],
		level: "M",
		disputes: [dispute],
		rulesVersion: "quest 2.0.0",
	};
	const refuted = {
		repository: "kixel-ai/quest",
		number: 9,
		harness: "codex",
		session: "cal",
		round: 1,
		finding: 1,
		outcome: "refuted",
		reason: dispute.ruling.reason,
	};
	expect(await select("SELECT count() AS n FROM review_runs FINAL WHERE number = 9")).toEqual([{ n: 0 }]);
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run], outcomes: [refuted] });

	expect(await read("SELECT seats.open_findings AS open FROM verified_review_runs WHERE number = 9")).toEqual([
		{ open: [[], []] },
	]);
	const query = async (sql: string) => {
		const response = await fetch(`${origin}/api/query?format=json`, {
			method: "POST",
			headers: { Authorization: `Bearer ${QUERY_TOKEN}` },
			body: sql,
		});
		expect(response.status).toBe(200);
		return (await response.text())
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	};
	expect(
		await query("SELECT round_id, raising_model, tiebreaker_model FROM ui_tiebreaker_escapes WHERE number = 9"),
	).toEqual([{ round_id: dispute.roundId, raising_model: "gpt-5", tiebreaker_model: dispute.ruling.model }]);
	const [stored] = await query(
		"SELECT level, rules_version, outcome, disputes FROM review_runs FINAL WHERE number = 9",
	);
	expect<Record<string, unknown>>({ ...stored, disputes: JSON.parse(stored!.disputes as string) }).toEqual({
		level: "M",
		rules_version: "quest 2.0.0",
		outcome: "passed",
		disputes: [dispute],
	});
	expect(
		await query(`SELECT JSONExtractString(d, 'ruling', 'verdict') AS verdict, JSONExtractString(d, 'ruling', 'model') AS model,
			JSONExtractString(d, 'peer', 'refutation') AS refutation
			FROM review_runs FINAL ARRAY JOIN JSONExtractArrayRaw(disputes) AS d WHERE number = 9`),
	).toEqual([{ verdict: "dismiss", model: "claude-fable-5-2", refutation: "A lock holds." }]);
	expect(
		await query(
			"SELECT harness, seat, score, findings, notes FROM review_rounds FINAL WHERE number = 9 ORDER BY harness",
		),
	).toEqual([
		{ harness: "claude", seat: "second", score: 9, findings: 0, notes: 1 },
		{ harness: "codex", seat: "pick", score: 8, findings: 1, notes: 1 },
	]);
	expect(
		await query(`SELECT harness, note, title, body FROM review_findings FINAL WHERE number = 9
			ORDER BY harness, note`),
	).toEqual([
		{ harness: "claude", note: true, title: "Name it", body: "Clearer." },
		{ harness: "codex", note: false, title: "Races", body: "Two writers race." },
		{ harness: "codex", note: true, title: "Name it", body: "Clearer." },
	]);
	expect(await query("SELECT finding, outcome, reason FROM v_finding_outcomes WHERE number = 9")).toEqual([
		{ finding: 1, outcome: "refuted", reason: dispute.ruling.reason },
	]);
	expect(
		await select(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'review_runs' AND name LIKE 'escalation%'",
		),
	).toEqual([]);
});

test("a run that did not need its second reviewer names it", async () => {
	const seat = { harness: "codex", model: "gpt-6.3-astra", effort: "medium", seat: "pick", session: "lone" };
	const round = { ...seat, round: 3, score: 9, rationale: "Read it.", findings: [] };
	const opus = { harness: "claude", model: "claude-opus-5-6", effort: "high" };
	const run = {
		repository: "kixel-ai/quest",
		number: 77,
		head: sha(77),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		level: "M",
		disputes: [],
		rounds: [round],
		unneeded: opus,
		rulesVersion: "quest 2.0.0",
	};
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run], outcomes: [] });
	const [stored] = await select<{ unneeded: string }>("SELECT unneeded FROM review_runs FINAL WHERE number = 77");
	expect(JSON.parse(stored!.unneeded)).toEqual(opus);
	// A run that seated its second reviewer cannot say it left that one out.
	const both = { ...run, rounds: [round, { ...round, ...opus, seat: "second" }] };
	expect(() => parseReviews({ repositoryId: QUEST_ID, runs: [both], outcomes: [] })).toThrow(
		"unneeded is set though the second seat ran",
	);
});

test("a carried run lands with no rounds, naming the head it carries, and one with no risk tier with its risk columns empty", async () => {
	const run = {
		repository: "kixel-ai/quest",
		number: 10,
		head: sha(11),
		base: { ref: "main", sha: sha(1) },
		risk: {
			tier: "high",
			reason: `carried from ${sha(10)}`,
			classified: "high",
			classifier: null,
			riskFile: "none",
		},
		outcome: "passed",
		rounds: [],
		rulesVersion: "quest 2.0.0",
		carried: { from: sha(10), reason: "fix a typo" },
	};
	const untiered = {
		repository: "kixel-ai/quest",
		number: 12,
		head: sha(12),
		base: { ref: "main", sha: sha(1) },
		outcome: "passed",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: "r12",
				round: 1,
				score: 9,
				rationale: "ready",
				findings: [],
			},
		],
	};
	await postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [run, untiered], outcomes: [] });
	expect(
		await select("SELECT head, outcome, tier, carried_from, carry_reason FROM review_runs FINAL WHERE number = 10"),
	).toEqual([{ head: sha(11), outcome: "passed", tier: "high", carried_from: sha(10), carry_reason: "fix a typo" }]);
	expect(await select("SELECT count() AS n FROM review_rounds FINAL WHERE number = 10")).toEqual([{ n: 0 }]);
	expect(
		await select(
			"SELECT tier, classified, risk_reason, risk_file, classifier_session FROM review_runs FINAL WHERE number = 12",
		),
	).toEqual([{ tier: "", classified: "", risk_reason: "", risk_file: null, classifier_session: null }]);
});

test("decisions, quota, heartbeats, and queue events land", async () => {
	const decision = {
		repository: "kixel-ai/quest",
		number: 7,
		session: "s1",
		index: 1,
		at: iso(NOW - 60_000),
		title: "split the PR",
		actor: {
			role: "implementing",
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			arm: null,
			cohort: null,
		},
		category: "scope",
		surfaced: true,
		recommended: "split",
		picked: "split",
		answer: "agreed",
		load: { prompts: 2, waiting: 1, answerMs: 5000 },
		rulesVersion: "v1",
	};
	expect(await postTwice(INGEST.decisions.path, { decisions: [decision] })).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT harness, ordinal, answer, prompts, answer_ms, dialog_id FROM decisions FINAL")).toEqual([
		{
			harness: "claude",
			ordinal: 1,
			answer: "agreed",
			prompts: 2,
			answer_ms: 5000,
			dialog_id: null,
		},
	]);
	// A sender naming the prompt stores it; an unasked decision names none, and an empty one is refused.
	expect(
		await postTwice(INGEST.decisions.path, { decisions: [{ ...decision, index: 3, dialogId: "toolu_01" }] }),
	).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT dialog_id FROM decisions FINAL WHERE ordinal = 3")).toEqual([{ dialog_id: "toolu_01" }]);
	// An ad-hoc session's decision lands under the interactive role.
	const interactive = { ...decision, index: 4, actor: { ...decision.actor, role: "interactive" } };
	expect(await postTwice(INGEST.decisions.path, { decisions: [interactive] })).toEqual({ rows: { decisions: 1 } });
	expect(await select("SELECT role FROM decisions FINAL WHERE ordinal = 4")).toEqual([{ role: "interactive" }]);
	expect((await post(INGEST.decisions.path, { decisions: [{ ...decision, dialogId: "" }] })).status).toBe(400);
	const unasked = {
		...decision,
		surfaced: false,
		recommended: null,
		picked: null,
		answer: null,
		load: { prompts: 2, waiting: 1, answerMs: null },
	};
	expect((await post(INGEST.decisions.path, { decisions: [{ ...unasked, dialogId: "toolu_01" }] })).status).toBe(400);
	for (const legacy of [{ outcome: null }, { disputes: [] }, { category: "review-dispute" }]) {
		expect((await post(INGEST.decisions.path, { decisions: [{ ...decision, ...legacy }] })).status).toBe(400);
	}
	expect(
		await select(
			"SELECT name FROM system.columns WHERE database = currentDatabase() AND table = 'decisions' AND name = 'disputes'",
		),
	).toEqual([]);

	const at = NOW / 1000 - 60;
	const quota = {
		host: "what-the-host-says",
		at,
		samples: [{ resource: "core", limit: 5000, used: 10, reset: at + 600 }],
		requests: 42,
	};
	expect(await postTwice(INGEST.quota.path, quota)).toEqual({ rows: { quota_samples: 1, quota_requests: 1 } });
	expect(await select("SELECT person, host, resource, at, used FROM quota_samples FINAL")).toEqual([
		{ person: "kixelated", host: "laptop", resource: "core", at: "2030-03-04 12:29:00", used: 10 },
	]);
	// The count is the clock hour before the sample's.
	expect(await select("SELECT host, hour, requests, partial FROM quota_requests FINAL")).toEqual([
		{ host: "laptop", hour: "2030-03-04 11:00:00", requests: 42, partial: false },
	]);

	const ended = [{ repository: "kixel-ai/quest", harness: "claude", session: "s1" }];
	expect(await postTwice(INGEST.heartbeats.path, { ended })).toEqual({ rows: { heartbeats: 1 } });
	expect(await select("SELECT host, at, ended FROM heartbeats FINAL")).toEqual([
		{
			host: "laptop",
			at: "2030-03-04 12:30:00.000",
			ended: [{ repository: "kixel-ai/quest", harness: "claude", session: "s1" }],
		},
	]);

	const event = {
		repository: "kixel-ai/quest",
		base: "main",
		number: 7,
		candidate: sha(7),
		state: "dropped",
		at: iso(NOW - 1000),
		durationMs: 90_000,
		reason: "checks failed",
		failures: [
			{ workflow: "Queue build", job: "Build", step: "just gate", units: ["test:packages/land", "tsc"] },
			{ workflow: "Queue build", job: "Lint", step: null, units: [] },
		],
	};
	expect(await postTwice(INGEST.queue.path, { repositoryId: 41, events: [event] }, QUEUE_TOKEN)).toEqual({
		rows: { queue_events: 1 },
	});
	expect(await select("SELECT repository_id, state, duration_ms, reason, host FROM queue_events FINAL")).toEqual([
		{ repository_id: 41, state: "dropped", duration_ms: 90000, reason: "checks failed", host: "land" },
	]);
	// Why queue builds fail, counted by unit.
	expect(
		await select(
			"SELECT f.job AS job, f.step AS step, unit FROM queue_events FINAL ARRAY JOIN failures AS f LEFT ARRAY JOIN f.units AS unit ORDER BY job, unit",
		),
	).toEqual([
		{ job: "Build", step: "just gate", unit: "test:packages/land" },
		{ job: "Build", step: "just gate", unit: "tsc" },
		{ job: "Lint", step: null, unit: "" },
	]);
	expect(
		(await post(INGEST.queue.path, { repositoryId: 41, events: [{ ...event, commit: sha(77) }] }, QUEUE_TOKEN)).status,
	).toBe(400);
});

const ciRun = (fields: Record<string, unknown> = {}) => ({
	repository: "kixel-ai/quest",
	runId: 123456789,
	attempt: 2,
	workflow: "release",
	job: "linux",
	event: "push",
	branch: "main",
	commit: sha(9),
	number: null,
	status: "failure",
	startedAt: iso(NOW - 600_000),
	endedAt: iso(NOW - 60_000),
	...fields,
});

const ciPost = (run = ciRun()) => ({
	run,
	// An older sender's per-test results, which the server ignores.
	tests: [
		{
			task: "test",
			crate: "",
			suite: "send",
			test: "retries",
			status: "flaky",
			durationMs: 1200,
			message: "timed out once",
		},
		{ task: "test", crate: "moq", suite: "s", test: "t", status: "passed", durationMs: null, message: "" },
	],
	benchmarks: [{ benchmark: "parse", measure: "latency", unit: "ns", value: 12.5, lower: 11, upper: null }],
});

/** A GitHub Actions token for `claims`, signed with the test's key unless `sign` says otherwise. */
async function jwt(claims: Record<string, unknown>, signer: CryptoKey = key.privateKey, kid = "k1"): Promise<string> {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const signed = `${encode({ alg: "RS256", kid })}.${encode({
		iss: ISSUER,
		aud: CI_AUDIENCE,
		exp: NOW / 1000 + 300,
		nbf: NOW / 1000 - 10,
		repository: "Kixel-AI/Quest",
		repository_owner: "Kixel-AI",
		run_id: "123456789",
		run_attempt: "2",
		event_name: "push",
		ref: "refs/heads/main",
		sha: sha(9),
		...claims,
	})}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(signed));
	return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

test("a CI post lands with an ingest token or its own job's OIDC token", async () => {
	expect(await postTwice(INGEST.ci.path, ciPost(ciRun({ runId: 1 })))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	expect(await postTwice(INGEST.ci.path, ciPost(), await jwt({}))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	// Another job of the same attempt, starting the same millisecond, keeps its own rows.
	expect(await postTwice(INGEST.ci.path, ciPost(ciRun({ runId: 1, job: "macos", status: "success" })))).toEqual({
		rows: { ci_runs: 1, benchmarks: 1 },
	});
	expect(await select("SELECT run_id, attempt, job, status, host FROM ci_runs FINAL ORDER BY run_id, job")).toEqual([
		{ run_id: 1, attempt: 2, job: "linux", status: "failure", host: "laptop" },
		{ run_id: 1, attempt: 2, job: "macos", status: "success", host: "laptop" },
		{ run_id: 123456789, attempt: 2, job: "linux", status: "failure", host: ACTIONS_HOST },
	]);
	expect(await select("SELECT job FROM benchmarks FINAL WHERE run_id = 1 ORDER BY job")).toEqual([
		{ job: "linux" },
		{ job: "macos" },
	]);
	expect(
		await select("SELECT benchmark, value, lower, upper, at FROM benchmarks FINAL WHERE run_id = 123456789"),
	).toEqual([{ benchmark: "parse", value: 12.5, lower: 11, upper: null, at: "2030-03-04 12:20:00.000" }]);
	// GitHub's keys were read once and cached.
	expect(jwksReads).toBe(1);
});

test("an OIDC token posts only its own run, from an allowed owner, to /ingest/ci, and must verify", async () => {
	const refused = async (token: string, status: number, path: string = INGEST.ci.path, body: unknown = ciPost()) => {
		const response = await post(path, body, token);
		expect(response.status).toBe(status);
		return ((await response.json()) as { error: string }).error;
	};
	expect(await refused(await jwt({ run_id: "5" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ run_attempt: "1" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ repository: "kixel-ai/other" }), 403)).toMatch(/not the posted run/);
	// Nor may it relabel its own run as another branch, commit, or event.
	expect(await refused(await jwt({ ref: "refs/heads/feature" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ ref: "refs/pull/7/merge", event_name: "pull_request" }), 403)).toMatch(
		/not the posted run/,
	);
	expect(await refused(await jwt({ sha: sha(8) }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ event_name: "workflow_dispatch" }), 403)).toMatch(/not the posted run/);
	expect(await refused(await jwt({ repository: "evil/quest", repository_owner: "evil" }), 403)).toMatch(/evil/);
	expect(
		await refused(await jwt({}), 401, INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }),
	).toMatch(/not an ingest token/);
	expect(await refused(await jwt({ exp: NOW / 1000 - 120 }), 401)).toMatch(/expired/);
	expect(await refused(await jwt({ nbf: NOW / 1000 + 120 }), 401)).toMatch(/not valid yet/);
	expect(await refused(await jwt({ aud: "elsewhere" }), 401)).toMatch(/audience/);
	// The cache's audience: a token a CI collector receives never writes the cache, nor the reverse.
	expect(await refused(await jwt({ aud: OIDC_AUDIENCE }), 401)).toMatch(/audience/);
	expect(await refused(await jwt({ iss: "https://example.com" }), 401)).toMatch(/not issued/);
	expect(await refused(await jwt({ run_id: 5 }), 401)).toMatch(/lacks/);
	const other = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	expect(await refused(await jwt({}, other.privateKey), 401)).toMatch(/signature/);
	const token = await jwt({});
	const [head, body, signature] = token.split(".");
	const forged = Buffer.from(
		JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), run_id: "1" }),
	);
	expect(await refused(`${head}.${forged.toString("base64url")}.${signature}`, 401)).toMatch(/signature/);
	const none = Buffer.from(JSON.stringify({ alg: "none", kid: "k1" })).toString("base64url");
	expect(await refused(`${none}.${body}.${signature}`, 401)).toMatch(/RS256/);
	// An unknown key id is not a refetch per request.
	const unknown = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k2" })).toString("base64url");
	expect(await refused(`${unknown}.${body}.${signature}`, 502)).toMatch(/retry later/);
	expect(jwksReads).toBe(1);
});

test("refuses missing or wrong tokens, other methods, malformed or oversized bodies, and values no column holds", async () => {
	const status = async (path: string, body: unknown, token: string | null = TOKEN) =>
		(await post(path, body, token)).status;
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, null)).toBe(401);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, "wrong")).toBe(401);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, QUERY_TOKEN)).toBe(
		401,
	);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, DOTTED_TOKEN)).toBe(
		200,
	);
	expect(await status(INGEST.ci.path, ciPost(ciRun({ runId: 3 })), DOTTED_TOKEN)).toBe(200);
	expect(
		(await fetch(`${origin}${INGEST.records.path}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status,
	).toBe(405);
	expect(await status("/ingest/elsewhere", {})).toBe(404);
	expect(await status(INGEST.records.path, "{")).toBe(400);
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ role: "napping" })],
			breakages: [],
		}),
	).toBe(400);
	expect(await status(INGEST.quota.path, "x".repeat(INGEST.quota.limit + 1))).toBe(413);
	// Each parser takes these, but no column could hold them.
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ pulls: [2 ** 32] })],
			breakages: [],
		}),
	).toBe(400);
	const fractional = record({ models: [{ ...record().models[0], input: 1.5 }] });
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [fractional], breakages: [] })).toBe(400);
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ start: "2400-01-01T00:00:00Z", end: "2400-01-01T00:00:01Z" })],
			breakages: [],
		}),
	).toBe(400);
	expect(await status(INGEST.ci.path, ciPost(ciRun({ attempt: 0 })))).toBe(400);
});

test("ingest token lists name each holder by GitHub login, user ID, and host", () => {
	const hex = digest("a");
	expect(ingestTokens(` alice:7@laptop=${hex} ,bob:8@ci-1.lan=${digest("b")}`).map((t) => t.sender)).toEqual([
		{ person: "alice", githubId: 7, host: "laptop" },
		{ person: "bob", githubId: 8, host: "ci-1.lan" },
	]);
	expect(() => ingestTokens("")).toThrow(/no ingest tokens/);
	expect(() => ingestTokens(`laptop=${hex}`)).toThrow(/login:githubId@host/);
	// The user ID is required, since it is what names the holder beside the Worker's posts.
	expect(() => ingestTokens(`alice@laptop=${hex}`)).toThrow(/login:githubId@host/);
	expect(() => ingestTokens(`alice:0@laptop=${hex}`)).toThrow(/login:githubId@host/);
	expect(() => ingestTokens(`alice:7@laptop=${hex.toUpperCase()}`)).toThrow(/hex/);
	// A holder may hold its old and new token while one replaces the other.
	expect(ingestTokens(`alice:7@laptop=${hex},alice:7@laptop=${digest("b")}`)).toHaveLength(2);
	expect(() => ingestTokens(`alice:7@laptop=${hex},bob:8@ci=${hex}`)).toThrow(/digest/);
	expect(owners(" Kixel-AI, moq-dev ")).toEqual(["kixel-ai", "moq-dev"]);
	expect(() => owners("not/an-owner")).toThrow(/owner/);
});

test("the CLI heartbeat reaches ClickHouse using the configured ingest credential", async () => {
	const state = mkdtempSync(join(tmpdir(), "quest-beat-"));
	try {
		const deps = {
			env: { XDG_STATE_HOME: state, QUEST_INGEST_URL: origin, QUEST_INGEST_TOKEN: DOTTED_TOKEN },
			now: () => NOW,
			fetch,
		};
		expect(await heartbeat(deps)).toEqual([{ endpoint: origin + INGEST.heartbeats.path, ended: 0 }]);
		expect(await select("SELECT host FROM heartbeats FINAL WHERE host = 'dotted'")).toEqual([{ host: "dotted" }]);
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});

test("quest ci post lands a job's reports through the server, with its OIDC token or the queue runner's token", async () => {
	const report = mkdtempSync(join(tmpdir(), "quest-ci-post-"));
	try {
		const write = (name: string, text: string) => {
			mkdirSync(dirname(join(report, name)), { recursive: true });
			writeFileSync(join(report, name), text);
		};
		write(
			"test/moq/junit.xml",
			'<testsuites><testsuite name="moq"><testcase classname="send" name="retries" time="1.2"><flakyFailure/></testcase>' +
				'<testcase classname="send" name="breaks"><failure message="boom"/></testcase>' +
				'<testcase classname="send" name="later"><skipped/></testcase></testsuite></testsuites>',
		);
		write(
			"bench/metrics.json",
			JSON.stringify({
				units: { latency: "ns" },
				samples: [
					{ metrics: { decode: { latency: { value: 7, upper_value: 8 } } } },
					{ commit: sha(1), metrics: { decode: { latency: { value: 70 } } } },
				],
			}),
		);
		const actions = {
			GITHUB_REPOSITORY: "Kixel-AI/Quest",
			GITHUB_RUN_ID: "555",
			GITHUB_WORKFLOW: "Platform",
			GITHUB_EVENT_NAME: "push",
			GITHUB_REF: "refs/heads/main",
			GITHUB_SHA: sha(9),
			QUEST_INGEST_URL: origin,
		};
		const options = {
			report,
			status: "failure" as const,
			startedAt: iso(NOW - 600_000),
			endedAt: null,
			job: "windows-X64",
		};
		const githubToken = (async (url: string, init: RequestInit) =>
			url.startsWith("https://token.actions.example/")
				? Response.json({ value: await jwt({ run_id: "555", run_attempt: "1" }) })
				: fetch(url, init)) as (url: string, init: RequestInit) => Promise<Response>;
		expect(
			await questCiPost(options, {
				env: {
					...actions,
					GITHUB_RUN_ATTEMPT: "1",
					ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/",
					ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
				},
				fetch: githubToken,
				now: () => NOW,
			}),
		).toBe("posted kixel-ai/quest run 555 attempt 1 job windows-X64 (failure): 1 benchmark points");
		// A second attempt, posted by the queue runner's static token.
		await questCiPost(
			{ ...options, status: "success" },
			{
				env: { ...actions, GITHUB_RUN_ATTEMPT: "2", QUEST_INGEST_TOKEN: QUEUE_TOKEN },
				fetch: (url, init) => fetch(url, init),
				now: () => NOW,
			},
		);
		expect(
			await select(
				"SELECT attempt, workflow, job, status, host FROM ci_runs FINAL WHERE run_id = 555 ORDER BY attempt",
			),
		).toEqual([
			{ attempt: 1, workflow: "Platform", job: "windows-X64", status: "failure", host: ACTIONS_HOST },
			{ attempt: 2, workflow: "Platform", job: "windows-X64", status: "success", host: "land" },
		]);
		expect(
			await select("SELECT attempt, benchmark, value, upper FROM benchmarks FINAL WHERE run_id = 555 ORDER BY attempt"),
		).toEqual([
			{ attempt: 1, benchmark: "decode", value: 7, upper: 8 },
			{ attempt: 2, benchmark: "decode", value: 7, upper: 8 },
		]);
	} finally {
		rmSync(report, { recursive: true, force: true });
	}
});

test("a non-writer cannot replace the verified run or its moved-head carry", async () => {
	const repository = "kixel-ai/quest";
	const number = 72;
	const base = { ref: "main", sha: sha(1) };
	const checkpoint = {
		round: 4,
		locked: true,
		remaining: 0,
		afkUnlocked: false,
		scores: { pick: 6 },
		answered: ["codex:earlier:1"],
	};
	const round = {
		harness: "codex",
		model: "gpt-5",
		effort: "high",
		seat: "pick",
		session: "verified",
		round: 1,
		score: 6,
		rationale: "blocking",
		findings: [{ path: "a", start: 1, end: 1, title: "bug", severity: "high" }],
	};
	const upload = (status: string, score: number) => {
		const fields = { repository, number, base, status, outcome: "findings accepted" };
		return {
			repositoryId: QUEST_ID,
			outcomes: [],
			runs: [
				{
					...fields,
					head: sha(72),
					level: status === "SC_reader" ? "XL" : "M",
					checkpoint,
					rounds: [{ ...round, score }],
				},
				{ ...fields, head: sha(73), rounds: [], carried: { from: sha(72), reason: "same diff" } },
			],
		};
	};
	const verified = () =>
		read(`SELECT head, review_status, seats.score AS scores, seats.open_high_findings AS highs,
		toUInt32(review_order) AS ord FROM verified_review_runs WHERE repository_id = ${QUEST_ID} AND number = 72 ORDER BY head, outcome DESC`);
	await postTwice(INGEST.reviews.path, upload("SC_reader", 1), READER_TOKEN);
	expect(await verified()).toEqual([]);
	const original = {
		repositoryId: QUEST_ID,
		outcomes: [],
		runs: [
			{
				repository,
				number,
				base,
				head: sha(72),
				level: "L",
				outcome: "findings open",
				order: 55,
				rounds: [round, { ...round, session: "shadow", seat: "shadow" }],
			},
		],
	};
	await postTwice(INGEST.reviews.path, original);
	const attempts = async () => {
		const request = { pulls: [{ repositoryId: QUEST_ID, number }] };
		const answer = await fetch(`${origin}${PR_STATE.path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(request),
		});
		const response = parsePrStateResponse(await answer.json(), request);
		return response.progress[0]!.attempts;
	};
	const finding = {
		turn: "codex:verified:1",
		finding: 1,
		severity: "high" as const,
		file: "a",
		line: 1,
		title: "bug",
		body: "",
		open: true,
		outcome: null,
		reason: null,
		carriedTo: null,
	};
	const seat = { id: "codex:verified:1", seat: "pick" as const, score: 6, open: true };
	expect(await attempts()).toEqual([{ level: "L", handBack: false, seats: [{ ...seat, findings: [finding] }] }]);
	const outcome = { repository, number, harness: "codex", session: "verified", round: 1, finding: 1 };
	const carriedTo = { harness: "codex", session: "verified", round: 2, finding: 3 };
	const post = (fields: object) =>
		postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs: [], outcomes: [{ ...outcome, ...fields }] });
	await post({ outcome: "superseded", reason: "Still holds.", carriedTo });
	expect((await attempts())[0]!.seats[0]!.findings).toEqual([
		{ ...finding, outcome: "superseded", reason: "Still holds.", carriedTo: "codex:verified:2#3" },
	]);
	await post({ outcome: "refuted", reason: "Guarded." });
	expect((await attempts())[0]!.seats[0]!.findings).toEqual([{ ...finding, outcome: "refuted", reason: "Guarded." }]);
	await postTwice(INGEST.reviews.path, upload("SC_writer", 6));
	const expected = [
		{ head: sha(72), review_status: null, scores: [6], highs: [[1]], ord: 55 },
		{ head: sha(72), review_status: "SC_writer", scores: [6], highs: [[1]], ord: null },
		{ head: sha(73), review_status: "SC_writer", scores: [], highs: [], ord: null },
	];
	expect(await verified()).toEqual(expected);
	await postTwice(INGEST.reviews.path, upload("SC_reader", 1), READER_TOKEN);
	expect(await read("SELECT DISTINCT push_verified, review_status FROM v_review_runs WHERE number = 72")).toEqual([
		{ push_verified: false, review_status: "SC_reader" },
	]);
	expect(await verified()).toEqual(expected);
	// The highest level a writer reviewed the PR at, by its ID whatever its name, and never a reader's.
	const warnings: string[] = [];
	const level = async (pull: { repositoryId: number; number: number }, token = TOKEN) => {
		const env = { QUEST_INGEST_URL: origin, QUEST_INGEST_TOKEN: token };
		return postedLevel(await reviewedPull(pull, { env, fetch, warn: (line) => warnings.push(line) }));
	};
	expect(await level({ repositoryId: QUEST_ID, number })).toBe("L");
	expect(await level({ repositoryId: QUEST_ID, number: 7200 })).toBeNull();
	expect(warnings).toEqual([]);
	// A repository Kixel Quest does not serve, and one the token's holder cannot push to.
	expect(await level({ repositoryId: 1, number })).toBeNull();
	expect(await level({ repositoryId: QUEST_ID, number }, READER_TOKEN)).toBeNull();
	expect(warnings).toEqual(Array(2).fill(expect.stringContaining("HTTP 403")));
	await postTwice(INGEST.reviews.path, upload("SC_retry", 6));
	expect(await attempts()).toHaveLength(3);
});

test("a posted pass on a writer's PR replays until a later run leaves a finding open", async () => {
	const repository = "kixel-ai/quest";
	const digests = { diffDigest: "d".repeat(64), rulesDigest: "e".repeat(64) };
	const decisions = [{ path: "a", start: 1, end: 1, title: "Choice", body: "Why.", seats: ["pick"] }];
	const run = (number: number, order: number, fields: object = {}) => ({
		repository,
		number,
		head: sha(order),
		base: { ref: "main", sha: sha(1) },
		level: "M",
		outcome: "passed",
		order,
		status: `SC_${number}_${order}`,
		authorAccess: "write",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: `replay${number}-${order}`,
				round: 1,
				score: 9,
				rationale: "clean",
				findings: [] as object[],
			},
		],
		...fields,
	});
	const upload = (...runs: object[]) => postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs, outcomes: [] });
	const replays = async () => {
		const request = { pulls: [173, 174, 175, 176].map((number) => ({ repositoryId: QUEST_ID, number })) };
		const answer = await fetch(`${origin}${PR_STATE.path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(request),
		});
		return parsePrStateResponse(await answer.json(), request).progress.map(({ replay }) => replay);
	};
	await upload(
		run(173, 10, { ...digests, askFirst: ["pivot"], decisions }),
		run(174, 10, { ...digests, askFirst: [], authorAccess: "read" }),
		// As a `quest` from before digests posts it.
		run(175, 10),
		// Its reviewers never judged the gates, which must not read as none tripped.
		run(176, 10, digests),
	);
	const stored = `SELECT number, diff_digest, rules_digest, ask_first FROM verified_review_runs FINAL
		WHERE repository_id = ${QUEST_ID} AND number IN (173, 175, 176) ORDER BY number`;
	expect(await read(stored)).toEqual([
		{ number: 173, diff_digest: digests.diffDigest, rules_digest: digests.rulesDigest, ask_first: ["pivot"] },
		{ number: 175, diff_digest: null, rules_digest: null, ask_first: [] },
		{ number: 176, diff_digest: null, rules_digest: null, ask_first: [] },
	]);
	expect<unknown>(await replays()).toEqual([
		{ head: sha(10), mergeBase: sha(1), baseRef: "main", level: "M", ...digests, decisions, askFirst: ["pivot"] },
		null,
		null,
		null,
	]);
	const reopened = run(173, 11, { ...digests, outcome: "findings open" });
	reopened.rounds[0]!.findings = [{ path: "a", start: 1, end: 1, title: "bug", severity: "medium" }];
	await upload(reopened);
	expect(await replays()).toEqual([null, null, null, null]);
});

test("session ingest merges legacy, concurrent and mixed assignments without changing scalar arms", async () => {
	const legacy = { "m-writer-effort": "A" };
	const concurrent = { "review-shift": "nominal", breaker: "control" };
	const routing = record().routing;
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [
			record({ session: "exp1", pulls: [81] }),
			record({
				session: "exp2",
				pulls: [82],
				routing: { ...routing, arm: null, cohort: null, experiments: concurrent },
			}),
			record({ session: "exp3", pulls: [83], routing: { ...routing, experiments: concurrent } }),
		],
	});
	for (const source of ["sessions FINAL", "v_sessions", "v_priced_sessions", "ui_writer_pulls"]) {
		const writer = source === "ui_writer_pulls";
		expect(
			await select(
				`SELECT arm,cohort,experiments FROM ${source} WHERE ${writer ? "number IN (81,82,83) ORDER BY number" : "session IN ('exp1','exp2','exp3') ORDER BY session"}`,
			),
		).toEqual([
			{ arm: "A", cohort: routing.cohort, experiments: legacy },
			{ arm: null, cohort: null, experiments: concurrent },
			{ arm: "A", cohort: routing.cohort, experiments: { ...legacy, ...concurrent } },
		]);
	}
});

test("parallel agy advisors starting in the same second retain each PR's spend", async () => {
	const advisor = (session: string, pull: number, cost: number, minutes: number) =>
		record({
			harness: "agy",
			session,
			role: "advising",
			pulls: [pull],
			branch: `fix/${pull}`,
			quest: null,
			routing: null,
			waits: [],
			models: [{ ...record().models[0], model: "gemini-4-neon", cost }],
			cost,
			complete: true,
			end: iso(NOW - minutes * 60_000),
		});
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [advisor("parallel-a", 91, 2, 10), advisor("parallel-b", 92, 5, 5)],
	});
	expect(await select("SELECT number, cost FROM v_pr_cost WHERE number IN (91, 92) ORDER BY number")).toEqual([
		{ number: 91, cost: 2 },
		{ number: 92, cost: 5 },
	]);
});

test("Claude resumes that rewrite a transcript collapse, while forks with their own start add", async () => {
	const hour = 60 * 60_000;
	const row = (session: string, pull: number, cost: number, started: number, ended: number) =>
		record({
			harness: "claude",
			session,
			pulls: [pull],
			start: iso(NOW - started * hour),
			end: iso(NOW - ended * hour),
			cost,
			models: [{ ...record().models[0], cost }],
		});
	await postTwice(INGEST.records.path, {
		repositoryId: QUEST_ID,
		breakages: [],
		records: [
			// The role a session records does not follow it to its new ID.
			{ ...row("rewrite-a", 94, 2, 8, 7), role: "coordinating" as const },
			{ ...row("rewrite-b", 94, 5, 8, 6), role: "interactive" as const },
			row("source", 95, 2, 9, 5),
			row("fork", 95, 3, 5, 4),
		],
	});
	expect(await select("SELECT number, cost FROM v_pr_cost WHERE number IN (94, 95) ORDER BY number")).toEqual([
		{ number: 94, cost: 5 },
		{ number: 95, cost: 5 },
	]);
	expect(await select("SELECT session, role FROM v_sessions WHERE session LIKE 'rewrite-%'")).toEqual([
		{ session: "rewrite-b", role: "coordinating" },
	]);
});

// Last, since its rounds would otherwise show up in earlier whole-table reads.
test("review-decisions?unrecorded=1 only adds non-open runs without recorded decisions", async () => {
	const decisions = [{ path: "a.ts", start: 1, end: 1, title: "Default", body: "Choose.", seats: ["pick"] }];
	const run = { repository: "kixel-ai/quest", number: 75, head: sha(75), base: { ref: "main", sha: sha(1) } };
	const open = (session: string) => ({
		outcome: "findings open",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session,
				round: 1,
				score: 6,
				rationale: "bug",
				findings: [{ path: "a.ts", start: 1, end: 1, severity: "high", title: "Bug", body: "Fix." }],
				notes: [],
			},
		],
	});
	const carried = { outcome: "findings accepted", rounds: [], carried: { from: sha(70), reason: "same diff" } };
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [
			{ ...run, ...carried, status: "old" },
			{ ...run, ...open("open-75"), status: "open", decisions, coveredStatuses: ["open-status"] },
			{ ...run, ...open("open-old-75"), status: "open-old" },
		],
		outcomes: [],
	});
	const get = async (query: string) => {
		const response = await fetch(`${origin}/ingest/review-decisions?repositoryId=${QUEST_ID}&number=75${query}`, {
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(await get("")).toEqual([
		{ number: 75, head: run.head, status: "open", decisions, coveredStatuses: ["open-status"] },
	]);
	expect(await get("&unrecorded=1")).toEqual([
		{ number: 75, head: run.head, status: "old", decisions: null, coveredStatuses: [] },
		{ number: 75, head: run.head, status: "open", decisions, coveredStatuses: ["open-status"] },
	]);
});
