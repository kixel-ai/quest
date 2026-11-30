import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	runInDurableObject,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import worker from "../src/index";
import { project } from "../src/milestones";
import * as records from "../src/records";
import type { SessionRecord } from "../src/schema";
import { DEFAULT_VIEW, QUIET, trends } from "../src/trends";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { behindTheLog, dbFor, expectRebuilt, resetRaw, stored, viewsOf } from "./raw";
import { elapse } from "./runs";

const EXAMPLE = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, EXAMPLE);
const EMPTY = 101;
const INSTALLATION = 7;
const ALICE = 1;
const DAY = 24 * 60 * 60 * 1000;
// Midnight, so a day's count taken as it began sits a whole number of days from now.
const NOW = Date.parse("2030-03-04T00:00:00Z");
const TREE = {
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# Now\n\n## Goal\n\nNow.\n",
	"quest/m0/ready.md": "# [S] Ready\n\n## Goal\n\nShip it.\n",
	"quest/m0/waiting.md": "# [M] Waiting\n\n## Goal\n\nShip it.\n\n## Waiting\n\n- Maintainer: say yes\n",
	"quest/m0/blocked.md":
		"# [M] Blocked\n\n## Goal\n\nShip it.\n\n## Required\n\n- [Ready](/quest/m0/ready.md) - first\n",
	"quest/m1/README.md": "# Later\n\n## Goal\n\nLater.\n",
	"quest/m1/later.md": "# Later work\n\n## Goal\n\nShip it.\n",
};
let github: FakeGitHub;
let deliveries = 0;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `trends-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** The cron's sweep, which reads each repository's tree again on a new day. */
async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
}

const sql = async (query: string, ...bind: unknown[]) =>
	(
		await dbFor(EXAMPLE, query)
			.prepare(query)
			.bind(...bind)
			.all()
	).results;

/** A PR merged at `at`, of `size`, as the index records one. */
async function merged(number: number, at: number, size: string | null): Promise<void> {
	// A row of the view written here, which no log holds.
	behindTheLog();
	await viewsOf(EXAMPLE)
		.prepare(
			`INSERT INTO closed_pulls (repository_id, number, title, url, author, base, head_ref, head_sha, created_at,
			closed_at, merged_at, merge_sha, tier, reason, size, reviews, queued_ms, reverts, reverted_commits, summary,
			paths, reviewers)
		VALUES (?1, ?2, ?3, ?4, 'alice', 'main', ?5, ?6, ?7, ?7, ?7, NULL, 'low', 'why', ?8, '[]', 0, '[]', '[]', NULL,
			NULL, '[]')`,
		)
		.bind(
			EXAMPLE,
			number,
			`PR ${number}`,
			`https://github.com/moq-dev/example/pull/${number}`,
			`branch-${number}`,
			number.toString(16).padStart(40, "c"),
			at,
			size,
		)
		.run();
}

/** A session of `role` costing `cost` from `start`, on `pulls`. */
function session(id: string, start: number, role: SessionRecord["role"], cost: number, pulls: number[]): SessionRecord {
	const iso = (ms: number) => new Date(ms).toISOString();
	return {
		harness: "claude",
		session: id,
		parent: null,
		repository: "moq-dev/example",
		branch: null,
		quest: null,
		pulls,
		role,
		models: [
			{
				model: "claude-opus-5-5",
				effort: "high",
				input: 1,
				cacheWrite: 0,
				cacheRead: 0,
				output: 1,
				cost,
				complete: true,
			},
		],
		cost,
		complete: true,
		start: iso(start),
		end: iso(start + 60_000),
		waits: [],

		gated: null,
		shell: null,
	};
}

const scope = (repository: { id: number; name: string } | null, days: 1 | 7 | 30 = 7) => ({ days, repository });

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [EXAMPLE, EMPTY])
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).remove(id, INSTALLATION);
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"session_records",
			"session_owners",
			"session_pulls",
			"session_models",
			"session_times",
			"heartbeats",
			"heartbeat_sessions",
			"breakages",
			"closed_pulls",
			"runs",
			"judged_runs",
			"run_pulls",
			"quest_days",
			"workflow_versions",
			"workflow_series",
			"workflow_points",
			"workflow_marks",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	await auth.storeApp(
		env,
		{
			id: 42,
			owner: { login: "kixel-ai", type: "Organization" },
			client_id: github.clientId,
			client_secret: github.clientSecret,
			webhook_secret: github.webhookSecret,
			pem: github.pem,
		},
		NOW,
	);
	await auth.join(env, { id: ALICE, login: "alice" }, NOW);
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(EMPTY, "moq-dev", "empty", { "quest/README.md": "# Empty\n\n## Goal\n\nNothing.\n" });
	github.installations.set(INSTALLATION, {
		account: "moq-dev",
		repositories: new Set([EXAMPLE, EMPTY]),
		suspended: false,
	});
	await deliver("installation", {
		action: "created",
		installation: { id: INSTALLATION, account: { login: "moq-dev" } },
	});
	for (const id of [EXAMPLE, EMPTY]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
	// Signing in reads which repositories alice can read.
	await new Browser().signIn(github, "alice");
	await resetRaw();
});

afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

const example = { id: EXAMPLE, name: "moq-dev/example" };

/** Posts `records` with `token`, as a host's sender does. */
async function send(token: string, records: SessionRecord[]): Promise<void> {
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({ records, breakages: [] }),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
}

/** Posts a heartbeat naming `ended` sessions of moq-dev/example with `token`. */
async function beat(token: string, ended: string[]): Promise<Response> {
	return SELF.fetch(`${ORIGIN}/heartbeats`, {
		method: "POST",
		body: JSON.stringify({
			ended: ended.map((id) => ({ repository: "moq-dev/example", harness: "claude", session: id })),
		}),
		headers: { Authorization: `Bearer ${token}` },
	});
}

const opus = session("x", 0, "implementing", 0, []).models[0] as SessionRecord["models"][number];

test("each merged PR names its writers by their share of its writing sessions' spend, and what fixing it cost", async () => {
	await merged(1, NOW - DAY, "S");
	await merged(2, NOW - DAY + 1000, "M");
	await merged(3, NOW - DAY + 2000, "XS");
	await merged(4, NOW - DAY + 3000, "S");
	await merged(5, NOW - DAY + 4000, "XS");
	// #3 reverts #1, so its sessions' spend is #1's rework.
	await viewsOf(EXAMPLE)
		.prepare("UPDATE closed_pulls SET reverts = '[1]' WHERE repository_id = ? AND number = 3")
		.bind(EXAMPLE)
		.run();
	const token = await issue(ALICE, "desktop", NOW);
	await send(token, [
		// Routed to Sonnet under arm B, which ran, its transcript naming no effort; Opus wrote the rest of #1 in an
		// iterate with no routing.
		{
			...session("a", NOW - 2 * DAY, "implementing", 3, [1]),
			models: [{ ...opus, model: "claude-sonnet-5-5", effort: null, cost: 3 }],
			routing: {
				size: "S",
				picked: { harness: "claude", model: "claude-sonnet-5-5", effort: "high" },
				arm: "B",
				cohort: "m-writer-effort",
				passed: [],
			},
		},
		{ ...session("b", NOW - 2 * DAY, "iterating", 1, [1]), routing: null },
		// A review is no writer, and a session on two PRs writes half its spend on each.
		session("c", NOW - 2 * DAY, "reviewing", 5, [1]),
		session("d", NOW - 2 * DAY, "implementing", 4, [1, 2]),
		session("e", NOW - 2 * DAY, "implementing", 0.5, [3]),
		// Its one model holds its whole cost, a lower bound, so no unknown writer stands beside it.
		{
			...session("f", NOW - 2 * DAY, "implementing", 4, [4]),
			complete: false,
			models: [{ ...opus, cost: 4, complete: false }],
		},
		// A session that cost nothing still names its writer.
		session("g", NOW - 2 * DAY, "implementing", 0, [5]),
	]);
	const pulls = await records.closedPulls(env, ALICE, { since: NOW - 2 * DAY, until: NOW });
	await records.attribute(env, pulls);
	const pull = (n: number) => pulls.find((p) => p.number === n);
	expect(pull(1)?.writers).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "high", arm: null, cost: 3, complete: true },
		{ harness: "claude", model: "claude-sonnet-5-5", effort: null, arm: "B", cost: 3, complete: true },
	]);
	expect(pull(1)?.rework).toEqual({ cost: 0.5, complete: true });
	expect(pull(2)?.writers).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "high", arm: null, cost: 2, complete: true },
	]);
	expect(pull(2)?.rework).toBeNull();
	expect(pull(4)?.writers).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "high", arm: null, cost: 4, complete: false },
	]);
	expect(pull(5)?.writers).toEqual([
		{ harness: "claude", model: "claude-opus-5-5", effort: "high", arm: null, cost: 0, complete: true },
	]);

	const alice = new Browser();
	await alice.signIn(github, "alice");
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	const day = t.cost.columns.find((c) => c.day === "2030-03-03");
	const html = main(await alice.page(`/factory/pulls?days=7&repo=moq-dev%2Fexample&until=${NOW}&set=${day?.set}`));
	expect(html).toContain("Mixed writers: claude-opus-5-5 high 50% · claude-sonnet-5-5 effort unknown, arm B 50%");
	expect(html).toContain("$0.50 to fix");
	expect(html).toContain("Written by claude-opus-5-5 high");
});

