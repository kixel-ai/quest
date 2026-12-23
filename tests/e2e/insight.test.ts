// Three PRs from their senders' posts to the numbers the maintainer reads. Records, reviews, landings and GitHub's
// deliveries go through the real routes, then the curated views and the dashboard's Models, Spend and Quality reads
// must agree on who wrote and reviewed each PR, what it cost with its later fix, and what escaped. Dated from now, since
// the dashboard windows on the wall clock.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";

import { QUERY_TOKEN, query, SERVER_URL } from "@kixel-ai/quest-cli/telemetry/query";
import { ingestTokens, queueSenders, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { ENDED_WRITER } from "@kixel-ai/quest-server/test/fixture";
import { DAY, iso, sha } from "@kixel-ai/quest-server/test/seed";
import { CANONICAL, REPOSITORY_ID } from "@kixel-ai/quest-server/test/wire";
import { type Endpoint, PATHS } from "@kixel-ai/quest-server/wire";

const NOW = Date.now();
const REPOSITORY = "kixel-ai/quest";
const OPUS = { harness: "claude", model: "claude-opus-5-6", effort: "medium" } as const;
const ASTRA = { harness: "codex", model: "gpt-6.3-astra", effort: "medium" } as const;
const SONNET = { harness: "claude", model: "claude-sonnet-5-6", effort: "high" } as const;
const EXPERIMENT = ENDED_WRITER;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	const { db, reader } = await sharedClickHouse();
	const at = "2000-01-01T00:00:00Z";
	await insert(db, "repository_names", [{ repository_id: REPOSITORY_ID, name: REPOSITORY, at, source: "seed" }]);
	await insert(db, "app_repositories", [{ repository_id: REPOSITORY_ID, installation: 1, admitted: true, at }]);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: reader, tokens: tokenDigests(digest("query")) },
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:1@laptop=${digest("ingest")}`),
				queueSenders: queueSenders("kixelated@laptop"),
				canPush: async () => true,
				oidc: null,
				now: Date.now,
			},
			webhook: {
				db,
				secret: "secret",
				seed: async () => {},
				resolve: async () => null,
				culprits: () => {},
				tagCommit: async () => sha(0),
				onRef: async () => {},
			},
			verifyAccess: async () => "user@example.com",
		}),
	});
	await post();
});

afterAll(async () => {
	await server?.stop(true);
});

async function ingest(endpoint: Endpoint, body: unknown) {
	const response = await fetch(new URL(PATHS[endpoint], server.url), {
		method: "POST",
		headers: { authorization: "Bearer ingest", "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect({ endpoint, status: response.status, body: await response.text() }).toMatchObject({ endpoint, status: 200 });
}

/** One session on `number`, priced at `cost` on the entry its routing picked. */
function record(
	session: string,
	number: number,
	role: "implementing" | "iterating" | "reviewing",
	seat: typeof OPUS | typeof ASTRA | typeof SONNET,
	cost: number,
	at: number,
	arm: string | null = null,
) {
	const { harness, model, effort } = seat;
	const usage = { input: 10, cacheWrite: 0, cacheRead: 0, output: 10, complete: true };
	return {
		...CANONICAL.records[1].records[0],
		harness,
		session,
		branch: `quest/m1/${number}`,
		quest: `quest/m1/${number}.md`,
		pulls: [number],
		role,
		models: [{ model, effort, ...usage, cost }],
		cost,
		complete: true,
		start: iso(at),
		end: iso(at + 60_000),
		shell: null,
		routing: {
			size: "M",
			picked: seat,
			arm,
			cohort: arm && EXPERIMENT,
			...(arm && { experiments: { [EXPERIMENT]: arm } }),
			passed: [],
		},
	};
}

/** GitHub's delivery of `number` closing, merged unless the queue landed its commit and `merged` is false. */
async function close(number: number, opened: number, closed: number, { merged = true, causedBy = "" } = {}) {
	const repo = { id: REPOSITORY_ID, full_name: REPOSITORY };
	const bytes = JSON.stringify({
		action: "closed",
		pull_request: {
			number,
			title: `PR ${number}`,
			state: "closed",
			draft: false,
			head: { ref: `quest/m1/${number}`, sha: sha(number), repo },
			base: { ref: "main", repo: { default_branch: "main" } },
			user: { login: "kixelated" },
			body: `## Models\n\nSize: M\n${causedBy}`,
			created_at: iso(opened),
			updated_at: iso(closed),
			merged_at: merged ? iso(closed) : null,
			closed_at: iso(closed),
		},
		repository: repo,
		sender: { login: "kixelated" },
	});
	const response = await fetch(new URL("/webhooks/github", server.url), {
		method: "POST",
		headers: {
			"x-github-delivery": `close-${number}`,
			"x-github-event": "pull_request",
			"x-hub-signature-256": `sha256=${createHmac("sha256", "secret").update(bytes).digest("hex")}`,
		},
		body: bytes,
	});
	expect(response.status).toBe(204);
}

