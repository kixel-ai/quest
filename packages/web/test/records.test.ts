import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	runInDurableObject,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { ROLES } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import { queuedMs, stream } from "../src/forge";
import worker from "../src/index";
import { installationClient } from "../src/installation";
import * as overview from "../src/overview";
import * as raw from "../src/raw";
import * as records from "../src/records";
import { DERIVATION } from "../src/rederive.gen";
import { RETRY } from "../src/repository";
import {
	type BreakageRecord,
	type GatedRun,
	type ModelSpend,
	type SessionRecord,
	type SessionWait,
	type ShellGroup,
	WAIT_KINDS,
} from "../src/schema";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub, type FakeJob, type FakeRun } from "./fake-github";
import { issue } from "./issue";
import {
	behindTheLog,
	dbFor,
	dropViews,
	expectRebuilt,
	intoSeeds,
	resetRaw,
	stored,
	VIEWS,
	viewRows,
	viewsOf,
} from "./raw";
import { alarm, drain, drainAll, reread, setDefaultBranch } from "./runs";

const EXAMPLE = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, EXAMPLE);
const OTHER = 101;
const INSTALLATION = 7;
const ALICE = 1;
const BOB = 2;
const TREE = { "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
const NOW = Date.parse("2030-03-04T12:00:00Z");
let github: FakeGitHub;
let deliveries = 0;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `delivery-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

function object(id: number) {
	return env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
}

async function settle(): Promise<void> {
	for (const id of [EXAMPLE, OTHER]) await alarm(id);
}

async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
	await drainAll();
}

/** Posts an upload as `quest`'s sender does. */
async function send(token: string, upload: unknown): Promise<Response> {
	return SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify(upload),
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
	});
}

const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

/** A valid record of one session, changed by `fields`. */
function session(id: string, fields: Partial<SessionRecord> = {}): SessionRecord {
	const models: ModelSpend[] = fields.models ?? [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 100,
			cacheWrite: 10,
			cacheRead: 1000,
			output: 50,
			cost: 1.5,
			complete: true,
		},
	];
	return {
		harness: "claude",
		session: id,
		parent: null,
		repository: "moq-dev/example",
		branch: "quest/m0/ready",
		quest: "quest/m0/ready.md",
		pulls: [1],
		role: "implementing",
		models,
		cost: models.reduce((sum, m) => sum + m.cost, 0),
		complete: models.every((m) => m.complete),
		start: at(0),
		end: at(60),
		waits: [],

		gated: null,
		shell: null,
		...fields,
	};
}

/** Rows of D1, or of the example repository's views in its object for a query that names one. */
function sql<T>(query: string, ...binds: unknown[]): Promise<T[]> {
	return dbFor(EXAMPLE, query)
		.prepare(query)
		.bind(...binds)
		.all<T>()
		.then((r) => r.results);
}

/** Rows of the example repository's index, in its object. */
async function indexed(query: string, ...binds: unknown[]): Promise<unknown[]> {
	return (
		await index()
			.prepare(query)
			.bind(...binds)
			.all()
	).results;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	github.users.set("bob", BOB);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [EXAMPLE, OTHER])
		for (const owner of [INSTALLATION, INSTALLATION + 1]) await object(id).remove(id, owner);
	// A removal keeps the stretches GitHub cannot give again, and which landings the index read.
	for (const id of [EXAMPLE, OTHER]) {
		const db = fanout.index(env, id);
		await db.batch([db.prepare("DELETE FROM own_stretches"), db.prepare("DELETE FROM indexed_fixes")]);
	}
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"session_owners",
			"heartbeats",
			"heartbeat_sessions",
			"own_stretches",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	// The previous test's logs, which the setup's reads would otherwise replay into the views it just emptied.
	await resetRaw();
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
	await auth.join(env, { id: BOB, login: "bob" }, NOW);
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(OTHER, "moq-dev", "other", TREE);
	// The other repository sits under an installation of kixel-ai, which Bob does not belong to.
	github.memberships.set("kixel-ai/bob", "none");
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	github.installations.set(INSTALLATION + 1, { account: "kixel-ai", repositories: new Set([OTHER]), suspended: false });
	for (const id of [INSTALLATION, INSTALLATION + 1])
		await deliver("installation", { action: "created", installation: { id } });
	await settle();
	// Signing in reads which repositories each can read.
	for (const login of ["alice", "bob"]) await new Browser().signIn(github, login);
	// The setup's own daily quest counts, so each test's log holds only the reads it makes (test/trends.test.ts logs them).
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

test("legacy split uploads and raw replay keep timed waits", async () => {
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	const token = await issue(ALICE, "host", NOW);
	const waits: SessionWait[] = [{ kind: "person", start: at(-2), end: at(-1), until: null }];
	const split = { categories: { writing: { ms: 100, tokens: 2 } }, notes: [], check: null, usage: [] };
	expect((await send(token, { records: [{ ...session("legacy", { waits }), split }], breakages: [] })).status).toBe(
		200,
	);
	expect((await send(token, { records: [session("current", { waits })], breakages: [] })).status).toBe(200);
	const entries = await logged("posts");
	expect(JSON.parse(entries[0]?.body as string).records[0].split).toEqual(split);
	expect((await rebuild(token)).lines.at(-1)).toBe("rebuilt 2");
	expect(await sql("SELECT session, axis, ms FROM session_times ORDER BY session")).toEqual([
		{ session: "current", axis: "wait:person", ms: Date.parse(at(-1)) - Date.parse(at(-2)) },
		{ session: "legacy", axis: "wait:person", ms: Date.parse(at(-1)) - Date.parse(at(-2)) },
	]);
	expect(await sql("SELECT session FROM session_records WHERE json_type(record, '$.split') IS NOT NULL")).toEqual([]);
});

test("a host sends with its token, and revoking it or signing out everywhere refuses it", async () => {
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const page = await alice.page("/tokens");
	expect(page).toContain("quest login");
	expect(page).not.toContain("records.json");
	expect(page).not.toContain("New token");
	expect(page).not.toContain("QUEST_KIXEL_URL");
	// A token is made only by approving a `quest login` code.
	expect((await alice.post("/tokens", { label: "fedora" })).status).toBe(404);

	const token = await issue(ALICE, "fedora", NOW);
	expect(await alice.page("/tokens")).toMatch(/fedora<\/strong><div class="meta">made 2030-03-04, never used/);

	const sent = await send(token, { records: [session("s1")], breakages: [] });
	expect(sent.status).toBe(200);
	expect(await sent.json()).toEqual({ records: 1, breakages: 0, refused: [] });
	expect(await alice.page("/tokens")).toContain("last used 2030-03-04");

	const [held] = await records.tokens(env, ALICE);
	expect((await alice.post(`/tokens/${held?.id}/revoke`)).status).toBe(302);
	expect((await send(token, { records: [], breakages: [] })).status).toBe(401);

	const again = await issue(ALICE, "laptop", NOW);
	expect((await send(again, { records: [], breakages: [] })).status).toBe(200);
	await alice.post("/sign-out/everywhere");
	expect((await send(again, { records: [], breakages: [] })).status).toBe(401);
	expect((await send("not-a-token", { records: [], breakages: [] })).status).toBe(401);
});

test("a session is stored once, and a resend replaces it whole", async () => {
	const token = await issue(ALICE, "host", NOW);
	expect((await send(token, { records: [session("s1", { pulls: [1, 2] })], breakages: [] })).status).toBe(200);
	const waits: SessionWait[] = [
		{ kind: "pull", start: at(10), end: at(20), until: "checks:passed" },
		{ kind: "gate-run", start: at(30), end: at(35), until: null },
	];
	const gated: GatedRun[] = [
		{ command: "bun build", start: at(30), admitted: at(31), end: at(35), cpu: 12_000 },
		{ command: "cargo", start: at(40), admitted: null, end: at(41), cpu: null },
	];
	const shell: ShellGroup[] = [
		{ calls: [{ command: "git push; head", start: at(5), end: at(6) }], cpu: 800, shared: false },
		{ calls: [{ command: "rg", start: at(50), end: at(50) }], cpu: null, shared: true },
	];
	const models = session("x").models.map((m) => ({ ...m, cost: 4 }));
	const resent = session("s1", { pulls: [3], waits, gated, shell, models });
	expect((await send(token, { records: [resent], breakages: [] })).status).toBe(200);

	expect(await sql("SELECT harness, session, cost, pulls FROM session_records")).toEqual([
		{ harness: "claude", session: "s1", cost: 4, pulls: 1 },
	]);
	expect(await sql("SELECT number FROM session_pulls")).toEqual([{ number: 3 }]);
	expect(await sql("SELECT cost FROM session_models")).toEqual([{ cost: 4 }]);
	expect(await sql("SELECT axis, ms FROM session_times ORDER BY axis")).toEqual([
		{ axis: "wait:gate-run", ms: 5 * 60_000 },
		{ axis: "wait:pull", ms: 10 * 60_000 },
	]);
	const [stored] = await sql<{ record: string }>("SELECT record FROM session_records");
	expect(JSON.parse(stored?.record ?? "")).toEqual(resent);
	expect(await records.pull(env, ALICE, EXAMPLE, 1)).toBeNull();
});

test("a session keeps its routing as sent, a fall past a writer at its usage limit included, and its token's host", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const fell = session("s1", {
		models: session("x").models.map((m) => ({ ...m, effort: "xhigh" })),
		routing: {
			size: "XL",
			picked: { harness: "claude", model: "claude-opus-5-5", effort: "xhigh" },
			arm: null,
			cohort: null,
			passed: [{ harness: "claude", model: "claude-fable-5-2", effort: "high", reason: "limited" }],
		},
	});
	const older = session("s2");
	expect((await send(token, { records: [fell, older], breakages: [] })).status).toBe(200);
	const rows = await sql<{ session: string; host: string; record: string }>(
		"SELECT session, host, record FROM session_records ORDER BY session",
	);
	expect(rows.map((r) => [r.session, r.host])).toEqual([
		["s1", "fedora"],
		["s2", "fedora"],
	]);
	expect(JSON.parse(rows[0]?.record ?? "").routing).toEqual(fell.routing);
	expect(JSON.parse(rows[1]?.record ?? "")).not.toHaveProperty("routing");

	const routed = (routing: unknown) => send(token, { records: [{ ...session("s3"), routing }], breakages: [] });
	const picked = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
	const passed = { ...picked, reason: "limited" };
	for (const [routing, error] of [
		[{ size: "M", picked, arm: null, cohort: null, passed: [passed] }, "the routing passes over the entry it ran"],
		[
			{
				size: "M",
				picked,
				arm: null,
				cohort: null,
				passed: [
					{ ...passed, model: "x" },
					{ ...passed, model: "x" },
				],
			},
			"the routing passes over an entry twice",
		],
		[
			{ size: "M", picked, arm: null, cohort: null, passed: [{ ...passed, model: "x", reason: "bored" }] },
			"a passed entry's reason",
		],
		[{ size: "M", picked, arm: "C", cohort: "c", passed: [] }, "the routing's arm"],
		[{ size: "XXXL", picked, arm: null, cohort: null, passed: [] }, "the routing's size"],
		[{ size: "M", picked, arm: "A", cohort: null, passed: [] }, "the routing's arm and cohort go together"],
		[{ size: "M", picked, arm: null, passed: [] }, "the routing's cohort"],
		[
			{ size: "M", picked: { ...picked, seat: "pick" }, arm: null, cohort: null, passed: [] },
			"the routed entry has an unknown field seat",
		],
	] as const) {
		const res = await routed(routing);
		expect(res.status, error).toBe(400);
		expect(await res.json()).toEqual({ error: `malformed session record: ${error}` });
	}
	expect(await sql("SELECT session FROM session_records WHERE session = 's3'")).toEqual([]);
});

test("a rebuild reads a stored routing from before cohorts as having none, keeping its arm", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const picked = { harness: "claude", model: "claude-opus-5-5", effort: "high" };
	const armed = { size: "M" as const, picked, arm: "A" as const, cohort: "m-writer-effort", passed: [] };
	const unarmed = { ...armed, arm: null, cohort: null };
	const upload = { records: [session("s1", { routing: armed }), session("s2", { routing: unarmed })], breakages: [] };
	expect((await send(token, upload)).status).toBe(200);
	// As a Worker from before cohorts were sent kept it in the posts log.
	for (const [key, text] of await stored("log/posts/")) {
		const entry = JSON.parse(text);
		if (entry.kind !== "records") continue;
		const body = JSON.parse(entry.body);
		for (const r of body.records) delete r.routing.cohort;
		await env.RAW.put(key, JSON.stringify({ ...entry, body: JSON.stringify(body) }));
	}
	// The deploy of a changed derivation: the next read rebuilds the views from the whole log.
	await runInDurableObject(object(EXAMPLE), (_, state) => state.storage.put("raw:derived", true));
	const rows = await sql<{ record: string }>("SELECT record FROM session_records ORDER BY session");
	expect(rows.map((r) => JSON.parse(r.record).routing)).toEqual([{ ...armed, cohort: null }, unarmed]);
	expect(await sql("SELECT error FROM posts_derived WHERE repository_id = ?", EXAMPLE)).toEqual([{ error: null }]);
});

test("an upload accepts the shared auditing role alongside other session roles", async () => {
	const token = await issue(ALICE, "host", NOW);
	const res = await send(token, {
		records: [session("audit", { role: "auditing" }), session("implementation")],
		breakages: [],
	});
	expect(res.status).toBe(200);
	expect(await sql("SELECT session, role FROM session_records ORDER BY session")).toEqual([
		{ session: "audit", role: "auditing" },
		{ session: "implementation", role: "implementing" },
	]);
});

test("an upload is refused whole: malformed, for a repository its sender cannot read, or replacing another's session", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	const good = session("good");

	const malformed = { ...session("bad"), role: "napping" };
	const refused = await send(alice, { records: [good, malformed], breakages: [] });
	expect(refused.status).toBe(400);
	expect((await refused.json<{ error: string }>()).error).toContain("role");
	const extra = await send(alice, { records: [{ ...good, secret: 1 }], breakages: [] });
	expect(extra.status).toBe(400);
	expect((await send(alice, "{" as unknown)).status).toBe(400);
	// The wire is lockstep: a record from a quest older than the store's, without gated runs or shell calls, waits on
	// its host until that host upgrades, as one carrying a command's arguments never stores them.
	const { gated: _, ...older } = good;
	expect((await send(alice, { records: [older], breakages: [] })).status).toBe(400);
	const argued = session("argued", {
		shell: [{ calls: [{ command: "git push --force", start: at(1), end: at(2) }], cpu: null, shared: false }],
	});
	expect((await send(alice, { records: [argued], breakages: [] })).status).toBe(400);
	// Exit statuses and tool requests are optional, so the store takes them before its sender sends them, but a record
	// carries a status on every call or on none, and refuses more refusals than requests or a tool named twice.
	const call = (exit?: unknown) => ({
		command: "cargo test",
		start: at(1),
		end: at(2),
		...(exit === undefined ? {} : { exit }),
	});
	const shelled = (...calls: object[]) => session("shelled", { shell: [{ calls, cpu: null, shared: false }] as never });
	const tooled = (tools: unknown) => ({ ...session("tooled"), tools });
	for (const bad of [
		shelled(call(1), call()),
		shelled(call(1.5)),
		shelled(call("1")),
		tooled([{ tool: "Bash", requests: 1, refused: 2 }]),
		tooled([{ tool: "Bash", requests: 2, refused: -1 }]),
		tooled([
			{ tool: "Bash", requests: 1, refused: 0 },
			{ tool: "Bash", requests: 1, refused: 0 },
		]),
		tooled([{ tool: "Bash rm -rf", requests: 1, refused: 1 }]),
		tooled([{ tool: "Bash", requests: 1, refused: 0, input: "x" }]),
	])
		expect((await send(alice, { records: [bad], breakages: [] })).status).toBe(400);

	// Bob cannot read moq-dev/other, and nothing indexes moq-dev/elsewhere.
	const unread = await send(bob, { records: [good, session("o", { repository: "moq-dev/other" })], breakages: [] });
	expect(unread.status).toBe(404);
	expect((await unread.json<{ error: string }>()).error).toContain("moq-dev/other");
	expect(
		(await send(alice, { records: [session("e", { repository: "moq-dev/elsewhere" })], breakages: [] })).status,
	).toBe(404);
	expect(await sql("SELECT * FROM session_records")).toEqual([]);

	expect((await send(alice, { records: [good], breakages: [] })).status).toBe(200);
	const taken = await send(bob, { records: [session("mine"), { ...good, cost: 0, models: [] }], breakages: [] });
	expect(taken.status).toBe(409);
	expect(await sql("SELECT session, sender, cost FROM session_records")).toEqual([
		{ session: "good", sender: ALICE, cost: 1.5 },
	]);
});

/** A seeded generator, so a failing case can be replayed. */
function random(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

test("each PR's, model's, and repository's totals equal the sums of the sessions and runs behind them", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	const next = random(711);
	const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
	const int = (n: number) => Math.floor(next() * n);
	const sessions: SessionRecord[] = [];
	for (let i = 0; i < 40; i++) {
		const start = int(1000);
		const end = start + 1 + int(300);
		const pulls = [...new Set(Array.from({ length: int(4) }, () => 1 + int(5)))];
		const models = Array.from({ length: 1 + int(2) }, () => ({
			model: pick(["claude-opus-5-5", "gpt-6.1-sol", null]),
			effort: pick(["low", "high", null]),
			input: int(10_000),
			cacheWrite: int(1000),
			cacheRead: int(100_000),
			output: int(5000),
			cost: int(1000) / 100,
			complete: next() > 0.1,
		}));
		const waits: SessionWait[] = Array.from({ length: int(4) }, () => {
			const from = start + int(end - start);
			return { kind: pick(WAIT_KINDS), start: at(from), end: at(from + int(end - from)), until: null };
		});
		sessions.push(
			session(`s${i}`, {
				harness: pick(["claude", "codex"]),
				pulls,
				role: pick(ROLES),
				models: models as ModelSpend[],
				cost: models.reduce((sum, m) => sum + m.cost, 0),
				complete: models.every((m) => m.complete),
				start: at(start),
				end: at(end),
				waits,
			}),
		);
	}
	const token = await issue(ALICE, "host", NOW);
	expect((await send(token, { records: sessions, breakages: [] })).status).toBe(200);
	// Runs, each of one to three attempts: one per PR, linked or, as a fork's, found by its head; a queue candidate
	// testing PRs 1 and 2 together, and a fork run on a head PRs 4 and 5 share; and a push on PR 1's head, which tests
	// no PR.
	const attempts = () => Array.from({ length: 1 + int(3) }, () => (1 + int(30)) * 60_000);
	const runs: { id: number; pulls: number[]; ms: number[]; linked: boolean; event: string }[] = [
		...[1, 2, 3, 4, 5].map((n) => ({
			id: 10 + n,
			pulls: [n],
			ms: attempts(),
			linked: int(2) === 0,
			event: "pull_request",
		})),
		{ id: 20, pulls: [1, 2], ms: attempts(), linked: true, event: "push" },
		{ id: 21, pulls: [4, 5], ms: attempts(), linked: false, event: "pull_request" },
		{ id: 22, pulls: [], ms: attempts(), linked: false, event: "push" },
	];
	const head = (run: { id: number }) => (run.id === 22 ? "h11" : `h${run.id}`);
	await index().batch(
		runs.flatMap((run) => [
			...run.ms.map((ms, i) =>
				index()
					.prepare(
						`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion,
						started_at, runner_ms, jobs, on_default) VALUES (?, ?, ?, 'check', ?, NULL, ?, 'success', ?, ?, '[]', 0)`,
					)
					.bind(EXAMPLE, run.id, i + 1, run.event, head(run), NOW, ms),
			),
			...(run.linked
				? run.pulls.map((n) =>
						index()
							.prepare("INSERT INTO run_pulls (repository_id, id, number) VALUES (?, ?, ?)")
							.bind(EXAMPLE, run.id, n),
					)
				: []),
		]),
	);
	await index().batch(
		runs
			.filter((run) => !run.linked)
			.flatMap((run) =>
				run.pulls.map((n) =>
					index()
						.prepare("INSERT INTO pull_heads (repository_id, head_sha, number) VALUES (?, ?, ?)")
						.bind(EXAMPLE, head(run), n),
				),
			),
	);
	// PR 1 was also read at the push's head, which still tests no PR, not being a pull request run.
	await index()
		.prepare("INSERT OR IGNORE INTO pull_heads (repository_id, head_sha, number) VALUES (?, 'h11', 1)")
		.bind(EXAMPLE)
		.run();

	// The same sums, made in TypeScript from what was sent.
	const expected = new Map<
		string,
		{ cost: number; input: number; wall: number; waits: Record<string, number>; runner: number }
	>();
	const group = (key: string) => {
		const found = expected.get(key) ?? { cost: 0, input: 0, wall: 0, waits: {}, runner: 0 };
		expected.set(key, found);
		return found;
	};
	for (const s of sessions)
		for (const n of s.pulls) {
			const g = group(`moq-dev/example#${n}`);
			const share = 1 / s.pulls.length;
			g.cost += share * s.cost;
			g.input += share * s.models.reduce((sum, m) => sum + m.input, 0);
			g.wall += share * (Date.parse(s.end) - Date.parse(s.start));
			for (const kind of WAIT_KINDS) {
				const of = (s.waits ?? []).filter((w) => w.kind === kind);
				if (of.length > 0) g.waits[kind] = (g.waits[kind] ?? 0) + share * records.covered(of);
			}
		}
	const total = (run: { ms: number[] }) => run.ms.reduce((sum, ms) => sum + ms, 0);
	for (const run of runs)
		for (const n of run.pulls) group(`moq-dev/example#${n}`).runner += total(run) / run.pulls.length;

	const byPull = await records.rollup(env, ALICE, "pull");
	expect(byPull.map((t) => t.key).sort()).toEqual([...expected.keys()].sort());
	for (const t of byPull) {
		const want = expected.get(t.key ?? "");
		expect(t.cost, t.key ?? "").toBeCloseTo(want?.cost ?? 0, 6);
		expect(t.tokens.input).toBeCloseTo(want?.input ?? 0, 6);
		expect(t.time?.wallMs).toBeCloseTo(want?.wall ?? 0, 6);
		for (const kind of WAIT_KINDS) expect(t.time?.waits[kind] ?? 0).toBeCloseTo(want?.waits[kind] ?? 0, 6);
		expect(t.forge?.runnerMs).toBeCloseTo(want?.runner ?? 0, 6);
	}
	// One PR alone is the same query, filtered.
	// A PR's model groups count each session by its part, once however many of its models fall in the group.
	for (const n of [1, 2, 3, 4, 5]) {
		const want = new Map<string | null, number>();
		for (const s of sessions)
			if (s.pulls.includes(n))
				for (const model of new Set(s.models.map((m) => m.model)))
					want.set(model, (want.get(model) ?? 0) + 1 / s.pulls.length);
		for (const t of await records.rollup(env, ALICE, "model", { repository: EXAMPLE, pull: n }))
			expect(t.sessions).toBeCloseTo(want.get(t.key) ?? -1, 6);
	}
	const one = await records.pull(env, ALICE, EXAMPLE, 2);
	expect(one).toEqual(byPull.find((t) => t.key === "moq-dev/example#2"));

	// A whole session counts once toward its repository, whatever its PRs.
	const [repo] = await records.rollup(env, ALICE, "repository");
	expect(repo?.sessions).toBe(sessions.length);
	expect(repo?.cost).toBeCloseTo(
		sessions.reduce((sum, s) => sum + s.cost, 0),
		6,
	);
	expect(repo?.complete).toBe(sessions.every((s) => s.complete));
	expect(repo?.forge?.runnerMs).toBe(runs.reduce((sum, r) => sum + total(r), 0));

	for (const by of ["model", "effort"] as const) {
		const want = new Map<string | null, number>();
		for (const s of sessions) for (const m of s.models) want.set(m[by], (want.get(m[by]) ?? 0) + m.cost);
		const got = await records.rollup(env, ALICE, by);
		expect(got.map((t) => t.key).sort()).toEqual([...want.keys()].sort());
		for (const t of got) {
			expect(t.cost).toBeCloseTo(want.get(t.key) ?? 0, 6);
			expect(t.time).toBeNull();
		}
	}
	const roles = await records.rollup(env, ALICE, "role");
	expect(roles.reduce((sum, t) => sum + t.sessions, 0)).toBe(sessions.length);
	expect(roles.every((t) => t.forge === null)).toBe(true);
	// Bounds apply to each fact's own time.
	const early = await records.rollup(env, ALICE, "repository", { until: Date.parse(at(500)) });
	expect(early[0]?.sessions).toBe(sessions.filter((s) => Date.parse(s.start) < Date.parse(at(500))).length);
});

