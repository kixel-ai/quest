// `POST /ingest/pr-state` against ClickHouse: who may ask, and what it answers of holds, writers and progress.

import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { REVIEW_DECISIONS } from "@kixel-ai/quest-protocol/ingest";
import { PR_STATE, type PrStateRequest, parsePrStateResponse } from "@kixel-ai/quest-protocol/pr-state";

import { ingestTokens, tokenDigests } from "../src/auth";
import { routes } from "../src/main";
import { type Connection, insert } from "../src/shared/clickhouse";
import type { PushCheck } from "../src/shared/github";
import { AllAppsExhaustedError } from "../src/shared/read-token-pool";
import { sharedClickHouse } from "./clickhouse";
import { admit, finding, iso, repositoryId, reviewRun, round, session, sha } from "./seed";

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const NOW = Date.parse("2030-03-04T12:00:00Z");
const OPEN = "acme/open";
const LOCKED = "acme/locked";
const DOWN = "acme/down";
const SPENT = "acme/spent";
const spent = repositoryId(SPENT);
const [open, locked, down] = [OPEN, LOCKED, DOWN].map(repositoryId) as [number, number, number];

let db: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;
const checks: PushCheck[] = [];
/** Holds each access check open. */
let gate: (() => Promise<void>) | undefined;

beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
	await admit(db, OPEN, LOCKED, DOWN, SPENT);
});
beforeEach(() => {
	// The clock is frozen. Each case needs its own request and writer-check budgets.
	checks.length = 0;
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: reader, tokens: tokenDigests(digest("query")) },
			ingest: {
				db,
				tokens: ingestTokens(`Ada:1@desk=${digest("ada")},bob:2@tower=${digest("bob")}`),
				oidc: null,
				now: () => NOW,
				canPush: async (check) => {
					checks.push(check);
					await gate?.();
					if (check.repository === down) throw new Error("GitHub unavailable");
					if (check.repository === spent) throw new AllAppsExhaustedError(NOW + 180_000);
					return check.repository === open;
				},
			},
		}),
	});
});
afterEach(async () => {
	await server?.stop(true);
});

const post = (body: unknown, token = "ada", method = "POST") =>
	fetch(new URL(PR_STATE.path, server.url), {
		method,
		headers: { authorization: `Bearer ${token}` },
		...(method === "POST" && { body: typeof body === "string" ? body : JSON.stringify(body) }),
	});

async function ask(request: PrStateRequest, token = "ada") {
	const response = await post(request, token);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return parsePrStateResponse(await response.json(), request);
}

const pull = (number: number, id = open) => ({ repositoryId: id, number });

test("only an ingest token whose holder can push to every repository named is answered", async () => {
	const pulls = [pull(1)];
	expect((await post({ pulls }, "query")).status).toBe(401);
	expect((await post(null, "ada", "GET")).status).toBe(405);
	for (const body of ["{", {}, { pulls: Array(101).fill(pull(1)) }, { pulls, viewer: "bob" }])
		expect((await post(body)).status).toBe(400);
	expect((await post(" ".repeat(PR_STATE.limit + 1))).status).toBe(413);
	// One uncovered repository refuses the batch before GitHub is asked about any.
	expect((await post({ pulls: [pull(1), pull(1, 99)] })).status).toBe(403);
	expect(checks).toEqual([]);
	expect((await post({ pulls, holds: [{ ...pull(1, locked), key: "k" }] })).status).toBe(403);
	expect((await post({ pulls: [pull(1), pull(1, down)] })).status).toBe(503);
	// A refusal for good wins over an outage.
	expect((await post({ pulls: [pull(1, down), pull(1, locked)] })).status).toBe(403);
	checks.length = 0;
	expect(await ask({ pulls: [pull(1), pull(1), pull(2)] })).toMatchObject({
		writers: Array(3).fill({ models: [], arm: null, cohort: null }),
		progress: Array(3).fill({ attempts: [], skipped: false, replay: null }),
	});
	// Allow a cached grant, once per repository.
	expect(checks).toEqual([
		{ installation: 1, repository: open, repositoryName: OPEN, sender: 1, now: NOW, fresh: false },
	]);
});

test("writer checks refuse a denial with 403 even when another repository runs out of REST quota", async () => {
	expect((await post({ pulls: [pull(1), pull(1, spent)] })).status).toBe(503);
	expect((await post({ pulls: [pull(1, spent), pull(1, locked)] })).status).toBe(403);
	const decisions = (id: number) =>
		fetch(new URL(`${REVIEW_DECISIONS}?repositoryId=${id}&number=1`, server.url), {
			headers: { authorization: "Bearer ada" },
		});
	expect((await decisions(spent)).status).toBe(503);
	expect((await decisions(locked)).status).toBe(403);
});

