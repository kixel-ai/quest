// A landed fix's `## Caused by` lines, however it landed and in whatever order its evidence arrived, and the windows
// that count an escape.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestTokens } from "../src/auth";
import { type Breakages, breakageSync } from "../src/breakages";
import { routes } from "../src/main";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { admit, breakage, DAY, iso, pull, repositoryId, round, session, sha, stored } from "./seed";

const repository = "org/landed";
const id = repositoryId(repository);
let db: Connection;
let api: ReturnType<typeof Bun.serve>;
let breakages: Breakages;
let recorded = 0;
let landings = 0;
beforeAll(async () => {
	({ db } = await sharedClickHouse());
	await admit(db, repository, "org/window");
	breakages = breakageSync(db, () => recorded++);
	const tokens = ["worker", "queue"].map(
		(host) => `owner:1@${host}=${createHash("sha256").update(host).digest("hex")}`,
	);
	const unexpected = async () => {
		throw new Error("unexpected");
	};
	api = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		...routes({
			query: { readonly: db, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(tokens.join(",")),
				oidc: null,
				now: Date.now,
				canPush: async ({ installation, repository, sender }) => {
					expect(installation).toBe(1);
					return repository === id && sender === 1;
				},
				queueSenders: new Set(["owner@queue"]),
				landed: () => {
					landings++;
					void breakages.schedule();
				},
			},
			webhook: {
				db,
				secret: "secret",
				owners: ["org"],
				admitted: (repository) => repository === id,
				seed: unexpected,
				resolve: unexpected,
				tagCommit: unexpected,
				onRef: unexpected,
				culprits: () => {},
				breakages: () => void breakages.schedule(),
			},
		}),
	});
});
afterAll(async () => {
	await api?.stop(true);
});

// Recent, since a landing whose events have expired is never recorded.
const CLOSED = Date.now() - 200 * DAY;
const OPENED = CLOSED - DAY;
const cause = (culprit: number) => `## Caused by\n- ${repository}#${culprit} - wrong (found by check; severity high)`;

/** A fork's PR `number`, whose branch the queue cannot move. */
const fork = (number: number, fields: object = {}) => ({
	number,
	title: `fix ${number}`,
	state: "open",
	draft: false,
	head: { ref: "fix", sha: sha(number), repo: { id: 999_999, full_name: "friend/landed" } },
	base: { ref: "main", repo: { default_branch: "main" } },
	user: { login: "friend" },
	body: cause(1),
	created_at: iso(OPENED),
	updated_at: iso(OPENED),
	merged_at: null,
	closed_at: null,
	...fields,
});
const closed = { state: "closed", closed_at: iso(CLOSED), updated_at: iso(CLOSED) };

let deliveries = 0;
async function deliver(action: string, pull_request: object) {
	const bytes = JSON.stringify({
		action,
		pull_request,
		repository: { id, full_name: repository },
		sender: { login: "friend" },
	});
	const response = await fetch(new URL("/webhooks/github", api.url), {
		method: "POST",
		body: bytes,
		headers: {
			"x-github-delivery": `landed-${++deliveries}`,
			"x-github-event": "pull_request",
			"x-hub-signature-256": `sha256=${createHmac("sha256", "secret").update(bytes).digest("hex")}`,
		},
	});
	expect(response.status).toBe(204);
}

/** The queue daemon's post that it landed fork PR `number`, squashed as another commit. */
async function land(number: number, host = "queue") {
	const response = await fetch(new URL(INGEST.queue.path, api.url), {
		method: "POST",
		headers: { authorization: `Bearer ${host}` },
		body: JSON.stringify({
			repositoryId: id,
			events: [
				{
					repository,
					base: "main",
					number,
					candidate: sha(number),
					commit: sha(9000 + number),
					state: "landed",
					at: iso(CLOSED + 2000),
					durationMs: null,
					reason: null,
				},
			],
		}),
	});
	expect(response.status).toBe(200);
}