test("each host's spend shows what its records leave unknown, and splits the agents charts", async () => {
	const desktop = await issue(ALICE, "desktop", NOW);
	const laptop = await issue(ALICE, "laptop", NOW);
	await send(desktop, [
		{
			...session("a", NOW - DAY, "implementing", 4, [1]),
			routing: {
				size: "M",
				picked: { harness: "claude", model: "claude-opus-5-5", effort: "high" },
				arm: null,
				cohort: null,
				passed: [],
			},
		},
		// No PR, no routing, and half its spend on a model whose effort the transcript did not say.
		{
			...session("b", NOW - DAY, "planning", 2, []),
			models: [opus, { ...opus, effort: null, cost: 1 }].map((m) => ({ ...m, cost: 1 })),
		},
	]);
	await send(laptop, [session("c", NOW - DAY, "implementing", 1, [1])]);
	const t = await trends(env, ALICE, scope(example), { ...DEFAULT_VIEW, agents: "host" }, NOW);
	expect(t.hosts).toEqual([
		{
			host: "desktop",
			login: "alice",
			sessions: 2,
			cost: 6,
			complete: true,
			unclaimed: 2,
			noEffort: 1,
			unrouted: 2,
			beat: null,
			quiet: false,
			missing: 0,
		},
		{
			host: "laptop",
			login: "alice",
			sessions: 1,
			cost: 1,
			complete: true,
			unclaimed: 0,
			noEffort: 0,
			unrouted: 1,
			beat: null,
			quiet: false,
			missing: 0,
		},
	]);
	const day = t.spend.columns.find((c) => c.day === "2030-03-03");
	const hosts = t.spend.series.map((s) => s.label);
	// Keyed by who sent from it too, so two people's laptops are two series.
	expect(day?.values[hosts.indexOf("alice/desktop")]).toBe(6);
	expect(day?.values[hosts.indexOf("alice/laptop")]).toBe(1);
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const html = main(await alice.page("/factory?agents=host"));
	expect(html).toContain("Not routed");
	expect(html).not.toContain("No session records its host yet");
});

test("a host whose heartbeat went quiet, or that named a session no record matches, is flagged", async () => {
	const desktop = await issue(ALICE, "desktop", NOW);
	const laptop = await issue(ALICE, "laptop", NOW);
	await send(desktop, [session("a", NOW - DAY, "implementing", 1, [1])]);
	const sent = await beat(desktop, ["a", "lost"]);
	expect(sent.status).toBe(200);
	expect(await sent.json()).toEqual({ ended: 2, refused: [] });
	// A session in a repository its sender cannot read is left out, the beat still kept; a malformed heartbeat is refused.
	const unread = await SELF.fetch(`${ORIGIN}/heartbeats`, {
		method: "POST",
		body: JSON.stringify({ ended: [{ repository: "moq-dev/nowhere", harness: "claude", session: "z" }] }),
		headers: { Authorization: `Bearer ${desktop}` },
	});
	expect(unread.status).toBe(200);
	expect(await unread.json()).toEqual({
		ended: 0,
		refused: ["session claude z: moq-dev/nowhere is not indexed here, or not readable by its sender"],
	});
	expect((await beat(desktop, ["a", "a"])).status).toBe(400);
	expect((await beat("not-a-token", [])).status).toBe(401);

	// The laptop beats later, with nothing ended; the desktop then sends nothing more.
	vi.setSystemTime(NOW + QUIET);
	expect((await beat(laptop, [])).status).toBe(200);
	await send(laptop, [session("b", NOW - DAY, "implementing", 1, [1])]);
	const later = NOW + QUIET + 60_000;
	vi.setSystemTime(later);
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, later);
	expect(t.hosts.map((h) => [h.host, h.beat, h.quiet, h.missing])).toEqual([
		["desktop", NOW, true, 1],
		["laptop", NOW + QUIET, false, 0],
	]);
	// A record of the same ID in another repository is not the one it named; the record arriving late clears the count.
	await send(desktop, [{ ...session("lost", NOW - DAY, "implementing", 1, []), repository: "moq-dev/empty" }]);
	const elsewhere = await trends(env, ALICE, scope(example), DEFAULT_VIEW, later);
	expect(elsewhere.hosts.find((h) => h.host === "desktop")?.missing).toBe(1);
	await send(desktop, [session("lost", NOW - DAY, "implementing", 1, [1])]);
	const after = await trends(env, ALICE, scope(example), DEFAULT_VIEW, later);
	expect(after.hosts.find((h) => h.host === "desktop")?.missing).toBe(0);
	const alice = new Browser();
	await alice.signIn(github, "alice");
	expect(main(await alice.page("/factory"))).toContain("Quiet");

	// Long after their sessions left the span, the quiet hosts still show, until a token is revoked.
	const weeks = NOW + 21 * DAY;
	vi.setSystemTime(weeks);
	const shown = async (repository: typeof example | null) =>
		(await trends(env, ALICE, scope(repository, 1), DEFAULT_VIEW, weeks + 60_000)).hosts.map((h) => [
			h.host,
			h.quiet,
			h.missing,
		]);
	expect(await shown(example)).toEqual([
		["desktop", true, 0],
		["laptop", true, 0],
	]);
	const revoke = async (label: string) => {
		const [held] = (await records.tokens(env, ALICE)).filter((t) => t.label === label);
		await records.revoke(env, ALICE, held?.id ?? 0);
	};
	await revoke("desktop");
	expect(await shown(example)).toEqual([["laptop", true, 0]]);
	// A new host shows its owner as soon as it beats, before it names or sends anything.
	const spare = await issue(ALICE, "spare", weeks);
	expect((await beat(spare, [])).status).toBe(200);
	expect(await shown(null)).toEqual([
		["laptop", true, 0],
		["spare", false, 0],
	]);
	expect(await shown(example)).toEqual([["laptop", true, 0]]);
	// A session it named that no record matches keeps it in the span, revoked or not.
	expect((await beat(spare, ["ghost"])).status).toBe(200);
	await revoke("spare");
	expect(await shown(example)).toEqual([
		["laptop", true, 0],
		["spare", false, 1],
	]);
});