test("a request names up to 25 repositories, whose access is checked eight at a time", async () => {
	const names = Array.from({ length: 26 }, (_, i) => `acme/many-${i}`);
	await admit(db, ...names);
	const pulls = names.map((name) => pull(1, repositoryId(name)));
	expect((await post({ pulls })).status).toBe(400);
	expect(checks).toEqual([]);
	let most = 0;
	let running = 0;
	const full = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	gate = async () => {
		most = Math.max(most, ++running);
		if (running === 8) full.resolve();
		await release.promise;
		running--;
	};
	try {
		// Two requests share the one bound.
		const answers = [post({ pulls: pulls.slice(1) }), post({ pulls: pulls.slice(1) }, "bob")];
		await full.promise;
		release.resolve();
		for (const answer of answers) expect((await answer).status).toBe(403);
	} finally {
		gate = undefined;
	}
	expect(checks).toHaveLength(50);
	expect(most).toBe(8);
});

test("a hold is proven ended only to the person whose token recorded it", async () => {
	const hold = (key: string, fields: object = {}) => ({
		repository_id: open,
		number: 3,
		key,
		harness: "claude",
		session: "a",
		person: "ada",
		host: "desk",
		at: iso(NOW),
		gone_at: null,
		...fields,
	});
	await insert(db, "holds", [
		hold("alive"),
		hold("gone", { gone_at: iso(NOW + 1000) }),
		hold("elsewhere", { gone_at: iso(NOW), repository_id: locked }),
	]);
	const holds = ["missing", "gone", "alive", "elsewhere"].map((key) => ({ ...pull(3), key }));
	const owner = { harness: "claude", session: "a", person: "ada", host: "desk" };
	expect((await ask({ holds })).holds).toEqual([
		{ state: "unrecorded" },
		{ state: "ended", owner, goneAt: "2030-03-04T12:00:01Z" },
		{ state: "unknown", owner },
		{ state: "unrecorded" },
	]);
	expect((await ask({ holds }, "bob")).holds[1]).toEqual({ state: "foreign", owner });
});

test("writers sum each session's share by model and take the earliest armed session's arm", async () => {
	const models = (...spent: [string | null, number][]) =>
		spent.map(([model, cost]) => ({
			model,
			effort: "high",
			input: 0,
			cacheWrite: 0,
			cacheRead: 0,
			output: 0,
			cost,
			complete: true,
		}));
	const row = (name: string, day: number, fields: object) =>
		session({
			repository: OPEN,
			session: name,
			pulls: [10],
			start: iso(NOW + day),
			end: iso(NOW + day + 1),
			...fields,
		});
	await insert(db, "sessions", [
		row("first", 1, { models: models(["small", 1], [null, 9]) }),
		row("armed", 2, { arm: "B", cohort: "trial", models: models(["big", 6]), pulls: [10, 11, 12] }),
		row("later", 3, { arm: "A", cohort: "trial", models: models(["small", 2]), role: "iterating" }),
		row("reviewer", 4, { models: models(["reviewer", 50]), role: "reviewing" }),
		row("elsewhere", 5, { models: models(["other", 50]), repository: LOCKED, repository_id: locked }),
	]);
	const { writers } = await ask({ pulls: [pull(11), pull(10), pull(10)] });
	const ten = {
		models: [
			{ model: "small", cost: 3 },
			{ model: "big", cost: 2 },
		],
		arm: "B" as const,
		cohort: "trial",
	};
	expect(writers).toEqual([{ models: [{ model: "big", cost: 2 }], arm: "B", cohort: "trial" }, ten, ten]);
});

const seat = (name: string, fields: object = {}) => ({
	seat: "pick",
	harness: "codex",
	session: name,
	round: 1,
	score: 6,
	open_findings: [1],
	open_high_findings: [],
	...fields,
});
const verified = (number: number, order: number, fields: object = {}) => ({
	repository_id: open,
	repository: OPEN,
	number,
	head: sha(order),
	base_sha: sha(0),
	run: `codex:r${order}:1`,
	outcome: "findings open",
	level: "M",
	checkpoint: null,
	seats: [seat(`r${order}`)],
	disputes: "[]",
	sender: 1,
	review_order: order,
	review_status: `SC_${number}_${order}`,
	...fields,
});