/** The breakages recorded for fix `number`, once any sync under way ends. */
async function reported(number: number) {
	await breakages.schedule();
	return rows(
		db,
		`SELECT culprit, severity, toString(at) AS at, toString(named_at) AS named_at FROM breakage_reports FINAL
		WHERE fix_repository_id = {id:UInt64} AND fix = {number:UInt32} ORDER BY culprit`,
		{ param_id: String(id), param_number: String(number) },
	);
}
const own = (culprit: number) => ({
	culprit,
	severity: "high",
	at: stored(iso(OPENED)),
	named_at: stored(iso(CLOSED + 2000)),
});

test("a fork's fix the queue closes is recorded once, whether its close or its landing arrives first", async () => {
	await deliver("closed", fork(10, closed));
	expect(await reported(10)).toEqual([]);
	await land(10);
	expect(await reported(10)).toEqual([own(1)]);

	await deliver("opened", fork(11));
	await land(11);
	expect(await reported(11)).toEqual([]);
	await deliver("closed", fork(11, closed));
	expect(await reported(11)).toEqual([own(1)]);

	const before = recorded;
	await deliver("closed", fork(11, closed));
	await land(11);
	expect(await reported(11)).toEqual([own(1)]);
	expect(recorded).toBe(before);
	expect(
		await rows(db, "SELECT number FROM v_landed WHERE repository = {repository:String} ORDER BY number", {
			param_repository: repository,
		}),
	).toEqual([{ number: 10 }, { number: 11 }]);
});

test("a PR closed without landing records nothing, nor does a host the queue does not trust", async () => {
	await deliver("closed", fork(20, closed));
	const before = landings;
	await land(20, "worker");
	expect(landings).toBe(before);
	expect(await reported(20)).toEqual([]);
});

test("an edit after the landing neither adds nor changes what the fix names", async () => {
	const edited = { ...closed, updated_at: iso(CLOSED + 60_000), body: cause(3) };
	await deliver("closed", fork(30, { ...closed, body: "" }));
	await deliver("edited", fork(30, edited));
	await land(30);
	expect(await reported(30)).toEqual([]);
	await deliver("closed", fork(31, closed));
	await deliver("edited", fork(31, edited));
	await land(31);
	expect(await reported(31)).toEqual([own(1)]);
	// Reopened with the edit and closed again: the close nearest the landing still counts.
	const later = { closed_at: iso(CLOSED + DAY), updated_at: iso(CLOSED + DAY) };
	await deliver("closed", fork(32, closed));
	await deliver("closed", fork(32, { ...closed, ...later, body: cause(3) }));
	await land(32);
	expect(await reported(32)).toEqual([own(1)]);
});

test("a landing whose events have expired records nothing, since an edit to its body would go unseen", async () => {
	const merged = (number: number, at: number) =>
		pull({
			repository,
			number,
			state: "merged",
			body: cause(1),
			opened_at: iso(at - DAY),
			merged_at: iso(at),
			closed_at: iso(at),
			updated_at: iso(at),
		});
	await insert(db, "pulls", [merged(50, Date.now() - 365 * DAY), merged(51, CLOSED)]);
	expect(await reported(50)).toEqual([]);
	expect(await reported(51)).toHaveLength(1);
});

test("a landing from before closes recorded their body counts unless the PR was edited since", async () => {
	const old = (number: number) =>
		pull({
			repository,
			number,
			state: "closed",
			head_sha: sha(number),
			body: cause(1),
			opened_at: iso(OPENED),
			closed_at: iso(CLOSED),
			updated_at: iso(CLOSED),
		});
	const event = (number: number, action: string, at: number) => ({
		repository,
		repository_id: id,
		number,
		delivery: `old-${number}-${action}`,
		event: "pull_request",
		action,
		actor: "friend",
		head_sha: sha(number),
		at: iso(at),
	});
	await insert(db, "pulls", [old(40), old(41), old(42)]);
	await insert(db, "pull_events", [
		event(40, "edited", CLOSED - 1000),
		event(40, "closed", CLOSED),
		event(41, "closed", CLOSED),
		event(41, "edited", CLOSED + 1000),
		// From before events carried their repository's ID.
		{ ...event(42, "edited", CLOSED + 1000), repository_id: 0 },
	]);
	await insert(
		db,
		"queue_landings",
		[40, 41, 42].map((number) => ({
			repository,
			repository_id: id,
			base: "main",
			number,
			candidate: sha(number),
			at: iso(CLOSED + 2000),
		})),
	);
	expect(await reported(40)).toEqual([own(1)]);
	expect(await reported(41)).toEqual([]);
	expect(await reported(42)).toEqual([]);
});