/**
 * PR 7 landed ten days ago and PR 8 six, each written by its own model; the queue landed PR 8's commit, so GitHub shows
 * it closed. PR 9 opened five days ago to fix both. A Codex seat reviewed PR 7 twice, raising a finding in the first
 * round alone, which an iterate started without routing fixed.
 */
async function post() {
	// PR 7's writer also ran a helper model and a sub-agent, neither of which counts as a writer.
	const written = record("w7", 7, "implementing", OPUS, 2, NOW - 11 * DAY, "A");
	const helper = { ...written.models[0]!, model: "claude-haiku-5-5", effort: null, cost: 0 };
	await ingest("records", {
		repositoryId: REPOSITORY_ID,
		records: [
			{ ...written, models: [helper, ...written.models] },
			{ ...written, session: "sub", parent: "w7", models: [helper], cost: 0, routing: null },
			record("r7", 7, "reviewing", ASTRA, 1, NOW - 10.5 * DAY),
			record("w8", 8, "implementing", ASTRA, 3, NOW - 7 * DAY, "B"),
			{ ...record("i7", 7, "iterating", SONNET, 1, NOW - 10.2 * DAY), routing: null },
			record("w9", 9, "implementing", OPUS, 4, NOW - 5 * DAY, "A"),
		],
		breakages: [],
	});
	const run = CANONICAL.reviews[2].runs[0];
	const round = (n: number, findings: object[]) => ({
		...ASTRA,
		seat: "pick",
		session: "r7",
		round: n,
		score: n === 1 ? 6 : 9,
		rationale: "Reviewed.",
		findings,
	});
	const finding = { path: "a.ts", start: 1, end: 2, severity: "medium", title: "A gap" };
	const { carried: _, ...reviewed } = run;
	await ingest("reviews", {
		repositoryId: REPOSITORY_ID,
		runs: [
			{ ...reviewed, head: sha(70), outcome: "findings open", rounds: [round(1, [finding])] },
			{ ...reviewed, head: sha(7), outcome: "passed", rounds: [round(2, [])] },
		],
		outcomes: [],
	});
	const landed = { 7: NOW - 10 * DAY, 8: NOW - 6 * DAY, 9: NOW - 4 * DAY };
	await ingest("queue", {
		repositoryId: REPOSITORY_ID,
		events: Object.entries(landed).map(([number, at]) => ({
			...CANONICAL.queue[1].events[0],
			number: Number(number),
			candidate: sha(number),
			at: iso(at),
		})),
	});
	await close(7, NOW - 11 * DAY, landed[7]);
	await close(8, NOW - 7 * DAY, landed[8], { merged: false });
	const causes = [7, 8].map(
		(n) =>
			`- [${REPOSITORY}#${n}](https://github.com/${REPOSITORY}/pull/${n}) - broke (found by person; severity high)`,
	);
	await close(9, NOW - 5 * DAY, landed[9], { causedBy: `\n## Caused by\n\n${causes.join("\n")}\n` });
}

/** Rows `sql` returns through `quest query`. */
async function select(sql: string) {
	const env = { [SERVER_URL]: server.url.origin, [QUERY_TOKEN]: "query" };
	const text = await query(sql, "json", { env, fetch });
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as unknown);
}

/** What the browser reads from `path`. */
async function site<T>(path: string): Promise<T> {
	const response = await fetch(new URL(path, server.url));
	expect({ path, status: response.status }).toEqual({ path, status: 200 });
	return (await response.json()) as T;
}
type Row = Record<string, unknown>;
const page = async (name: string) => (await site<{ data: Record<string, Row[]> }>(`/dashboard/models/${name}`)).data;

const cell = (role: string, { model, effort }: typeof OPUS | typeof ASTRA) => ({ size: "M", role, model, effort });
const REVIEWED = { rounds_per_pull: 2, first_round_findings_per_pull: 1 };
const UNREVIEWED = { rounds_per_pull: null, first_round_findings_per_pull: null };

