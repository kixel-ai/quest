// Repository identity end to end: signed merges, App membership and rename deliveries through /webhooks/github, host
// reports through /ingest/records, and the views reading them.

import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { INGEST } from "@kixel-ai/quest-core/core";

import { ingestTokens } from "../src/auth";
import { type Entry, type Source, backfill, clickhouseSink } from "../src/backfill";
import { override } from "../src/breakage-override";
import { lookups } from "../src/culprits";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { routes } from "../src/main";
import { panelRead } from "../src/ui/panels";
import { DATABASE, migrate, migrations, statements } from "../src/migrate";
import type { ObjectValue } from "@kixel-ai/quest-core/github/client";
import { refEvents } from "../src/refs";
import { type Listing, repositoryEvent, seed, tracker } from "../src/shared/repositories";
import { startClickHouse, type TestServer } from "./clickhouse";
import { DAY, breakage, iso, pull, round, session, sha, snapshot } from "./seed";

let server: TestServer;
let db: Connection;
let api: ReturnType<typeof Bun.serve>;
let clock = Date.now() - 30 * DAY;

/** What the App's own listing shows: each installation's account and repositories. */
const installations = new Map<number, { account: string; repositories: Map<number, ObjectValue> }>([
	[1, { account: "kq", repositories: new Map() }],
	[2, { account: "outside", repositories: new Map() }],
]);
const listing: Listing = {
	installations: async () =>
		[...installations].map(([id, { account }]) => ({ id, account: { login: account }, suspended_at: null })),
	repositories: async (id) => [{ at: clock, rows: [...installations.get(id)!.repositories.values()] }],
};

/** The repository ID GitHub serves each name as, and the reads asked of it as `<installation> <name>`. */
const served = new Map<string, number>();
const resolved: string[] = [];
/** Names whose lookup fails, as on a GitHub outage. */
const unavailable = new Set<string>();
const resolve = async (name: string, installation: number) => {
	resolved.push(`${installation} ${name}`);
	if (unavailable.has(name)) throw new Error(`GitHub GET /repos/${name}: HTTP 503`);
	return served.get(name) ?? null;
};

/** The culprit PRs the server read from GitHub, as `repositoryId#number`; each reads as closed unmerged. */
const culpritReads: string[] = [];
let culprits: ReturnType<typeof lookups>;

beforeAll(async () => {
	server = await startClickHouse();
	db = { ...server.admin, database: DATABASE };
	await migrate(server.admin, "reader");
	culprits = lookups(db, async (repository, number) => {
		culpritReads.push(`${repository}#${number}`);
		return { number, merged_at: null, body: "" };
	});
	api = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		// A delivery the server fails to apply answers 500, as GitHub sees it, rather than Bun's development page.
		error: () => new Response(null, { status: 500 }),
		fetch: routes({
			query: { readonly: db, tokens: [] },
			ingest: {
				db,
				tokens: ingestTokens(`host:42@laptop=${createHash("sha256").update("host").digest("hex")}`),
				oidc: null,
				now: () => clock,
			},
			webhook: {
				db,
				secret: "secret",
				seed: tracker(db, listing, ["kq"], () => clock).seed,
				resolve,
				onRef: async () => {},
				culprits: () => void culprits.schedule(),
			},
		}),
	});
});
afterAll(async () => {
	await api?.stop(true);
	await server?.stop();
});

let deliveries = 0;
async function deliver(event: string, payload: object, id = `d${++deliveries}`, status = 204) {
	const bytes = Buffer.from(JSON.stringify(payload));
	const response = await fetch(new URL("/webhooks/github", api.url), {
		method: "POST",
		body: new Uint8Array(bytes),
		headers: {
			"x-github-delivery": id,
			"x-github-event": event,
			"x-hub-signature-256": "sha256=" + createHmac("sha256", "secret").update(bytes).digest("hex"),
		},
	});
	expect(response.status).toBe(status);
}

/** Repository IDs, one per repository whatever its name. */
const ID = {
	a: 101,
	b: 102,
	fix: 103,
	late: 104,
	reuser: 105,
	outside: 106,
	outsideFix: 107,
	young: 108,
	mover: 109,
	signed: 110,
	paged: 111,
	pager: 112,
	tie: 113,
	gap: 114,
	gone: 115,
	taker: 116,
	fork: 117,
	hop: 118,
	hopper: 119,
	unnamed: 120,
	alsoUnnamed: 121,
	widget: 122,
	gizmo: 123,
	squatted: 124,
	squatter: 125,
	unlooked: 126,
};

/** Change what the App lists, then deliver the membership event that says so, a second after the last change. */
async function installed(
	account: string,
	repositories: [number, string, number?][],
	action: "added" | "removed" = "added",
) {
	clock += 1000;
	const id = account === "kq" ? 1 : 2;
	for (const [repository, full_name, created] of repositories)
		if (action === "added")
			installations.get(id)!.repositories.set(repository, {
				id: repository,
				full_name,
				created_at: created === undefined ? null : iso(created),
			});
		else installations.get(id)!.repositories.delete(repository);
	const listed = repositories.map(([repository, full_name]) => ({ id: repository, full_name }));
	await deliver("installation_repositories", {
		action,
		installation: { id, account: { login: account } },
		repositories_added: action === "added" ? listed : [],
		repositories_removed: action === "removed" ? listed : [],
	});
}

/** A merged fix's delivery, opened and merged at the instants given. */
const merged = (repository: [number, string], number: number, body: string, opened: number, merged: number) => ({
	action: "closed",
	pull_request: {
		number,
		title: `fix ${number}`,
		state: "closed",
		draft: false,
		head: {
			ref: `fix-${number}`,
			sha: sha(number),
			repo: { id: repository[0], full_name: repository[1] },
		},
		base: { ref: "main" },
		user: { login: "actor" },
		body: `## Caused by\n${body}`,
		created_at: iso(opened),
		updated_at: iso(merged),
		merged_at: iso(merged),
		closed_at: iso(merged),
	},
	repository: { id: repository[0], full_name: repository[1] },
	sender: { login: "actor" },
});

/** A host's post of `breakages` in the repository with ID `repositoryId`. */
const post = (repositoryId: number, breakages: object[]) =>
	fetch(new URL(INGEST.records.path, api.url), {
		method: "POST",
		headers: { Authorization: "Bearer host" },
		body: JSON.stringify({ repositoryId, records: [], breakages }),
	});

const now = Date.now();
const LANDED = now - 12 * DAY;
const OPENED = now - 8 * DAY;
const MERGED = now - 7.5 * DAY;