test("a retired host keeps its spend in the span but is never flagged quiet", async () => {
	const desktop = await issue(ALICE, "desktop", NOW);
	await send(desktop, [session("a", NOW - DAY, "implementing", 1, [1])]);
	expect((await beat(desktop, ["a", "lost"])).status).toBe(200);
	const [held] = (await records.tokens(env, ALICE)).filter((t) => t.label === "desktop");
	await records.revoke(env, ALICE, held?.id ?? 0);
	const later = NOW + QUIET + 60_000;
	vi.setSystemTime(later);
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, later);
	expect(t.hosts.map((h) => [h.host, h.sessions, h.beat, h.quiet, h.missing])).toEqual([["desktop", 1, NOW, false, 1]]);
});

test("each day's first reconcile logs its open quests, counted by milestone, state, and size", async () => {
	const counts = async (day: string) =>
		sql(
			"SELECT milestone, state, size, quests FROM quest_days WHERE repository_id = ? AND day = ? ORDER BY 1, 2, 3",
			EXAMPLE,
			day,
		);
	// Each milestone the tree holds, and the quests outside any, have a row of none, so one with nothing open counts zero.
	const expected = [
		{ milestone: "", state: "", size: "", quests: 0 },
		{ milestone: "m0", state: "", size: "", quests: 0 },
		{ milestone: "m0", state: "blocked", size: "M", quests: 1 },
		{ milestone: "m0", state: "ready", size: "S", quests: 1 },
		{ milestone: "m0", state: "waiting", size: "M", quests: 1 },
		{ milestone: "m1", state: "", size: "", quests: 0 },
		{ milestone: "m1", state: "ready", size: "", quests: 1 },
	];
	// The setup's count went with the views each test starts without, so the day's first reconcile counts again.
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));
	await runInDurableObject(object, (_, state) => state.storage.delete("quests:day"));
	await sweep();
	expect(await counts("2030-03-04")).toEqual(expected);

	// The next day's first sweep logs the day; a later one that day logs nothing more.
	vi.setSystemTime(NOW + DAY + 60_000);
	await sweep();
	vi.setSystemTime(NOW + DAY + 2 * 60_000);
	await sweep();
	expect(await counts("2030-03-05")).toEqual(expected);
	const logged = [...(await stored(`log/repository/${EXAMPLE}/`)).values()].filter(
		(text) => JSON.parse(text).kind === "quests" && JSON.parse(text).at >= NOW + DAY,
	);
	expect(logged).toHaveLength(1);
	expect(await counts("2030-03-04")).toEqual(expected);
});

