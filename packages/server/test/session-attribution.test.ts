// Matching sessions to PRs on the server: which PRs and role v_sessions, and what reads it, gives a session its host sent
// without any. tests/e2e/attribution.test.ts holds the same view to a second matcher over random session trees.

import { beforeAll, expect, test } from "bun:test";

import { experiments } from "../dashboards/routing";
import { type Connection, exec, insert, rows } from "../src/shared/clickhouse";
import { attributeSessions, refreshViews, sharedClickHouse } from "./clickhouse";
import { admit, DAY, iso, pull, repositoryId, session } from "./seed";

const HOUR = DAY / 24;
const START = Date.now() - 5 * DAY;
const at = (hours: number) => iso(START + hours * HOUR);

let db: Connection;
let reader: Connection;
beforeAll(async () => {
	({ db, reader } = await sharedClickHouse());
});

/** A PR of `repository` from its own branch, open since hour `opened`. */
const pr = (repository: string, number: number, head_ref: string, opened: number, fields = {}) =>
	pull({
		repository,
		number,
		head_ref,
		head_repository: repository,
		head_repository_id: repositoryId(repository),
		opened_at: at(opened),
		...fields,
	});

/** A branch reached from hour `first` to `last` in a checkout pushing to `head_repository`. */
const reached = (
	head_repository: string,
	name: string,
	first: number,
	last: number,
	recorded: number | null = null,
) => ({
	name,
	first: at(first),
	last: at(last),
	head_repository,
	pull: recorded,
});

/** A session over hours `start` to `end` whose host guessed its role and named no PR. */
const guessed = (repository: string, name: string, start: number, end: number, fields = {}) =>
	session({
		repository,
		session: name,
		start: at(start),
		end: at(end),
		role: "interactive",
		role_explicit: false,
		reached_branches: [],
		...fields,
	});

/** Store `pulls` and `sessions`, match them, and return each session's PRs and role as v_sessions reads them. */
async function resolve(repository: string, pulls: object[], sessions: object[]) {
	if (pulls.length > 0) await insert(db, "pulls", pulls as Record<string, unknown>[]);
	await insert(db, "sessions", sessions as Record<string, unknown>[]);
	await attributeSessions(db);
	const found = await rows<{ session: string; pulls: number[]; role: string }>(
		reader,
		"SELECT session, pulls, role FROM v_sessions WHERE repository = {repo:String} ORDER BY session",
		{ param_repo: repository },
	);
	return Object.fromEntries(found.map(({ session, pulls, role }) => [session, [pulls, role]]));
}

test("a session takes the PR of the branch it left last, unless it recorded another there", async () => {
	const repo = "attribution/latest";
	expect(
		await resolve(
			repo,
			[pr(repo, 1, "old", 0), pr(repo, 2, "new", 10), pr(repo, 3, "new", 11), pr(repo, 4, "elsewhere", 0)],
			[
				guessed(repo, "two-branches", 5, 20, {
					reached_branches: [reached(repo, "old", 5, 8), reached(repo, "new", 7, 20)],
				}),
				// The latest heads nothing, so the one before it does.
				guessed(repo, "falls-back", 5, 20, {
					reached_branches: [reached(repo, "unopened", 9, 20), reached(repo, "old", 5, 8)],
				}),
				guessed(repo, "recorded", 5, 20, {
					reached_branches: [reached(repo, "old", 5, 8), reached(repo, "new", 7, 20, 4)],
				}),
				// Its own word stands against any branch.
				guessed(repo, "sent", 5, 20, { pulls: [1], reached_branches: [reached(repo, "new", 7, 20)] }),
			],
		),
	).toEqual({
		"two-branches": [[2], "implementing"],
		"falls-back": [[1], "iterating"],
		recorded: [[4], "iterating"],
		sent: [[1], "iterating"],
	});
});