test("a person sees only the records of repositories they can read", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await send(alice, {
		records: [session("a"), session("o", { repository: "moq-dev/other", pulls: [9] })],
		breakages: [
			{
				repository: "moq-dev/other",
				culprit: { number: 9, merged: null, tier: null, size: null, writers: [], reviewers: [] },
				fix: 10,
				incident: null,
				found: "person",
				at: at(0),
			},
		],
	});
	expect((await records.rollup(env, ALICE, "repository")).map((t) => t.key)).toEqual([
		"moq-dev/example",
		"moq-dev/other",
	]);
	expect((await records.rollup(env, BOB, "repository")).map((t) => t.key)).toEqual(["moq-dev/example"]);
	expect(await records.pull(env, BOB, OTHER, 9)).toBeNull();
	expect(await records.breakages(env, BOB)).toEqual([]);
	expect(await records.breakages(env, ALICE)).toHaveLength(1);
});

test("an incident stays open until its culprit is known, and the fix that closes it keeps when and how it was found", async () => {
	const token = await issue(ALICE, "host", NOW);
	const culprit = { number: 3, merged: at(-60), tier: "low" as const, size: "S" as const, writers: [], reviewers: [] };
	const open: BreakageRecord = {
		repository: "moq-dev/example",
		culprit: null,
		fix: null,
		incident: "https://alerts.example/1",
		found: "canary",
		at: at(0),
	};
	// An earlier version of the fix's body named the culprit without the incident.
	const plain: BreakageRecord = {
		repository: "moq-dev/example",
		culprit,
		fix: 4,
		incident: null,
		found: null,
		at: at(5),
	};
	expect((await send(token, { records: [], breakages: [open, plain] })).status).toBe(200);
	expect((await records.breakages(env, ALICE)).map((b) => [b.culprit, b.incident])).toEqual([
		[3, null],
		[null, "https://alerts.example/1"],
	]);

	const fixed: BreakageRecord = { ...open, culprit, fix: 4, found: null, at: at(5) };
	expect((await send(token, { records: [], breakages: [fixed] })).status).toBe(200);
	expect(await records.breakages(env, ALICE)).toEqual([
		{
			repository: "moq-dev/example",
			source: "reported",
			culprit: 3,
			fix: 4,
			fixRepository: null,
			incident: "https://alerts.example/1",
			found: "canary",
			reviewer: null,
			severity: null,
			replaces: null,
			replacesRepository: null,
			at: NOW,
			run: null,
			// The index never saw the culprit close, so the fix's report of it stands in.
			merged: Date.parse(at(-60)),
			tier: "low",
			size: "S",
			pull: null,
		},
	]);
	const [row] = await sql<{ culprit_record: string }>("SELECT culprit_record FROM breakages");
	expect(JSON.parse(row?.culprit_record ?? "")).toEqual(culprit);

	// Another host's copy naming no incident, sent late, alone or beside the incident, is dropped.
	expect((await send(token, { records: [], breakages: [plain] })).status).toBe(200);
	expect((await send(token, { records: [], breakages: [plain, fixed] })).status).toBe(200);
	expect(await sql("SELECT key FROM breakages")).toEqual([{ key: "incident:https://alerts.example/1" }]);

	// The alert fires again after the fix closed it: the bare report keeps what broke it and what fixed it.
	expect((await send(token, { records: [], breakages: [{ ...open, at: at(9) }] })).status).toBe(200);
	expect((await records.breakages(env, ALICE)).map((b) => [b.culprit, b.fix, b.found, b.at])).toEqual([
		[3, 4, "canary", NOW],
	]);
	const [kept] = await sql<{ culprit_record: string }>("SELECT culprit_record FROM breakages");
	expect(JSON.parse(kept?.culprit_record ?? "")).toEqual(culprit);
});

test("a fix whose closed read fails after its lines are appended records them when the read is retried", async () => {
	const body = [
		"Fix.",
		"",
		"## Caused by",
		"",
		"- [moq-dev/example#3](https://github.com/moq-dev/example/pull/3) - dropped a row (found by check)",
		"",
	].join("\n");
	github.setPull(EXAMPLE, { number: 6, sha: "6".repeat(40), body });
	await deliver("pull_request", {
		action: "opened",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 6, base: { ref: "main" } },
	});
	await settle();
	github.setPull(EXAMPLE, { number: 6, state: "closed", merged: true, mergeSha: "m".repeat(40), files: ["src/a.ts"] });
	// The read of its close fails once the lines are in the posts log.
	github.down = "/pulls/6/reviews";
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 6, base: { ref: "main" } },
	});
	await settle();
	github.down = null;
	expect(await sql("SELECT key FROM breakages")).toEqual([]);
	// The retry derives them, with no sweep.
	vi.setSystemTime(Date.now() + RETRY);
	await settle();
	expect(await sql("SELECT key, sender FROM breakages")).toEqual([{ key: "pull:3:6", sender: records.INDEX_SENDER }]);
});

test("a fix merged by hand records its lines from the index once", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await merge(3);
	// Alerts a host reported against each repository, which the fix's lines close.
	const alert = (repository: string, incident: string): BreakageRecord => ({
		repository,
		culprit: null,
		fix: null,
		incident,
		found: "canary",
		at: at(-5),
	});
	const alerts = [alert("moq-dev/example", "alert 1"), alert("moq-dev/other", "alert 2")];
	expect((await send(alice, { records: [], breakages: alerts })).status).toBe(200);
	const lines = (...items: string[]) => ["Fix.", "", "## Caused by", "", ...items, ""].join("\n");
	await merge(
		6,
		lines(
			"- [moq-dev/example#3](https://github.com/moq-dev/example/pull/3) - dropped a row (found by reviewer Pullfrog; severity high; replaces https://github.com/moq-dev/example/pull/5)",
			"- [moq-dev/example#7](https://github.com/moq-dev/example/pull/7) - wrong order (found by person; incident alert 1)",
			"- [moq-dev/other#7](https://github.com/moq-dev/other/pull/7) - another repository (found by person; incident alert 2)",
			"- [moq-dev/example#0](https://github.com/moq-dev/example/pull/0) - no such PR (found by check)",
		),
	);
	// It redoes a fix in another repository.
	await merge(
		8,
		lines(
			"- [moq-dev/example#3](https://github.com/moq-dev/example/pull/3) - again (found by check; replaces https://github.com/moq-dev/other/pull/4)",
		),
	);
	const found = (await records.breakages(env, ALICE)).sort(
		(a, b) => (a.incident ?? "").localeCompare(b.incident ?? "") || (b.fix ?? 0) - (a.fix ?? 0),
	);
	expect(
		found.map((b) => [
			b.repository,
			b.culprit,
			b.fixRepository,
			b.fix,
			b.incident,
			b.found,
			b.reviewer,
			b.severity,
			b.replacesRepository,
			b.replaces,
		]),
	).toEqual([
		["moq-dev/example", 3, null, 8, null, "check", null, null, "moq-dev/other", 4],
		["moq-dev/example", 3, null, 6, null, "reviewer", "Pullfrog", "high", null, 5],
		// The alert keeps when it fired; the fix's line closes it, naming its culprit and how it was found.
		["moq-dev/example", 7, null, 6, "alert 1", "person", null, null, null, null],
		// The fix's author can write the other repository, in another installation, so its line closes that one's alert.
		["moq-dev/other", 7, "moq-dev/example", 6, "alert 2", "person", null, null, null, null],
	]);
	expect(found[2]?.at).toBe(Date.parse(at(-5)));
	expect(await sql("SELECT key, sender FROM breakages ORDER BY key")).toEqual([
		{ key: "incident:alert 1", sender: records.INDEX_SENDER },
		{ key: "pull:3:6", sender: records.INDEX_SENDER },
		{ key: "pull:3:8", sender: records.INDEX_SENDER },
	]);

	// An edit after the merge records nothing more, as the index reads a landed fix's lines once.
	const entries = async () => (await stored("log/posts/")).size;
	const before = await entries();
	github.setPull(EXAMPLE, { number: 8, body: lines("- [moq-dev/example#2](u) - another (found by check)") });
	await deliver("pull_request", {
		action: "edited",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 8, base: { ref: "main" } },
	});
	await settle();
	expect(await entries()).toBe(before);

	// A host's copy, as `quest` parses it today, fills in the culprit as its body recorded it and nothing else, and an
	// earlier report of the alert moves when it was found.
	const record = { number: 3, merged: at(-60), tier: "low" as const, size: "S" as const, writers: [], reviewers: [] };
	const copy: BreakageRecord = {
		repository: "moq-dev/example",
		culprit: record,
		fix: 6,
		incident: null,
		found: "person",
		at: at(1),
	};
	const res = await send(alice, {
		records: [session("s1")],
		breakages: [copy, { ...(alerts[0] as BreakageRecord), at: at(-9) }],
	});
	expect(await res.json()).toMatchObject({ breakages: 2, refused: [] });
	await sweep();
	const after = await records.breakages(env, ALICE);
	expect(after.find((b) => b.fix === 6 && b.incident === null)).toMatchObject({
		found: "reviewer",
		reviewer: "Pullfrog",
		severity: "high",
	});
	expect(after.find((b) => b.incident === "alert 1")).toMatchObject({ culprit: 7, fix: 6, at: Date.parse(at(-9)) });
	const [kept] = await sql<{ culprit_record: string; sender: number }>(
		"SELECT culprit_record, sender FROM breakages WHERE key = 'pull:3:6'",
	);
	expect(kept).toEqual({ culprit_record: JSON.stringify(record), sender: records.INDEX_SENDER });
});