test("progress reads verified runs in order, with their rulings, and says when unproven ones were skipped", async () => {
	const dispute = (roundId: string, finding: number, ruling: object | null) => ({ roundId, finding, ruling });
	await insert(db, "verified_review_runs", [
		verified(20, 2, {
			outcome: "findings accepted",
			level: "XXL",
			seats: [seat("second", { seat: "second" }), seat("r2")],
		}),
		verified(20, 1),
		// A maintainer's acceptance has no order, so it comes last.
		verified(20, 3, { review_order: null, outcome: "findings accepted", level: "L" }),
		// Carried, and another PR's.
		verified(20, 4, { carried_from: sha(1) }),
		verified(21, 5, {
			seats: [seat("r5", { open_findings: [1, 2], open_high_findings: [2] })],
			disputes: JSON.stringify([
				dispute("codex:r5:1", 1, { irreversible: false, closed: true }),
				dispute("codex:r5:1", 2, null),
			]),
		}),
		verified(21, 6, {
			seats: [seat("r6", { open_high_findings: [1] })],
			disputes: JSON.stringify([dispute("codex:r6:1", 1, { irreversible: false })]),
		}),
		verified(21, 7, { disputes: JSON.stringify([dispute("codex:r7:1", 1, { irreversible: false, closed: true })]) }),
	]);
	await insert(db, "review_runs", [reviewRun({ repository: OPEN, number: 22, run: "old" })]);
	const { progress } = await ask({ pulls: [pull(22), pull(20), pull(21)] });
	expect(progress[0]).toEqual({ attempts: [], skipped: true, replay: null });
	expect(progress[1]).toMatchObject({
		skipped: false,
		attempts: [
			{ level: "M", handBack: false, ordered: true, seats: [{ id: "codex:r1:1", open: true }] },
			{
				level: "XL",
				handBack: false,
				seats: [
					{ id: "codex:r2:1", seat: "pick", open: false },
					{ id: "codex:second:1", seat: "second" },
				],
			},
			{ level: "L", handBack: false, ordered: false, seats: [{ id: "codex:r3:1", open: false }] },
		],
	});
	expect(progress[2]).toMatchObject({
		attempts: [
			// The peer's refutation closed one finding, and nobody ruled on the other.
			{ handBack: false, seats: [{ open: true, findings: [{ open: false }, { open: true }] }] },
			// A ruling left a high finding open.
			{ handBack: true, seats: [{ open: true }] },
			// Held with nothing open.
			{ handBack: true, seats: [{ open: false }] },
		],
	});
});

test("a replay is the latest pass on a writer's PR that no later run left findings open after", async () => {
	const [diff_digest, rules_digest] = ["d".repeat(64), "e".repeat(64)];
	const clean = (order: number) => [seat(`p${order}`, { open_findings: [] })];
	const pass = (number: number, order: number, fields: object = {}) =>
		verified(number, order, {
			outcome: "passed",
			base_ref: "main",
			author_access: "write",
			seats: clean(order),
			diff_digest,
			rules_digest,
			...fields,
		});
	const decisions = [{ path: "a.ts", start: 1, end: 1, title: "Choice", body: "Why.", seats: ["pick"] }];
	const cases: [string, Record<string, unknown>[], number | null][] = [
		["the newest pass", [pass(40, 2), pass(40, 1)], 2],
		["a fixed finding", [verified(41, 1), pass(41, 2)], 2],
		["a later open finding", [pass(42, 1), verified(42, 2)], null],
		["a later accepted finding", [pass(43, 1), verified(43, 2, { outcome: "findings accepted" })], null],
		["a later hold with no finding open", [pass(44, 1), verified(44, 2, { seats: clean(2) })], null],
		["a contributor's PR", [pass(45, 1, { author_access: "read" })], null],
		["unknown access", [pass(46, 1, { author_access: null })], null],
		["no diff digest", [pass(47, 1, { diff_digest: null })], null],
		["no rules digest", [pass(48, 1, { rules_digest: null })], null],
		["a pass with a finding open", [pass(49, 1, { seats: [seat("p1")] })], null],
		["another PR's", [pass(50, 1, { repository_id: locked })], null],
		// A carry holds no review of its own, so it neither replays nor voids the pass it carries.
		["a later carry", [pass(51, 1), pass(51, 2, { carried_from: sha(1), seats: [] })], 1],
		["a later pass without digests", [pass(52, 1), pass(52, 2, { diff_digest: null, rules_digest: null })], 1],
		// Nothing proves an unordered pass ran after the open finding.
		["an unordered pass", [verified(53, 1), pass(53, 2, { review_order: null })], null],
		["no level", [pass(54, 1, { level: null })], null],
	];
	await insert(
		db,
		"verified_review_runs",
		cases.flatMap(([, runs]) => runs),
	);
	await insert(db, "verified_review_runs", [
		pass(55, 1, { level: "XXL", decisions: JSON.stringify(decisions), ask_first: ["pivot", "irreversible"] }),
	]);
	const { progress } = await ask({ pulls: [...cases.map((_, i) => pull(40 + i)), pull(55)] });
	const token = (order: number) => ({
		head: sha(order),
		mergeBase: sha(0),
		baseRef: "main",
		level: "M",
		diffDigest: diff_digest,
		rulesDigest: rules_digest,
		decisions: [],
		askFirst: [],
	});
	expect<unknown>(cases.map(([name], i) => [name, progress[i]!.replay])).toEqual(
		cases.map(([name, , order]) => [name, order === null ? null : token(order)]),
	);
	expect<unknown>(progress.at(-1)!.replay).toEqual({
		...token(1),
		level: "XL",
		decisions,
		askFirst: ["pivot", "irreversible"],
	});
});