test("work before a PR opens counts, and work after it closes belongs to the next on the branch", async () => {
	const repo = "attribution/reuse";
	expect(
		await resolve(
			repo,
			[pr(repo, 1, "fix", 10, { state: "closed", closed_at: at(20) }), pr(repo, 2, "fix", 30)],
			[
				guessed(repo, "before", 1, 2, { reached_branches: [reached(repo, "fix", 1, 2)] }),
				guessed(repo, "during", 12, 15, { reached_branches: [reached(repo, "fix", 12, 15)] }),
				guessed(repo, "between", 22, 25, { reached_branches: [reached(repo, "fix", 22, 25)] }),
			],
		),
	).toEqual({
		before: [[1], "implementing"],
		during: [[1], "iterating"],
		between: [[2], "implementing"],
	});
});

test("only a PR from the repository the checkout pushed to counts, by its ID across a rename", async () => {
	const [repo, fork, stranger] = ["attribution/forks", "mine/forks", "stranger/forks"];
	await admit(db, repo);
	await insert(db, "repository_names", [
		{ repository_id: 77, name: "mine/old-name", at: "2000-01-01T00:00:00Z", source: "seed" },
	]);
	const from = (name: string, id = repositoryId(name)) => ({ head_repository: name, head_repository_id: id });
	expect(
		await resolve(
			repo,
			[
				pr(repo, 1, "patch", 0, from(stranger)),
				pr(repo, 2, "both", 0, from(repo)),
				pr(repo, 3, "both", 0, from(fork)),
				pr(repo, 4, "moved", 0, from("mine/new-name", 77)),
				pr(repo, 5, "main", 0, from(fork)),
				pr(repo, 6, "deleted", 0, { head_repository: "", head_repository_id: 0 }),
			],
			[
				guessed(repo, "stranger", 1, 2, { reached_branches: [reached(repo, "patch", 1, 2)] }),
				guessed(repo, "fork", 1, 2, { reached_branches: [reached(fork, "both", 1, 2)] }),
				// A checkout of both cannot tell whose branch it was on.
				guessed(repo, "ambiguous", 1, 2, {
					reached_branches: [reached(repo, "both", 1, 2), reached(fork, "both", 1, 2)],
				}),
				guessed(repo, "renamed", 1, 2, { reached_branches: [reached("mine/old-name", "moved", 1, 2)] }),
				// Every session passes through a default branch, whichever PR one heads.
				guessed(repo, "default", 1, 2, { reached_branches: [reached(fork, "main", 1, 2)] }),
				guessed(repo, "deleted", 1, 2, { reached_branches: [reached(repo, "deleted", 1, 2)] }),
			],
		),
	).toEqual({
		stranger: [[], "interactive"],
		fork: [[3], "iterating"],
		ambiguous: [[], "interactive"],
		renamed: [[4], "iterating"],
		default: [[], "interactive"],
		deleted: [[], "interactive"],
	});
});

test("PRs and roles pass between a session and its sub-agents within a host and repository", async () => {
	const [repo, other] = ["attribution/lineage", "attribution/other"];
	const on = (name: string, first: number) => ({ reached_branches: [reached(repo, name, first, first + 1)] });
	const pulls = [pr(repo, 1, "quest/m0/a", 5), pr(repo, 2, "quest/m0/b", 0), pr(other, 1, "quest/m0/c", 0)];
	const sessions = [
		guessed(repo, "coordinator", 1, 9),
		guessed(repo, "writer-a", 1, 2, { parent: "coordinator", ...on("quest/m0/a", 1) }),
		guessed(repo, "writer-b", 1, 2, { parent: "coordinator", ...on("quest/m0/b", 1) }),
		guessed(repo, "helper", 1, 2, { parent: "writer-b" }),
		// It works on whatever its coordinator hands out.
		guessed(repo, "scout", 1, 2, { parent: "coordinator" }),
		guessed(repo, "other-host", 1, 2, { parent: "writer-b", host: "laptop" }),
		// A number means another PR in another repository.
		guessed(other, "other-repository", 1, 2, { parent: "writer-b" }),
	];
	expect(await resolve(repo, pulls, sessions)).toEqual({
		coordinator: [[1, 2], "coordinating"],
		"writer-a": [[1], "implementing"],
		"writer-b": [[2], "iterating"],
		helper: [[2], "iterating"],
		scout: [[1, 2], "interactive"],
		"other-host": [[], "interactive"],
	});
	expect(await rows(reader, `SELECT pulls FROM v_sessions WHERE session = 'other-repository'`)).toEqual([
		{ pulls: [] },
	]);
});