test("a fix's line naming a culprit in another repository records it there, shown and counted for who reads both", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await merge(3);
	const alert: BreakageRecord = {
		repository: "moq-dev/example",
		culprit: null,
		fix: null,
		incident: "alert 1",
		found: "canary",
		at: at(-5),
	};
	expect((await send(alice, { records: [], breakages: [alert] })).status).toBe(200);
	const lines = (...items: string[]) => ["Fix.", "", "## Caused by", "", ...items, ""].join("\n");
	const example = (n: number) => `https://github.com/moq-dev/example/pull/${n}`;
	// A fix in the other repository, in another installation, by Bob, who can write the example repository.
	await merge(4, lines(`- [moq-dev/example#3](${example(3)}) - broke it (found by check; replaces ${example(2)})`), {
		repository: OTHER,
		user: "bob",
	});
	// One by Carol, who cannot: neither line is recorded, and the alert stays open.
	await merge(
		10,
		lines(
			`- [moq-dev/example#3](${example(3)}) - and the alert (found by canary; incident alert 1)`,
			`- [moq-dev/example#2](${example(2)}) - blamed from outside (found by check)`,
		),
		{ repository: OTHER, user: "carol" },
	);
	// A fix in the example repository redoing one in the other.
	await merge(
		5,
		lines(
			`- [moq-dev/example#3](${example(3)}) - again (found by person; replaces https://github.com/moq-dev/other/pull/9)`,
		),
	);
	const shown = async (person: number) =>
		(await records.breakages(env, person))
			.map((b) => [b.culprit, b.fixRepository, b.fix, b.incident, b.replacesRepository, b.replaces])
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
	expect(await shown(ALICE)).toEqual([
		[3, "moq-dev/other", 4, null, "moq-dev/example", 2],
		[3, null, 5, null, "moq-dev/other", 9],
		[null, null, null, "alert 1", null, null],
	]);
	// Bob cannot read the other repository: its fix's breakage is left out, and its replaced fix only that link.
	expect(await shown(BOB)).toEqual([
		[3, null, 5, null, null, null],
		[null, null, null, "alert 1", null, null],
	]);
	const later = NOW + 60 * 60_000;
	expect((await overview.pulse(env, ALICE, later)).week).toMatchObject({ broke: 3, culprits: 1 });
	expect((await overview.pulse(env, BOB, later)).week).toMatchObject({ broke: 2, culprits: 1 });
	const culprits = async (person: number) =>
		(await records.closedPulls(env, person, { since: NOW - 60_000, until: later, repository: EXAMPLE })).map((p) => [
			p.number,
			p.culprit,
		]);
	expect(await culprits(BOB)).toEqual(await culprits(ALICE));

	// A culprit only a fix in the other repository names is one for Alice alone, in the counts as in the list.
	await merge(6);
	await merge(7, lines(`- [moq-dev/example#6](${example(6)}) - elsewhere (found by check)`), { repository: OTHER });
	expect((await overview.pulse(env, ALICE, later)).week).toMatchObject({ broke: 4, culprits: 2 });
	expect((await overview.pulse(env, BOB, later)).week).toMatchObject({ broke: 2, culprits: 1 });
	expect((await culprits(ALICE)).find(([n]) => n === 6)).toEqual([6, true]);
	expect((await culprits(BOB)).find(([n]) => n === 6)).toEqual([6, false]);
	// What a class returned to a tap posts in the repository counts only what every reader there sees.
	const published = await records.closedPulls(env, ALICE, {
		since: NOW - 60_000,
		until: later,
		repository: EXAMPLE,
		published: true,
	});
	expect(published.find((p) => p.number === 6)?.culprit).toBe(false);

	// A rename keeps the link, as the row names the repository by id.
	await env.DB.prepare("UPDATE repositories SET name = 'renamed' WHERE id = ?").bind(OTHER).run();
	expect(
		(await records.breakages(env, ALICE)).filter((b) => b.fixRepository !== null).map((b) => b.fixRepository),
	).toEqual(["moq-dev/renamed", "moq-dev/renamed"]);
	await env.DB.prepare("UPDATE repositories SET name = 'other' WHERE id = ?").bind(OTHER).run();

	// A fix in the example repository closes the alert, redoing an earlier one; then one in the other by Alice, who can
	// write the example repository, closes it again, and the earlier fix's replaced fix does not carry over.
	await merge(
		8,
		lines(`- [moq-dev/example#3](${example(3)}) - x (found by canary; incident alert 1; replaces ${example(2)})`),
	);
	const incident = async () => (await records.breakages(env, ALICE)).find((b) => b.incident === "alert 1");
	expect(await incident()).toMatchObject({
		culprit: 3,
		fixRepository: null,
		fix: 8,
		replaces: 2,
		at: Date.parse(at(-5)),
	});
	await merge(9, lines(`- [moq-dev/example#3](${example(3)}) - x (found by canary; incident alert 1)`), {
		repository: OTHER,
	});
	expect(await incident()).toMatchObject({
		culprit: 3,
		fixRepository: "moq-dev/other",
		fix: 9,
		replaces: null,
		replacesRepository: null,
		at: Date.parse(at(-5)),
	});
	// What the other repository's fix says, the culprit it closes the alert on included, is the other's to show.
	expect((await records.breakages(env, BOB)).some((b) => b.incident === "alert 1")).toBe(false);

	// An alert reported against the other repository, which its fix there blames on the example one, moves there,
	// keeping when and by what it was found.
	const elsewhere = { ...alert, repository: "moq-dev/other", incident: "alert 2", at: at(-30) };
	expect((await send(alice, { records: [], breakages: [elsewhere] })).status).toBe(200);
	await merge(11, lines(`- [moq-dev/example#3](${example(3)}) - x (incident alert 2)`), { repository: OTHER });
	expect(
		(await records.breakages(env, ALICE))
			.filter((b) => b.incident === "alert 2")
			.map((b) => [b.repository, b.culprit, b.found, b.at]),
	).toEqual([["moq-dev/example", 3, "canary", Date.parse(at(-30))]]);

	// A host names no fix in another repository: the index reads that from the fix itself.
	const res = await send(alice, {
		records: [],
		breakages: [
			{
				repository: "moq-dev/example",
				culprit: { number: 3, merged: null, tier: null, size: null, writers: [], reviewers: [] },
				fix: 12,
				fixRepository: "moq-dev/other",
				incident: null,
				found: "check",
				at: at(0),
			},
		],
	});
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("only Kixel Quest's index records a line naming another repository");
});

test("two people sending one session at once leave one copy whole, and the other is refused", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	const theirs = session("shared", { pulls: [1] });
	const mine = session("shared", { pulls: [2], cost: 9, models: theirs.models.map((m) => ({ ...m, cost: 9 })) });
	const [a, b] = await Promise.all([
		send(alice, { records: [theirs], breakages: [] }),
		send(bob, { records: [mine], breakages: [] }),
	]);
	expect([a.status, b.status].sort()).toEqual([200, 409]);
	const winner = a.status === 200 ? theirs : mine;
	expect(await sql("SELECT cost FROM session_records")).toEqual([{ cost: winner.cost }]);
	expect(await sql("SELECT number FROM session_pulls")).toEqual(winner.pulls.map((number) => ({ number })));
	expect(await sql("SELECT cost FROM session_models")).toEqual([{ cost: winner.cost }]);

	// Bob's copy of a new session lands just before Alice's is checked against the views, so hers is refused whole.
	behindTheLog();
	const batch = env.DB.batch.bind(env.DB);
	const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
		await viewsOf(EXAMPLE)
			.prepare(
				`INSERT INTO session_records (harness, session, repository_id, sender, role, cost, complete, started_at, ended_at,
				pulls, record, received_at) VALUES ('claude', 'late', ?, ?, 'implementing', 0, 1, 0, 0, 0, '{}', 0)`,
			)
			.bind(EXAMPLE, BOB)
			.run();
		await env.DB.prepare(
			"INSERT INTO session_owners (harness, session, sender, repository_id) VALUES ('claude', 'late', ?, ?)",
		)
			.bind(BOB, EXAMPLE)
			.run();
		return batch(statements);
	});
	const late = await send(alice, { records: [session("late", { pulls: [7] })], breakages: [] });
	spy.mockRestore();
	expect(late.status).toBe(409);
	expect(await sql("SELECT sender, cost FROM session_records WHERE session = 'late'")).toEqual([
		{ sender: BOB, cost: 0 },
	]);
	expect(await sql("SELECT number FROM session_pulls WHERE session = 'late'")).toEqual([]);
});

test("a revert read before its culprit closed, and the first red run of a break, each make the culprit count", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	const sha = (n: number) => String(n % 10).repeat(39) + String(Math.floor(n / 10));
	const insert = index().prepare(
		`INSERT INTO closed_pulls (repository_id, number, title, url, author, base, head_ref, quest, created_at, closed_at,
			merged_at, merge_sha, tier, reason, size, reviews, queued_ms, reverts, reverted_commits, head_sha)
		VALUES (?1, ?2, 't', 'https://github.com/moq-dev/before-transfer/pull/' || ?2, NULL, 'main', 'b', NULL, ?3, ?4, ?4, ?5,
			'low', 'r', 'S', '[]', 0, '[]', ?6, 'h')`,
	);
	const run = index().prepare(
		`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion, started_at,
			runner_ms, jobs, on_default) VALUES (?, ?, ?, ?, 'push', 'main', ?, ?, ?, 0, ?, 1)`,
	);
	// A failed run's job failed on its own, unless its runner was killed; a row seeded before the raw log has no `failed`.
	const failed = (conclusion: string) =>
		JSON.stringify(
			conclusion === "success"
				? []
				: conclusion === "seeded"
					? [{ conclusion: "failure" }]
					: [{ conclusion: "failure", failed: conclusion === "failure" }],
		);
	// Each workflow's push runs, in the order GitHub created them, each on the merge of the PR it names.
	const runs: [string, number, string | null][] = [
		// PR 7 broke check: it passed on PR 8's merge, failed on PR 7's twice, and failed again on PR 9's.
		["check", 8, "success"],
		["check", 7, "failure"],
		["check", 9, "failure"],
		// A runner killed mid-test failed lint on PR 11's merge, which passed again on PR 12's: no break.
		["lint", 10, "success"],
		["lint", 11, "killed"],
		["lint", 12, "success"],
		// PR 14's run was cancelled, so build broke at PR 14's merge or PR 15's, and no one is named.
		["build", 13, "success"],
		["build", 14, "cancelled"],
		["build", 15, "failure"],
		["build", 16, "failure"],
		// No docs run was read on PR 18's merge, so docs broke at PR 18's or PR 19's, and no one is named.
		["docs", 17, "success"],
		["docs", 18, null],
		["docs", 19, "failure"],
		["docs", 20, "failure"],
		// PR 22 and PR 23 landed in one push, merged the same second, so either broke e2e and no one is named.
		["e2e", 21, "success"],
		["e2e", 22, null],
		["e2e", 23, "failure"],
		["e2e", 24, "failure"],
		// PR 26's push passed and PR 25 merged the same second with no run, so either it or PR 27 broke ci.
		["ci", 26, "success"],
		["ci", 25, null],
		["ci", 27, "failure"],
		["ci", 28, "failure"],
		// PR 30 broke fmt and PR 31 fixed it forward: the break still names PR 30.
		["fmt", 29, "success"],
		["fmt", 30, "failure"],
		["fmt", 31, "success"],
		// A runner was killed on PR 33's merge, so bench broke at PR 33's or PR 34's, and no one is named.
		["bench", 32, "success"],
		["bench", 33, "killed"],
		["bench", 34, "failure"],
		// Main is still red on PR 36's merge, the newest run: the break counts now.
		["deploy", 35, "success"],
		["deploy", 36, "failure"],
		// PR 38 broke ship, and a rerun whose runner was killed leaves the failed attempt before it standing.
		["ship", 37, "success"],
		["ship", 38, "failure"],
		// A row seeded before the raw log judges its job by its conclusion: PR 40 broke docs.
		["docs", 39, "success"],
		["docs", 40, "seeded"],
	];
	await index().batch([
		// PR 5 reverts PR 6's merge by commit and closed first.
		insert.bind(EXAMPLE, 5, NOW, NOW + 2, sha(5), JSON.stringify([sha(6)])),
		insert.bind(EXAMPLE, 6, NOW, NOW + 1, sha(6), "[]"),
		...runs.map(([, pull], i) =>
			insert.bind(EXAMPLE, pull, NOW, NOW + 3 + i - (pull === 23 || pull === 25 ? 1 : 0), sha(pull), "[]"),
		),
		...runs.flatMap(([workflow, pull, conclusion], i) =>
			conclusion === null
				? []
				: [
						run.bind(
							EXAMPLE,
							100 + i,
							1,
							workflow,
							sha(pull),
							conclusion === "killed" || conclusion === "seeded" ? "failure" : conclusion,
							NOW + 100 + i,
							failed(conclusion),
						),
					],
		),
		run.bind(EXAMPLE, 101, 2, "check", sha(7), "failure", NOW + 200, failed("failure")),
		run.bind(EXAMPLE, 131, 2, "ship", sha(38), "failure", NOW + 201, failed("killed")),
	]);
	expect((await records.breakages(env, ALICE)).map((b) => [b.source, b.culprit, b.fix, b.run])).toEqual([
		["red", 7, null, 101],
		["red", 40, null, 133],
		["red", 38, null, 131],
		["red", 36, null, 129],
		["red", null, null, 127],
		["red", 30, null, 123],
		["red", null, null, 120],
		["red", null, null, 116],
		["red", null, null, 112],
		["red", null, null, 108],
		["revert", 6, 5, null],
	]);
	const [low] = await records.rollup(env, ALICE, "tier");
	expect([low?.key, low?.forge?.closed, low?.forge?.culprits]).toEqual(["low", 36, 6]);
	const culprits = (await records.closedPulls(env, ALICE, { since: NOW, until: NOW + 100 })).filter((p) => p.culprit);
	expect(culprits.map((p) => p.number).sort((a, b) => a - b)).toEqual([6, 7, 30, 36, 38, 40]);
	// The URL read when it closed named the repository as it was; its link names it as it is.
	expect(culprits.map((p) => p.url)).toContain("https://github.com/moq-dev/example/pull/7");
	// The closed PRs merged around a red run's are seeks by base and merge time, never a range over the repository's
	// whole history, which made each red run cost its square.
	const { results: plan } = await viewsOf(EXAMPLE)
		.prepare(`EXPLAIN QUERY PLAN ${records.RED}`)
		.all<{ detail: string }>();
	const around = plan.map((row) => row.detail).filter((detail) => /^(SCAN|SEARCH) [pqs]\b/.test(detail));
	expect(around).toHaveLength(3);
	expect(
		around.filter((detail) => !/^SEARCH . USING .*\(repository_id=\? AND base=\? AND merged_at[=<]\?\)/.test(detail)),
	).toEqual([]);
});

test("queue time counts each kind of pick and entry, overlaps once", () => {
	const t = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
	const events = [
		{ event: "auto_squash_enabled", created_at: t(0) },
		{ event: "added_to_merge_queue", created_at: t(5) },
		{ event: "auto_squash_disabled", created_at: t(6) },
		{ event: "removed_from_merge_queue", created_at: t(10) },
		{ event: "labeled", created_at: t(11) },
		{ event: "auto_rebase_enabled", created_at: t(20) },
	];
	expect(queuedMs(events, Date.parse(t(25)))).toBe(15 * 60_000);
	// A merge intent entered at the close's instant, after it in order, ends at the close.
	const late = [
		{ event: "merged", created_at: t(25) },
		{ event: "merge_intent_entered", created_at: t(25) },
		{ event: "merge_intent_left", created_at: t(30) },
	];
	expect(queuedMs([...events, ...late], Date.parse(t(25)))).toBe(15 * 60_000);
});

const REVIEWED = (tier: string) =>
	`Fixes it.\n\n## Models\n\n- Size: M\n- Implementer: Claude Code, claude-opus-5-5, high effort\n\n## Review\n\n- Risk: ${tier}, \`touches the queue\`\n- Classified: low by default\n- Head: ${"3".repeat(40)}\n`;