test("a turn claimed in one repository never reads another's findings", async () => {
	const key = { number: 30, session: "secret" };
	const told = { ...key, harness: "codex", round: 1, finding: 1, push_verified: true };
	const stolen = { ...verified(30, 1), run: "codex:secret:1", seats: [seat("secret")] };
	await insert(db, "verified_review_runs", [stolen]);
	await insert(db, "review_rounds", [round({ ...key, repository: LOCKED })]);
	await insert(db, "review_findings", [finding({ ...key, repository: LOCKED, title: "Private" })]);
	await insert(db, "finding_outcomes", [
		{ ...told, repository: LOCKED, repository_id: locked, outcome: "fixed", reason: "Private." },
	]);
	await insert(db, "finding_supersessions", [
		{ ...told, repository: LOCKED, reason: "Private.", carried_round: null, carried_finding: null },
	]);
	const read = async () => (await ask({ pulls: [pull(30)] })).progress[0]!.attempts[0]!.seats[0]!.findings;
	const bare = {
		turn: "codex:secret:1",
		finding: 1,
		severity: "medium" as const,
		file: "",
		line: null,
		title: "",
		body: "",
		open: true,
		outcome: null,
		reason: null,
		carriedTo: null,
	};
	expect(await read()).toEqual([bare]);

	// Its own rows count, under a former name too, and a verdict outranks a later supersession.
	await insert(db, "repository_names", [
		{ repository_id: open, name: "acme/former", at: "1999-01-01T00:00:00Z", source: "seed" },
	]);
	await insert(db, "review_findings", [
		finding({ ...key, repository: "acme/former", severity: "high", title: "Bug", body: "Broken." }),
		finding({ ...key, repository: "acme/former", note: true, finding: 2, severity: "low" }),
	]);
	const carried = { carried_round: "codex:next:1", carried_finding: 4 };
	await insert(db, "finding_supersessions", [{ ...told, repository: OPEN, reason: "Still holds.", ...carried }]);
	const found = { ...bare, severity: "high" as const, file: "src/a.ts", line: 1, title: "Bug", body: "Broken." };
	expect(await read()).toEqual([
		{ ...found, outcome: "superseded", reason: "Still holds.", carriedTo: "codex:next:1#4" },
	]);
	await insert(db, "finding_outcomes", [
		{ ...told, repository: OPEN, repository_id: open, outcome: "refuted", reason: "Guarded.", ingested_at: iso(1) },
	]);
	const settled = [{ ...found, outcome: "refuted" as const, reason: "Guarded." }];
	expect(await read()).toEqual(settled);

	// Later rows no writer is proven to have posted shadow neither the text nor the verdict.
	const unproven = { repository: "acme/former", push_verified: false, ingested_at: "2100-01-01T00:00:00Z" };
	await insert(db, "review_findings", [
		finding({ ...key, ...unproven, repository: OPEN, title: "Fake" }),
		finding({ ...key, ...unproven, repository: OPEN, finding: 9, title: "Invented" }),
	]);
	await insert(db, "finding_outcomes", [{ ...told, ...unproven, outcome: "fixed", reason: "Fake." }]);
	expect(await read()).toEqual(settled);
});