test("a session under a review stays on the PR it reviews, whatever its checkout heads", async () => {
	const repo = "attribution/review";
	expect(
		await resolve(
			repo,
			[pr(repo, 1, "quest/m0/a", 0), pr(repo, 2, "quest/m0/b", 0)],
			[
				guessed(repo, "reviewer", 1, 9, { pulls: [1], role: "reviewing", role_explicit: true }),
				guessed(repo, "probe", 1, 2, {
					parent: "reviewer",
					cost: 5,
					reached_branches: [reached(repo, "quest/m0/b", 1, 2)],
				}),
				guessed(repo, "deeper", 1, 2, { parent: "probe", reached_branches: [reached(repo, "quest/m0/b", 1, 2)] }),
			],
		),
	).toEqual({
		reviewer: [[1], "reviewing"],
		probe: [[1], "reviewing"],
		deeper: [[1], "reviewing"],
	});
	expect(await rows(reader, `SELECT session FROM v_writer_spend WHERE repository = '${repo}'`)).toEqual([]);
});

test("a loop in reported lineage and a chain past the bound still resolve", async () => {
	const repo = "attribution/loop";
	const depth = 80;
	const chain = Array.from({ length: depth }, (_, i) =>
		guessed(repo, `deep-${i}`, 1, 2, {
			parent: i === 0 ? null : `deep-${i - 1}`,
			...(i === 0 && { reached_branches: [reached(repo, "fix", 1, 2)] }),
		}),
	);
	const found = await resolve(
		repo,
		[pr(repo, 1, "fix", 0)],
		[
			guessed(repo, "a", 1, 2, { parent: "b", reached_branches: [reached(repo, "fix", 1, 2)] }),
			guessed(repo, "b", 1, 2, { parent: "a" }),
			guessed(repo, "self", 1, 2, { parent: "self" }),
			...chain,
		],
	);
	expect(found).toMatchObject({
		a: [[1], expect.any(String)],
		b: [[1], expect.any(String)],
		self: [[], "interactive"],
	});
	expect(found["deep-63"]).toEqual([[1], "iterating"]);
	expect(found[`deep-${depth - 1}`]).toEqual([[], "interactive"]);
});

test("a row from an older sender keeps its role and matches the branch it named", async () => {
	const repo = "attribution/legacy";
	const legacy = (name: string, fields: object) =>
		session({ repository: repo, session: name, start: at(1), end: at(2), role: "interactive", ...fields });
	expect(
		await resolve(
			repo,
			[pr(repo, 1, "fix", 5), pr(repo, 2, "main", 0)],
			[
				legacy("unmatched", { branch: "fix" }),
				legacy("matched", { branch: "fix", pulls: [9], role: "implementing" }),
				legacy("default", { branch: "main" }),
				legacy("detached", { branch: null }),
			],
		),
	).toEqual({
		unmatched: [[1], "interactive"],
		matched: [[9], "implementing"],
		default: [[], "interactive"],
		detached: [[], "interactive"],
	});
});