test("the index records each PR as it closes, each run's runner time, and reverts and red runs of the default branch", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	github.setPull(EXAMPLE, { number: 3, sha: "3".repeat(40), body: REVIEWED("medium") });
	github.setPull(EXAMPLE, { number: 4, sha: "4".repeat(40) });
	for (const number of [3, 4])
		await deliver("pull_request", {
			action: "opened",
			installation: { id: INSTALLATION },
			repository: { id: EXAMPLE },
			pull_request: { number, base: { ref: "main" } },
		});
	await settle();

	// A run on its head, read when its check suite finishes.
	const started = at(-50);
	repo.runs.push({
		id: 900,
		sha: "3".repeat(40),
		status: "completed",
		pulls: [3],
		started,
		jobs: [
			{ name: "test", runner: "fedora", started: at(-50), completed: at(-40), conclusion: "success" },
			{ name: "lint", runner: "fedora", started: at(-50), completed: at(-45), conclusion: "success" },
			{ name: "skipped", runner: null, started: null, completed: at(-50), conclusion: "skipped" },
		],
	});
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await settle();
	expect(await sql("SELECT id, attempt, runner_ms, conclusion FROM runs")).toEqual([
		{ id: 900, attempt: 1, runner_ms: 15 * 60_000, conclusion: "success" },
	]);
	expect(await sql("SELECT id, number FROM run_pulls")).toEqual([{ id: 900, number: 3 }]);

	// Its head moves on; a run on the earlier head, unlinked as a fork's run is, and read only now, still finds it.
	github.setPull(EXAMPLE, { number: 3, sha: "5".repeat(40) });
	await deliver("pull_request", {
		action: "synchronize",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 3, base: { ref: "main" } },
	});
	await settle();
	repo.runs.push({
		id: 903,
		sha: "3".repeat(40),
		status: "completed",
		started: at(-48),
		jobs: [{ name: "test", runner: "fedora", started: at(-48), completed: at(-47), conclusion: "success" }],
	});
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(903)),
	});
	await settle();
	expect(await sql("SELECT number FROM run_pulls WHERE id = 903")).toEqual([]);
	expect(await runnerOf(3)).toBe(15 * 60_000 + 60_000);
	behindTheLog();
	await viewsOf(EXAMPLE).batch(
		["runs", "run_pulls"].map((t) => viewsOf(EXAMPLE).prepare(`DELETE FROM ${t} WHERE id = 903`)),
	);
	repo.runs.pop();

	// It merges, picked twenty minutes before, with a review.
	github.setPull(EXAMPLE, {
		number: 3,
		state: "closed",
		merged: true,
		mergeSha: "m".repeat(40),
		reviews: [{ author: "bob", state: "APPROVED", commit: "3".repeat(40) }],
		files: ["src/queue.ts", "docs/queue.md"],
		events: [
			{ event: "auto_merge_enabled", at: at(-20) },
			{ event: "auto_merge_disabled", at: at(-15) },
			{ event: "added_to_merge_queue", at: at(-10) },
		],
	});
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 3, base: { ref: "main" } },
	});
	await settle();
	const [closed] = await sql<Record<string, unknown>>("SELECT * FROM closed_pulls WHERE number = 3");
	const closedAt = Number(closed?.closed_at);
	// Five minutes picked, then queued from ten minutes before until it merged.
	const queued = 5 * 60_000 + closedAt - Date.parse(at(-10));
	expect(closed).toMatchObject({
		tier: "medium",
		reason: "touches the queue",
		size: "M",
		quest: null,
		merge_sha: "m".repeat(40),
		merged_at: closedAt,
		queued_ms: queued,
		reverts: "[]",
		summary: "Fixes it.",
		paths: JSON.stringify(["src/queue.ts", "docs/queue.md"]),
		// Its record names no reviewer `quest review` ran.
		reviewers: "[]",
	});
	expect(JSON.parse(String(closed?.reviews))).toEqual([
		{ reviewer: "bob", state: "APPROVED", at: new Date(closedAt).toISOString(), commit: "3".repeat(40) },
	]);
	expect(await indexed("SELECT number FROM pulls WHERE repository_id = ?", EXAMPLE)).toEqual([{ number: 4 }]);

	// A later read of the run once GitHub no longer links it to the closed PR; the PR keeps it.
	const first = repo.runs[0];
	if (first) first.pulls = [];
	await reread(EXAMPLE, 900, 1);
	expect(await sql("SELECT id, number FROM run_pulls")).toEqual([{ id: 900, number: 3 }]);

	// A rerun of a ten-day-old run on its head, unlinked as a fork's run is, is read when its check suite finishes, and
	// found by the closed PR's head.
	repo.runs.push({
		id: 902,
		sha: "3".repeat(40),
		status: "completed",
		attempt: 2,
		started: at(-10 * 24 * 60),
		jobs: [{ name: "test", runner: "fedora", started: at(-5), completed: at(-4), conclusion: "success" }],
	});
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite("3".repeat(40)),
	});
	await settle();
	expect(await sql("SELECT id, attempt, runner_ms FROM runs WHERE id = 902")).toEqual([
		{ id: 902, attempt: 2, runner_ms: 60_000 },
	]);
	expect(await runnerOf(3)).toBe(15 * 60_000 + 60_000);
	await viewsOf(EXAMPLE).batch(
		["runs", "run_pulls"].map((t) => viewsOf(EXAMPLE).prepare(`DELETE FROM ${t} WHERE id = 902`)),
	);
	repo.runs.pop();

	// PR 4 reverts it, closing without a webhook; the sweep finds it gone from the listing.
	vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);
	// It was the control plane's own, which sat ten minutes in the queue before its entry left and was deleted; a person
	// picked it midway, a pick its leaving does not end.
	github.setPull(EXAMPLE, {
		number: 4,
		state: "closed",
		merged: true,
		body: "Reverts moq-dev/example#3\n",
		events: [{ event: "auto_merge_enabled", at: at(-25) }],
	});
	await fanout
		.index(env, EXAMPLE)
		.prepare("INSERT INTO own_stretches (repository_id, number, from_at, to_at) VALUES (?, 4, ?, ?)")
		.bind(EXAMPLE, Date.parse(at(-30)), Date.parse(at(-20)))
		.run();
	// The default branch went red on the merge, after passing on a commit before, and stayed red on the next push,
	// runs whose webhooks never came: the daily sweep reads them. No PR merged before it is indexed, so the commit it
	// merged onto is not known to be the one that passed, and neither is its culprit.
	const push = (id: number, sha: string, conclusion: "success" | "failure", minute: number) =>
		repo.runs.push({
			id,
			sha: sha.repeat(40),
			status: "completed",
			conclusion,
			event: "push",
			branch: "main",
			started: at(minute),
			jobs: [{ name: "test", runner: "fedora", started: at(minute), completed: at(minute + 2), conclusion }],
		});
	push(899, "b", "success", -100);
	push(901, "m", "failure", 1);
	push(902, "a", "failure", 5);
	await sweep();
	expect(await indexed("SELECT number FROM pulls WHERE repository_id = ?", EXAMPLE)).toEqual([]);
	const [reverting] = await sql<{ reverts: string; queued_ms: number; closed_at: number }>(
		"SELECT reverts, queued_ms, closed_at FROM closed_pulls WHERE number = 4",
	);
	expect(reverting).toEqual({
		reverts: "[3]",
		queued_ms: (reverting?.closed_at ?? 0) - Date.parse(at(-30)),
		closed_at: reverting?.closed_at,
	});
	const broke = await records.breakages(env, ALICE);
	expect(broke.map((b) => [b.source, b.culprit, b.fix, b.found, b.tier])).toEqual([
		["revert", 3, 4, null, "medium"],
		["red", null, null, "check", null],
	]);
	// Renaming the default branch rewrites no history: the red run on the old one still counts.
	await env.DB.prepare("UPDATE repositories SET default_branch = 'trunk' WHERE id = ?").bind(EXAMPLE).run();
	expect((await records.breakages(env, ALICE)).map((b) => [b.source, b.culprit])).toEqual([
		["revert", 3],
		["red", null],
	]);
	await env.DB.prepare("UPDATE repositories SET default_branch = 'main' WHERE id = ?").bind(EXAMPLE).run();

	const tiers = await records.rollup(env, ALICE, "tier");
	expect(tiers.map((t) => [t.key, t.forge?.closed, t.forge?.merged, t.forge?.culprits, t.forge?.runnerMs])).toEqual([
		[null, 1, 1, 0, 0],
		["medium", 1, 1, 1, 15 * 60_000],
	]);
	const sizes = await records.rollup(env, ALICE, "size");
	expect(sizes.find((t) => t.key === "M")?.forge?.queuedMs).toBe(queued);
});

test("a full read records again each closed PR recorded before its paths were read, and reads the low paths", async () => {
	const body = [
		"Adds it,",
		"in two lines.",
		"",
		"More.",
		"",
		"## Review",
		"",
		"Rewritten by `quest review` after each round.",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, high effort",
		"- Rounds: 2; findings 1 (high 1): fixed 1, refuted 0, open 0",
	].join("\n");
	github.setPull(EXAMPLE, { number: 5, state: "closed", merged: true, body, files: ["a.ts", "b.ts"] });
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 5, base: { ref: "main" } },
	});
	await settle();
	const row = () =>
		sql<{ summary: string | null; paths: string | null; reviewers: string | null }>(
			"SELECT summary, paths, reviewers FROM closed_pulls WHERE number = 5",
		);
	const recorded = [
		{
			summary: "Adds it, in two lines.",
			paths: JSON.stringify(["a.ts", "b.ts"]),
			reviewers: JSON.stringify([
				{
					seat: "Codex, gpt-6.1-sol, high effort",
					shadow: false,
					findings: 1,
					fixed: 1,
					refuted: 0,
					score: null,
					rationale: null,
					rounds: 2,
				},
			]),
		},
	];
	expect(await row()).toEqual(recorded);
	expect(await sql("SELECT risk FROM repositories WHERE id = ?", EXAMPLE)).toEqual([
		{ risk: JSON.stringify({ sha: null, high: [], low: [], problems: [] }) },
	]);

	// As a row recorded before the index read paths, and a repository whose object read under the schema before.
	await viewsOf(EXAMPLE).prepare("UPDATE closed_pulls SET summary = NULL, paths = NULL, reviewers = NULL").run();
	await env.DB.prepare("UPDATE repositories SET risk = NULL").run();
	await runInDurableObject(object(EXAMPLE), (_, state) => state.storage.put("schema", 0));
	await sweep();
	expect(await row()).toEqual(recorded);
	expect(await sql("SELECT risk FROM repositories WHERE id = ?", EXAMPLE)).toEqual([
		{ risk: JSON.stringify({ sha: null, high: [], low: [], problems: [] }) },
	]);

	// A tree the Worker one deploy back indexed the same day, which read no `## Low` list, is read again.
	await env.DB.prepare("UPDATE repositories SET risk = NULL").run();
	await runInDurableObject(object(EXAMPLE), async (_, state) => {
		const { lowPaths: _read, ...tree } = (await state.storage.get<{ lowPaths?: true }>("tree")) ?? {};
		await state.storage.put("tree", tree);
	});
	await sweep();
	expect(await sql("SELECT risk FROM repositories WHERE id = ?", EXAMPLE)).toEqual([
		{ risk: JSON.stringify({ sha: null, high: [], low: [], problems: [] }) },
	]);
});

test("a sweep gives each closed PR recorded before scores its scores once, newest first and paced, keeping its other facts", async () => {
	const body = [
		"Adds it.",
		"",
		"## Review",
		"",
		"Rewritten by `quest review` after each round.",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, high effort",
		"- Session: `s1`, round 2",
		"- Score: 8/10, `Sound; one test is missing.`",
		"- Rounds: 2; findings 1 (high 1): fixed 1, refuted 0, open 0",
	].join("\n");
	github.setPull(EXAMPLE, { number: 6, state: "closed", merged: true, body, files: ["a.ts"] });
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 6, base: { ref: "main" } },
	});
	await settle();
	// Parsed, since a backfilled reviewer holds its keys in another order.
	const reviewers = async (number = 6) =>
		JSON.parse(
			(await sql<{ reviewers: string }>("SELECT reviewers FROM closed_pulls WHERE number = ?", number))[0]?.reviewers ??
				"null",
		);
	const scored = [
		{
			seat: "Codex, gpt-6.1-sol, high effort",
			shadow: false,
			findings: 1,
			fixed: 1,
			refuted: 0,
			score: 8,
			rationale: "Sound; one test is missing.",
			rounds: 2,
			session: "s1",
			round: 2,
		},
	];
	expect(await reviewers()).toEqual(scored);
	const reads = (number: number) => github.log.filter((l) => l.path.endsWith(`/pulls/${number}`)).length;

	// As rows the Worker recorded before it read scores: 6, and 21 more closed after it, the latest last.
	// With the round the closing read keeps now, in the order it keeps it, as a rebuild reads it again.
	const old = [
		{
			seat: "Codex, gpt-6.1-sol, high effort",
			shadow: false,
			findings: 1,
			fixed: 1,
			refuted: 0,
			session: "s1",
			round: 2,
			rounds: 2,
		},
	];
	await viewsOf(EXAMPLE)
		.prepare("UPDATE closed_pulls SET reviewers = ? WHERE number = 6")
		.bind(JSON.stringify(old))
		.run();
	const later = Array.from({ length: 21 }, (_, i) => 100 + i);
	for (const [i, number] of later.entries()) {
		github.setPull(EXAMPLE, { number, state: "closed", merged: true, body, files: ["a.ts"] });
		await copyRow(6, number, i + 1);
	}
	// The 20 latest first; one whose read fails keeps the reviewers it showed, and holds up none of the rest.
	const latest = later.at(-1) ?? 0;
	github.down = `/pulls/${latest}`;
	await sweep();
	github.down = null;
	expect(reads(latest)).toBeGreaterThan(0);
	expect(await reviewers(latest)).toEqual(old);
	expect(await reviewers(later[1])).toEqual(scored);
	expect(await reviewers(later[0])).toEqual(old);
	expect(await reviewers()).toEqual(old);
	// A body edited since it closed gives only its scores: the row keeps its summary and what it reverts.
	const facts = async (number: number) =>
		(await sql("SELECT summary, reverts FROM closed_pulls WHERE number = ?", number))[0];
	const kept = await facts(later[0] ?? 0);
	github.setPull(EXAMPLE, {
		number: later[0],
		state: "closed",
		merged: true,
		body: body.replace("Adds it.", "Rewrites it.\n\nReverts #6."),
		files: ["a.ts"],
	});
	// Then the rest, each once.
	await sweep();
	for (const number of [6, ...later]) expect(await reviewers(number)).toEqual(scored);
	expect(await facts(later[0] ?? 0)).toEqual(kept);
	const before = reads(6);
	await sweep();
	expect(reads(6)).toBe(before);
	// One recorded before scores, whose score an edit since changed: the rebuild after this test reads the closing
	// body's score where this row had no key, and still derives the score the backfill chose.
	const first = body.replace("- Score: 8/10", "- Score: 5/10");
	github.setPull(EXAMPLE, { number: 7, state: "closed", merged: true, body: first, files: ["a.ts"] });
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 7, base: { ref: "main" } },
	});
	await settle();
	await viewsOf(EXAMPLE)
		.prepare("UPDATE closed_pulls SET reviewers = ? WHERE number = 7")
		.bind(JSON.stringify(old))
		.run();
	github.setPull(EXAMPLE, { number: 7, state: "closed", merged: true, body, files: ["a.ts"] });
	await sweep();
	expect(await reviewers(7)).toEqual(scored);
	// The old rows were written straight to the views, which the log never saw, so the rebuild after this test drops them.
	await viewsOf(EXAMPLE).prepare("DELETE FROM closed_pulls WHERE number >= 100").run();
});

/** Copies closed PR `from`'s row to `to`, closed `later` minutes after it. */
async function copyRow(from: number, to: number, later: number): Promise<void> {
	const [row] = await sql<Record<string, unknown>>("SELECT * FROM closed_pulls WHERE number = ?", from);
	if (!row) throw new Error(`no closed row ${from}`);
	const copy = { ...row, number: to, closed_at: Number(row.closed_at) + later * 60_000 };
	const columns = Object.keys(copy);
	await viewsOf(EXAMPLE)
		.prepare(`INSERT INTO closed_pulls (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
		.bind(...Object.values(copy))
		.run();
}

/** Delivers the completion of run `id`'s check suite, and lets the repository read what it ran. */
async function suiteDone(id: number): Promise<void> {
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(id)),
	});
	await settle();
}

/** The runner time the rollup charges PR `number` of the example repository. */
async function runnerOf(number: number): Promise<number | undefined> {
	const pulls = await records.rollup(env, ALICE, "pull");
	return pulls.find((p) => p.key === `moq-dev/example#${number}`)?.forge?.runnerMs;
}

async function openPull(number: number, sha: string): Promise<void> {
	github.setPull(EXAMPLE, { number, sha });
	await deliver("pull_request", {
		action: "opened",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number, base: { ref: "main" } },
	});
	await settle();
}

const job = (from: number, to: number) => ({
	name: "test",
	runner: "fedora",
	started: at(from),
	completed: at(to),
	conclusion: "success",
});

test("a rerun keeps the PRs its earlier attempt tested after the queue candidate that named them is pruned", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const sha = "c".repeat(40);
	await fanout
		.index(env, EXAMPLE)
		.prepare(
			`INSERT INTO queue_candidates (repository_id, base, n, numbers, state, base_sha, sha, updated_at)
			VALUES (?, 'main', 1, '[5,6]', 'testing', ?, ?, ?)`,
		)
		.bind(EXAMPLE, "m".repeat(40), sha, NOW)
		.run();
	const run = { id: 910, sha, status: "completed", event: "push", branch: "quest-queue/main", started: at(-60) };
	repo.runs.push({ ...run, jobs: [job(-60, -50)] });
	await suiteDone(910);
	await fanout.index(env, EXAMPLE).prepare("DELETE FROM queue_candidates WHERE repository_id = ?").bind(EXAMPLE).run();

	repo.runs.splice(0, 1, { ...run, attempt: 2, earlier: [[job(-60, -50)]], jobs: [job(-10, -6)] });
	await suiteDone(910);
	// Each PR is charged half of both attempts.
	expect(await runnerOf(5)).toBe(7 * 60_000);
	expect(await runnerOf(6)).toBe(7 * 60_000);
});