test("one signed fix charges distinct culprits across repositories, and a rename or reused name moves nothing", async () => {
	await installed("kq", [
		[ID.a, "kq/a"],
		[ID.b, "kq/b"],
		[ID.fix, "kq/fix"],
	]);
	// ClickHouse reads each table of a query at its own moment, so a lookup the seed started could pair a pulls read
	// from before the culprits below with references from after the fix: let it end first.
	await culprits.schedule();
	// Same-numbered culprits in two repositories, each written by its own cell and landed 12 days ago.
	await insert(db, "pulls", [
		pull({
			repository: "kq/a",
			repository_id: ID.a,
			number: 5,
			title: "a5",
			state: "merged",
			merged_at: iso(LANDED),
			updated_at: iso(LANDED),
		}),
		pull({
			repository: "kq/b",
			repository_id: ID.b,
			number: 5,
			title: "b5",
			state: "merged",
			merged_at: iso(LANDED),
			updated_at: iso(LANDED),
		}),
	]);
	// Hosts post a session when it ends, naming its repository as they read it then.
	await insert(db, "sessions", [
		session({
			repository: "kq/a",
			session: "wa",
			repository_id: ID.a,
			pulls: [5],
			cost: 2,
			model: "cell-a",
			start: iso(LANDED - DAY),
			ingested_at: iso(LANDED - DAY),
		}),
		session({
			repository: "kq/b",
			session: "wb",
			repository_id: ID.b,
			pulls: [5],
			cost: 3,
			model: "cell-b",
			start: iso(LANDED - DAY),
			ingested_at: iso(LANDED - DAY),
		}),
		session({
			repository: "kq/fix",
			session: "f",
			repository_id: ID.fix,
			pulls: [20],
			cost: 12,
			model: "cell-fix",
			start: iso(OPENED),
			ingested_at: iso(OPENED),
		}),
	]);
	const fix = merged(
		[ID.fix, "kq/fix"],
		20,
		[
			"- kq/a#5 - wrong (found by check; incident inc-1)",
			"- kq/a#5 - wrong again (found by check; incident inc-2)",
			"- kq/b#5 - wrong (found by queue)",
		].join("\n"),
		OPENED,
		MERGED,
	);
	await deliver("pull_request", fix, "merge-20");
	// A redelivery replaces its own copy.
	await deliver("pull_request", fix, "merge-20");
	// An ordinary report of the same incident, observed earlier and naming no fix, keeps the signed fix.
	expect(
		(
			await post(ID.a, [
				{
					repository: "kq/a",
					culprit: null,
					fix: null,
					incident: "inc-1",
					found: "canary",
					at: iso(OPENED - DAY),
				},
			])
		).status,
	).toBe(200);

	const bugs = () =>
		rows(
			db,
			`SELECT culprit_repository, culprit_repository_id, culprit, culprit_title, fix_repository, fix, incident,
				toString(found_at) AS found_at, toString(culprit_merged) AS culprit_merged, days_to_find, fix_cost
			FROM v_escaped_bugs WHERE fix = 20 ORDER BY culprit_repository_id, incident`,
		);
	// The signed fix's lines record no merge, so each culprit's comes from its own repository's PR, never the same
	// number in another, as of whichever name the line resolved to then.
	const landed = iso(LANDED).replace("T", " ").replace("Z", "");
	const expected = (a: string) => [
		{
			culprit_repository: a,
			culprit_repository_id: ID.a,
			culprit: 5,
			culprit_title: "a5",
			fix_repository: "kq/fix",
			fix: 20,
			incident: "inc-1",
			found_at: iso(OPENED - DAY)
				.replace("T", " ")
				.replace("Z", ""),
			culprit_merged: landed,
			days_to_find: 3,
			fix_cost: 12,
		},
		{
			culprit_repository: a,
			culprit_repository_id: ID.a,
			culprit: 5,
			culprit_title: "a5",
			fix_repository: "kq/fix",
			fix: 20,
			incident: "inc-2",
			found_at: iso(OPENED).replace("T", " ").replace("Z", ""),
			culprit_merged: landed,
			days_to_find: 4,
			fix_cost: 12,
		},
		{
			culprit_repository: "kq/b",
			culprit_repository_id: ID.b,
			culprit: 5,
			culprit_title: "b5",
			fix_repository: "kq/fix",
			fix: 20,
			incident: null,
			found_at: iso(OPENED).replace("T", " ").replace("Z", ""),
			culprit_merged: landed,
			days_to_find: 4,
			fix_cost: 12,
		},
	];
	const charges = () =>
		rows(
			db,
			"SELECT repository, repository_id, number, cost, fixes, fix_cost FROM v_pr_cost WHERE number = 5 ORDER BY repository_id",
		);
	const escapes = () =>
		rows(db, "SELECT model, merged_7d, escaped_7d FROM v_model_cells WHERE model LIKE 'cell-%' ORDER BY model");
	expect(await bugs()).toEqual(expected("kq/a"));
	expect(await charges()).toEqual([
		{
			repository: "kq/a",
			repository_id: ID.a,
			number: 5,
			cost: 2,
			fixes: 1,
			fix_cost: 6,
		},
		{
			repository: "kq/b",
			repository_id: ID.b,
			number: 5,
			cost: 3,
			fixes: 1,
			fix_cost: 6,
		},
	]);
	expect(await escapes()).toEqual([
		{ model: "cell-a", merged_7d: 1, escaped_7d: 1 },
		{ model: "cell-b", merged_7d: 1, escaped_7d: 1 },
		{ model: "cell-fix", merged_7d: 1, escaped_7d: 0 },
	]);

	// kq/a becomes kq/renamed, and a different repository takes kq/a, with its own PR 5 and spend.
	clock = now - 3 * DAY;
	installations.get(1)!.repositories.set(ID.a, { id: ID.a, full_name: "kq/renamed", created_at: null });
	await deliver("repository", {
		action: "renamed",
		repository: {
			id: ID.a,
			full_name: "kq/renamed",
			updated_at: iso(now - 3 * DAY),
		},
		changes: { repository: { name: { from: "a" } } },
	});
	clock = now - 2 * DAY;
	await installed("kq", [[ID.reuser, "kq/a"]]);
	await insert(db, "pulls", [
		pull({
			repository: "kq/a",
			repository_id: ID.reuser,
			number: 5,
			title: "reused",
			updated_at: iso(now - DAY),
		}),
	]);
	await insert(db, "sessions", [
		session({
			repository: "kq/a",
			session: "reuse",
			repository_id: ID.reuser,
			pulls: [5],
			cost: 100,
			model: "cell-reuse",
			start: iso(now - DAY),
			ingested_at: iso(now - DAY),
		}),
	]);
	// The link follows the original repository to its new name; the reused name's PR and spend stay its own.
	expect(await bugs()).toEqual(expected("kq/renamed"));
	// Each PR 5 once per repository, under its current name.
	expect(await rows(db, "SELECT repository, title FROM v_landed WHERE number = 5 ORDER BY repository")).toEqual([
		{ repository: "kq/b", title: "b5" },
		{ repository: "kq/renamed", title: "a5" },
	]);
	expect(
		await rows(db, "SELECT repository, title, sessions FROM v_pr_benchmark WHERE number = 5 ORDER BY repository"),
	).toEqual([
		{ repository: "kq/a", title: "reused", sessions: 1 },
		{ repository: "kq/b", title: "b5", sessions: 1 },
		{ repository: "kq/renamed", title: "a5", sessions: 1 },
	]);
	expect(await charges()).toEqual([
		{
			repository: "kq/renamed",
			repository_id: ID.a,
			number: 5,
			cost: 2,
			fixes: 1,
			fix_cost: 6,
		},
		{
			repository: "kq/b",
			repository_id: ID.b,
			number: 5,
			cost: 3,
			fixes: 1,
			fix_cost: 6,
		},
		{
			repository: "kq/a",
			repository_id: ID.reuser,
			number: 5,
			cost: 100,
			fixes: 0,
			fix_cost: 0,
		},
	]);
	expect(await escapes()).toEqual([
		{ model: "cell-a", merged_7d: 1, escaped_7d: 1 },
		{ model: "cell-b", merged_7d: 1, escaped_7d: 1 },
		{ model: "cell-fix", merged_7d: 1, escaped_7d: 0 },
		{ model: "cell-reuse", merged_7d: 0, escaped_7d: 0 },
	]);
	// A redelivered merge after the rename still resolves kq/a as of its merge.
	await deliver("pull_request", fix, "merge-20");
	expect(await bugs()).toEqual(expected("kq/renamed"));
	// Both culprits were already in ClickHouse, so no lookup read either from GitHub.
	await culprits.schedule();
	expect(culpritReads.filter((read) => read.endsWith("#5"))).toEqual([]);
});