test("every escape window counts a fix that opened before its culprit landed, and none that landed before it", async () => {
	const window = "org/window";
	const landed = Date.now() - 40 * DAY;
	const merge = (number: number, at: number) =>
		pull({
			repository: window,
			number,
			head_sha: sha(number),
			state: "merged",
			merged_at: iso(at),
			closed_at: iso(at),
			updated_at: iso(at),
		});
	// Culprit, when its bug was reported, and when the fix landed (null for one that has not), each from the landing.
	const cases = [
		{ culprit: 1, at: -2 * DAY, fixed: DAY, escaped: true },
		{ culprit: 2, at: -2 * DAY, fixed: -DAY, escaped: false },
		{ culprit: 3, at: -60_000, fixed: null, escaped: true },
		{ culprit: 4, at: -10 * 60_000, fixed: null, escaped: false },
		{ culprit: 5, at: 6 * DAY, fixed: 9 * DAY, escaped: true },
		{ culprit: 6, at: 29 * DAY, fixed: 30 * DAY, escaped: false },
	];
	await insert(
		db,
		"pulls",
		cases.flatMap(({ culprit, fixed }) => [
			merge(culprit, landed),
			...(fixed === null ? [] : [merge(100 + culprit, landed + fixed)]),
		]),
	);
	await insert(
		db,
		"breakage_reports",
		cases.map(({ culprit, at }) =>
			breakage({ repository: window, fix_repository: window, culprit, fix: 100 + culprit, at: iso(landed + at) }),
		),
	);
	await insert(
		db,
		"sessions",
		cases.map(({ culprit }) =>
			session({
				repository: window,
				session: `window-${culprit}`,
				pulls: [culprit],
				model: `window-${culprit}`,
				rules_version: `window-${culprit}`,
				start: iso(landed - DAY),
				end: iso(landed - DAY + 1000),
			}),
		),
	);
	await insert(
		db,
		"review_rounds",
		cases.map(({ culprit }) =>
			round({ repository: window, number: culprit, session: `review-${culprit}`, model: `window-${culprit}` }),
		),
	);
	const escaped = async (sql: string) =>
		(await rows<{ culprit: number }>(db, sql)).map(({ culprit }) => Number(culprit)).sort((a, b) => a - b);
	const expected = cases.filter((c) => c.escaped).map((c) => c.culprit);
	const cell = "toUInt32OrZero(extract(assumeNotNull(MODEL), '^window-([0-9]+)$')) AS culprit";
	const by = (column: string) => cell.replace("MODEL", column);
	for (const sql of [
		`SELECT number AS culprit FROM v_merge_outcomes WHERE repository = '${window}' AND escaped_7d`,
		`SELECT number AS culprit FROM ui_writer_pulls WHERE repository = '${window}' AND escaped_7d`,
		`SELECT number AS culprit FROM ui_writer_pulls WHERE repository = '${window}' AND escaped_28d`,
		`SELECT ${by("model")} FROM v_model_cells WHERE culprit != 0 AND escaped_7d > 0`,
		`SELECT ${by("model")} FROM v_review_scores WHERE culprit != 0 AND escaped_prs_7d > 0`,
		`SELECT ${by("rules_version")} FROM ui_rules_deltas WHERE culprit != 0 AND escaped_prs > 0`,
	])
		expect([sql, await escaped(sql)]).toEqual([sql, expected]);
	// The bugs report has no window past the landing, so it also shows the bug found late.
	expect(
		await escaped(`SELECT assumeNotNull(culprit) AS culprit FROM ui_bugs WHERE repository = '${window}' AND days = 0`),
	).toEqual([...expected, 6]);
});