test("a run first seen at a rerun has its earlier attempts read, each charged to the PRs the run links", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push({
		id: 911,
		sha: "d".repeat(40),
		status: "completed",
		attempt: 3,
		started: at(-60),
		pulls: [7],
		earlier: [[job(-60, -50)], [job(-40, -35)]],
		jobs: [job(-10, -9)],
	});
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite("d".repeat(40)),
	});
	await settle();
	expect(await sql("SELECT attempt, runner_ms FROM runs WHERE id = 911 ORDER BY attempt")).toEqual([
		{ attempt: 1, runner_ms: 10 * 60_000 },
		{ attempt: 2, runner_ms: 5 * 60_000 },
		{ attempt: 3, runner_ms: 60_000 },
	]);
	expect(await runnerOf(7)).toBe(16 * 60_000);
});

test("a fork's run is charged to every PR the index reads at its head, even after it, and a linked run only to its links", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const sha = "g".repeat(40);
	// Unlinked, as a fork's run is, and on a head the index has not seen, as when the PR's webhook was lost.
	repo.runs.push({ id: 920, sha, status: "completed", started: at(-30), jobs: [job(-30, -18)] });
	await suiteDone(920);
	expect(await runnerOf(8)).toBeUndefined();

	await openPull(8, sha);
	expect(await runnerOf(8)).toBe(12 * 60_000);
	// Another fork PR from the same head, as to a release branch, shares it.
	await openPull(9, sha);
	expect(await runnerOf(8)).toBe(6 * 60_000);
	expect(await runnerOf(9)).toBe(6 * 60_000);

	// A run GitHub linked to PR 8 stays PR 8's alone when another PR is read at its head.
	repo.runs.push({ id: 921, sha, status: "completed", pulls: [8], started: at(-30), jobs: [job(-30, -20)] });
	await suiteDone(921);
	await openPull(10, sha);
	expect(await runnerOf(8)).toBe(4 * 60_000 + 10 * 60_000);
	expect(await runnerOf(10)).toBe(4 * 60_000);
});

test("the daily pass finds a run that GitHub's 1,000-run search cap leaves out of one listing", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// The oldest of 1,201 runs in the last two days, its webhook lost; the index already holds and judged the newer
	// ones, so the pass reads only it.
	repo.runs.push({ id: 1, sha: "e".repeat(40), status: "completed", started: at(-24 * 60), jobs: [job(-60, -50)] });
	const held = Array.from({ length: 1200 }, (_, i) => i + 2);
	for (const id of held) repo.runs.push({ id, sha: "f".repeat(40), status: "completed", started: at(-24 * 60 + id) });
	// It writes runs itself, after the repository's log began.
	behindTheLog();
	await index().batch(
		held.map((id) =>
			index()
				.prepare(
					`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion, started_at,
					runner_ms, jobs, on_default) VALUES (?, ?, 1, 'check', 'pull_request', NULL, ?, 'success', 0, 0, '[]', 0)`,
				)
				.bind(EXAMPLE, id, "f".repeat(40)),
		),
	);
	await index()
		.prepare("INSERT INTO judged_runs (repository_id, id, attempt) SELECT ?, value, 1 FROM json_each(?)")
		.bind(EXAMPLE, JSON.stringify(held))
		.run();
	vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);
	await sweep();
	expect(await sql("SELECT id, runner_ms FROM runs WHERE id = 1")).toEqual([{ id: 1, runner_ms: 10 * 60_000 }]);
	expect(await sql("SELECT count(*) AS n FROM runs")).toEqual([{ n: 1201 }]);
});

test("a run still waiting when the daily pass lists it is read until it completes, past the pass's window", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	// Waiting for approval, its job not yet on a runner; then cancelled before one took it, which GitHub reports with
	// an empty runner name and times.
	const run: FakeRun = { id: 930, sha: "w".repeat(40), status: "in_progress", started: at(-60), jobs: [] };
	repo.runs.push(run);
	vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);
	await sweep();
	expect(await sql("SELECT id, conclusion FROM runs")).toEqual([{ id: 930, conclusion: null }]);

	// It completes five days later, every delivery of it lost, when the listing no longer reaches it.
	run.status = "completed";
	run.jobs = [job(-60, -50), { ...job(-60, -55), runner: "" }];
	vi.setSystemTime(NOW + 6 * 24 * 60 * 60 * 1000);
	await sweep();
	expect(await sql("SELECT id, conclusion, runner_ms FROM runs")).toEqual([
		{ id: 930, conclusion: "success", runner_ms: 10 * 60_000 },
	]);
});

test("a run on the default branch stays on it through a rename, even for a rerun after it", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const run: FakeRun = {
		id: 940,
		sha: "r".repeat(40),
		status: "completed",
		conclusion: "failure",
		event: "push",
		branch: "main",
		started: at(-60),
		jobs: [job(-60, -50)],
	};
	repo.runs.push(run);
	await suiteDone(940);
	await setDefaultBranch(EXAMPLE, "trunk");
	repo.runs.splice(repo.runs.indexOf(run), 1, { ...run, attempt: 2, earlier: [[job(-60, -50)]], jobs: [job(-5, -1)] });
	await suiteDone(940);
	expect(await sql("SELECT attempt, on_default FROM runs WHERE id = 940 ORDER BY attempt")).toEqual([
		{ attempt: 1, on_default: 1 },
		{ attempt: 2, on_default: 1 },
	]);
});

/** The entries of a stream's log, oldest first. */
async function logged(stream: string): Promise<{ kind: string; at: number; context: unknown; body: unknown }[]> {
	return [...(await stored(`log/${stream}/`)).values()].map((text) => JSON.parse(text));
}

/** Runs the rebuild as `just rebuild` does, and returns the lines it answered. */
async function rebuild(token: string): Promise<{ status: number; lines: string[] }> {
	const res = await SELF.fetch(`${ORIGIN}/rebuild`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
	return { status: res.status, lines: (await res.text()).trim().split("\n") };
}

/** Closes PR `number` of the example repository as merged, with `body`, and reads it. */
/** Opens and merges PR `number` with `body` in the example repository, or in the other one, by `user`. */
async function merge(
	number: number,
	body = REVIEWED("medium"),
	{ repository = EXAMPLE, user = "alice" }: { repository?: number; user?: string } = {},
): Promise<void> {
	const installation = { id: repository === EXAMPLE ? INSTALLATION : INSTALLATION + 1 };
	github.setPull(repository, { number, sha: String(number).repeat(40), body, user });
	await deliver("pull_request", {
		action: "opened",
		installation,
		repository: { id: repository },
		pull_request: { number, base: { ref: "main" } },
	});
	await settle();
	github.setPull(repository, { number, state: "closed", merged: true, mergeSha: "m".repeat(40), files: ["src/a.ts"] });
	await deliver("pull_request", {
		action: "closed",
		installation,
		repository: { id: repository },
		pull_request: { number, base: { ref: "main" } },
	});
	await settle();
}

test("an accepted upload is in the raw store exactly as sent, and a refused one is not", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	// Text a parser would not write back the same: spacing, key order, an escape, and a field no column keeps.
	const upload = { breakages: [], records: [session("s1", { branch: "quest/m0/caf\u00e9" })] };
	const text = `  ${JSON.stringify(upload, null, 3).replace("café", "caf\\u00e9")}\n`;
	const sent = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: text,
		headers: { Authorization: `Bearer ${alice}` },
	});
	expect(sent.status).toBe(200);
	expect(await logged("posts")).toEqual([
		{
			kind: "records",
			at: NOW,
			context: { sender: ALICE, host: "host", repositories: { "moq-dev/example": EXAMPLE } },
			body: text,
		},
	]);
	expect(await sql("SELECT branch FROM session_records")).toEqual([{ branch: "quest/m0/café" }]);

	// Malformed, not UTF-8, unreadable, another's session, and no token: none is accepted, so none is kept.
	expect((await send(alice, { records: [{}], breakages: [] })).status).toBe(400);
	const bytes = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: new Uint8Array([0x7b, 0xff, 0x7d]),
		headers: { Authorization: `Bearer ${alice}` },
	});
	expect(bytes.status).toBe(400);
	expect((await send(bob, { records: [session("o", { repository: "moq-dev/other" })], breakages: [] })).status).toBe(
		404,
	);
	expect((await send(bob, { records: [session("s1")], breakages: [] })).status).toBe(409);
	// Another person's session is theirs in any repository, so its transcripts have one sender.
	const elsewhere = { records: [session("x1", { repository: "moq-dev/other" })], breakages: [] };
	expect((await send(alice, elsewhere)).status).toBe(200);
	expect((await send(bob, { records: [session("x1")], breakages: [] })).status).toBe(409);
	expect((await send("not-a-token", { records: [], breakages: [] })).status).toBe(401);
	expect((await stored("log/posts/")).size).toBe(2);
});

test("rebuild passes over retired forge entries and repository streams", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	await merge(3);
	const key = (id: number) => `log/repository/${id}/${String(NOW - 1).padStart(16, "0")}.json`;
	const retired = JSON.stringify({ kind: "hosted-closed-pull", at: NOW - 1, context: {}, body: {} });
	await env.RAW.put(key(EXAMPLE), retired);
	await env.RAW.put(key(-9), retired);
	await env.DB.prepare("INSERT INTO raw_cursors (stream, key) VALUES ('repository/-9', ?)").bind(key(-9)).run();

	const rebuilt = await rebuild(alice);
	expect(rebuilt.status).toBe(200);
	expect(rebuilt.lines).toContain(`repository/${EXAMPLE} 1`);
	expect(rebuilt.lines).not.toContain(expect.stringContaining("repository/-9"));
	expect(rebuilt.lines.at(-1)).toMatch(/^rebuilt /);
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([{ number: 3 }]);
	expect(await (await env.RAW.get(key(-9)))?.text()).toBe(retired);
	expect(await sql("SELECT key FROM raw_cursors WHERE stream = 'repository/-9'")).toEqual([{ key: key(-9) }]);
});

test("each GitHub read of a closed PR or a run is in the raw store as GitHub answered it", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	await merge(3);
	repo.runs.push({
		id: 900,
		sha: "3".repeat(40),
		status: "completed",
		pulls: [3],
		started: at(-50),
		jobs: [{ name: "test", runner: "fedora", started: at(-50), completed: at(-40), conclusion: "success" }],
	});
	await suiteDone(900);
	const client = { Authorization: `Bearer ${(await installationClient(env, INSTALLATION, Date.now())).token}` };
	const answered = async (path: string) =>
		(await github.fetch(`https://api.github.com/repos/moq-dev/example${path}`, { headers: client })).json();
	const entries = await logged(`repository/${EXAMPLE}`);
	expect(entries.map((entry) => entry.kind)).toEqual(["closed-pull", "run"]);
	expect(entries[0]?.body).toEqual({
		pull: await answered("/pulls/3"),
		reviews: await answered("/pulls/3/reviews?per_page=100"),
		events: await answered("/issues/3/events?per_page=100"),
		files: await answered("/pulls/3/files?per_page=100"),
		threads: [],
	});
	expect(entries[1]).toMatchObject({ context: { linked: [3], defaultBranch: "main" } });
	expect(entries[1]?.body).toEqual({
		run: await answered("/actions/runs/900/attempts/1"),
		jobs: ((await answered("/actions/runs/900/attempts/1/jobs?per_page=100")) as { jobs: unknown[] }).jobs,
	});

	// It reopens, and GitHub then loses the run: each answer is kept too, and the rows they remove stay removed.
	github.setPull(EXAMPLE, { number: 3, state: "open", merged: false });
	await deliver("pull_request", {
		action: "reopened",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 3, base: { ref: "main" } },
	});
	await settle();
	repo.runs.pop();
	await reread(EXAMPLE, 900, 1);
	expect((await logged(`repository/${EXAMPLE}`)).map((entry) => entry.kind)).toEqual([
		"closed-pull",
		"run",
		"pull-reopened",
		"run-gone",
	]);
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([]);
	expect(await sql("SELECT id FROM runs")).toEqual([]);
});

test("a failed push on the default branch keeps why its jobs failed, and one whose runner was killed breaks nothing", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const job = (name: string, conclusion: string, annotations?: string[]) => ({
		name,
		runner: "fedora",
		started: at(0),
		completed: at(1),
		conclusion,
		...(annotations && { annotations }),
	});
	const push = async (id: number, conclusion: string, jobs: FakeJob[]) => {
		repo.runs.push({
			id,
			sha: String(id % 10).repeat(40),
			status: "completed",
			conclusion,
			event: "push",
			branch: "main",
			started: at(id - 900),
			jobs,
		});
		await suiteDone(id);
	};
	await push(940, "success", [job("test", "success")]);
	// Its runner stopped mid-test, and `fail-fast` cancelled the job beside it.
	const killed = [
		job("build", "success"),
		job("test", "failure", ["Process completed with exit code 143."]),
		job("lint", "cancelled", ["The operation was canceled."]),
	];
	await push(941, "failure", killed);
	expect(await records.breakages(env, ALICE)).toEqual([]);
	// Main is red on the newest run: the break counts at once, though the killed run before it hides its culprit.
	await push(942, "failure", [job("test", "failure", ["Process completed with exit code 1."])]);
	expect((await records.breakages(env, ALICE)).map((b) => [b.source, b.culprit, b.run])).toEqual([["red", null, 942]]);

	const runs = (await logged(`repository/${EXAMPLE}`)).filter((entry) => entry.kind === "run");
	expect(runs.map((entry) => (entry.body as { annotations?: unknown }).annotations)).toEqual([
		undefined,
		[null, ["Process completed with exit code 143."], ["The operation was canceled."]],
		[["Process completed with exit code 1."]],
	]);
	const failed = await sql(
		"SELECT id, (SELECT json_group_array(j.value ->> 'failed') FROM json_each(jobs) j) AS failed FROM runs ORDER BY id",
	);
	expect(failed).toEqual([
		{ id: 940, failed: "[0]" },
		{ id: 941, failed: "[0,0,0]" },
		{ id: 942, failed: "[1]" },
	]);
	// A run cancelled with the default branch's next push breaks nothing, but one whose only unfinished job hit its
	// timeout, which GitHub concludes as cancelled, breaks it.
	await push(943, "success", [job("test", "success")]);
	await push(944, "cancelled", [job("test", "cancelled", ["The operation was canceled."])]);
	expect((await records.breakages(env, ALICE)).map((b) => b.run)).toEqual([942]);
	const timedOut = ["The job has exceeded the maximum execution time of 1h0m0s", "The operation was canceled."];
	await push(945, "cancelled", [job("build", "success"), job("test", "cancelled", timedOut)]);
	expect((await records.breakages(env, ALICE)).map((b) => b.run)).toEqual([945, 942]);

	// After the default branch is renamed, a rerun of 942 whose runner was killed is still on it, as its first attempt
	// was read, so its annotations are read, and the failed attempt before it stands.
	repo.branches.set("main", repo.commit);
	repo.defaultBranch = "trunk";
	await setDefaultBranch(EXAMPLE, "trunk");
	const rerun = repo.runs.find((run) => run.id === 942);
	if (!rerun) throw new Error("no run 942");
	Object.assign(rerun, {
		attempt: 2,
		earlier: [rerun.jobs],
		jobs: [job("test", "failure", ["Process completed with exit code 143."])],
	});
	await suiteDone(942);
	const reruns = (await logged(`repository/${EXAMPLE}`)).filter((entry) => entry.kind === "run");
	expect((reruns.at(-1)?.body as { annotations?: unknown } | undefined)?.annotations).toEqual([
		["Process completed with exit code 143."],
	]);
	expect((await records.breakages(env, ALICE)).map((b) => [b.source, b.culprit, b.run])).toEqual([
		["red", null, 945],
		["red", null, 942],
	]);
});

test("one command rebuilds every dropped view to the same rows and the same factory page, for an admin only", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = (github_id = ?)").bind(ALICE).run();
	// Rows from before the raw store, which only the rebuild's seed can keep.
	await send(alice, { records: [session("old", { pulls: [2] })], breakages: [] });
	await merge(2);
	await intoSeeds(EXAMPLE);

	await merge(3);
	const repo = github.repos.get(EXAMPLE);
	repo?.runs.push({
		id: 900,
		sha: "m".repeat(40),
		branch: "main",
		event: "push",
		status: "completed",
		conclusion: "failure",
		started: at(1),
		jobs: [{ name: "test", runner: "fedora", started: at(1), completed: at(3), conclusion: "failure" }],
	});
	await deliver("check_suite", {
		action: "completed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		check_suite: github.suite(github.runSha(900)),
	});
	await settle();
	await send(alice, { records: [session("s1", { pulls: [3] }), session("s2", { pulls: [2, 3] })], breakages: [] });
	await send(alice, {
		records: [session("s1", { pulls: [3], role: "reviewing" })],
		breakages: [
			{ repository: "moq-dev/example", culprit: null, fix: null, incident: "inc-1", found: "person", at: at(5) },
		],
	});
	await sweep();
	const browser = new Browser();
	await browser.signIn(github, "alice");
	const rows = await viewRows();
	const page = await browser.page("/factory");
	expect(rows.session_records).toHaveLength(3);
	expect(rows.closed_pulls).toHaveLength(2);
	expect(rows.runs).toHaveLength(1);
	expect(rows.breakages).toHaveLength(1);

	expect((await rebuild(bob)).status).toBe(403);
	expect((await rebuild("not-a-token")).status).toBe(401);
	await env.DB.batch(VIEWS.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
	await dropViews(EXAMPLE);
	expect(await rebuild(alice)).toEqual({
		status: 200,
		lines: ["posts 3", `repository/${EXAMPLE} 3`, `repository/${OTHER} 0`, "rebuilt 6"],
	});
	expect(await viewRows()).toEqual(rows);
	await sweep();
	expect(await browser.page("/factory")).toBe(page);
});