test("a milestone counts its open quests each day, today's live, and projects its finish at the last weeks' rate", async () => {
	// m0 shrank by one a day for ten days to the three open today.
	behindTheLog();
	for (let k = 1; k <= 10; k++)
		await viewsOf(EXAMPLE)
			.prepare(
				"INSERT INTO quest_days (repository_id, day, milestone, state, size, quests) VALUES (?, ?, 'm0', 'ready', 'S', ?)",
			)
			.bind(EXAMPLE, new Date(NOW - k * DAY).toISOString().slice(0, 10), 3 + k)
			.run();
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	const m0 = t.milestones.find((m) => m.milestone === "m0");
	expect(m0?.open).toEqual([10, 9, 8, 7, 6, 5, 4, 3]);
	expect(m0?.states).toEqual([
		{ state: "claimed", count: 0 },
		{ state: "waiting", count: 1 },
		{ state: "ready", count: 1 },
		{ state: "blocked", count: 1 },
	]);
	expect(m0?.projection?.perDay).toBeCloseTo(1, 9);
	expect(m0?.projection?.days).toBe(11);
	expect(m0?.projection?.done).toBeCloseTo(NOW + 3 * DAY, -3);
	// Today's column splits by state; a day before the log by what the seeded rows said.
	expect(m0?.chart.columns.at(-1)?.values).toEqual([0, 1, 1, 1]);
	expect(m0?.chart.columns[0]?.values).toEqual([0, 0, 10, 0]);
	// m1 has only today's count, too few to project.
	expect(t.milestones.find((m) => m.milestone === "m1")?.projection).toBeNull();

	// Split by size, today's three are one S and two M.
	const bySize = await trends(env, ALICE, scope(example), { ...DEFAULT_VIEW, quests: "size" }, NOW);
	expect(bySize.milestones.find((m) => m.milestone === "m0")?.chart.columns.at(-1)?.values).toEqual([0, 1, 2, 0, 0, 0]);
});

test("a milestone whose last quest finished counts zero, and its states open only its own quests", async () => {
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const list = async (milestone: string) =>
		main(await alice.page(`/list?kind=quest&state=ready&repo=moq-dev%2Fexample&milestone=${milestone}`));
	expect(await list("m0")).toContain("quest/m0/ready.md");
	expect(await list("m0")).not.toContain("quest/m1/later.md");
	expect(await list("m1")).toContain("quest/m1/later.md");
	// A milestone is matched as written, so a name GLOB would read as a pattern matches no other.
	expect(await list("m%3F")).not.toContain("quest/m0/ready.md");
	expect(await list("m%5B0%5D")).not.toContain("quest/m0/ready.md");
	expect((await alice.fetch("/list?kind=quest&state=ready&milestone=m0%2Fx")).status).toBe(404);

	// m1's one quest merged since today began, which leaves its README with nothing to wait on. A future `## Scheduled`
	// still blocks it, but Quest calls a milestone with no quests and no `## Required` finished.
	const readme = (set: string) =>
		index().prepare(`UPDATE quests SET ${set} WHERE repository_id = ? AND path = 'quest/m1/README.md'`).bind(EXAMPLE);
	await index().batch([
		index().prepare("DELETE FROM quests WHERE repository_id = ? AND path = 'quest/m1/later.md'").bind(EXAMPLE),
		readme("state = 'blocked', requires = '[]'"),
	]);
	const yesterday = new Date(NOW - DAY).toISOString().slice(0, 10);
	behindTheLog();
	await viewsOf(EXAMPLE)
		.prepare(
			"INSERT INTO quest_days (repository_id, day, milestone, state, size, quests) VALUES (?, ?, 'm1', 'ready', '', 1)",
		)
		.bind(EXAMPLE, yesterday)
		.run();
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	const m1 = t.milestones.find((m) => m.milestone === "m1");
	expect(m1?.open.slice(-2)).toEqual([1, 0]);
	expect(m1?.chart.columns.at(-1)?.values).toEqual([0, 0, 0, 0]);
	// The tree's root holds no quest of its own, and its milestones, its children, are no `## Required` of its README.
	expect(t.milestones.map((m) => m.milestone)).toEqual(["m0", "m1"]);
	const page = main(await alice.page("/factory?repo=moq-dev%2Fexample"));
	expect(page).toContain(">finished<");
	// Its sampled days of none say so on hover and in its table, apart from days never counted.
	expect(page).toMatch(/Mar 4\n0 open<\/title>/);
	expect(page).toMatch(/Feb 26\nno sample<\/title>/);
	// One whose README still has a `## Required` is not finished with nothing open, even while a claim on it hides that.
	await readme("state = 'blocked', claimed = 1, requires = '[\"quest/m0/ready.md\"]'").run();
	const required = main(await alice.page("/factory?repo=moq-dev%2Fexample"));
	expect(required).toContain("nothing open, its README still has a Required");
	expect(required).not.toContain(">finished<");
	// It stays listed even once its last count leaves the span.
	await viewsOf(EXAMPLE)
		.prepare("DELETE FROM quest_days WHERE repository_id = ? AND milestone = 'm1'")
		.bind(EXAMPLE)
		.run();
	const held = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	expect(held.milestones.find((m) => m.milestone === "m1")?.required).toBe(true);
	expect(page).toContain("/list?kind=quest&amp;state=ready&amp;milestone=m0&amp;repo=moq-dev%2Fexample");
});