test("a PR, quest branch, tree and landing keep one row by ID across a rename, apart from a reuse of the old name", async () => {
	// By now kq/a was renamed kq/renamed, and ID.reuser took kq/a.
	await insert(db, "pulls", [
		// Opened under kq/a before its rename, merged under kq/renamed after it.
		pull({
			repository: "kq/a",
			repository_id: ID.a,
			number: 41,
			quest: "quest/moved.md",
			updated_at: iso(now - 4 * DAY),
		}),
		pull({
			repository: "kq/renamed",
			repository_id: ID.a,
			number: 41,
			quest: "quest/moved.md",
			state: "merged",
			merged_at: iso(now - DAY),
			updated_at: iso(now - DAY),
		}),
		// The queue landed 42 under kq/a, and GitHub then reported it closed, last under kq/renamed.
		pull({
			repository: "kq/renamed",
			repository_id: ID.a,
			number: 42,
			head_sha: sha(42),
			state: "closed",
			closed_at: iso(now - 4 * DAY),
			updated_at: iso(now - DAY),
		}),
		// The reused name's own PR 41 stays open.
		pull({
			repository: "kq/a",
			repository_id: ID.reuser,
			number: 41,
			quest: "quest/moved.md",
			updated_at: iso(now),
		}),
	]);
	await insert(db, "queue_landings", [
		{
			repository: "kq/a",
			repository_id: ID.a,
			base: "main",
			number: 42,
			candidate: sha(42),
			at: iso(now - 4 * DAY),
		},
	]);
	expect(await rows(db, "SELECT number FROM pulls FINAL WHERE repository_id = " + ID.a + " AND number = 41")).toEqual(
		[{ number: 41 }],
	);
	expect(
		await rows(
			db,
			"SELECT repository, repository_id, number FROM v_landed WHERE number IN (41, 42) ORDER BY number",
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ repository: "kq/renamed", repository_id: ID.a, number: 41 },
		{ repository: "kq/renamed", repository_id: ID.a, number: 42 },
	]);
	expect(await rows(db, "SELECT repository, number FROM v_open_prs WHERE number IN (41, 42)")).toEqual([
		{ repository: "kq/a", number: 41 },
	]);

	// A quest branch pushed twice under kq/a before the rename and deleted under kq/renamed after it leaves one tombstone.
	let tips = 0;
	const refs = refEvents(
		db,
		async () => {
			tips++;
			return null;
		},
		async () => {},
	);
	const push = (name: string, before: string, after: string, delivery: string) =>
		refs(
			"push",
			{
				repository: { id: ID.a, full_name: name, default_branch: "main", pushed_at: 1 },
				installation: { id: 1 },
				ref: "refs/heads/quest/survives",
				before,
				after,
			},
			delivery,
		);
	await push("kq/a", "0".repeat(40), sha(50), "branch-1");
	await push("kq/a", sha(50), sha(51), "branch-2");
	await refs(
		"delete",
		{
			repository: { id: ID.a, full_name: "kq/renamed", default_branch: "main" },
			installation: { id: 1 },
			ref: "quest/survives",
			ref_type: "branch",
		},
		"branch-3",
	);
	expect(tips).toBe(1);
	expect(
		await rows(
			db,
			"SELECT repository, deleted, version FROM claim_branches FINAL WHERE head_ref = 'quest/survives'",
			{
				output_format_json_quote_64bit_integers: "0",
			},
		),
	).toEqual([{ repository: "kq/renamed", deleted: true, version: 3 }]);

	// A quest branch observed under kq/a, which the queue landed there, while its closed PR's row is under kq/renamed.
	await insert(db, "claim_branches", [
		{
			repository: "kq/a",
			repository_id: ID.a,
			head_ref: "quest/branchy",
			head_sha: sha(43),
			deleted: false,
			version: 1,
			delivery: "push-43",
			observed_at: iso(now - 5 * DAY),
		},
	]);
	await insert(db, "queue_landings", [
		{
			repository: "kq/a",
			repository_id: ID.a,
			base: "main",
			number: 43,
			candidate: sha(43),
			at: iso(now - 4 * DAY),
		},
	]);
	await insert(db, "pulls", [
		pull({
			repository: "kq/renamed",
			repository_id: ID.a,
			number: 43,
			head_repository: "kq/renamed",
			head_repository_id: ID.a,
			head_ref: "quest/branchy",
			head_sha: sha(43),
			state: "closed",
			closed_at: iso(now - 4 * DAY),
			updated_at: iso(now - DAY),
		}),
	]);
	expect(
		await rows(db, "SELECT quest FROM v_claims WHERE quest IN ('quest/branchy.md', 'quest/survives.md')"),
	).toEqual([]);

	// ID.a's last tree was pushed under kq/a before the rename; a PR opened since under kq/renamed claims its quest.
	// ID.reuser then pushes its own tree under kq/a, whose same-path quest ID.a's PR 44 must not claim.
	const before = snapshot("kq/a", 44, now - 4 * DAY, [{ path: "quest/claimed-after-rename.md" }]);
	const reused = snapshot("kq/a", 45, now - DAY, [
		{ path: "quest/claimed-after-rename.md" },
		{ path: "quest/other.md" },
	]);
	await insert(db, "quest_trees", [
		{ ...before.tree, repository_id: ID.a },
		{ ...reused.tree, repository_id: ID.reuser },
	]);
	await insert(db, "quest_snapshots", [
		...before.quests.map((q) => ({ ...q, repository_id: ID.a })),
		...reused.quests.map((q) => ({ ...q, repository_id: ID.reuser })),
	]);
	await insert(db, "pulls", [
		pull({
			repository: "kq/renamed",
			repository_id: ID.a,
			number: 44,
			quest: "quest/claimed-after-rename.md",
			opened_at: iso(now - DAY),
			updated_at: iso(now - DAY),
		}),
	]);
	expect(
		await rows(
			db,
			"SELECT repository, path, state, claim_url, url FROM v_quests WHERE repository IN ('kq/a', 'kq/renamed') ORDER BY repository, path",
		),
	).toEqual([
		{
			repository: "kq/a",
			path: "quest/claimed-after-rename.md",
			state: "ready",
			claim_url: null,
			url: `https://github.com/kq/a/blob/${sha(45)}/quest/claimed-after-rename.md`,
		},
		{
			repository: "kq/a",
			path: "quest/other.md",
			state: "ready",
			claim_url: null,
			url: `https://github.com/kq/a/blob/${sha(45)}/quest/other.md`,
		},
		{
			repository: "kq/renamed",
			path: "quest/claimed-after-rename.md",
			state: "claimed",
			claim_url: "https://github.com/kq/renamed/pull/44",
			url: `https://github.com/kq/renamed/blob/${sha(44)}/quest/claimed-after-rename.md`,
		},
	]);
	expect(
		await rows(
			db,
			"SELECT repository, quests, ready, claimed FROM v_milestones WHERE repository IN ('kq/a', 'kq/renamed') ORDER BY repository",
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ repository: "kq/a", quests: 2, ready: 2, claimed: 0 },
		{ repository: "kq/renamed", quests: 1, ready: 0, claimed: 1 },
	]);

	// Queue transitions and review rounds show under their repository's current name: by the ID a post carried, else by
	// the name as of when it was sent, so the reused name keeps only its own.
	const queued = (repository_id: number, at: number) => ({
		repository: "kq/a",
		repository_id,
		base: "main",
		number: 1,
		candidate: sha(at),
		state: "testing",
		at: iso(at),
		duration_ms: null,
		reason: null,
	});
	await insert(db, "queue_events", [queued(0, now - 4 * DAY), queued(0, now - DAY), queued(ID.a, now - 1000)]);
	await exec(db, "SYSTEM REFRESH VIEW ui_queue");
	await exec(db, "SYSTEM WAIT VIEW ui_queue");
	expect(
		await rows(
			db,
			"SELECT repository, sum(events) AS events FROM ui_queue WHERE days = 30 AND repository IN ('kq/a', 'kq/renamed') GROUP BY repository ORDER BY repository",
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ repository: "kq/a", events: 1 },
		{ repository: "kq/renamed", events: 2 },
	]);
	const reviewed = (session: string, repository_id: number, at: number) =>
		round({ repository: "kq/a", repository_id, number: 41, session, named_at: iso(at) });
	await insert(db, "review_rounds", [
		reviewed("rr-signed", ID.a, now - 4 * DAY),
		reviewed("rr-imported", 0, now - 4 * DAY),
		reviewed("rr-reuser", 0, now - DAY),
	]);
	expect(
		await rows(db, "SELECT session, repository FROM v_pr_review_rounds WHERE session LIKE 'rr-%' ORDER BY session"),
	).toEqual([
		{ session: "rr-imported", repository: "kq/renamed" },
		{ session: "rr-reuser", repository: "kq/a" },
		{ session: "rr-signed", repository: "kq/renamed" },
	]);
});

test("a reference waits for its repository's evidence, then is admitted once; an outside replacement alone is dropped", async () => {
	clock = now - DAY;
	await installed("outside", [[ID.outside, "outside/x"]]);
	await deliver(
		"pull_request",
		merged(
			[ID.fix, "kq/fix"],
			21,
			[
				"- kq/late#7 - wrong (found by check)",
				"- kq/young#4 - wrong (found by check)",
				"- kq/moved#3 - wrong (found by check)",
				"- kq/b#6 - wrong (found by person; replaces https://github.com/outside/x/pull/3)",
			].join("\n"),
			now - 2 * DAY,
			now - DAY,
		),
	);
	const references = () =>
		rows(
			db,
			"SELECT repository, repository_id, state FROM v_breakage_references WHERE fix = 21 ORDER BY repository",
		);
	const listed = () =>
		rows(
			db,
			"SELECT repository, repository_id, culprit, replaces_repository, replaces FROM v_breakages WHERE fix = 21 ORDER BY repository",
		);
	expect(await references()).toEqual([
		{ repository: "kq/b", repository_id: ID.b, state: "admitted" },
		{ repository: "kq/late", repository_id: 0, state: "pending" },
		{ repository: "kq/moved", repository_id: 0, state: "pending" },
		{ repository: "kq/young", repository_id: 0, state: "pending" },
	]);
	expect(await listed()).toEqual([
		{
			repository: "kq/b",
			repository_id: ID.b,
			culprit: 6,
			replaces_repository: null,
			replaces: null,
		},
	]);
	// Evidence the App was installed on it arrives later, twice.
	clock = now;
	await installed("kq", [[ID.late, "kq/late"]]);
	await installed("kq", [[ID.late, "kq/late"]]);
	// A repository created after the fix merged, or renamed into the name since, can't be the one its reference meant.
	await installed("kq", [[ID.young, "kq/young", now - DAY / 2]]);
	await installed("kq", [[ID.mover, "kq/old", now - 30 * DAY]]);
	await deliver("repository", {
		action: "renamed",
		repository: { id: ID.mover, full_name: "kq/moved", updated_at: iso(clock) },
		changes: { repository: { name: { from: "old" } } },
	});
	installations.get(1)!.repositories.set(ID.mover, {
		id: ID.mover,
		full_name: "kq/moved",
		created_at: iso(now - 30 * DAY),
	});
	await installed("kq", []);
	expect(await references()).toEqual([
		{ repository: "kq/b", repository_id: ID.b, state: "admitted" },
		{ repository: "kq/late", repository_id: ID.late, state: "admitted" },
		{ repository: "kq/moved", repository_id: 0, state: "pending" },
		{ repository: "kq/young", repository_id: 0, state: "pending" },
	]);
	expect(await listed()).toEqual([
		{
			repository: "kq/b",
			repository_id: ID.b,
			culprit: 6,
			replaces_repository: null,
			replaces: null,
		},
		{
			repository: "kq/late",
			repository_id: ID.late,
			culprit: 7,
			replaces_repository: null,
			replaces: null,
		},
	]);
	// A signed fix from a repository outside the internal owners lists and charges nothing.
	await installed("outside", [[ID.outsideFix, "outside/fix"]]);
	await deliver(
		"pull_request",
		merged([ID.outsideFix, "outside/fix"], 22, "- kq/b#9 - wrong (found by check)", now - DAY, now),
	);
	expect(await rows(db, "SELECT state FROM v_breakage_references WHERE fix = 22")).toEqual([{ state: "excluded" }]);
	expect(await rows(db, "SELECT count() AS n FROM v_breakages WHERE fix = 22")).toEqual([{ n: 0 }]);
	expect(await rows(db, "SELECT count() AS n FROM v_pr_cost WHERE fix_cost > 0 AND number = 9")).toEqual([{ n: 0 }]);
	// Removing a repository from the App takes its breakages out until it returns.
	await installed("kq", [[ID.late, "kq/late"]], "removed");
	expect(await rows(db, "SELECT count() AS n FROM v_breakages WHERE fix = 21 AND culprit = 7")).toEqual([{ n: 0 }]);
	await installed("kq", [[ID.late, "kq/late"]]);
	expect(await rows(db, "SELECT count() AS n FROM v_breakages WHERE fix = 21 AND culprit = 7")).toEqual([{ n: 1 }]);
});