test("a rebuild from a seed written before closed PRs recorded plan additions infers them from its paths", async () => {
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	const admin = await issue(ALICE, "host", NOW);
	await merge(2);
	const rows = await viewRows();
	expect(await sql("SELECT number, plans_added FROM closed_pulls WHERE paths IS NOT NULL")).toEqual([
		{ number: 2, plans_added: 0 },
	]);
	await intoSeeds(EXAMPLE);
	// The seed as a Worker wrote it before the column existed.
	const key = `log/repository/${EXAMPLE}/${"0".repeat(16)}-closed_pulls-${"0".repeat(8)}.json`;
	const seed = JSON.parse((await (await env.RAW.get(key))?.text()) ?? "null") as { body: Record<string, unknown>[] };
	for (const row of seed.body) delete row.plans_added;
	await env.RAW.put(key, JSON.stringify(seed));
	await dropViews(EXAMPLE);
	expect((await rebuild(admin)).lines.at(-1)).toMatch(/^rebuilt /);
	expect(await viewRows()).toEqual(rows);
});

test("a refused append fails the post or the read, and leaves no row without a raw source", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	// The log's head is asked once more, and refuses as when R2 does.
	const refuse = (its: Env) =>
		vi
			.spyOn(its.LOG, "get")
			.mockImplementationOnce(
				() => ({ append: () => Promise.reject(new Error("R2 is down")) }) as unknown as ReturnType<Env["LOG"]["get"]>,
			);

	refuse(env);
	expect((await send(alice, { records: [session("lost")], breakages: [] })).status).toBe(500);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
	expect((await stored("log/posts/")).size).toBe(1);
	expect((await send(alice, { records: [session("lost")], breakages: [] })).status).toBe(200);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "first" },
		{ session: "lost" },
	]);

	// A closed PR's read that cannot be appended writes no row, and the next read of it writes both.
	await merge(2);
	await runInDurableObject(object(EXAMPLE), (repository) => void refuse((repository as unknown as { env: Env }).env));
	github.setPull(EXAMPLE, { number: 3, sha: "3".repeat(40) });
	const event = (action: string) =>
		deliver("pull_request", {
			action,
			installation: { id: INSTALLATION },
			repository: { id: EXAMPLE },
			pull_request: { number: 3, base: { ref: "main" } },
		});
	await event("opened");
	await settle();
	github.setPull(EXAMPLE, { number: 3, state: "closed", merged: true, mergeSha: "n".repeat(40) });
	await event("closed");
	await settle();
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([{ number: 2 }]);
	await sweep();
	await settle();
	expect(await sql("SELECT number FROM closed_pulls ORDER BY number")).toEqual([{ number: 2 }, { number: 3 }]);
});

test("an upload whose derive fails is acknowledged once it is durable, and derived by the next sweep", async () => {
	const alice = await issue(ALICE, "host", NOW);
	// A sweep first, whose first derivations and reads tell every open page, so the next tells of the upload alone.
	await sweep();
	const bob = new Browser();
	await bob.signIn(github, "bob");
	const socket = (await bob.fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } })).webSocket;
	if (!socket) throw new Error("no socket");
	socket.accept();
	let heard = 0;
	socket.addEventListener("message", () => heard++);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	await vi.waitFor(() => expect(heard).toBe(1));
	const heardBefore = heard;
	// The repository's object fails to derive it.
	const restore = await failing("session_records");
	const sent = await send(alice, { records: [session("owed")], breakages: [] });
	await restore();
	expect(sent.status).toBe(200);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
	expect((await stored("log/posts/")).size).toBe(2);
	// A body R2 fails to serve stops the replay, which the next takes up, rather than skipping an entry that derives.
	const get = env.RAW.get.bind(env.RAW);
	const unserved = vi.spyOn(env.RAW, "get").mockImplementation(async (key, options) => {
		const object = await get(key, options);
		const down = () => Promise.reject(new Error("R2 is down"));
		return object && Object.assign(object, { text: down, json: down });
	});
	const failed = await object(EXAMPLE)
		.replayPosts()
		.then(
			() => null,
			(err: unknown) => err,
		);
	expect(String(failed)).toContain("R2 is down");
	unserved.mockRestore();
	expect(await sql("SELECT stream FROM raw_skipped")).toEqual([]);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
	expect(heard).toBe(heardBefore);
	await sweep();
	// The open pages are told once the owed upload derives, which no upload's own reply could.
	await vi.waitFor(() => expect(heard).toBeGreaterThan(heardBefore));
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "first" },
		{ session: "owed" },
	]);
});

test("an upload that derives another's owed entry tells the readers of the repository it was for", async () => {
	const alice = await issue(ALICE, "host", NOW);
	// D1 and the repository's object derive their views first, each of which tells every open page once.
	await records.replayPosts(env);
	await viewsOf(EXAMPLE).prepare("SELECT 1 FROM closed_pulls").run();
	const bob = new Browser();
	await bob.signIn(github, "bob");
	const socket = (await bob.fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } })).webSocket;
	if (!socket) throw new Error("no socket");
	socket.accept();
	let heard = 0;
	socket.addEventListener("message", () => heard++);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	await vi.waitFor(() => expect(heard).toBe(1));
	// The repository's object fails to derive it.
	const restore = await failing("session_records");
	expect((await send(alice, { records: [session("owed")], breakages: [] })).status).toBe(200);
	await restore();
	expect(heard).toBe(1);
	// The next upload naming moq-dev/example derives the owed one as its object checks it. Its own append fails, so no
	// notification of its own can stand in for the one of the owed entry's derive.
	const put = vi.spyOn(env.RAW, "put").mockRejectedValue(new Error("R2 is down"));
	const next = await send(alice, { records: [session("next")], breakages: [] });
	put.mockRestore();
	expect(next.status).toBe(500);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "first" },
		{ session: "owed" },
	]);
	await vi.waitFor(() => expect(heard).toBeGreaterThan(1));
});

test("uploads sent at once derive in the order the log holds them, whoever wins", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	const incident = (fields: Partial<BreakageRecord>): BreakageRecord => ({
		repository: "moq-dev/example",
		culprit: null,
		fix: null,
		incident: "inc-1",
		found: null,
		at: at(0),
		...fields,
	});
	// Each resends one session and reports one incident, so every pair of uploads writes the same rows differently.
	const sent = await Promise.all(
		Array.from({ length: 12 }, (_, i) =>
			send(i % 2 === 0 ? alice : bob, {
				records: [session(i % 2 === 0 ? "hers" : "his", { cost: i, models: [], pulls: [i + 1] })],
				breakages: [incident({ found: i % 3 === 0 ? "person" : null, at: at(-i) })],
			}),
		),
	);
	expect(sent.map((res) => res.status)).toEqual(Array(12).fill(200));
	const entries = await logged("posts");
	expect(entries).toHaveLength(12);
	// The last of each sender's in the log is the copy the views hold, and the rebuild after this test agrees.
	const last = (sender: number) =>
		JSON.parse(entries.findLast((e) => (e.context as { sender: number }).sender === sender)?.body as string).records[0];
	expect(await sql("SELECT session, cost FROM session_records ORDER BY session")).toEqual([
		{ session: "hers", cost: last(ALICE).cost },
		{ session: "his", cost: last(BOB).cost },
	]);
	expect(await sql("SELECT at FROM breakages")).toEqual([{ at: Date.parse(at(-11)) }]);
});

/** Makes every write of a row to `table` fail, as when D1 does, until the returned function is called. */
async function failing(
	table: string,
	db: { prepare(query: string): { run(): Promise<unknown> } } = dbFor(EXAMPLE, table),
): Promise<() => Promise<unknown>> {
	// A table it lacks, since a constraint's refusal is the row's own fault, which a replay skips.
	await db.prepare(`CREATE TRIGGER failing BEFORE INSERT ON ${table} BEGIN SELECT 1 FROM d1_is_down; END`).run();
	return () => db.prepare("DROP TRIGGER failing").run();
}

test("a rebuild that fails leaves the views as they were, and losing D1 loses no read", async () => {
	await merge(2);
	await merge(3);
	const rows = await viewRows();
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	const admin = await issue(ALICE, "host", NOW);
	const cursor = () =>
		viewsOf(EXAMPLE)
			.prepare("SELECT key FROM raw_cursors WHERE stream = 'repository/100'")
			.all()
			.then((r) => r.results);
	const cursors = await cursor();
	// It fails as it swaps the rows it built in, which only then meet the view.
	const restore = await failing("closed_pulls");
	expect((await rebuild(admin)).lines.at(-1)).toMatch(/^failed /);
	await restore();
	expect(await viewRows()).toEqual(rows);
	expect(await cursor()).toEqual(cursors);
	// The repository goes on from where its views stand, whatever the rebuild left built.
	github.setPull(EXAMPLE, { number: 4, sha: "4".repeat(40) });
	await deliver("pull_request", {
		action: "opened",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 4, base: { ref: "main" } },
	});
	await settle();
	expect(await viewRows()).toEqual(rows);
	expect(await cursor()).toEqual([{ key: [...(await stored("log/repository/100/")).keys()].at(-1) }]);

	// As when D1 is lost, cursors and all: every read is derived again.
	await env.DB.batch([...VIEWS, "raw_cursors"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
	expect((await rebuild(admin)).lines.at(-1)).toMatch(/^rebuilt /);
	expect(await viewRows()).toEqual(rows);
});

test("a log object that is JSON but no entry is skipped like one that is not JSON, and the replay goes on", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	const key = `log/posts/${String(NOW + 5).padStart(16, "0")}.json`;
	await env.RAW.put(key, "null");
	// As the head names it, so the next append is named after it.
	const head = env.LOG.get(env.LOG.idFromName("posts"));
	await runInDurableObject(head, (_, state) => state.storage.put({ last: NOW + 5, head: key }));
	expect((await send(alice, { records: [session("second")], breakages: [] })).status).toBe(200);
	expect(await sql("SELECT key FROM raw_skipped")).toEqual([{ key }]);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "first" },
		{ session: "second" },
	]);
	// A rebuild skips it too, as its object is no entry, so the one after this test is not compared.
	behindTheLog();
});

test("a repository's owed write decides the append it left open before it reads what the views hold", async () => {
	await sweep();
	const log = env.LOG.get(env.LOG.idFromName(`repository/${EXAMPLE}`));
	const stamp = NOW + 10_000;
	const key = `log/repository/${EXAMPLE}/${String(stamp).padStart(16, "0")}.json`;
	// As a write that failed leaves them: its put in flight, and the repository owing its derive.
	await runInDurableObject(log, (_, state) => state.storage.put({ last: stamp, open: key }));
	await runInDurableObject(object(EXAMPLE), (_, state) => state.storage.put("raw:owed", true));
	await sweep();
	expect(JSON.parse((await stored(`log/repository/${EXAMPLE}/`)).get(key) ?? "")).toMatchObject({ kind: "unsent" });
});

test("a put that fails after its key was named leaves the next upload to append, whether or not R2 kept it", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	const head = env.LOG.get(env.LOG.idFromName("posts"));
	// As a put that failed leaves the head: its key named, and nothing known of the object.
	const open = (stamp: number) =>
		runInDurableObject(head, async (_, state) => {
			const key = `log/posts/${String(stamp).padStart(16, "0")}.json`;
			await state.storage.put({ last: stamp, open: key });
			return key;
		});
	const unsent = await open(NOW + 10);
	expect((await send(alice, { records: [session("second")], breakages: [] })).status).toBe(200);
	// Its key is filled before a later one is named, so a put still in flight can never land behind the replay.
	expect((await stored("log/posts/")).size).toBe(3);
	expect(JSON.parse((await stored("log/posts/")).get(unsent) ?? "")).toMatchObject({ kind: "unsent" });

	// R2 kept this one though its put failed, so it is an upload like any other: derived, and the next judged after it.
	const text = JSON.stringify({ breakages: [], records: [session("kept")] });
	const context = { sender: BOB, repositories: { "moq-dev/example": EXAMPLE } };
	await env.RAW.put(await open(NOW + 20), JSON.stringify({ kind: "records", at: NOW, context, body: text }));
	expect((await send(alice, { records: [session("kept")], breakages: [] })).status).toBe(409);
	expect((await send(bob, { records: [session("third")], breakages: [] })).status).toBe(200);
	expect(await sql("SELECT session, sender FROM session_records ORDER BY received_at, session")).toEqual([
		{ session: "first", sender: ALICE },
		{ session: "kept", sender: BOB },
		{ session: "second", sender: ALICE },
		{ session: "third", sender: BOB },
	]);
});

test("an upload with a row the database cannot hold is refused, and one entry that does not derive holds back no other", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	const large = await send(alice, { records: [session("large", { branch: "b".repeat(2_000_000) })], breakages: [] });
	expect(large.status).toBe(400);
	expect((await stored("log/posts/")).size).toBe(1);

	// As an entry of a kind this deploy no longer derives.
	const lost = await env.LOG.get(env.LOG.idFromName("posts")).append(
		"posts",
		JSON.stringify({ kind: "retired", at: NOW, context: null, body: null }),
	);
	if (!("key" in lost)) throw new Error("not appended");
	expect((await send(alice, { records: [session("second")], breakages: [] })).status).toBe(200);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "first" },
		{ session: "second" },
	]);
	const skipped = [{ stream: "posts", key: lost.key, error: "the posts log holds no retired" }];
	expect(await sql("SELECT * FROM raw_skipped")).toEqual(skipped);
	// A rebuild tries it again, and says it skipped it.
	expect((await rebuild(alice)).lines.slice(0, 1)).toEqual(["posts 2 skipped 1"]);
	expect(await sql("SELECT * FROM raw_skipped")).toEqual(skipped);
	await env.RAW.delete(lost.key);
});

test("an upload whose rows D1 refuses for what they hold is answered 400 and never kept", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await viewsOf(EXAMPLE)
		.prepare(
			`CREATE TRIGGER refusing BEFORE INSERT ON session_records WHEN NEW.session = 'bad'
		BEGIN SELECT RAISE(ABORT, 'no column takes it'); END`,
		)
		.run();
	const sent = await send(alice, { records: [session("bad")], breakages: [] });
	expect(sent.status).toBe(400);
	expect((await sent.json<{ error: string }>()).error).toContain("no column takes it");
	expect((await send(alice, { records: [], breakages: [] })).status).toBe(200);
	expect((await stored("log/posts/")).size).toBe(0);
	expect((await send(alice, { records: [session("good")], breakages: [] })).status).toBe(200);
	// Asking wrote nothing, the marks its rows' triggers make included.
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "good" }]);
	expect(await sql("SELECT stream FROM raw_skipped")).toEqual([]);

	// One kept because its object could not say is skipped by the replay that meets it, and holds back no other.
	const refusing = (await viewsOf(EXAMPLE)
		.prepare("SELECT sql FROM sqlite_master WHERE name = 'refusing'")
		.first<string>("sql")) as string;
	await viewsOf(EXAMPLE).prepare("DROP TRIGGER refusing").run();
	const restore = await failing("session_records");
	expect((await send(alice, { records: [session("bad")], breakages: [] })).status).toBe(200);
	await restore();
	await viewsOf(EXAMPLE).prepare(refusing).run();
	expect((await send(alice, { records: [session("later")], breakages: [] })).status).toBe(200);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([
		{ session: "good" },
		{ session: "later" },
	]);
	// Its object skipped it, as only it derives sessions.
	const { results: skipped } = await viewsOf(EXAMPLE)
		.prepare("SELECT stream, error FROM raw_skipped")
		.all<{ stream: string; error: string }>();
	expect(skipped).toHaveLength(1);
	expect(skipped[0]?.error).toContain("no column takes it");
	// Once the rows fit, a rebuild derives the upload it skipped, so the one after this test is not compared.
	await viewsOf(EXAMPLE).prepare("DROP TRIGGER refusing").run();
	behindTheLog();
});