test("a projection says a milestone that is not shrinking never finishes, and needs two counts", () => {
	expect(project([{ at: NOW, open: 3 }], NOW)).toBeNull();
	const growing = project(
		[
			{ at: NOW - 2 * DAY, open: 1 },
			{ at: NOW, open: 3 },
		],
		NOW,
	);
	expect(growing).toEqual({ perDay: -1, days: 2, done: null });
	// Counts older than its window are left out.
	expect(
		project(
			[
				{ at: NOW - 30 * DAY, open: 100 },
				{ at: NOW - DAY, open: 2 },
				{ at: NOW, open: 2 },
			],
			NOW,
		),
	).toMatchObject({ days: 2, done: null });
});

test("a day's spend by role sums to the day's total, and the part no PR claims opens beside its PRs", async () => {
	await merged(1, NOW - 2 * DAY, "S");
	const token = await issue(ALICE, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({
			records: [
				session("a", NOW - 2 * DAY + 60_000, "implementing", 3, [1]),
				session("b", NOW - 2 * DAY + 120_000, "reviewing", 1.5, [1]),
				session("c", NOW - 2 * DAY + 180_000, "planning", 0.25, []),
				session("g", NOW - 2 * DAY + 240_000, "advising", 0.5, [1]),
				session("d", NOW - DAY + 60_000, "implementing", 2, []),
				// Models whose costs sum past the session's are scaled to it.
				{
					...session("f", NOW - 4 * DAY + 60_000, "iterating", 4, []),
					models: [{ ...(session("f", 0, "iterating", 6, []).models[0] as SessionRecord["models"][number]), cost: 6 }],
				},
				// Two models, and a dollar its models do not account for.
				{
					...session("e", NOW - 3 * DAY + 60_000, "iterating", 4, [1]),
					models: [
						{ ...(session("e", 0, "iterating", 1, []).models[0] as SessionRecord["models"][number]), cost: 1 },
						{
							...(session("e", 0, "iterating", 2, []).models[0] as SessionRecord["models"][number]),
							model: "gpt-5.5-codex",
							cost: 2,
						},
					],
				},
			],
			breakages: [],
		}),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	const t = await trends(env, ALICE, scope(null), DEFAULT_VIEW, NOW + 60_000);
	const day = t.spend.columns.find((c) => c.day === "2030-03-02");
	const roles = t.spend.series.map((s) => s.label);
	expect(day?.values.reduce((a, b) => (a ?? 0) + (b ?? 0), 0)).toBe(5.25);
	expect(day?.values[roles.indexOf("implementing")]).toBe(3);
	expect(day?.values[roles.indexOf("reviewing")]).toBe(1.5);
	expect(day?.values[roles.indexOf("planning")]).toBe(0.25);
	expect(day?.values[roles.indexOf("advising")]).toBe(0.5);
	expect(t.sessions.columns.find((c) => c.day === "2030-03-02")?.values[roles.indexOf("implementing")]).toBe(1);
	expect(t.unclaimed).toEqual({
		cost: 6.25,
		total: 15.25,
		sessions: 3,
		all: 7,
		complete: true,
		unclaimedComplete: true,
	});
	// The day's column opens its PR's spend and the rest no PR holds, summing to the day.
	const lines = t.sets.get(day?.set ?? "")?.lines ?? [];
	expect(lines.map((l) => [l.title, l.amount])).toEqual([
		["moq-dev/example#1 PR 1", 5],
		["Not tied to a PR", 0.25],
	]);
	// The day's sessions chart opens its sessions by PR, and those no PR claims.
	const sessionsDay = t.sessions.columns.find((c) => c.day === "2030-03-02");
	expect(t.sets.get(sessionsDay?.set ?? "")?.lines.map((l) => [l.title, l.amount])).toEqual([
		["moq-dev/example#1 PR 1", 3],
		["Not tied to a PR", 1],
	]);
	// The same days split by model or harness sum the same, each session whole: by model, a session's dollar no model
	// holds is unknown, and a session that ran two models counts once, as mixed.
	for (const agents of ["model", "harness"] as const) {
		const split = await trends(env, ALICE, scope(null), { ...DEFAULT_VIEW, agents }, NOW + 60_000);
		const sum = (c: { values: (number | null)[] } | undefined) =>
			(c?.values ?? []).reduce<number>((a, b) => a + (b ?? 0), 0);
		expect(sum(split.spend.columns.find((c) => c.day === "2030-03-02"))).toBe(5.25);
		expect(sum(split.spend.columns.find((c) => c.day === "2030-03-01"))).toBe(4);
		expect(sum(split.sessions.columns.find((c) => c.day === "2030-03-01"))).toBe(1);
		expect(sum(split.spend.columns.find((c) => c.day === "2030-02-28"))).toBe(4);
	}
	const byModel = await trends(env, ALICE, scope(null), { ...DEFAULT_VIEW, agents: "model" }, NOW + 60_000);
	const models = byModel.spend.series.map((s) => s.label);
	const march1 = (chart: typeof byModel.spend) => chart.columns.find((c) => c.day === "2030-03-01")?.values ?? [];
	expect(march1(byModel.spend)[models.indexOf("unknown")]).toBe(1);
	expect(march1(byModel.spend)[models.indexOf("gpt-5.5-codex")]).toBe(2);
	expect(march1(byModel.sessions)[models.indexOf("mixed")]).toBe(1);
});

test("a session on two PRs is half of one on each, incomplete spend is a lower bound, and the span is the report's", async () => {
	const token = await issue(ALICE, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({
			records: [
				// Just before the report's lower bound, a minute after midnight seven days back, so neither chart holds it.
				session("early", NOW - 7 * DAY + 30_000, "implementing", 5, [1]),
				{ ...session("g", NOW - 7 * DAY + 120_000, "implementing", 2, [1, 2]), complete: false },
				// An unpriced session spends nothing yet still makes the day's spend a lower bound, by model too.
				{ ...session("h", NOW - 5 * DAY, "implementing", 0, []), complete: false },
				session("i", NOW - 5 * DAY + 60_000, "reviewing", 1, []),
				// A fully priced model beside one with unpriced requests: only the second is a lower bound.
				{
					...session("j", NOW - 4 * DAY, "implementing", 4, []),
					complete: false,
					models: [
						session("j", 0, "implementing", 4, []).models[0] as SessionRecord["models"][number],
						{
							...(session("j", 0, "implementing", 0, []).models[0] as SessionRecord["models"][number]),
							model: "gpt-5.5-codex",
							complete: false,
						},
					],
				},
			],
			breakages: [],
		}),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	const t = await trends(env, ALICE, scope(null), DEFAULT_VIEW, NOW + 60_000);
	// The first column is the partial UTC day the report's span starts in.
	const first = t.spend.columns[0];
	expect(first?.day).toBe("2030-02-25");
	expect(first?.values.reduce<number>((a, b) => a + (b ?? 0), 0)).toBe(2);
	expect(first?.lower?.some(Boolean)).toBe(true);
	expect(t.unclaimed).toEqual({ cost: 5, total: 7, sessions: 3, all: 4, complete: false, unclaimedComplete: false });
	const byModel = await trends(env, ALICE, scope(null), { ...DEFAULT_VIEW, agents: "model" }, NOW + 60_000);
	expect(byModel.spend.columns.find((c) => c.day === "2030-02-27")?.lower?.some(Boolean)).toBe(true);
	const models = byModel.spend.series.map((s) => s.label);
	const feb28 = byModel.spend.columns.find((c) => c.day === "2030-02-28")?.lower ?? [];
	expect(feb28[models.indexOf("claude-opus-5-5")]).toBe(false);
	expect(feb28[models.indexOf("gpt-5.5-codex")]).toBe(true);
	// The unpriced model already carries the session's incompleteness, so nothing is left unknown.
	expect(models).toContain("unknown");
	expect(feb28[models.indexOf("unknown")]).toBe(false);
	// The unpriced $0 session's series still shows, as a lower bound, beside the day's priced spend.
	const alice = new Browser();
	await alice.signIn(github, "alice");
	expect(main(await alice.page("/factory"))).toMatch(/Feb 27\nat least \$1\.00 spent\n[^<]*: at least \$0\.00/);
	const sessionsFirst = t.sessions.columns[0];
	expect(t.sets.get(sessionsFirst?.set ?? "")?.lines.map((l) => [l.title, l.value])).toEqual([
		["moq-dev/example#1", "≈0.50 sessions"],
		["moq-dev/example#2", "≈0.50 sessions"],
	]);
	expect(t.sets.get(first?.set ?? "")?.lines.map((l) => l.value)).toEqual(["at least $1.00", "at least $1.00"]);
});

test("a merged PR's cost is a lower bound when its sessions or its fixes' report their cost incomplete", async () => {
	for (const n of [11, 12, 13]) await merged(n, NOW - DAY + n * 1000, "S");
	// #14 reverted #12 after both merged, so #12's cost holds #14's spend.
	await merged(14, NOW - DAY + 14_000, "XS");
	await merged(15, NOW - DAY + 15_000, "L");
	await viewsOf(EXAMPLE)
		.prepare("UPDATE closed_pulls SET reverts = '[12]' WHERE repository_id = ? AND number = 14")
		.bind(EXAMPLE)
		.run();
	const token = await issue(ALICE, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({
			records: [
				{ ...session("a", NOW - 2 * DAY, "implementing", 1, [11]), complete: false },
				session("b", NOW - 2 * DAY, "implementing", 2, [12]),
				session("c", NOW - 2 * DAY, "implementing", 3, [13]),
				{ ...session("d", NOW - 2 * DAY, "implementing", 4, [14]), complete: false },
				// Its models account for less than its recorded total, which the PR's cost holds whole.
				{ ...session("e", NOW - 2 * DAY, "implementing", 5, [15]), models: [] },
			],
			breakages: [],
		}),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
	await sweep();
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	const day = t.cost.columns.find((c) => c.day === "2030-03-03");
	// Only the sizes summing an incomplete session are lower bounds.
	expect(day?.lower).toEqual([true, true, false, false, false, false]);
	expect(t.sets.get(day?.set ?? "")?.lines.map((l) => [l.title, l.value])).toEqual([
		["moq-dev/example#12 PR 12", "at least $6.00"],
		["moq-dev/example#15 PR 15", "$5.00"],
		["moq-dev/example#14 PR 14", "at least $4.00"],
		["moq-dev/example#13 PR 13", "$3.00"],
		["moq-dev/example#11 PR 11", "at least $1.00"],
	]);
});

test("a day's merged PRs stack by size and open from their column", async () => {
	await merged(1, NOW - DAY + 1000, "S");
	await merged(2, NOW - DAY + 2000, "S");
	await merged(3, NOW - DAY + 3000, null);
	const t = await trends(env, ALICE, scope(example), DEFAULT_VIEW, NOW);
	const day = t.merged.columns.find((c) => c.day === "2030-03-03");
	expect(day?.values).toEqual([0, 2, 0, 0, 0, 1]);
	expect(t.merged.n).toBe(3);
	expect(t.culprits.columns.find((c) => c.day === "2030-03-03")?.values).toEqual([0]);

	const alice = new Browser();
	await alice.signIn(github, "alice");
	const page = await alice.page("/factory?repo=moq-dev%2Fexample");
	expect(page).toContain(`set=trend%3Amerged%3A2030-03-03`);
	const opened = main(await alice.page(`/factory/pulls?repo=moq-dev%2Fexample&until=${NOW}&set=${day?.set}`));
	expect(opened).toContain("Merged on Mar 3");
	for (const n of [1, 2, 3]) expect(opened).toContain(`PR ${n}`);
});

test("a repository with nothing shows empty charts, not an error", async () => {
	const t = await trends(env, ALICE, scope({ id: EMPTY, name: "moq-dev/empty" }, 1), DEFAULT_VIEW, NOW);
	expect(t.days).toBe(7);
	expect(t.milestones).toEqual([]);
	for (const chart of [t.merged, t.ship, t.spend, t.sessions, t.cost, t.rounds, t.culprits]) {
		// Seven days back from midnight through today are eight UTC days.
		expect(chart.columns).toHaveLength(8);
		expect(chart.columns.every((c) => c.set === null && c.values.every((v) => v === null || v === 0))).toBe(true);
	}
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const res = await alice.fetch("/factory?days=1&repo=moq-dev%2Fempty");
	expect(res.status).toBe(200);
	const html = main(await res.text());
	expect(html).toContain("Trends");
	expect(html).toContain("No open quests in the span.");
	expect((await alice.fetch("/factory?agents=nothing")).status).toBe(404);
});