test("ordinary incident updates keep the first observation and known culprit in any order, beside a signed fix", async () => {
	const culprit = (size: string | null) => ({
		number: 8,
		merged: null,
		tier: null,
		size,
		writers: [],
		reviewers: [],
	});
	const reports = (incident: string) => [
		{
			repository: "kq/b",
			culprit: null,
			fix: null,
			incident,
			found: "canary",
			at: iso(now - 5 * DAY),
		},
		{
			repository: "kq/b",
			culprit: culprit("S"),
			fix: null,
			incident,
			found: "canary",
			at: iso(now - 4 * DAY),
		},
		{
			repository: "kq/b",
			culprit: null,
			fix: null,
			incident,
			found: "canary",
			at: iso(now - 3 * DAY),
		},
	];
	const signed = (incident: string, number: number) =>
		deliver(
			"pull_request",
			merged(
				[ID.fix, "kq/fix"],
				number,
				`- kq/b#8 - wrong (found by check; incident ${incident})`,
				now - 2 * DAY,
				now - DAY,
			),
		);
	const send = async (list: object[]) => {
		for (const report of list) expect((await post(ID.b, [report])).status).toBe(200);
	};
	await send(reports("forward"));
	await send(reports("backward").reverse());
	await Promise.all([send(reports("concurrent")), signed("concurrent", 30)]);
	await Promise.all([send(reports("concurrent-reversed").reverse()), signed("concurrent-reversed", 31)]);
	const state = () =>
		rows(
			db,
			`SELECT incident, culprit, culprit_size, fix, toString(found_at) AS found_at FROM v_escaped_bugs
			WHERE culprit_repository_id = ${ID.b} AND incident != '' ORDER BY incident`,
		);
	const first = iso(now - 5 * DAY)
		.replace("T", " ")
		.replace("Z", "");
	const expected = [
		{
			incident: "backward",
			culprit: 8,
			culprit_size: "S",
			fix: null,
			found_at: first,
		},
		{
			incident: "concurrent",
			culprit: 8,
			culprit_size: "S",
			fix: 30,
			found_at: first,
		},
		{
			incident: "concurrent-reversed",
			culprit: 8,
			culprit_size: "S",
			fix: 31,
			found_at: first,
		},
		{
			incident: "forward",
			culprit: 8,
			culprit_size: "S",
			fix: null,
			found_at: first,
		},
	];
	expect(await state()).toEqual(expected);
	// Compaction and a replay of every report and merge leave each incident as it was.
	await exec(db, "OPTIMIZE TABLE breakage_reports FINAL");
	expect(await state()).toEqual(expected);
	await send([
		...reports("forward"),
		...reports("backward"),
		...reports("concurrent"),
		...reports("concurrent-reversed"),
	]);
	await signed("concurrent", 30);
	await signed("concurrent-reversed", 31);
	await exec(db, "OPTIMIZE TABLE breakage_reports FINAL");
	expect(await state()).toEqual(expected);
});

test("a signed rename outranks a review delivery dated before it", async () => {
	const renamed = now - 3 * DAY;
	// A fix merged while some unknown repository held kq/signed-new.
	await deliver(
		"pull_request",
		merged([ID.fix, "kq/fix"], 50, "- kq/signed-new#3 - wrong (found by check)", now - 6 * DAY, now - 5 * DAY),
	);
	// A review dismissed after the rename names the new name, dated by its PR's update and its submission, both earlier.
	const reviewed = merged([ID.signed, "kq/signed-new"], 3, "", now - 5 * DAY, now - 4 * DAY);
	await deliver("pull_request_review", {
		...reviewed,
		action: "dismissed",
		pull_request: { ...reviewed.pull_request, state: "open", merged_at: null, closed_at: null },
		review: { state: "dismissed", submitted_at: iso(now - 4 * DAY) },
	});
	await deliver("repository", {
		action: "renamed",
		repository: { id: ID.signed, full_name: "kq/signed-new", updated_at: iso(renamed) },
		changes: { repository: { name: { from: "signed-old" } } },
	});
	expect(
		await rows(
			db,
			"SELECT repository_id, toString(since) AS since FROM v_repository_aliases WHERE name = 'kq/signed-new'",
		),
	).toEqual([{ repository_id: ID.signed, since: iso(renamed).replace("T", " ").replace("Z", "") }]);
	expect(await rows(db, "SELECT repository_id, state FROM v_breakage_references WHERE fix = 50")).toEqual([
		{ repository_id: 0, state: "pending" },
	]);
});

test("the seed dates each page of a listing by when that page returned", async () => {
	// Page one shows kq/paged's first holder; it then renames away, and page two shows the repository that took it.
	const first = now - 3 * DAY;
	const renamed = first + 60_000;
	const second = renamed + 60_000;
	await repositoryEvent(
		db,
		{
			action: "renamed",
			repository: { id: ID.paged, full_name: "kq/paged-away", updated_at: iso(renamed) },
			changes: { repository: { name: { from: "paged" } } },
		},
		resolve,
	);
	await seed(
		db,
		{
			installations: async () => [{ id: 9, account: { login: "kq" }, suspended_at: null }],
			repositories: async () => [
				{ at: first, rows: [{ id: ID.paged, full_name: "kq/paged" }] },
				{ at: second, rows: [{ id: ID.pager, full_name: "kq/paged" }] },
			],
		},
		["kq"],
		() => second + 1000,
	);
	const holder = (t: number) =>
		rows<{ id: number }>(
			db,
			`WITH (SELECT aliases FROM v_alias_lookup) AS aliases
			SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= toDateTime64('${iso(t).replace("T", " ").replace("Z", "")}', 3, 'UTC'), aliases['kq/paged']), 2) AS id`,
			{ output_format_json_quote_64bit_integers: "0" },
		);
	// Between the pages the name was still the first holder's, which GitHub redirected after its rename.
	expect(await holder(renamed + 1000)).toEqual([{ id: ID.paged }]);
	expect(await holder(second + 500)).toEqual([{ id: ID.pager }]);
});

test("the App's seed admits its internal repositories and withdraws what it no longer lists", async () => {
	const listing = (repositories: [number, string][]) => ({
		installations: async () => [
			{ id: 1, account: { login: "KQ" }, suspended_at: null },
			{ id: 2, account: { login: "outside" }, suspended_at: null },
		],
		repositories: async (installation: number) => {
			if (installation !== 1) throw new Error("listed an outside installation");
			return [{ at: now + DAY, rows: repositories.map(([id, full_name]) => ({ id, full_name })) }];
		},
	});
	const admitted = () =>
		rows<{ repository_id: number }>(
			db,
			"SELECT repository_id FROM v_repositories WHERE admitted ORDER BY repository_id",
			{ output_format_json_quote_64bit_integers: "0" },
		);
	await seed(
		db,
		listing([
			[ID.a, "kq/renamed"],
			[ID.b, "kq/b"],
			[ID.fix, "kq/fix"],
			[ID.reuser, "kq/a"],
		]),
		["kq"],
		() => now + DAY,
	);
	expect((await admitted()).map((r) => r.repository_id)).toEqual([ID.a, ID.b, ID.fix, ID.reuser]);
	expect(await rows(db, `SELECT name FROM v_repositories WHERE repository_id = ${ID.a}`)).toEqual([
		{ name: "kq/renamed" },
	]);
});