test("a rebuild that would lose an entry the views hold fails and leaves them as they were", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	for (const name of ["first", "second"])
		expect((await send(alice, { records: [session(name)], breakages: [] })).status).toBe(200);
	const rows = await viewRows();
	// As after a change that no longer derives an entry: its object, which no lock keeps here, no longer parses.
	const [key, text] = [...(await stored("log/posts/"))].at(-1) as [string, string];
	await env.RAW.put(key, "{");
	const answered = await rebuild(alice);
	expect(answered.lines).toHaveLength(1);
	expect(answered.lines[0]).toMatch(/^failed 1 entries the views hold no longer derive/);
	expect(answered.lines[0]).toContain(key);
	expect(await viewRows()).toEqual(rows);
	expect(await sql("SELECT stream, key FROM raw_skipped")).toEqual([{ stream: "rebuild/posts", key }]);
	await env.RAW.put(key, text);

	// Naming it skipped under its stream says the loss is meant: the rebuild swaps, and says what it skipped.
	await env.DB.prepare("INSERT INTO raw_skipped (stream, key, error) VALUES ('posts', ?, 'retired')").bind(key).run();
	await env.RAW.put(key, "{");
	// Each repository's object derives the posts log too, and skips it alike.
	expect((await rebuild(alice)).lines).toEqual([
		"posts 1 skipped 1",
		`repository/${EXAMPLE} 0 skipped 1`,
		`repository/${OTHER} 0 skipped 1`,
		"rebuilt 1",
	]);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
	await env.RAW.put(key, text);
	behindTheLog();
});

test("a read waits for the views' first derivation whole, and one cut short derives again at the next", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("first")], breakages: [] })).status).toBe(200);
	// As after the move: the object derived nothing yet.
	await runInDurableObject(object(EXAMPLE), async (_, state) => {
		await state.storage.delete("raw:derived");
		state.storage.sql.exec("DELETE FROM raw_cursors");
		state.storage.sql.exec("DELETE FROM session_records");
	});
	const get = env.RAW.get.bind(env.RAW);
	const spy = vi.spyOn(env.RAW, "get").mockImplementation(async (key, options) => {
		if (key.startsWith("log/posts/")) throw new Error("the raw store is down");
		return get(key, options);
	});
	const failed = await sql("SELECT session FROM session_records").then(
		() => null,
		(err: unknown) => err,
	);
	expect(String(failed)).toContain("the raw store is down");
	spy.mockRestore();
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
});

test("a loss named skipped reaches the objects, and D1's own rebuild of the posts log skips it too", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	for (const name of ["first", "second"])
		expect((await send(alice, { records: [session(name)], breakages: [] })).status).toBe(200);
	// An upload no view derives any longer: D1 keeps whose its sessions are, and the objects their records.
	const [key, text] = [...(await stored("log/posts/"))].at(-1) as [string, string];
	await env.RAW.put(key, JSON.stringify({ ...JSON.parse(text), body: "{" }));
	await env.DB.prepare("INSERT INTO raw_skipped (stream, key, error) VALUES ('posts', ?, 'retired')").bind(key).run();
	// A rebuild cut short once D1's swapped, which replaced the list naming it.
	const get = env.RAW.get.bind(env.RAW);
	let reads = 0;
	const spy = vi.spyOn(env.RAW, "get").mockImplementation(async (at, options) => {
		if (at.startsWith("log/posts/") && ++reads > 2) throw new Error("cut short");
		return get(at, options);
	});
	const cut = await rebuild(alice);
	spy.mockRestore();
	expect(cut.lines[0]).toBe("posts 1 skipped 1");
	expect(await env.DB.prepare("SELECT key FROM raw_skipped WHERE stream = 'posts'").all()).toMatchObject({
		results: [{ key }],
	});
	// Its retry still swaps: the objects kept what the admin named.
	expect((await rebuild(alice)).lines).toEqual([
		"posts 1 skipped 1",
		`repository/${EXAMPLE} 0 skipped 1`,
		`repository/${OTHER} 0 skipped 1`,
		"rebuilt 1",
	]);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "first" }]);
	await env.RAW.put(key, text);
	behindTheLog();
});

test("a read whose rows D1 refuses for what they hold fails and is never kept, and holds back no other", async () => {
	await merge(2);
	// PR 3's closed row alone breaks a constraint, as a value no column takes does.
	await viewsOf(EXAMPLE)
		.prepare(
			`CREATE TRIGGER refusing BEFORE INSERT ON closed_pulls WHEN NEW.number = 3
		BEGIN SELECT RAISE(ABORT, 'no column takes it'); END`,
		)
		.run();
	const event = (action: string) =>
		deliver("pull_request", {
			action,
			installation: { id: INSTALLATION },
			repository: { id: EXAMPLE },
			pull_request: { number: 3, base: { ref: "main" } },
		});
	github.setPull(EXAMPLE, { number: 3, sha: "3".repeat(40) });
	await event("opened");
	await settle();
	github.setPull(EXAMPLE, { number: 3, state: "closed", merged: false });
	await event("closed");
	await settle();
	// Its read failed, so it keeps its open row and is read again, and the log holds none of its tries.
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([{ number: 2 }]);
	expect(await indexed("SELECT number FROM pulls")).toEqual([{ number: 3 }]);
	expect(await sql("SELECT * FROM raw_skipped")).toEqual([]);
	expect(await sql("SELECT error FROM repositories WHERE id = ?", EXAMPLE)).toEqual([
		{ error: expect.stringContaining("no column takes it") },
	]);
	const kept = [...(await stored("log/repository/100/")).values()].map((text) => JSON.parse(text) as raw.Entry);
	expect(kept.filter((entry) => entry.kind === "closed-pull")).toHaveLength(1);
	// Its own retry aside, which comes first whenever it is due, the next read derives.
	await runInDurableObject(object(EXAMPLE), (_, state) => state.storage.delete("marks"));
	await merge(4);
	expect(await sql("SELECT number FROM closed_pulls ORDER BY number")).toEqual([{ number: 2 }, { number: 4 }]);

	// Once the rows fit, its next read derives.
	await viewsOf(EXAMPLE).prepare("DROP TRIGGER refusing").run();
	await event("closed");
	await settle();
	expect(await sql("SELECT number FROM closed_pulls ORDER BY number")).toEqual([2, 3, 4].map((number) => ({ number })));
	expect(await indexed("SELECT number FROM pulls")).toEqual([]);
});

test("a rebuild shows the rows from before until it swaps in the whole log, uploads sent meanwhile included", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	const sent = Array.from({ length: 6 }, (_, i) => `before-${i}`);
	for (const name of sent) expect((await send(alice, { records: [session(name)], breakages: [] })).status).toBe(200);
	// A rebuild cut short left tables part built, which the next starts over.
	const restore = await failing("session_records");
	expect((await rebuild(alice)).lines.at(-1)).toMatch(/^failed /);
	await restore();

	// Once the repository's rebuild reads the posts log into its tables, two uploads are sent, which its object takes
	// once the rebuild has swapped.
	const get = env.RAW.get.bind(env.RAW);
	let during: Promise<Response[]> | undefined;
	const spy = vi.spyOn(env.RAW, "get").mockImplementation(async (key, options) => {
		if (during === undefined && key.startsWith("log/posts/"))
			during = Promise.all(
				["during-0", "during-1"].map((name) => send(alice, { records: [session(name)], breakages: [] })),
			);
		return get(key, options);
	});
	let done = false;
	const rebuilt = object(EXAMPLE)
		.rebuild(EXAMPLE)
		.finally(() => {
			done = true;
		});
	// Whenever it is read, the view holds every session sent before.
	const seen: number[] = [];
	while (!done) {
		const rows = await sql<{ session: string }>("SELECT session FROM session_records WHERE session LIKE 'before-%'");
		seen.push(rows.length);
	}
	spy.mockRestore();
	expect(new Set(seen)).toEqual(new Set([sent.length]));
	expect((await rebuilt).skipped).toBe(0);
	if (during === undefined) throw new Error("no upload was sent during the rebuild");
	for (const answer of await during) expect(answer.status).toBe(200);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual(
		[...sent, "during-0", "during-1"].sort().map((name) => ({ session: name })),
	);
	// Nothing of the rebuild outlives it.
	const views = viewsOf(EXAMPLE);
	expect((await views.prepare("SELECT stream FROM raw_cursors WHERE stream LIKE 'rebuild/%'").all()).results).toEqual(
		[],
	);
	expect((await views.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'rebuild_%'").all()).results).toEqual([]);
});

test("a read kept whose rows D1 refused is derived before the next read, in the log's order", async () => {
	await merge(2);
	const event = (action: string) =>
		deliver("pull_request", {
			action,
			installation: { id: INSTALLATION },
			repository: { id: EXAMPLE },
			pull_request: { number: 3, base: { ref: "main" } },
		});
	github.setPull(EXAMPLE, { number: 3, sha: "3".repeat(40) });
	await event("opened");
	await settle();
	// PR 3 closes, and its read is appended, but its row fails to derive; it is open again before any retry.
	let restore = await failing("closed_pulls");
	github.setPull(EXAMPLE, { number: 3, state: "closed", merged: false });
	await event("closed");
	await settle();
	await restore();
	const kinds = async () => (await logged(`repository/${EXAMPLE}`)).map((entry) => entry.kind);
	expect((await kinds()).slice(-1)).toEqual(["closed-pull"]);
	// Its open row waits for its closed one.
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([{ number: 2 }]);
	expect(await indexed("SELECT number FROM pulls")).toEqual([{ number: 3 }]);
	github.setPull(EXAMPLE, { number: 3, state: "open" });
	await event("reopened");
	await settle();
	// The close was derived first, so the read that found it open knew to say so: the log ends with it open again.
	expect((await kinds()).slice(-2)).toEqual(["closed-pull", "pull-reopened"]);
	expect(await sql("SELECT number FROM closed_pulls")).toEqual([{ number: 2 }]);
	expect(await indexed("SELECT number FROM pulls")).toEqual([{ number: 3 }]);

	// A finished run's read fails the same way: its row is derived by the next op, and its artifacts are ingested by its next read.
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const run = (id: number): FakeRun => ({
		id,
		sha: "r".repeat(40),
		status: "completed",
		conclusion: "success",
		event: "push",
		branch: "main",
		started: at(-60),
		jobs: [job(-60, -50)],
	});
	repo.runs.push(run(950));
	restore = await failing("runs");
	await suiteDone(950);
	await restore();
	expect((await kinds()).slice(-1)).toEqual(["run"]);
	expect(await sql("SELECT id FROM runs WHERE id = 950")).toEqual([]);
	vi.setSystemTime(Date.now() + RETRY);
	await suiteDone(950);
	expect(await sql("SELECT id, conclusion FROM runs WHERE id = 950")).toEqual([{ id: 950, conclusion: "success" }]);
	expect(await indexed("SELECT id, attempt FROM judged_runs")).toEqual([{ id: 950, attempt: 1 }]);

	// A run whose row is derived but whose completion marker could not be stored stays incomplete, with nothing of it stored, and the daily pass
	// reads it again though no webhook asks.
	repo.runs.push(run(951));
	restore = await failing("judged_runs", index());
	await suiteDone(951);
	await restore();
	expect(await sql("SELECT id, conclusion FROM runs WHERE id = 951")).toEqual([{ id: 951, conclusion: "success" }]);
	expect(await indexed("SELECT id FROM judged_runs ORDER BY id")).toEqual([{ id: 950 }]);
	await runInDurableObject(object(EXAMPLE), (_, state) => {
		state.storage.sql.exec("DELETE FROM run_reads");
		return state.storage.delete(["marks", "statuses"]);
	});
	await sweep();
	expect(await indexed("SELECT id FROM judged_runs ORDER BY id")).toEqual([{ id: 950 }, { id: 951 }]);
});

test("an upload in the log for another person's session leaves every row of that session as it was", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("shared", { pulls: [1] })], breakages: [] })).status).toBe(200);
	const rows = await viewRows();
	// As when a rebuild replaced the views the check of whose session it is read before the append.
	const text = JSON.stringify({ breakages: [], records: [session("shared", { pulls: [2], cost: 9 })] });
	const context = { sender: BOB, repositories: { "moq-dev/example": EXAMPLE } };
	await env.RAW.put(
		`log/posts/${"9".repeat(16)}.json`,
		JSON.stringify({ kind: "records", at: NOW, context, body: text }),
	);
	await sweep();
	expect(await sql("SELECT key FROM raw_cursors WHERE stream = 'posts'")).toEqual([
		{ key: `log/posts/${"9".repeat(16)}.json` },
	]);
	expect(await viewRows()).toEqual(rows);
});

test("rows from before the raw store too large to bind as JSON are derived again whole from their seed", async () => {
	// Escaping doubles every quote, so each row is over the 2 MB a bound value takes as JSON.
	const record = '"'.repeat(1_100_000);
	const alice = await issue(ALICE, "host", NOW);
	await send(alice, { records: ["large-0", "large-1", "small"].map((id) => session(id)), breakages: [] });
	await sweep();
	await viewsOf(EXAMPLE).prepare("UPDATE session_records SET record = ? WHERE session <> 'small'").bind(record).run();
	await intoSeeds(EXAMPLE);
	await dropViews(EXAMPLE);
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	expect((await rebuild(alice)).status).toBe(200);
	expect(
		await sql("SELECT session, length(record) AS n FROM session_records WHERE session LIKE 'large-%' ORDER BY session"),
	).toEqual([
		{ session: "large-0", n: record.length },
		{ session: "large-1", n: record.length },
	]);
});

test("withdrawing transcript permission deletes every transcript its person sent, and nothing else", async () => {
	const alice = await issue(ALICE, "host", NOW);
	await send(alice, { records: [session("s1")], breakages: [] });
	const gzip = new TextEncoder().encode("a transcript").buffer as ArrayBuffer;
	for (const of of [
		{ sender: ALICE, harness: "claude", session: "s1" },
		{ sender: ALICE, harness: "codex", session: "a/b c" },
		{ sender: BOB, harness: "claude", session: "s1" },
		// A person whose id begins with hers.
		{ sender: ALICE * 10, harness: "claude", session: "s1" },
	])
		await raw.putTranscript(env, of, gzip, { repository: EXAMPLE, agreed: NOW });
	expect([...(await stored("transcripts/")).keys()]).toEqual([
		`transcripts/${ALICE}/claude/s1.gz`,
		`transcripts/${ALICE}/codex/a%2Fb%20c.gz`,
		`transcripts/${ALICE * 10}/claude/s1.gz`,
		`transcripts/${BOB}/claude/s1.gz`,
	]);
	expect(await raw.withdraw(env, ALICE)).toBe(2);
	expect([...(await stored("transcripts/")).keys()]).toEqual([
		`transcripts/${ALICE * 10}/claude/s1.gz`,
		`transcripts/${BOB}/claude/s1.gz`,
	]);
	expect(await raw.withdraw(env, ALICE)).toBe(0);
	// Her session record was sent apart from her transcripts, and stays.
	expect((await stored("log/posts/")).size).toBe(1);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "s1" }]);
});

test("once D1 drops a record view, a log begun since seeds none of it, and one begun before without its seed is refused", async () => {
	await sweep();
	const repository = stream(EXAMPLE, index());
	const head = env.LOG.get(env.LOG.idFromName(repository.name));
	await env.DB.prepare("ALTER TABLE quest_days RENAME TO quest_days_kept").run();
	try {
		// As a log seeded before the table joined its stream.
		await runInDurableObject(head, async (_, state) => {
			const tables = (await state.storage.get<string[]>("tables")) ?? [];
			await state.storage.put(
				"tables",
				tables.filter((name) => name !== "quest_days"),
			);
		});
		await expect(raw.seed(env, repository)).rejects.toThrow(/lacks the seed of quest_days, which D1 dropped/);
		// As a log begun after the drop.
		await runInDurableObject(head, (_, state) => state.storage.deleteAll());
		await raw.seed(env, repository);
		expect(await head.tables([])).toContain("quest_days");
		expect((await logged(repository.name)).map((entry) => entry.context)).toEqual([]);
	} finally {
		await env.DB.prepare("ALTER TABLE quest_days_kept RENAME TO quest_days").run();
	}
});

test("a resent session that moves repository leaves the one it left by that one's next replay, which tells its readers", async () => {
	const bob = new Browser();
	await bob.signIn(github, "bob");
	const res = await bob.fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } });
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	let heard = 0;
	let wake = () => {};
	ws.addEventListener("message", () => {
		heard++;
		wake();
	});
	const told = (n: number) =>
		new Promise<void>((resolve) => {
			wake = () => heard >= n && resolve();
			wake();
		});

	const token = await issue(ALICE, "host", NOW);
	expect((await send(token, { records: [session("s1")], breakages: [] })).status).toBe(200);
	await told(1);
	// Bob reads moq-dev/example but not moq-dev/other, so only the session leaving example concerns his pages. The
	// upload names other alone, so example's object derives it at its next replay, as the sweep's.
	const moved = await send(token, { records: [session("s1", { repository: "moq-dev/other" })], breakages: [] });
	expect(moved.status).toBe(200);
	await sweep();
	await told(2);
	expect(await sql("SELECT repository_id FROM session_records")).toEqual([]);
	expect((await viewsOf(OTHER).prepare("SELECT repository_id FROM session_records").all()).results).toEqual([
		{ repository_id: OTHER },
	]);
});

/** Appends an accepted upload whose derivation is still owed to the sweep. */
function owedPost(record: SessionRecord, repository: number): Promise<string> {
	return raw.append(env, records.POSTS, {
		kind: "records",
		at: NOW,
		context: { sender: ALICE, host: "host", repositories: { [record.repository]: repository } },
		body: JSON.stringify({ records: [record], breakages: [] }),
	});
}