test("the curated views join each PR's routing, reviews, cost, fix and escape", async () => {
	expect(
		await select(
			"SELECT number, model, effort, arm, cohort FROM v_session_pulls WHERE role = 'implementing' AND model IS NOT NULL ORDER BY number",
		),
	).toEqual([
		{ number: 7, model: OPUS.model, effort: "medium", arm: "A", cohort: EXPERIMENT },
		{ number: 8, model: ASTRA.model, effort: "medium", arm: "B", cohort: EXPERIMENT },
		{ number: 9, model: OPUS.model, effort: "medium", arm: "A", cohort: EXPERIMENT },
	]);
	expect(
		await select("SELECT number, session, round, model, score, findings FROM v_review_rounds ORDER BY round"),
	).toEqual([
		{ number: 7, session: "r7", round: 1, model: ASTRA.model, score: 6, findings: 1 },
		{ number: 7, session: "r7", round: 2, model: ASTRA.model, score: 9, findings: 0 },
	]);
	// The fix's $4 splits evenly between the two PRs it repaired.
	expect(
		await select(
			"SELECT number, size, writing_cost, iterate_cost, review_cost, fixes, fix_cost, total_cost FROM v_pr_cost ORDER BY number",
		),
	).toEqual([
		{
			number: 7,
			size: "M",
			writing_cost: 2,
			iterate_cost: 1,
			review_cost: 1,
			fixes: 1,
			fix_cost: 2,
			total_cost: 6,
		},
		{
			number: 8,
			size: "M",
			writing_cost: 3,
			iterate_cost: 0,
			review_cost: 0,
			fixes: 1,
			fix_cost: 2,
			total_cost: 5,
		},
		{
			number: 9,
			size: "M",
			writing_cost: 4,
			iterate_cost: 0,
			review_cost: 0,
			fixes: 0,
			fix_cost: 0,
			total_cost: 4,
		},
	]);
	expect(
		await select(
			`SELECT culprit, fix, found, severity, arraySort(session_writers) AS session_writers, round_reviewers, days_to_find
			FROM v_escaped_bugs ORDER BY culprit`,
		),
	).toEqual([
		{
			culprit: 7,
			fix: 9,
			found: "person",
			severity: "high",
			session_writers: [OPUS, SONNET],
			round_reviewers: [ASTRA],
			days_to_find: 5,
		},
		{
			culprit: 8,
			fix: 9,
			found: "person",
			severity: "high",
			session_writers: [ASTRA],
			round_reviewers: [],
			days_to_find: 1,
		},
	]);
	// Only PR 7 has had its seven days.
	expect(
		await select(
			`SELECT size, role, model, effort, sessions, cost, pulls, rounds_per_pull, first_round_findings_per_pull,
				merged_7d, escaped_7d
			FROM v_model_cells ORDER BY role, model`,
		),
	).toEqual([
		{ ...cell("implementing", OPUS), sessions: 2, cost: 6, pulls: 2, ...REVIEWED, merged_7d: 1, escaped_7d: 1 },
		{ ...cell("implementing", ASTRA), sessions: 1, cost: 3, pulls: 1, ...UNREVIEWED, merged_7d: 0, escaped_7d: 0 },
		{ ...cell("reviewing", ASTRA), sessions: 1, cost: 1, pulls: 1, ...REVIEWED, merged_7d: 1, escaped_7d: 1 },
	]);
});

test("the Models reads show each cell and experiment arm", async () => {
	const { rows } = await site<{ rows: Row[] }>("/reports/models");
	expect(rows).toHaveLength(3);
	expect(rows).toEqual(
		expect.arrayContaining(
			[
				{ ...cell("implementing", OPUS), sessions: 2, spend_usd: 6, ...REVIEWED, escape_pct: 100 },
				{ ...cell("implementing", ASTRA), sessions: 1, spend_usd: 3, ...UNREVIEWED, escape_pct: null },
				{ ...cell("reviewing", ASTRA), sessions: 1, spend_usd: 1, ...REVIEWED, escape_pct: 100 },
			].map((row) => expect.objectContaining(row)),
		),
	);
	// Each arm's cost includes its PRs' share of later fixes.
	const { experiments } = await page("health");
	expect(experiments!.filter((row) => row.cohort === EXPERIMENT)).toMatchObject([
		{ arm: "A", prs: 2, per_pr_usd: 5, writers: ["claude-opus-5-6 medium ×2"] },
		{ arm: "B", prs: 1, per_pr_usd: 5, writers: ["gpt-6.3-astra medium ×1"] },
	]);
});

test("the Spend reads show each model's spend and each recent landing's cost with its fix", async () => {
	const { shifts, costs } = await page("spend");
	const spent = (model: string) =>
		shifts!.filter((row) => row.m === model).reduce((total, row) => total + Number(row.a), 0);
	expect({ opus: spent(OPUS.model), astra: spent(ASTRA.model) }).toEqual({ opus: 6, astra: 4 });
	// PR 7 landed before the week it covers.
	expect(costs).toEqual([
		{ r: REPOSITORY, n: 8, t: "PR 8", a: 3, f: 2, c: 5, ok: true },
		{ r: REPOSITORY, n: 9, t: "PR 9", a: 4, f: 0, c: 4, ok: true },
	]);
});

test("the Quality reads count both escapes, their finder and the merges beside them", async () => {
	const { escapesByRepo, escapesTrend } = await page("quality");
	expect(escapesByRepo).toEqual([
		{ r: REPOSITORY, e7: 2, m7: 2, e_prior: 0, m_prior: 1, people: 2, checks: 0, reviewers: 0 },
	]);
	expect(escapesTrend!.filter((row) => row.people !== 0)).toEqual([
		{ x: iso(NOW - 5 * DAY).slice(0, 10), people: 2, checks: 0, reviewers: 0, other: 0 },
	]);
});