test("a PR delivery is dated by its repository's update, and ties with a signed rename start the name at the rename", async () => {
	const renamed = now - 2 * DAY;
	// The PR was last updated before the rename, but its delivery shows the repository as the rename left it. It
	// arrives first, so only the tie-break, not arrival, puts the rename ahead of it.
	const delivered = merged([ID.tie, "kq/tie-new"], 1, "", now - 6 * DAY, now - 5 * DAY);
	await deliver("pull_request", {
		...delivered,
		action: "edited",
		pull_request: { ...delivered.pull_request, state: "open", merged_at: null, closed_at: null },
		repository: { ...delivered.repository, updated_at: iso(renamed) },
	});
	await repositoryEvent(
		db,
		{
			action: "renamed",
			repository: { id: ID.tie, full_name: "kq/tie-new", updated_at: iso(renamed) },
			changes: { repository: { name: { from: "tie-old" } } },
		},
		resolve,
	);
	expect(
		await rows(
			db,
			`SELECT source, toString(at) AS at FROM repository_names FINAL WHERE repository_id = ${ID.tie} AND name = 'kq/tie-new' ORDER BY source`,
		),
	).toEqual([
		{ source: "pull_request", at: iso(renamed).replace("T", " ").replace("Z", "") },
		{ source: "repository.renamed", at: iso(renamed).replace("T", " ").replace("Z", "") },
	]);
	expect(
		await rows(
			db,
			"SELECT repository_id, toString(since) AS since FROM v_repository_aliases WHERE name = 'kq/tie-new'",
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([{ repository_id: ID.tie, since: iso(renamed).replace("T", " ").replace("Z", "") }]);
});

test("a rename the App never saw leaves earlier names standing beside a later signed one", async () => {
	// The import saw kq/gap-a; the repository then moved to kq/gap-b unseen, and later signed its move to kq/gap-c.
	await insert(db, "repository_names", [
		{ repository_id: ID.gap, name: "kq/gap-a", at: iso(now - 20 * DAY), source: "import" },
	]);
	await repositoryEvent(
		db,
		{
			action: "renamed",
			repository: { id: ID.gap, full_name: "kq/gap-c", updated_at: iso(now - 2 * DAY) },
			changes: { repository: { name: { from: "gap-b" } } },
		},
		resolve,
	);
	expect(
		await rows(
			db,
			"SELECT name, repository_id FROM v_repository_aliases WHERE startsWith(name, 'kq/gap-') ORDER BY name",
			{ output_format_json_quote_64bit_integers: "0" },
		),
	).toEqual([
		{ name: "kq/gap-a", repository_id: ID.gap },
		{ name: "kq/gap-b", repository_id: ID.gap },
		{ name: "kq/gap-c", repository_id: ID.gap },
	]);
});

test("a transfer records its former name only while GitHub still serves it as the transferred repository", async () => {
	const transferred = now - 2 * DAY;
	// GitHub redirects outside/widget to the repository that moved; a transfer that also renamed leaves outside/gizmo
	// serving nothing; another repository holds outside/squatted.
	served.set("outside/widget", ID.widget);
	served.set("outside/squatted", ID.squatter);
	resolved.length = 0;
	for (const [repository, name, from] of [
		[ID.widget, "kq/widget", { organization: { login: "Outside" } }],
		[ID.gizmo, "kq/gizmo", { user: { login: "outside" } }],
		[ID.squatted, "kq/squatted", { organization: { login: "outside" } }],
	] as const)
		await deliver("repository", {
			action: "transferred",
			repository: { id: repository, full_name: name, updated_at: iso(transferred) },
			changes: { owner: { from } },
			installation: { id: 1 },
		});
	expect(resolved).toEqual(["1 outside/widget", "1 outside/gizmo", "1 outside/squatted"]);
	await installed("kq", [
		[ID.widget, "kq/widget", now - 30 * DAY],
		[ID.gizmo, "kq/gizmo", now - 30 * DAY],
		[ID.squatted, "kq/squatted", now - 30 * DAY],
	]);
	// A fix citing a former name the server never saw before the transfer attributes it to the repository that moved.
	await deliver(
		"pull_request",
		merged(
			[ID.fix, "kq/fix"],
			60,
			["- outside/widget#42 - wrong (found by check)", "- outside/gizmo#43 - wrong (found by check)"].join("\n"),
			now - DAY,
			now - DAY / 2,
		),
	);
	expect(
		await rows(
			db,
			"SELECT repository, repository_id, state FROM v_breakage_references WHERE fix = 60 ORDER BY repository",
		),
	).toEqual([
		{ repository: "outside/gizmo", repository_id: 0, state: "pending" },
		{ repository: "outside/widget", repository_id: ID.widget, state: "admitted" },
	]);
	expect(
		await rows(
			db,
			`SELECT name, repository_id FROM repository_names FINAL WHERE repository_id IN (${ID.widget}, ${ID.gizmo}, ${ID.squatted}) AND startsWith(name, 'outside/') ORDER BY name`,
		),
	).toEqual([{ name: "outside/widget", repository_id: ID.widget }]);
});

test("a transfer whose former-name lookup fails still records its current name and admission, then fails for a redelivery", async () => {
	const transferred = now - DAY;
	installations
		.get(1)!
		.repositories.set(ID.unlooked, { id: ID.unlooked, full_name: "kq/unlooked", created_at: null });
	unavailable.add("outside/unlooked");
	try {
		await deliver(
			"repository",
			{
				action: "transferred",
				repository: { id: ID.unlooked, full_name: "kq/unlooked", updated_at: iso(transferred) },
				changes: { owner: { from: { organization: { login: "outside" } } } },
				installation: { id: 1 },
			},
			undefined,
			500,
		);
	} finally {
		unavailable.clear();
	}
	expect(
		await rows(
			db,
			`SELECT name, source FROM repository_names FINAL WHERE repository_id = ${ID.unlooked} ORDER BY source`,
		),
	).toEqual([
		{ name: "kq/unlooked", source: "repository.transferred" },
		{ name: "kq/unlooked", source: "seed" },
	]);
	expect(
		await rows(db, `SELECT repository_id FROM v_repositories WHERE admitted AND repository_id = ${ID.unlooked}`, {
			output_format_json_quote_64bit_integers: "0",
		}),
	).toEqual([{ repository_id: ID.unlooked }]);
});

test("a session imported before named_at existed reads it at its entry's own time", async () => {
	// The import stamps a row a century before its entry, which only orders replays; named_at undoes the shift.
	await insert(db, "sessions", [
		session({
			session: "century",
			repository: "kq/old",
			repository_id: 0,
			ingested_at: "1926-03-05T00:00:00.000Z",
		}),
	]);
	expect(
		await rows(db, "SELECT toString(named_at) AS named_at FROM sessions FINAL WHERE session = 'century'"),
	).toEqual([{ named_at: "2026-03-05 00:00:00.000" }]);
});

/**
 * A piece of name evidence for the model: `from` marks a signed rename's old name, `to` its new one; `pull` marks a PR
 * delivery's sighting, dated by its payload, which may predate the name.
 */
interface Observation {
	id: number;
	name: string;
	at: number;
	rename?: "from" | "to";
	pull?: boolean;
}

/**
 * The name's holder at `t` as a model reads it. A PR sighting naming the name its repository's next signed rename took
 * is dropped. Then the holder is the latest by `t`, else the earliest, unless that one took the name by a rename, before
 * which no one held it.
 */
function holder(observations: Observation[], name: string, t: number): number {
	const kept = observations.filter((o) => {
		if (!o.pull) return true;
		const next = observations
			.filter((r) => r.id === o.id && r.rename === "to" && r.at > o.at)
			.sort((x, y) => x.at - y.at)[0];
		return next === undefined || next.name !== o.name;
	});
	const seen = kept.filter((o) => o.name === name).sort((x, y) => x.at - y.at || x.id - y.id);
	if (seen.length === 0) return 0;
	const latest = seen.filter((o) => o.at <= t).at(-1);
	if (latest !== undefined) return latest.id;
	return seen[0]!.rename === "to" ? 0 : seen[0]!.id;
}

test("a repository whose last name another took shows apart, and a reposted round or outcome counts once", async () => {
	const numbers = { output_format_json_quote_64bit_integers: "0" };
	// kq/gone was deleted, or renamed where the App never saw, and another repository took its name since.
	await insert(db, "repository_names", [
		{ repository_id: ID.gone, name: "kq/gone", at: iso(now - 10 * DAY), source: "seed" },
		{ repository_id: ID.taker, name: "kq/gone", at: iso(now - 5 * DAY), source: "seed" },
		{ repository_id: ID.fork, name: "kq/fork", at: iso(now - 10 * DAY), source: "seed" },
	]);
	await insert(db, "pulls", [
		pull({ repository: "kq/gone", repository_id: ID.gone, number: 61 }),
		pull({ repository: "kq/gone", repository_id: ID.taker, number: 61 }),
	]);
	expect(
		await rows(
			db,
			"SELECT repository, repository_id FROM v_pulls WHERE number = 61 ORDER BY repository_id",
			numbers,
		),
	).toEqual([
		{ repository: `kq/gone (id ${ID.gone})`, repository_id: ID.gone },
		{ repository: "kq/gone", repository_id: ID.taker },
	]);
	const queued = (repository_id: number) => ({
		repository: "kq/gone",
		repository_id,
		base: "main",
		number: 61,
		candidate: sha(repository_id),
		state: "landed",
		at: iso(now - 1000),
		duration_ms: null,
		reason: null,
	});
	await insert(db, "queue_events", [queued(ID.gone), queued(ID.taker)]);
	await exec(db, "SYSTEM REFRESH VIEW ui_queue");
	await exec(db, "SYSTEM WAIT VIEW ui_queue");
	expect(
		await rows(
			db,
			"SELECT repository, sum(events) AS events FROM ui_queue WHERE days = 1 AND repository LIKE 'kq/gone%' GROUP BY repository ORDER BY repository",
			numbers,
		),
	).toEqual([
		{ repository: "kq/gone", events: 1 },
		{ repository: `kq/gone (id ${ID.gone})`, events: 1 },
	]);

	// `quest review --accept` reposts a round under its repository's name then, and may copy one to another PR.
	const reviewed = (repository: string, repository_id: number, session: string, model: string) =>
		round({ repository, repository_id, number: 61, session, model, findings: 1 });
	await insert(db, "review_rounds", [
		reviewed("kq/gone", ID.gone, "rq-gone", "gone"),
		reviewed("kq/fork-old", ID.fork, "rq-repost", "repost"),
		reviewed("kq/fork", ID.fork, "rq-repost", "repost"),
		reviewed("kq/fork", ID.fork, "rq-copy", "copy"),
		reviewed("kq/gone", ID.taker, "rq-copy", "copy"),
	]);
	expect(
		await rows(
			db,
			"SELECT session, repository FROM v_pr_review_rounds WHERE session LIKE 'rq-%' ORDER BY session, repository",
		),
	).toEqual([
		{ session: "rq-copy", repository: "kq/fork" },
		{ session: "rq-copy", repository: "kq/gone" },
		{ session: "rq-gone", repository: `kq/gone (id ${ID.gone})` },
		{ session: "rq-repost", repository: "kq/fork" },
	]);
	const outcome = (repository: string, repository_id: number, outcome: string) => ({
		repository,
		repository_id,
		number: 61,
		harness: "codex",
		session: "rq-copy",
		round: 1,
		finding: 1,
		outcome,
		reason: "",
	});
	await insert(db, "finding_outcomes", [
		outcome("kq/fork", ID.fork, "fixed"),
		outcome("kq/gone", ID.taker, "refuted"),
		outcome("kq/gone-renamed", ID.taker, "refuted"),
	]);
	await exec(db, "SYSTEM REFRESH VIEW ui_reviewers");
	await exec(db, "SYSTEM WAIT VIEW ui_reviewers");
	expect(
		await rows(
			db,
			"SELECT repository, model, sum(finding_count) AS findings, sum(settled) AS settled, sum(fixed) AS fixed, sum(refuted) AS refuted FROM ui_reviewers WHERE model IN ('copy', 'repost') GROUP BY repository, model ORDER BY repository, model",
			numbers,
		),
	).toEqual([
		{ repository: "kq/fork", model: "copy", findings: 1, settled: 1, fixed: 1, refuted: 0 },
		{ repository: "kq/fork", model: "repost", findings: 1, settled: 0, fixed: 0, refuted: 0 },
		{ repository: "kq/gone", model: "copy", findings: 1, settled: 1, fixed: 0, refuted: 1 },
	]);
});

test("a name its taker renamed away from stays the taker's, and an unnamed ID or a late outcome never moves to it", async () => {
	const numbers = { output_format_json_quote_64bit_integers: "0" };
	// The App saw kq/hop's holder only before another repository took the name by a rename and renamed again, which
	// leaves GitHub redirecting kq/hop to it.
	await insert(db, "repository_names", [
		{ repository_id: ID.hop, name: "kq/hop", at: iso(now - 10 * DAY), source: "seed" },
		{ repository_id: ID.hopper, name: "kq/hop", at: iso(now - 6 * DAY), source: "repository.renamed" },
		{ repository_id: ID.hopper, name: "kq/hopped", at: iso(now - 3 * DAY), source: "repository.renamed" },
	]);
	await insert(db, "pulls", [
		pull({ repository: "kq/hop", repository_id: ID.hop, number: 62 }),
		pull({ repository: "kq/hopped", repository_id: ID.hopper, number: 62 }),
	]);
	expect(
		await rows(db, "SELECT repository, url FROM v_open_prs WHERE number = 62 ORDER BY repository", numbers),
	).toEqual([
		{ repository: `kq/hop (id ${ID.hop})`, url: null },
		{ repository: "kq/hopped", url: "https://github.com/kq/hopped/pull/62" },
	]);

	// An ID no evidence names, posted under the name the taker holds now, keeps its own queue row.
	const queued = (repository: string, repository_id: number) => ({
		repository,
		repository_id,
		base: "main",
		number: 62,
		candidate: sha(repository_id),
		state: "landed",
		at: iso(now - 1000),
		duration_ms: null,
		reason: null,
	});
	// Two IDs no evidence names, posting one name nobody holds, never share a label the /ops panels group by.
	await insert(db, "queue_events", [
		queued("kq/hopped", ID.unnamed),
		queued("kq/hopped", ID.hopper),
		queued("kq/nobody", ID.unnamed),
		queued("kq/nobody", ID.alsoUnnamed),
	]);
	await exec(db, "SYSTEM REFRESH VIEW ui_queue");
	await exec(db, "SYSTEM WAIT VIEW ui_queue");
	expect(
		await rows(
			db,
			"SELECT repository_id, repository, sum(events) AS events FROM ui_queue WHERE days = 1 AND (repository LIKE 'kq/hopped%' OR repository LIKE 'kq/nobody%') GROUP BY repository_id, repository ORDER BY repository_id, repository",
			numbers,
		),
	).toEqual([
		{ repository_id: ID.hopper, repository: "kq/hopped", events: 1 },
		{ repository_id: ID.unnamed, repository: `kq/hopped (id ${ID.unnamed})`, events: 1 },
		{ repository_id: ID.unnamed, repository: `kq/nobody (id ${ID.unnamed})`, events: 1 },
		{ repository_id: ID.alsoUnnamed, repository: `kq/nobody (id ${ID.alsoUnnamed})`, events: 1 },
	]);

	// The /ops queue panels group and filter by ID: an ID posted under two names drops into one row, and a drop posted
	// before kq/hopped's holder took the name stays unresolved (ID 0), marked apart from that holder's under the same name.
	const dropped = (repository: string, repository_id: number, at: number, reason: string) => ({
		...queued(repository, repository_id),
		state: "dropped",
		at: iso(at),
		reason,
	});
	await insert(db, "queue_events", [
		dropped("kq/hopped", ID.unnamed, now - 2000, "hop-drop"),
		dropped("kq/nobody", ID.unnamed, now - 1000, "hop-drop"),
		dropped("kq/hopped", ID.hopper, now - 1000, "hop-drop"),
		dropped("kq/hopped", 0, now - 4 * DAY, "hop-drop"),
	]);
	await exec(db, "SYSTEM REFRESH VIEW ui_queue");
	await exec(db, "SYSTEM WAIT VIEW ui_queue");
	const drops = async (repo?: string) =>
		(
			await rows<{ repository: string; reason: string; drops: number }>(
				db,
				panelRead("drops", new URLSearchParams({ days: "7", ...(repo ? { repo } : {}) })).sql,
				numbers,
			)
		)
			.filter(({ reason }) => reason === "hop-drop")
			.map(({ repository, drops }) => ({ repository, drops }))
			.sort((a, b) => a.repository.localeCompare(b.repository) || a.drops - b.drops);
	expect(await drops()).toEqual([
		{ repository: "kq/hopped", drops: 1 },
		{ repository: "kq/hopped (id 0)", drops: 1 },
		{ repository: `kq/nobody (id ${ID.unnamed})`, drops: 2 },
	]);
	// Each row's label selects only that row.
	for (const label of ["kq/hopped", "kq/hopped (id 0)", `kq/nobody (id ${ID.unnamed})`])
		expect(await drops(label)).toEqual((await drops()).filter(({ repository }) => repository === label));
	expect(await drops(`kq/hopped (id ${ID.unnamed})`)).toEqual([
		{ repository: `kq/nobody (id ${ID.unnamed})`, drops: 2 },
	]);

	// The session-backed /ops panels key the same way.
	const hopSession = (name: string, repository: string, repository_id: number, at: number) =>
		session({
			session: name,
			repository,
			repository_id,
			named_at: iso(at),
			start: iso(at - 1000),
			end: iso(at),
			models: [
				{
					model: "hop-model",
					effort: "high",
					input: 0,
					cache_write: 0,
					cache_read: 100,
					output: 0,
					cost: 0,
					complete: true,
				},
			],
			raw: JSON.stringify({
				shell: [
					{
						cpu: 1,
						shared: false,
						calls: [{ command: "hop-cmd", start: iso(at - 500), end: iso(at - 400) }],
					},
				],
			}),
		});
	await insert(db, "sessions", [
		hopSession("hop-a", "kq/hopped", ID.unnamed, now - 2000),
		hopSession("hop-b", "kq/nobody", ID.unnamed, now - 1000),
		hopSession("hop-c", "kq/hopped", ID.hopper, now - 1000),
		hopSession("hop-d", "kq/hopped", 0, now - 4 * DAY),
	]);
	for (const view of ["ui_shell_exits", "ui_prompt_cache"]) {
		await exec(db, `SYSTEM REFRESH VIEW ${view}`);
		await exec(db, `SYSTEM WAIT VIEW ${view}`);
	}
	const panel = async (id: "shellExits" | "promptCache", repo?: string) =>
		(
			await rows<{
				repository: string;
				command?: string;
				model?: string;
				calls?: number;
				cache_read_tokens?: number;
			}>(db, panelRead(id, new URLSearchParams({ days: "7", ...(repo ? { repo } : {}) })).sql, numbers)
		)
			.filter(({ command, model }) => command === "hop-cmd" || model === "hop-model")
			.map(({ repository, calls, cache_read_tokens }) => ({ repository, count: calls ?? cache_read_tokens }))
			.sort((a, b) => a.repository.localeCompare(b.repository));
	for (const [id, unit] of [
		["shellExits", 1],
		["promptCache", 100],
	] as const) {
		const all = [
			{ repository: "kq/hopped", count: unit },
			{ repository: "kq/hopped (id 0)", count: unit },
			{ repository: `kq/nobody (id ${ID.unnamed})`, count: 2 * unit },
		];
		expect(await panel(id)).toEqual(all);
		for (const { repository } of all)
			expect(await panel(id, repository)).toEqual(all.filter((row) => row.repository === repository));
	}

	// A round posted while kq/hop was its first holder's, then outcomes sent after the rename naming the round's name:
	// one its post's ID does not cover, and one a post by the name's next holder carried with that holder's ID. Each
	// settles that round, not one of kq/hop's holder now.
	await insert(db, "review_rounds", [
		round({
			repository: "kq/hop",
			repository_id: ID.hop,
			number: 62,
			session: "rq-late",
			model: "late",
			findings: 2,
		}),
	]);
	await insert(db, "finding_outcomes", [
		{
			repository: "kq/hop",
			repository_id: 0,
			named_at: iso(now - DAY),
			number: 62,
			harness: "codex",
			session: "rq-late",
			round: 1,
			finding: 1,
			outcome: "fixed",
			reason: "",
		},
		{
			repository: "kq/hop",
			repository_id: ID.hopper,
			named_at: iso(now - 4 * DAY),
			number: 62,
			harness: "codex",
			session: "rq-late",
			round: 1,
			finding: 2,
			outcome: "refuted",
			reason: "",
		},
	]);
	await exec(db, "SYSTEM REFRESH VIEW ui_reviewers");
	await exec(db, "SYSTEM WAIT VIEW ui_reviewers");
	expect(
		await rows(
			db,
			"SELECT repository, sum(settled) AS settled, sum(fixed) AS fixed, sum(refuted) AS refuted FROM ui_reviewers WHERE model = 'late' GROUP BY repository",
			numbers,
		),
	).toEqual([{ repository: `kq/hop (id ${ID.hop})`, settled: 2, fixed: 1, refuted: 1 }]);
});

/** A random history of 4 repositories (IDs from `base` + 1) sighted and renamed among 3 names under `prefix`. */
function history(seed: number, sightings: number, renames: number, prefix: string, base: number) {
	let state = seed;
	const random = (n: number) => {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		return state % n;
	};
	const names = ["a", "b", "c"].map((n) => `${prefix}/${n}`);
	// Distinct instants, so no two pieces of evidence tie.
	const minutes = Array.from({ length: 200 }, (_, i) => i);
	const instant = () => Date.UTC(2026, 0, 1) + minutes.splice(random(minutes.length), 1)[0]! * 60_000;
	const observations: Observation[] = Array.from({ length: sightings }, () => ({
		id: base + 1 + random(4),
		name: names[random(names.length)]!,
		at: instant(),
		pull: random(2) === 0,
	}));
	// Signed renames, each its old name a millisecond before its new one.
	for (let i = 0; i < renames; i++) {
		const id = base + 1 + random(4);
		const from = names[random(names.length)]!;
		const to = names[random(names.length)]!;
		const at = instant() + 30_000;
		observations.push({ id, name: from, at: at - 1, rename: "from" }, { id, name: to, at, rename: "to" });
	}
	return { names, observations, random };
}

/** Record `observations` as the evidence they model. */
async function observe(observations: Observation[]) {
	const source = { from: "repository.renamed.from", to: "repository.renamed" } as const;
	await insert(
		db,
		"repository_names",
		observations.map((o) => ({
			repository_id: o.id,
			name: o.name,
			at: iso(o.at),
			source: o.rename !== undefined ? source[o.rename] : o.pull ? "pull_request" : "seed",
		})),
	);
}

test("name resolution matches a model over random rename and reuse histories", async () => {
	await exec(db, "TRUNCATE TABLE repository_names");
	const { names, observations, random } = history(12345, 60, 8, "m", 0);
	await observe(observations);
	const probes = Array.from({ length: 300 }, () => ({
		name: [...names, "m/none"][random(names.length + 1)]!,
		t: Date.UTC(2026, 0, 1) + (random(210) - 5) * 60_000 + random(4) * 15_000,
	}));
	await exec(db, "CREATE TABLE probes (i UInt32, name String, t DateTime64(3, 'UTC')) ENGINE = Memory");
	await insert(
		db,
		"probes",
		probes.map((p, i) => ({ i, name: p.name, t: iso(p.t) })),
	);
	const resolved = await rows<{ id: number }>(
		db,
		`WITH (SELECT aliases FROM v_alias_lookup) AS aliases
		SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= t, aliases[name]), 2) AS id FROM probes ORDER BY i`,
		{ output_format_json_quote_64bit_integers: "0" },
	);
	expect(resolved.map((r) => r.id)).toEqual(probes.map((p) => holder(observations, p.name, p.t)));
});

test("shown names match a model over many short random histories", async () => {
	await exec(db, "TRUNCATE TABLE repository_names");
	// Short histories, apart by name and ID, so a name's taker often renames away again.
	const all = Array.from({ length: 50 }, (_, k) => history(k + 1, 8, 3, `h${k}`, 10 * k).observations);
	await observe(all.flat());
	// Each ID shows its latest name, marked while that name resolves to another ID now.
	const expected = all.flatMap((observations) =>
		[...new Set(observations.map((o) => o.id))].map((id) => {
			const name = observations.filter((o) => o.id === id).sort((x, y) => y.at - x.at)[0]!.name;
			const now = holder(observations, name, Infinity);
			return { repository_id: id, shown: now === 0 || now === id ? name : `${name} (id ${id})` };
		}),
	);
	const viewed = await rows<{ repository_id: number; shown: string }>(
		db,
		"SELECT repository_id, shown FROM v_repositories ORDER BY repository_id",
		{ output_format_json_quote_64bit_integers: "0" },
	);
	expect(viewed).toEqual(expected.sort((a, b) => a.repository_id - b.repository_id));
	// Some IDs show marked, so the check covers marking too.
	expect(viewed.filter((r) => r.shown.includes(" (id ")).length).toBeGreaterThan(0);
});

test("clearing an incident ID preserves sibling incidents sharing the same pair", async () => {
	const repository = [1711, "kq/edit-siblings"] as const;
	await installed("kq", [[...repository]]);
	await deliver(
		"pull_request",
		merged(
			[...repository],
			9,
			[
				`- ${repository[1]}#1 - first (found by check; incident first)`,
				`- ${repository[1]}#1 - second (found by canary; incident second)`,
			].join("\n"),
			OPENED,
			MERGED,
		),
	);
	const listed = () =>
		rows(db, `SELECT incident, culprit, fix, found FROM v_breakages WHERE repository_id = 1711 ORDER BY incident`);
	const first = { incident: "first", culprit: 1, fix: 9, found: "check" };
	const second = { incident: "second", culprit: 1, fix: 9, found: "canary" };
	expect(await listed()).toEqual([first, second]);
	await override(
		db,
		JSON.stringify({ target: { repository: repository[0], incident: "first" }, replacement: { incident: null } }),
	);
	expect(await listed()).toEqual([{ ...first, incident: "" }, second]);
});

test("a decision refuses an incident with no indexed fix", async () => {
	const repository = [1713, "kq/edit-open"] as const;
	await installed("kq", [[...repository]]);
	await insert(db, "breakage_reports", [
		breakage({ repository: repository[1], repository_id: repository[0], incident: "open", fix: 0, sender: 42 }),
	]);
	const decision = JSON.stringify({ target: { repository: repository[0], incident: "open" }, replacement: null });
	await expect(override(db, decision)).rejects.toThrow("target has no indexed fix");
	expect(await rows(db, "SELECT 1 FROM breakage_overrides WHERE source.1 = 1713")).toEqual([]);
});

test("replacing an incident suppresses the bare attribution it previously absorbed", async () => {
	const repository = [1712, "kq/edit-destination"] as const;
	await installed("kq", [[...repository]]);
	const fix = merged(
		[...repository],
		9,
		[
			`- ${repository[1]}#1 - source (found by check; incident source)`,
			`- ${repository[1]}#2 - destination (found by check; incident destination)`,
		].join("\n"),
		OPENED,
		MERGED,
	);
	await deliver("pull_request", fix);
	const bareDestination = breakage({
		repository: repository[1],
		repository_id: repository[0],
		fix_repository: repository[1],
		fix_repository_id: repository[0],
		culprit: 2,
		fix: 9,
		sender: 42,
		at: iso(OPENED),
	});
	await insert(db, "breakage_reports", [bareDestination]);
	await insert(db, "sessions", [
		session({
			repository: repository[1],
			repository_id: repository[0],
			session: "destination-fix",
			pulls: [9],
			cost: 12,
		}),
	]);
	const listed = () =>
		rows(
			db,
			`SELECT incident, culprit, fix FROM v_escaped_bugs WHERE culprit_repository_id = 1712 ORDER BY incident`,
		);
	const costs = () =>
		rows(db, `SELECT number, fix_cost FROM v_pr_cost WHERE repository_id = 1712 AND fix_cost > 0 ORDER BY number`);
	const source = { incident: "source", culprit: 1, fix: 9 };
	expect(await listed()).toEqual([{ incident: "destination", culprit: 2, fix: 9 }, source]);
	expect(await costs()).toEqual([
		{ number: 1, fix_cost: 6 },
		{ number: 2, fix_cost: 6 },
	]);
	await override(
		db,
		JSON.stringify({
			target: { repository: repository[0], incident: "source" },
			replacement: { incident: "destination" },
		}),
	);
	const corrected = [{ ...source, incident: "destination" }];
	expect(await listed()).toEqual(corrected);
	await deliver("pull_request", fix);
	await insert(db, "breakage_reports", [{ ...bareDestination, at: iso(MERGED) }]);
	expect(await listed()).toEqual(corrected);
	expect(await costs()).toEqual([{ number: 1, fix_cost: 12 }]);
});

test("breakage decisions survive redelivery and reimport and determine fix costs and escapes", async () => {
	const removed = [1701, "kq/edit-removed"] as const;
	const wrong = [1702, "kq/edit-wrong"] as const;
	const right = [1703, "kq/edit-right"] as const;
	const kept = [1704, "kq/edit-kept"] as const;
	const fixing = [1705, "kq/edit-fixing"] as const;
	const reused = [1706, removed[1]] as const;
	const repositories = [removed, wrong, right, kept, fixing];
	clock = now - 20 * DAY;
	await installed(
		"kq",
		repositories.map(([id, name]) => [id, name]),
	);

	const record = {
		repository: removed[1],
		culprit: { number: 1, merged: null, tier: null, size: null, writers: [], reviewers: [] },
		fix: 9,
		incident: null,
		found: "check",
		at: iso(OPENED),
	};
	const archive = new Map<string, Entry>();
	const archived = (at: number, id: number, name: string, breakages: object[]) =>
		archive.set(`log/posts/${at}.json`, {
			kind: "records",
			at,
			context: { sender: 0, repositories: { [name]: id } },
			body: JSON.stringify({ records: [], breakages }),
		});
	const source: Source = {
		async *keys(prefix) {
			yield* [...archive.keys()].filter((key) => key.startsWith(prefix)).sort();
		},
		read: async (key) => JSON.stringify(archive.get(key)),
	};
	const replay = async () => {
		const sink = clickhouseSink(db);
		await backfill(source, sink);
		await sink.flush();
	};
	archived(MERGED, ...removed, [record]);
	await replay();

	const same = merged([...removed], 9, `- ${removed[1]}#1 - wrong (found by check)`, OPENED, MERGED);
	const cross = merged(
		[...fixing],
		9,
		[
			`- ${wrong[1]}#2 - wrong (found by check; incident before)`,
			`- ${right[1]}#3 - right (found by check; incident after)`,
			`- ${kept[1]}#4 - keep (found by check)`,
		].join("\n"),
		OPENED,
		MERGED,
	);
	await deliver("pull_request", same);
	await deliver("pull_request", cross);
	// This bare foreign pair folds into the incident and must move with the correction.
	await insert(db, "breakage_reports", [
		breakage({
			repository: wrong[1],
			repository_id: wrong[0],
			sender: 42,
			culprit: 2,
			fix_repository: fixing[1],
			fix_repository_id: fixing[0],
			fix: 9,
			at: iso(OPENED),
		}),
	]);
	await insert(
		db,
		"pulls",
		repositories.slice(0, 4).map(([id, name], index) =>
			pull({
				repository: name,
				repository_id: id,
				number: index + 1,
				state: "merged",
				merged_at: iso(LANDED),
				updated_at: iso(LANDED),
			}),
		),
	);
	await insert(db, "sessions", [
		session({ repository: fixing[1], repository_id: fixing[0], session: "edit-fix", pulls: [9], cost: 12 }),
		...repositories.slice(0, 4).map(([id, name], index) =>
			session({
				repository: name,
				repository_id: id,
				session: `edit-${id}`,
				pulls: [index + 1],
				model: `edit-${id}`,
			}),
		),
	]);
	const reader = { ...db, user: "quest_ro", password: "reader" };
	const listed = () =>
		rows(
			reader,
			`SELECT culprit_repository AS repository, culprit, incident, fix_repository, found FROM v_escaped_bugs
			WHERE culprit_repository_id BETWEEN 1701 AND 1706 ORDER BY culprit_repository_id`,
		);
	const costs = () =>
		rows(
			reader,
			`SELECT repository, number, fix_cost FROM v_pr_cost
			WHERE repository_id BETWEEN 1701 AND 1706 AND fix_cost > 0 ORDER BY repository_id`,
		);
	const escapes = async () =>
		(
			await rows<{ escaped_7d: number }>(
				reader,
				"SELECT escaped_7d FROM v_model_cells WHERE model LIKE 'edit-%' ORDER BY model",
			)
		).map(({ escaped_7d }) => Number(escaped_7d));
	expect(await listed()).toHaveLength(4);
	expect(await costs()).toEqual([
		{ repository: wrong[1], number: 2, fix_cost: 4 },
		{ repository: right[1], number: 3, fix_cost: 4 },
		{ repository: kept[1], number: 4, fix_cost: 4 },
	]);
	expect(await escapes()).toEqual([1, 1, 1, 1]);

	const scratch = mkdtempSync(join(tmpdir(), "quest-overrides-"));
	try {
		const decide = async (name: string, decision: object) => {
			const file = join(scratch, `${name}.json`);
			writeFileSync(file, JSON.stringify(decision));
			const child = Bun.spawn(
				[process.execPath, "--no-env-file", join(import.meta.dir, "../src/breakage-override.ts"), file],
				{
					env: {
						...process.env,
						CLICKHOUSE_URL: db.url,
						CLICKHOUSE_USER: db.user,
						CLICKHOUSE_PASSWORD: db.password,
					},
					stdout: "ignore",
					stderr: "pipe",
				},
			);
			const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(code, stderr).toBe(0);
		};
		const removal = {
			target: { repository: removed[0], culprit: 1, fix: { repository: removed[0], number: 9 } },
			replacement: null,
		};
		const target = { repository: wrong[0], incident: "before" };
		const initial = {
			target,
			replacement: { repository: right[0], culprit: 3, incident: "intermediate" },
		};
		const correction = { target, replacement: { incident: "after", found: null } };
		await decide("remove", removal);
		await decide("initial", initial);
		expect(await listed()).toContainEqual({
			repository: right[1],
			culprit: 3,
			incident: "intermediate",
			fix_repository: fixing[1],
			found: "check",
		});
		await decide("correct", correction);
		await decide("remove", removal);
		await decide("initial", initial);
		await decide("correct", correction);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}

	const expected = [
		{ repository: right[1], culprit: 3, incident: "after", fix_repository: fixing[1], found: null },
		{ repository: kept[1], culprit: 4, incident: null, fix_repository: fixing[1], found: "check" },
	];
	const divided = [
		{ repository: right[1], number: 3, fix_cost: 6 },
		{ repository: kept[1], number: 4, fix_cost: 6 },
	];
	expect(await listed()).toEqual(expected);
	expect(await costs()).toEqual(divided);
	expect(await escapes()).toEqual([0, 0, 1, 1]);
	await deliver(
		"pull_request",
		merged([...removed], 9, `- ${removed[1]}#1 - wrong (found by check; incident late)`, OPENED, MERGED),
	);
	expect(await listed()).toEqual(expected);
	clock = now - 4 * DAY;
	const alert = { ...record, repository: wrong[1], culprit: null, fix: null, incident: "before", found: "canary" };
	expect((await post(wrong[0], [{ ...alert, removed: false }])).status).toBe(400);
	const uploaded = await post(wrong[0], [alert]);
	expect(uploaded.status, await uploaded.text()).toBe(200);
	expect(await listed()).toEqual(expected);
	await expect(exec(reader, "INSERT INTO breakage_overrides (request, removed) VALUES ('no', true)")).rejects.toThrow(
		/READONLY|ACCESS_DENIED/,
	);

	const renamed = "kq/edit-renamed";
	clock = now - 3 * DAY;
	installations.get(1)!.repositories.set(removed[0], { id: removed[0], full_name: renamed, created_at: null });
	await deliver("repository", {
		action: "renamed",
		installation: { id: 1 },
		repository: { id: removed[0], full_name: renamed, updated_at: iso(clock) },
		changes: { repository: { name: { from: "edit-removed" } } },
	});
	archived(clock, removed[0], renamed, []);
	clock = now - 2 * DAY;
	await installed("kq", [[...reused, clock]]);
	archived(now - DAY, ...reused, [{ ...record, at: iso(now - DAY) }]);
	await replay();
	await deliver("pull_request", same);
	await deliver("pull_request", cross);
	await replay();
	for (const statement of statements(migrations().find(({ name }) => name === "breakage_overrides")!.sql))
		await exec(db, statement);
	expect(await listed()).toEqual([
		...expected,
		{ repository: reused[1], culprit: 1, incident: null, fix_repository: reused[1], found: "check" },
	]);
	expect(await costs()).toEqual(divided);
	expect(await escapes()).toEqual([0, 0, 1, 1]);
	expect(
		await rows(db, "SELECT count() AS decisions FROM breakage_overrides WHERE source.1 IN (1701, 1702)"),
	).toEqual([{ decisions: 3 }]);
	expect(
		await rows(
			db,
			"SELECT incident, culprit, fix FROM breakage_reports FINAL WHERE repository = 'kq/edit-wrong' AND sender = 0",
		),
	).toEqual([{ incident: "before", culprit: 2, fix: 9 }]);
});