test("spend, writers and the routing dashboard count a session once its PR is known", async () => {
	const repo = "attribution/spend";
	await admit(db, repo);
	const model = "claude-opus-5-5";
	const part = { model, effort: "high", input: 0, cache_write: 0, cache_read: 0, output: 0, cost: 3, complete: true };
	const writer = guessed(repo, "writer", 1, 2, {
		cost: 3,
		branch: "quest/m0/a",
		models: [part],
		arm: "A",
		cohort: "attribution-ab",
		experiments: { "attribution-ab": "A" },
		reached_branches: [reached(repo, "quest/m0/a", 1, 2)],
	});
	const read = async () => ({
		pulls: await rows(reader, `SELECT number, cost, role FROM v_session_pulls WHERE repository = '${repo}'`),
		writers: await rows(reader, `SELECT number, model, total_cost FROM ui_writer_pulls WHERE repository = '${repo}'`),
		spend: await rows(
			reader,
			`SELECT role, sum(spend) AS spend, sum(attributed_spend) AS attributed FROM ui_spend
				WHERE repository = '${repo}' AND days = 30 GROUP BY role`,
		),
		quests: await rows(reader, `SELECT quest, spend_usd FROM ui_quest_cost WHERE repository = '${repo}'`),
	});
	await insert(db, "sessions", [writer]);
	await attributeSessions(db);
	await refreshViews(db, "ui_spend");
	expect(await read()).toEqual({
		pulls: [],
		writers: [],
		spend: [{ role: "implementing", spend: 3, attributed: 0 }],
		quests: [],
	});
	// The PR opens after the session was sent, which nothing resends.
	await insert(db, "pulls", [pr(repo, 1, "quest/m0/a", 3, { quest: "quest/m0/a.md", size: "M" })]);
	await attributeSessions(db);
	await refreshViews(db, "ui_spend");
	expect(await read()).toEqual({
		pulls: [{ number: 1, cost: 3, role: "implementing" }],
		writers: [{ number: 1, model, total_cost: 3 }],
		spend: [{ role: "implementing", spend: 3, attributed: 3 }],
		quests: [{ quest: "quest/m0/a.md", spend_usd: 3 }],
	});
	// The dashboard's own reads over the same views still plan and run.
	await exec(reader, experiments(`repository = '${repo}'`));
});

test("a gate run under an ID a resume replaced still names its session's PRs", async () => {
	const repo = "attribution/gates";
	const snapshot = (name: string, end: number, tokens: number) =>
		guessed(repo, name, 1, end, { output_tokens: tokens, reached_branches: [reached(repo, "fix", 1, end)] });
	await resolve(repo, [pr(repo, 1, "fix", 0)], [snapshot("first", 2, 1), snapshot("resumed", 3, 2)]);
	await insert(db, "host_gate_runs", [
		{ person: "p", host: "h", event_id: "g1", start: at(1), end: at(2), harness: "claude", session: "first" },
	]);
	expect(await rows(reader, `SELECT repository, pulls FROM v_host_gate_runs WHERE event_id = 'g1'`)).toEqual([
		{ repository: repo, pulls: [1] },
	]);
});

test("a session's spend follows the quest of the PR it is given, not of the branch it ended on", async () => {
	const repo = "attribution/quests";
	await admit(db, repo);
	const [a, b] = ["quest/m0/a.md", "quest/m0/b.md"];
	const ended = { quest: b, size: null, model: null, effort: null, cost: 2 };
	const branches = [reached(repo, "quest/m0/a", 1, 2), reached(repo, "quest/m0/b", 3, 4)];
	await resolve(
		repo,
		[pr(repo, 1, "quest/m0/a", 2, { quest: a, size: "S" }), pr(repo, 2, "fix", 0, { quest: null, size: "XS" })],
		[
			guessed(repo, "moved-on", 1, 4, { ...ended, reached_branches: branches }),
			guessed(repo, "unopened", 1, 4, { ...ended, reached_branches: branches.slice(1) }),
			guessed(repo, "reviewer", 1, 4, { pulls: [2], role: "reviewing", role_explicit: true, size: "M", cost: 1 }),
			guessed(repo, "probe", 1, 2, { ...ended, parent: "reviewer", reached_branches: branches.slice(1) }),
		],
	);
	expect(
		await rows(
			reader,
			`SELECT session, quest, size FROM v_sized_sessions WHERE repository = '${repo}' ORDER BY session`,
		),
	).toEqual([
		{ session: "moved-on", quest: null, size: "S" },
		{ session: "probe", quest: null, size: "XS" },
		{ session: "reviewer", quest: null, size: "M" },
		{ session: "unopened", quest: b, size: null },
	]);
	// Only the session on no PR is charged to the quest it ended on.
	expect(
		await rows(reader, `SELECT quest, spend_usd FROM ui_quest_cost WHERE repository = '${repo}' ORDER BY quest`),
	).toEqual([
		{ quest: a, spend_usd: 2 },
		{ quest: b, spend_usd: 2 },
	]);
});
