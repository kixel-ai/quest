// Who may write: every endpoint storing rows for a repository takes them only from someone who can push to it.

import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushHolds, recordHold } from "@kixel-ai/quest-cli/pr/hold-owners";
import { flushReviews, queueMerge, queueReview } from "@kixel-ai/quest-cli/review/queue";
import { INGEST, INGEST_REPOSITORIES } from "@kixel-ai/quest-protocol/ingest";
import { exec, insert } from "@kixel-ai/quest-server/shared/clickhouse";
import { admit, repositoryId } from "@kixel-ai/quest-server/test/seed";
import { canonical as ci } from "@kixel-ai/quest-server/test/wire/ci";
import { canonical as decisions } from "@kixel-ai/quest-server/test/wire/decisions";
import {
	DOWN,
	ingestServer,
	iso,
	LOCKED,
	NOW,
	OUTAGE_TOKEN,
	QUERY_TOKEN,
	QUEST_ID,
	READER_TOKEN,
	record,
	sha,
	TOKEN,
} from "./server";

const server = ingestServer();
const { post, select } = server;

const repository = "kixel-ai/quest";
const run = {
	repository,
	number: 5,
	head: sha(5),
	base: { ref: "main", sha: sha(1) },
	outcome: "passed" as const,
	rounds: [],
	carried: { from: sha(4), reason: "same diff" },
};
const outcome = {
	repository,
	number: 5,
	harness: "codex" as const,
	session: "r1",
	round: 1,
	finding: 1,
	outcome: "fixed" as const,
	reason: "Fixed.",
};
const pick = { repository, number: 5, head: sha(5), mode: "auto_merge" as const, at: iso(NOW) };
const event = {
	repository,
	base: "main",
	number: 5,
	candidate: sha(5),
	state: "queued",
	at: iso(NOW),
	durationMs: null,
	reason: null,
};
const uploads: [keyof typeof INGEST, string, object][] = [
	["reviews", "review_runs", { runs: [run], outcomes: [] }],
	["reviews", "finding_outcomes", { runs: [], outcomes: [outcome] }],
	["holds", "holds", { holds: [{ number: 5, key: "k", harness: "claude", session: "a", at: iso(NOW), goneAt: null }] }],
	["records", "sessions", { records: [record()], breakages: [] }],
	["merges", "merge_picks", { picks: [pick] }],
	["queue", "queue_events", { events: [event] }],
];

test.each(uploads)("%s takes %s only from a writer", async (kind, table, fields) => {
	const stored = async () => Number((await select<{ n: string }>(`SELECT count() AS n FROM ${table} FINAL`))[0]!.n);
	const send = (token: string, repositoryId = QUEST_ID) => post(INGEST[kind].path, { repositoryId, ...fields }, token);
	const before = await stored();
	const refused = await send(READER_TOKEN);
	// The whole post is refused, so its sender drops it.
	expect({ status: refused.status, body: await refused.json() }).toEqual({
		status: 422,
		body: { error: expect.stringContaining("for you to push to") },
	});
	const down = await send(OUTAGE_TOKEN);
	expect([down.status, down.headers.get("Retry-After")]).toEqual([503, "60"]);
	expect((await send(TOKEN, 1)).status).toBe(422);
	expect(await stored()).toBe(before);
	expect((await send(TOKEN)).status).toBe(200);
	expect(await stored()).toBe(before + 1);
});

const decision = decisions[0].decisions[0]!;

test.each(["ci", "decisions"] as const)(
	"%s checks the posted name and the ingest token holder before inserting",
	async (kind) => {
		const send = (name: string, token = TOKEN) =>
			post(
				INGEST[kind].path,
				kind === "ci"
					? { ...ci[0], run: { ...ci[0].run, repository: name } }
					: { decisions: [{ ...decision, repository: name }] },
				token,
			);
		const tables = kind === "ci" ? ["ci_runs", "ci_stages", "benchmarks"] : ["decisions"];
		expect((await send("kixel-ai/absent")).status).toBe(422);
		expect((await send(LOCKED)).status).toBe(422);
		expect((await send(repository, READER_TOKEN)).status).toBe(422);
		const down = await send(repository, OUTAGE_TOKEN);
		expect([down.status, down.headers.get("Retry-After")]).toEqual([503, "60"]);

		// The original ID is still admitted and writable, but a different repository now holds the name.
		const taken = `kixel-ai/taken-${kind}`;
		await admit(server.db, taken);
		await insert(server.db, "repository_names", [
			{ repository_id: repositoryId(taken) + 1, name: taken, at: iso(NOW), source: "seed" },
		]);
		expect((await send(taken)).status).toBe(422);
		for (const table of tables) expect(await select(`SELECT repository FROM ${table}`)).toEqual([]);
		expect((await send(repository)).status).toBe(200);
		for (const table of tables) expect(await select(`SELECT repository FROM ${table}`)).toEqual([{ repository }]);
	},
);

test("one non-writable repository refuses the entire decision batch", async () => {
	const first = { ...decision, session: "mixed" };
	const response = await post(INGEST.decisions.path, { decisions: [first, { ...first, repository: LOCKED }] });
	expect(response.status).toBe(422);
	expect(await select("SELECT repository FROM decisions WHERE session = 'mixed'")).toEqual([]);
});