test("the Worker sweep fetches each post only for D1, its index, and the repositories it affects", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("moving")], breakages: [] })).status).toBe(200);
	// The first sweep indexes the existing upload. The next reads three new ones.
	await sweep();
	const other = (id: string) => session(id, { repository: "moq-dev/other" });
	const exampleKey = await owedPost(session("example"), EXAMPLE);
	const moveKey = await owedPost(other("moving"), OTHER);
	const otherKey = await owedPost(other("other"), OTHER);

	const read = vi.spyOn(env.RAW, "get");
	await sweep();
	const counts = [exampleKey, otherKey, moveKey].map((key) => read.mock.calls.filter(([got]) => got === key).length);
	read.mockRestore();
	expect(counts).toEqual([3, 3, 4]);
	expect(await sql("SELECT session FROM session_records ORDER BY session")).toEqual([{ session: "example" }]);
	expect((await viewsOf(OTHER).prepare("SELECT session FROM session_records ORDER BY session").all()).results).toEqual([
		{ session: "moving" },
		{ session: "other" },
	]);
	for (const id of [EXAMPLE, OTHER])
		expect(await viewsOf(id).prepare("SELECT key FROM raw_cursors WHERE stream = 'posts'").first()).toEqual({
			key: otherKey,
		});
});

test("a stalled post index does not hold back an owed session move", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("moving")], breakages: [] })).status).toBe(200);
	await sweep();
	await owedPost(session("moving", { repository: "moq-dev/other" }), OTHER);

	const restore = await failing("posts_by_repository", env.DB);
	try {
		await expect(sweep()).rejects.toThrow("d1_is_down");
	} finally {
		await restore();
	}
	expect(await sql("SELECT session FROM session_records")).toEqual([]);
	expect(await viewsOf(OTHER).prepare("SELECT session FROM session_records").first()).toEqual({ session: "moving" });
});

test("a newly tracked repository's alarm tasks leave initialization to the index backfill", async () => {
	const id = 102;
	await github.createRepo(id, "moq-dev", "new", TREE);
	github.installations.get(INSTALLATION)?.repositories.add(id);
	const old = await owedPost(session("elsewhere"), EXAMPLE);
	await env.DB.prepare("INSERT INTO raw_cursors (stream, key) VALUES ('indexed/posts', 'log/posts/')").run();
	await object(id).track({
		id,
		installationId: INSTALLATION,
		owner: "moq-dev",
		name: "new",
		defaultBranch: "main",
		private: false,
	});
	// Every task, not only the index's, keeps its time for after the backfill.
	const tasks = () =>
		runInDurableObject(object(id), async (_, state) => [...(await state.storage.list({ prefix: "due:" })).keys()]);
	await runInDurableObject(object(id), (_, state) => state.storage.put("due:ran", Date.now()));
	const read = vi.spyOn(env.RAW, "get");
	await alarm(id);
	expect(read.mock.calls.map(([key]) => key)).not.toContain(old);
	const derived = () => runInDurableObject(object(id), (_, state) => state.storage.get<string>("raw:derived"));
	expect(await derived()).toBeUndefined();
	expect(await tasks()).toEqual(expect.arrayContaining(["due:index", "due:ran"]));
	await records.indexPosts(env);
	read.mockClear();
	await alarm(id);
	expect(read.mock.calls.map(([key]) => key)).not.toContain(old);
	expect(await derived()).toBe(DERIVATION);
	expect(await tasks()).not.toContain("due:ran");
	await records.replayPosts(env);
	await object(EXAMPLE).replayPosts();
});

test("a sweep requested during the index backfill derives a newly tracked repository's views", async () => {
	const id = 102;
	await github.createRepo(id, "moq-dev", "new", TREE);
	github.installations.get(INSTALLATION)?.repositories.add(id);
	await env.DB.prepare("INSERT INTO raw_cursors (stream, key) VALUES ('indexed/posts', 'log/posts/')").run();
	await object(id).track({
		id,
		installationId: INSTALLATION,
		owner: "moq-dev",
		name: "new",
		defaultBranch: "main",
		private: false,
	});
	await object(id).sweep(Date.now());
	await drain(id);
	expect(await runInDurableObject(object(id), (_, state) => state.storage.get<string>("raw:derived"))).toBe(DERIVATION);
	await records.indexPosts(env);
});

test.each([
	["the upload body cannot be parsed", { body: "{" }],
	["the repository rejects the upload timestamp", { at: null }],
])("an admin rebuild removes a session when %s", async (_reason, invalid) => {
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("moving")], breakages: [] })).status).toBe(200);
	const moved = session("moving", { repository: "moq-dev/other" });
	const lost = await raw.append(env, records.POSTS, {
		kind: "records",
		at: NOW,
		context: { sender: ALICE, host: "host", repositories: { "moq-dev/example": EXAMPLE, "moq-dev/other": OTHER } },
		body: JSON.stringify({ records: [moved, session("alongside")], breakages: [] }),
	});
	const resent = await owedPost(moved, OTHER);
	await sweep();
	// Every repository that held the session reads the resend, whichever moves it derived.
	expect(await sql("SELECT key FROM posts_by_repository WHERE repository_id = ? AND key = ?", EXAMPLE, resent)).toEqual(
		[{ key: resent }],
	);

	// An older copy stops deriving and the admin means to lose it. The resend now removes the original copy.
	const text = await (await env.RAW.get(lost))?.text();
	if (text === undefined) throw new Error("the move was not logged");
	await env.RAW.put(lost, JSON.stringify({ ...JSON.parse(text), ...invalid }));
	await env.DB.prepare("INSERT INTO raw_skipped (stream, key, error) VALUES ('posts', ?, 'retired')").bind(lost).run();
	expect((await rebuild(alice)).lines.at(-1)).toMatch(/^rebuilt /);
	expect(await sql("SELECT session FROM session_records")).toEqual([]);
	expect(await viewsOf(OTHER).prepare("SELECT session FROM session_records").first()).toEqual({ session: "moving" });
	// The meant loss leaves the index whole: a later post another repository sends reaches this one only if it names it.
	const elsewhere = await owedPost(session("elsewhere", { repository: "moq-dev/other" }), OTHER);
	const later = await owedPost(session("later"), EXAMPLE);
	await records.indexPosts(env);
	const read = vi.spyOn(env.RAW, "get");
	await object(EXAMPLE).replayPosts();
	expect(read.mock.calls.map(([key]) => key)).not.toContain(elsewhere);
	expect(read.mock.calls.map(([key]) => key)).toContain(later);
	expect(await sql("SELECT session FROM session_records")).toEqual([{ session: "later" }]);
	await env.RAW.put(lost, text);
	behindTheLog();
});

test("indexed rebuild matches full replay, including a move from a seeded session and an unfinished index", async () => {
	const alice = await issue(ALICE, "host", NOW);
	expect((await send(alice, { records: [session("seeded")], breakages: [] })).status).toBe(200);
	await intoSeeds(EXAMPLE);

	const other = (id: string) => session(id, { repository: "moq-dev/other" });
	const named = await owedPost(session("example"), EXAMPLE);
	const move = await owedPost(other("seeded"), OTHER);
	const skipped = await owedPost(other("other"), OTHER);
	await records.indexPosts(env);
	const tail = await owedPost(session("tail"), EXAMPLE);
	expect(await sql("SELECT key FROM posts_by_repository WHERE repository_id = ? ORDER BY key", EXAMPLE)).toEqual([
		{ key: named },
		{ key: move },
	]);

	const stream = records.posted(EXAMPLE, viewsOf(EXAMPLE));
	const rows = () => sql("SELECT session FROM session_records ORDER BY session");
	const replay = async (posted: raw.Stream) => {
		const read = vi.spyOn(env.RAW, "get");
		await raw.rebuild(env, posted);
		const keys = read.mock.calls.map(([key]) => key).filter((key) => [named, move, skipped, tail].includes(key));
		read.mockRestore();
		return keys;
	};
	// Bring the live views through the tail first so the measurements count only the rebuild's shadow replay.
	await raw.replay(env, stream);
	expect(await replay(stream)).toEqual([named, move, tail]);
	const sparse = await rows();
	const full = { ...stream };
	delete full.index;
	expect(await replay(full)).toEqual([named, move, skipped, tail]);
	expect(await rows()).toEqual(sparse);
	expect(sparse).toEqual([{ session: "example" }, { session: "tail" }]);

	// A skipped move might make every later departure unknown, so the suffix is read from R2.
	await env.DB.prepare("INSERT INTO raw_skipped (stream, key, error) VALUES ('indexed/posts', ?, 'lost')")
		.bind(move)
		.run();
	expect(await replay(stream)).toEqual([named, move, skipped, tail]);
	expect(await rows()).toEqual(sparse);
	await records.replayPosts(env);
});

/** A Pullfrog run's log as Actions serves it: the seat it resolved, and the table that closes it. */
const PULLFROG_LOG = [
	"» model:   anthropic/claude-opus-5-5 (resolved from anthropic/claude-opus)",
	"» effort:  high",
	"» agent:   claude (auto-selected for anthropic/claude-opus-5-5)",
	"║ Input │ Cache Read │ Cache Write │ Output │ Total  │ Cost ($) ║",
	"╟───────┼────────────┼─────────────┼────────┼────────┼──────────╢",
	"║ 17    │ 514534     │ 54616       │ 5816   │ 574983 │ 0.6562   ║",
]
	.map((line) => `2030-03-04T11:30:00.0000000Z ${line}`)
	.join("\n");

test("each online reviewer's findings, how they settled, and what its runs cost show on the factory page", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	const head = "3".repeat(40);
	const pullfrog = { sha: "m".repeat(40), status: "completed", event: "workflow_dispatch", branch: "main" };
	// Pullfrog's App dispatches its runs on the default branch, naming the PR; its log says what it spent.
	repo.runs.push(
		{
			...pullfrog,
			id: 950,
			name: "Review #3 [abc12]",
			actor: "pullfrog[bot]",
			started: at(-30),
			// Beside a job cancelled before a runner took it, which ran nothing and leaves the cost known.
			jobs: [
				{ ...job(-30, -28), log: PULLFROG_LOG },
				{ ...job(-30, -30), runner: null, conclusion: "cancelled" },
			],
		},
		// One that failed before its model started, whose log names neither seat nor cost, rerun by a person.
		{
			...pullfrog,
			id: 951,
			name: "Review new commits on #3 [def34]",
			actor: "pullfrog[bot]",
			rerunBy: "alice",
			started: at(-20),
			conclusion: "failure",
			jobs: [{ ...job(-20, -19), log: "2030-03-04T11:40:00.0000000Z ##[error]No configured credential" }],
		},
		// Another App's run is no online reviewer's, and its log is never read.
		{ ...pullfrog, id: 952, actor: "dependabot[bot]", started: at(-20), jobs: [{ ...job(-20, -19), log: "x" }] },
		// One whose log GitHub no longer serves, which may have spent anything.
		{
			...pullfrog,
			id: 953,
			name: "Review new commits on #3 [ghi56]",
			actor: "pullfrog[bot]",
			started: at(-15),
			jobs: [job(-15, -14)],
		},
	);
	for (const id of [950, 951, 952, 953]) await suiteDone(id);
	expect(github.storage.filter((s) => s.path.startsWith("/logs/")).map((s) => [s.path, s.authorized])).toEqual([
		["/logs/95000", false],
		["/logs/95100", false],
	]);
	const spent = [
		{
			id: 950,
			number: 3,
			reviewer: "pullfrog",
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			cache_read: 514534,
			cost: 0.6562,
		},
		{
			id: 953,
			number: 3,
			reviewer: "pullfrog",
			harness: null,
			model: null,
			effort: null,
			cache_read: null,
			cost: null,
		},
	];
	const runs = "SELECT id, number, reviewer, harness, model, effort, cache_read, cost FROM review_runs ORDER BY id";
	expect(await sql(runs)).toEqual(spent);
	// Read again once its log expired, the first run keeps what its log said.
	const first = repo.runs.find((r) => r.id === 950)?.jobs?.[0];
	if (first) first.log = undefined;
	await suiteDone(950);
	expect(await sql(runs)).toEqual(spent);

	// It merges after a round of each, and bob's approval. CodeRabbit's first finding was refuted and then fixed, its
	// second never settled, and Pullfrog's was declined.
	const finding = (title: string) => `**Major** · **Functional Correctness** · **Quick win**\n\n**${title}**\n\nWhy.`;
	github.setPull(EXAMPLE, {
		number: 3,
		sha: head,
		state: "closed",
		merged: true,
		mergeSha: "n".repeat(40),
		reviews: [
			{ author: "pullfrog[bot]", state: "COMMENTED", commit: head, at: at(-29) },
			{ author: "coderabbitai[bot]", state: "COMMENTED", commit: head, at: at(-25) },
			{ author: "bob", state: "APPROVED", commit: head, at: at(-5) },
		],
		threads: [
			{
				review: 0,
				path: "src/a.ts",
				line: 9,
				comments: [
					{ author: "pullfrog[bot]", body: "It is quadratic. It scans every PR.", at: at(-29) },
					{ author: "alice", body: "Declined: there are ten.", at: at(-20) },
				],
			},
			{
				review: 1,
				path: "src/b.ts",
				line: 4,
				start: 2,
				comments: [
					{ author: "coderabbitai[bot]", body: finding("Check the flag."), at: at(-25) },
					{ author: "alice", body: "Refuted: it is checked upstream.", at: at(-20) },
					{ author: "alice", body: "Fixed in 3ff26a1 after all: upstream may skip it.", at: at(-10) },
				],
			},
			{
				review: 1,
				path: "src/c.ts",
				line: 1,
				comments: [{ author: "coderabbitai[bot]", body: finding("Name it."), at: at(-25) }],
			},
		],
	});
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 3, base: { ref: "main" } },
	});
	await settle();
	expect(await sql("SELECT id, reviewer, head, round, origin FROM review_rounds ORDER BY at")).toEqual([
		{ id: "github:300", reviewer: "pullfrog", head, round: 1, origin: "forge" },
		{ id: "github:301", reviewer: "coderabbitai", head, round: 1, origin: "forge" },
	]);
	expect(
		await sql("SELECT round_id, path, start_line, end_line, severity, title, outcome FROM review_findings ORDER BY id"),
	).toEqual([
		{
			round_id: "github:300",
			path: "src/a.ts",
			start_line: 9,
			end_line: 9,
			severity: null,
			title: "It is quadratic.",
			outcome: "refuted",
		},
		{
			round_id: "github:301",
			path: "src/b.ts",
			start_line: 2,
			end_line: 4,
			severity: "major",
			title: "Check the flag.",
			outcome: "fixed",
		},
		{
			round_id: "github:301",
			path: "src/c.ts",
			start_line: 1,
			end_line: 1,
			severity: "major",
			title: "Name it.",
			outcome: "uncertain",
		},
	]);

	// Each reviewer is a guardrail: Pullfrog at what its runs reported, CodeRabbit's flat plan at an unknown cost.
	vi.setSystemTime(NOW + 60 * 60_000);
	const browser = new Browser();
	await browser.signIn(github, "alice");
	const rows = [...(await browser.page("/factory")).matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
		.map((m) =>
			(m[1] ?? "")
				.replace(/<[^>]+>/g, " ")
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter((row) => row.startsWith("Online:"));
	expect(rows).toEqual([
		expect.stringMatching(/^Online: coderabbitai 1 unknown 1 of 2 fixed /),
		// One run's log was gone, so its cost is a lower bound.
		expect.stringMatching(/^Online: pullfrog 1 at least \$0\.66 0 of 1 fixed caught nothing /),
	]);

	// Open again, it holds no rounds until it closes once more.
	github.setPull(EXAMPLE, { number: 3, state: "open", merged: false });
	await sweep();
	expect(await sql("SELECT COUNT(*) AS n FROM review_rounds")).toEqual([{ n: 0 }]);
	expect(await sql("SELECT COUNT(*) AS n FROM review_findings")).toEqual([{ n: 0 }]);
});

test("an online reviewer's run counts its cost on a PR it left no review on", async () => {
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("no repo");
	repo.runs.push({
		id: 960,
		sha: "m".repeat(40),
		status: "completed",
		event: "workflow_dispatch",
		branch: "main",
		name: "Review #4 [abc12]",
		actor: "pullfrog[bot]",
		started: at(-30),
		jobs: [{ ...job(-30, -28), log: PULLFROG_LOG }],
	});
	await suiteDone(960);
	github.setPull(EXAMPLE, { number: 4, sha: "4".repeat(40), state: "closed", merged: true, mergeSha: "n".repeat(40) });
	await deliver("pull_request", {
		action: "closed",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 4, base: { ref: "main" } },
	});
	await settle();
	expect(await sql("SELECT COUNT(*) AS n FROM review_rounds")).toEqual([{ n: 0 }]);

	vi.setSystemTime(NOW + 60 * 60_000);
	const browser = new Browser();
	await browser.signIn(github, "alice");
	const rows = [...(await browser.page("/factory")).matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
		.map((m) =>
			(m[1] ?? "")
				.replace(/<[^>]+>/g, " ")
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter((row) => row.startsWith("Online:"));
	// It checked nothing, so the PR stays out of the reviewer's escape rate.
	expect(rows).toEqual([expect.stringMatching(/^Online: pullfrog 1 \$0\.66 0 of 0 fixed caught nothing none merged /)]);
});
