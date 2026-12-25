// v_sized_sessions: unrouted sessions take their quest's size as of their start (else their only PR's size) for spend,
// while sessions.size and the routing views stay routed-only.

import { beforeAll, expect, test } from "bun:test";

import { parameters, queries } from "../dashboards/queries";
import { type Connection, insert, rows } from "../src/shared/clickhouse";
import { sharedClickHouse } from "./clickhouse";
import { admit, DAY, iso, pull, session, sha, snapshot } from "./seed";

const REPOSITORY = "sizes/view";
const QUEST = "quest/m0/a.md";
const DELETED = "quest/m0/d.md";
const NOW = Date.now();

let db: Connection;
let reader: Connection;

let started = 0;
/**
 * A hand-started session: no route record, so no size, model, or effort. Each starts at its own millisecond, since
 * Claude sessions sharing one read as snapshots of a single resumed session.
 */
const unrouted = (name: string, start: number, fields: Record<string, unknown> = {}) => {
	const at = start + ++started;
	return session({
		repository: REPOSITORY,
		session: name,
		size: null,
		model: null,
		effort: null,
		start: iso(at),
		end: iso(at + 60_000),
		cost: 1,
		...fields,
	});
};

beforeAll(async () => {
	const clickhouse = await sharedClickHouse();
	db = clickhouse.db;
	reader = clickhouse.reader;
	await admit(db, REPOSITORY);
	// The quest is S on main until it is resized to L two days ago, when DELETED leaves main.
	const before = snapshot(REPOSITORY, 1, NOW - 10 * DAY, [
		{ path: QUEST, size: "S" },
		{ path: DELETED, size: "XL" },
	]);
	const after = snapshot(REPOSITORY, 2, NOW - 2 * DAY, [{ path: QUEST, size: "L" }]);
	await insert(db, "quest_trees", [before.tree, after.tree]);
	await insert(db, "quest_snapshots", [...before.quests, ...after.quests]);
	await insert(db, "pulls", [
		pull({ repository: REPOSITORY, number: 7, head_sha: sha(7), size: "XS" }),
		pull({ repository: REPOSITORY, number: 8, head_sha: sha(8), size: "XL" }),
		pull({ repository: REPOSITORY, number: 9, head_sha: sha(9), quest: QUEST, size: null }),
		pull({ repository: REPOSITORY, number: 10, head_sha: sha(10), quest: DELETED, size: "S" }),
		// A retirement PR names its quest but records no Models size.
		pull({ repository: REPOSITORY, number: 11, head_sha: sha(11), quest: QUEST, size: null }),
	]);
	await insert(db, "sessions", [
		unrouted("hand", NOW - 5 * DAY, { quest: QUEST, pulls: [9] }),
		unrouted("late", NOW - 1 * DAY, { quest: QUEST }),
		session({
			repository: REPOSITORY,
			session: "routed",
			quest: QUEST,
			size: "M",
			start: iso(NOW - 5 * DAY),
			cost: 1,
		}),
		unrouted("early", NOW - 20 * DAY, { quest: QUEST }),
		unrouted("missing", NOW - 5 * DAY, { quest: "quest/m0/missing.md" }),
		unrouted("pulled", NOW - 5 * DAY, { pulls: [7] }),
		unrouted("ambiguous", NOW - 5 * DAY, { pulls: [7, 8] }),
		unrouted("deleted", NOW - 1 * DAY, { quest: DELETED, pulls: [10] }),
		// A retire branch records no session quest, so its only PR names it.
		unrouted("retire", NOW - 5 * DAY, { pulls: [11] }),
	]);
});

test("unrouted sessions resolve their quest's size as of their start, else their only PR's", async () => {
	const sized = await rows<{ session: string; size: string | null; size_source: string | null }>(
		reader,
		"SELECT session, size, size_source FROM v_sized_sessions ORDER BY session",
	);
	expect(sized).toEqual([
		// Two PRs leave the size ambiguous.
		{ session: "ambiguous", size: null, size_source: null },
		// The tree when it started no longer held its quest, so its PR's size wins over the deleted quest's.
		{ session: "deleted", size: "S", size_source: "pull" },
		// No snapshot yet held the quest, and it names no PR.
		{ session: "early", size: null, size_source: null },
		// The later resize to L leaves this earlier session at S.
		{ session: "hand", size: "S", size_source: "quest" },
		{ session: "late", size: "L", size_source: "quest" },
		{ session: "missing", size: null, size_source: null },
		{ session: "pulled", size: "XS", size_source: "pull" },
		{ session: "retire", size: "S", size_source: "quest" },
		{ session: "routed", size: "M", size_source: "routed" },
	]);
});

test("routing evidence stays routed-only", async () => {
	// sessions.size is never rewritten.
	expect(await rows(reader, "SELECT session FROM v_sessions WHERE size IS NOT NULL ORDER BY session")).toEqual([
		{ session: "routed" },
	]);
	// PR 9's only writer was unrouted, so it keeps no routed size.
	expect(
		await rows(reader, "SELECT size, model FROM ui_writer_pulls WHERE number = 9 AND repository = {repo:String}", {
			param_repo: REPOSITORY,
		}),
	).toEqual([{ size: null, model: "unknown" }]);
	expect(await rows(reader, "SELECT size, sessions FROM ui_models WHERE size IS NOT NULL")).toEqual([
		{ size: "M", sessions: 1 },
	]);
});

test("the spend breakdown splits by resolved size", async () => {
	const params = parameters(new URLSearchParams({ days: "30", repo: REPOSITORY, dimension: "size" }));
	const breakdown = await rows<{ series: string | null; spend_usd: number }>(reader, queries.breakdown.sql, {
		...params,
		use_query_cache: "0",
		output_format_json_quote_64bit_integers: "0",
	});
	const totals = new Map<string | null, number>();
	for (const row of breakdown) totals.set(row.series, (totals.get(row.series) ?? 0) + row.spend_usd);
	// Unknown size holds early, missing, and ambiguous.
	expect(Object.fromEntries(totals)).toEqual({ S: 3, L: 1, M: 1, XS: 1, null: 3 });
});