test("a refusal never says whether the App admits the repository", async () => {
	const refusal = async (name: string) =>
		(await post(INGEST.queue.path, { repositoryId: 1, events: [{ ...event, repository: name }] })).text();
	expect(await refusal(LOCKED)).toBe((await refusal("kixel-ai/absent")).replace("kixel-ai/absent", LOCKED));
});

test("outcomes on a repository their sender cannot push to are refused alone", async () => {
	const locked = { ...outcome, repository: LOCKED };
	const body = (outcomes: object[]) => ({
		repositoryId: QUEST_ID,
		runs: [{ ...run, number: 6 }],
		outcomes,
	});
	const partial = await post(INGEST.reviews.path, body([outcome, locked]));
	expect({ status: partial.status, body: await partial.json() }).toEqual({
		status: 422,
		body: { error: expect.stringContaining(LOCKED), outcomes: [locked] },
	});
	expect(await select("SELECT 1 FROM review_runs WHERE number = 6")).toEqual([]);
	expect((await post(INGEST.reviews.path, body([outcome]))).status).toBe(200);
});

test("the repository list names only those its caller can push to, and says when GitHub could not finish it", async () => {
	const list = (token: string) =>
		fetch(server.origin + INGEST_REPOSITORIES, { headers: { Authorization: `Bearer ${token}` } });
	// One repository GitHub cannot answer for hides no other, and is never named.
	expect(await (await list(TOKEN)).json()).toEqual({ repositories: [repository], incomplete: true });
	expect(await (await list(READER_TOKEN)).json()).toEqual({ repositories: [], incomplete: true });
	await exec(server.db, `ALTER TABLE app_repositories DELETE WHERE repository_id = ${repositoryId(DOWN)}`, {
		mutations_sync: "1",
	});
	expect(await (await list(READER_TOKEN)).json()).toEqual({ repositories: [] });
	expect((await list(QUERY_TOKEN)).status).toBe(401);
});

test("a flush posts a review without the outcomes its sender cannot push, then drops them", async () => {
	const home = mkdtempSync(join(tmpdir(), "quest-writers-"));
	try {
		// Left out of the list, or still on it when access ends after it was read.
		for (const [number, listed] of [
			[8, [repository]],
			[9, [repository, LOCKED]],
		] as const) {
			const env = {
				QUEST_INGEST_URL: server.origin,
				QUEST_INGEST_TOKEN: TOKEN,
				HOME: home,
				XDG_STATE_HOME: join(home, "state"),
				XDG_CONFIG_HOME: join(home, "config"),
			};
			const deps = {
				env,
				now: () => NOW,
				fetch: (async (input: string, init?: RequestInit) =>
					input.endsWith(INGEST_REPOSITORIES)
						? Response.json({ repositories: listed })
						: fetch(input, init)) as typeof fetch,
			};
			const review = {
				repositoryId: QUEST_ID,
				runs: [{ ...run, number }],
				outcomes: [
					{ ...outcome, number },
					{ ...outcome, number, repository: LOCKED },
				],
			};
			expect(await queueReview(review, false, { ...deps, warn: () => {}, queued: () => {} })).toBeNull();
			expect(await flushReviews(deps)).toEqual([expect.stringContaining(`takes none on ${LOCKED}`)]);
			expect(await flushReviews(deps)).toEqual([]);
			expect(await select(`SELECT repository FROM finding_outcomes FINAL WHERE number = ${number}`)).toEqual([
				{ repository },
			]);
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a flush drops what a non-writer queued, and keeps it while GitHub cannot say", async () => {
	const home = mkdtempSync(join(tmpdir(), "quest-writers-"));
	try {
		// Refused when the list leaves the repository out, and when access ends after it was read.
		for (const [token, kept] of [
			[READER_TOKEN, false],
			[OUTAGE_TOKEN, true],
		] as const)
			for (const listed of [false, true]) {
				const dir = join(home, `${token}-${listed}`);
				const env = {
					QUEST_INGEST_URL: server.origin,
					QUEST_INGEST_TOKEN: token,
					HOME: dir,
					XDG_STATE_HOME: join(dir, "state"),
					XDG_CONFIG_HOME: join(dir, "config"),
				};
				const answered: number[] = [];
				const deps = {
					env,
					now: () => NOW,
					fetch: (async (input: string, init?: RequestInit) => {
						if (listed && input.endsWith(INGEST_REPOSITORIES)) return Response.json({ repositories: [repository] });
						const response = await fetch(input, init);
						answered.push(response.status);
						return response;
					}) as typeof fetch,
				};
				expect(queueMerge(env, QUEST_ID, pick)).toBe(true);
				const review = { repositoryId: QUEST_ID, runs: [run], outcomes: [outcome] };
				expect(await queueReview(review, false, { ...deps, warn: () => {}, queued: () => {} })).toBeNull();
				const hold = { repository, repositoryId: QUEST_ID, number: 5, key: "k" };
				await recordHold(hold, deps, { session: { harness: "claude", session: "a", pid: null } });
				await flushReviews(deps).catch(() => {});
				await flushHolds(deps).catch(() => {});
				const left = readdirSync(join(dir, "state"), { recursive: true, encoding: "utf8" }).filter(
					// A hold refused by a post is set aside in `quarantine/`, never sent again.
					(path) => /(?:reviews|hold)/.test(path) && !path.includes("quarantine") && path.endsWith(".json"),
				);
				expect({ token, listed, left: left.length }).toEqual({ token, listed, left: kept ? 3 : 0 });
				expect(new Set(answered)).toEqual(new Set([listed ? (kept ? 503 : 422) : 200]));
			}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
