import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import worker from "../src/index";
import * as raw from "../src/raw";
import * as records from "../src/records";
import type { BreakageRecord, SessionRecord } from "../src/schema";
import {
	boundaries,
	PHASES,
	type PullFacts,
	phaseAt,
	pullPoints,
	type SessionFacts,
	snapshotPoints,
} from "../src/workflow";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { behindTheLog, dbFor, expectRebuilt, resetRaw, viewsOf } from "./raw";
import { drainAll, elapse, swept } from "./runs";

const EXAMPLE = 100;
const INSTALLATION = 7;
const ALICE = 1;
const MIN = 60_000;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const TREE = {
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# Now\n\n## Goal\n\nNow.\n",
	"quest/m0/ready.md": "# [S] Ready\n\n## Goal\n\nShip it.\n",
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
			"X-GitHub-Delivery": `delivery-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

const object = () => env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));

async function settle(): Promise<void> {
	await elapse(object());
}

/** The cron's sweep, which derives each repository's series. */
async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
	await drainAll();
}

async function pullEvent(action: string, number: number): Promise<void> {
	await deliver("pull_request", {
		action,
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number, base: { ref: "main" } },
	});
	await settle();
}

/** Adds a quest to the default branch now, as a merged planning PR does. */
async function pushQuest(path: string): Promise<void> {
	await github.push(EXAMPLE, { [path]: "# [S] Fresh\n\n## Goal\n\nShip it.\n" });
	await deliver("push", { ref: "refs/heads/main", installation: { id: INSTALLATION }, repository: { id: EXAMPLE } });
	await settle();
}

const at = (minutes: number) => new Date(NOW + minutes * MIN).toISOString();

function session(id: string, fields: Partial<SessionRecord> = {}): SessionRecord {
	const models = fields.models ?? [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 100,
			cacheWrite: 0,
			cacheRead: 800,
			output: 100,
			cost: 2,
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
		complete: true,
		start: at(0),
		end: at(10),
		waits: [],
		gated: null,
		shell: null,

		...fields,
	};
}

async function upload(sessions: SessionRecord[], breakages: BreakageRecord[] = []): Promise<void> {
	const token = await issue(ALICE, "host", Date.now());
	const outcome = await records.store(
		env,
		`Bearer ${token}`,
		JSON.stringify({ records: sessions, breakages }),
		Date.now(),
	);
	expect(outcome.status === 200 ? null : outcome).toBeNull();
}

function sql<T>(query: string, ...binds: unknown[]): Promise<T[]> {
	return dbFor(EXAMPLE, query)
		.prepare(query)
		.bind(...binds)
		.all<T>()
		.then((r) => r.results);
}

/** Each point of the repository, keyed `subject axis/measure/unit/group`. */
async function points(): Promise<Map<string, number>> {
	const rows = await sql<{ key: string; value: number }>(
		`SELECT p.subject || ' ' || s.axis || '/' || s.measure || '/' || s.unit || '/' || s.grouping AS key, p.value
		FROM workflow_points p JOIN workflow_series s ON s.id = p.series_id WHERE s.repository_id = ? ORDER BY key`,
		EXAMPLE,
	);
	return new Map(rows.map((r) => [r.key, r.value]));
}

/** The points of one subject, without it in their keys. */
async function of(subject: string): Promise<Record<string, number>> {
	const all = await points();
	return Object.fromEntries(
		[...all]
			.filter(([key]) => key.startsWith(`${subject} `))
			.map(([key, value]) => [key.slice(subject.length + 1), value]),
	);
}

/** A merged PR's closed row, as the index writes it. */
async function closed(number: number, fields: Record<string, unknown> = {}): Promise<void> {
	const row = {
		title: `PR ${number}`,
		url: `https://github.com/moq-dev/example/pull/${number}`,
		base: "main",
		head_ref: `branch-${number}`,
		head_sha: String(number).repeat(40).slice(0, 40),
		created_at: NOW,
		closed_at: NOW + 60 * MIN,
		merged_at: NOW + 60 * MIN,
		merge_sha: `m${number}`.padEnd(40, "0"),
		reviews: "[]",
		queued_ms: 0,
		reverts: "[]",
		reverted_commits: "[]",
		ready_at: NOW,
		...fields,
	};
	const columns = Object.keys(row);
	// A row of the view written here, which no log holds.
	behindTheLog();
	await viewsOf(EXAMPLE)
		.prepare(
			`INSERT INTO closed_pulls (repository_id, number, ${columns.join(", ")}) VALUES (?, ?, ${columns.map(() => "?").join(", ")})`,
		)
		.bind(EXAMPLE, number, ...Object.values(row))
		.run();
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await object().remove(EXAMPLE, INSTALLATION);
	// A removal keeps the drops GitHub cannot give again.
	await fanout.index(env, EXAMPLE).prepare("DELETE FROM queue_drops").run();
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"session_owners",
			"own_stretches",
			"queue_drops",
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
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	await deliver("installation", {
		action: "created",
		installation: { id: INSTALLATION, account: { login: "moq-dev" } },
	});
	await settle();
	await new Browser().signIn(github, "alice");
	// What the setup itself marked is derived, so each test sees only its own.
	await sweep();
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

test("a quest PR's phases, timed by the index as it happened, sum to its lead time, and its sessions fill every axis", async () => {
	// The quest lands ready at NOW; `quest start` opens a draft on its claim.
	await pushQuest("quest/m0/fresh.md");
	vi.setSystemTime(NOW + 10 * MIN);
	github.setPull(EXAMPLE, { number: 1, head: "quest/m0/fresh", draft: true, sha: "c".repeat(40) });
	await pullEvent("opened", 1);
	vi.setSystemTime(NOW + 30 * MIN);
	github.setPull(EXAMPLE, { number: 1, sha: "d".repeat(40) });
	await pullEvent("synchronize", 1);
	vi.setSystemTime(NOW + 60 * MIN);
	github.setPull(EXAMPLE, {
		number: 1,
		draft: false,
		state: "closed",
		merged: true,
		mergeSha: "e".repeat(40),
		body: "Ships it.\n\n## Models\n\n- Size: M\n",
		events: [
			{ event: "ready_for_review", at: at(45) },
			{ event: "auto_merge_enabled", at: at(50) },
		],
	});
	await pullEvent("closed", 1);
	expect(await sql("SELECT ready_at, picked_at FROM closed_pulls")).toEqual([
		{ ready_at: NOW + 45 * MIN, picked_at: NOW + 50 * MIN },
	]);

	// The queue dropped it for a conflict, and a session merged the base after; an earlier session built it.
	await fanout
		.index(env, EXAMPLE)
		.prepare(
			"INSERT INTO queue_drops (repository_id, base, number, head, reason, at) VALUES (?, 'main', 1, ?, 'merge_conflict', ?)",
		)
		.bind(EXAMPLE, "d".repeat(40), NOW + 52 * MIN)
		.run();
	await fanout
		.index(env, EXAMPLE)
		.prepare("INSERT INTO workflow_marks (repository_id, number) VALUES (?, 1)")
		.bind(EXAMPLE)
		.run();
	await upload([
		session("build", {
			start: at(12),
			end: at(40),
			gated: [{ command: "bun test", start: at(20), admitted: at(22), end: at(27), cpu: 90_000 }],
		}),
		session("rebase", {
			role: "iterating",
			start: at(53),
			end: at(57),
			shell: [{ calls: [{ command: "git fetch; git merge", start: at(54), end: at(55) }], cpu: null, shared: false }],
			models: [
				{
					model: "claude-sonnet-5-5",
					effort: null,
					input: 10,
					cacheWrite: 0,
					cacheRead: 30,
					output: 10,
					cost: 0.5,
					complete: true,
				},
			],
		}),
	]);
	await sweep();

	const minutes = Object.fromEntries(
		Object.entries(await of("#1"))
			.filter(([key]) => key.startsWith("ship/"))
			.map(([key, value]) => [key, Math.round(value / MIN)]),
	);
	expect(minutes).toEqual({
		"ship/pickup/ms/": 10,
		"ship/first-push/ms/": 20,
		"ship/draft/ms/": 15,
		"ship/review/ms/": 0,
		"ship/pick/ms/": 5,
		"ship/queue/ms/": 10,
		"ship/cycle/ms/": 50,
		"ship/lead/ms/": 60,
	});
	const all = await of("#1");
	const phases = PHASES.reduce((sum, phase) => sum + (all[`ship/${phase}/ms/`] ?? 0), 0);
	expect(phases).toBe(all["ship/lead/ms/"]);
	expect(all).toMatchObject({
		"conflicts/events/count/": 1,
		"conflicts/drops/count/": 1,
		"conflicts/merges/count/": 1,
		"conflicts/rebase/ms/": 4 * MIN,
		"conflicts/rebase/tokens/": 50,
		"conflicts/rebase/usd/": 0.5,
		"rework/fixes/count/": 0,
		"cost/by-size/usd/size:M": 2.5,
		"cost/by-role/usd/role:implementing": 2,
		"cost/by-role/usd/role:iterating": 0.5,
		"cost/by-model/usd/model:claude-sonnet-5-5": 0.5,
		"cost/by-size/tokens/size:M": 1050,
		"cost/by-phase/usd/phase:first-push": 2,
		"cost/by-phase/usd/phase:queue": 0.5,
		"host/gate-wait/ms/command:bun test": 2 * MIN,
		"host/gate-run/ms/command:bun test": 5 * MIN,
		"host/gate-cpu/ms/command:bun test": 90_000,
	});
	expect(await sql("SELECT count(*) AS n FROM workflow_marks WHERE repository_id = ?", EXAMPLE)).toEqual([{ n: 0 }]);

	// A session uploaded after it landed is derived into it on the next sweep.
	await upload([session("late", { role: "reviewing", start: at(70), end: at(75) })]);
	await sweep();
	expect(await of("#1")).toMatchObject({
		"cost/by-size/usd/size:M": 4.5,
		"cost/by-role/usd/role:reviewing": 2,
		"cost/by-phase/usd/phase:after": 2,
	});

	// Reopened, it is no merged PR, and its points go.
	github.setPull(EXAMPLE, { number: 1, state: "open", merged: false });
	await pullEvent("reopened", 1);
	await sweep();
	expect(await of("#1")).toEqual({});
});

test("replay refreshes the workflow totals when owed posts arrive after reconciliation", async () => {
	await closed(1, { size: "M" });
	await sweep();
	await raw.append(env, records.POSTS, {
		kind: "records",
		at: NOW,
		context: { sender: ALICE, host: "host", repositories: { "moq-dev/example": EXAMPLE } },
		body: JSON.stringify({ records: [session("owed")], breakages: [] }),
	});
	await swept(EXAMPLE);
	expect((await of("#1"))["cost/by-size/usd/size:M"]).toBeUndefined();
	await records.indexPosts(env);
	// The replay leaves the series to their own task, so an upload never waits behind a reconcile.
	await object().replayPosts();
	expect((await of("#1"))["cost/by-size/usd/size:M"]).toBeUndefined();
	await elapse(object());
	expect(await of("#1")).toMatchObject({ "cost/by-size/usd/size:M": 2, "cost/by-size/tokens/size:M": 1000 });
});

test("a fix's and a revert's spend is charged to the PR each redoes, split among the PRs each fixed", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	await closed(1);
	await closed(2);
	await closed(3, { merged_at: NOW + 90 * MIN, closed_at: NOW + 90 * MIN });
	await closed(4, { merged_at: NOW + 120 * MIN, closed_at: NOW + 120 * MIN, reverts: "[1]" });
	const culprit = (number: number) => ({ number, merged: at(60), tier: null, size: null, writers: [], reviewers: [] });
	await upload(
		[session("fix", { pulls: [3], branch: "fix" }), session("revert", { pulls: [4], branch: "revert" })],
		// #3 fixes both #1 and #2, so each carries half of it.
		[1, 2].map((n) => ({
			repository: "moq-dev/example",
			culprit: culprit(n),
			fix: 3,
			incident: null,
			found: "person",
			at: at(80),
		})),
	);
	await sweep();
	expect(await of("#1")).toMatchObject({
		"rework/fixes/count/": 1,
		"rework/reverts/count/": 1,
		"rework/spend/usd/": 1 + 2,
		"rework/spend/tokens/": 500 + 1000,
	});
	expect(await of("#2")).toMatchObject({ "rework/fixes/count/": 1, "rework/spend/usd/": 1 });
	expect(await of("#3")).toMatchObject({ "rework/fixes/count/": 0, "cost/by-size/usd/size:none": 2 });

	// Each is an escaped bug, by how it was found.
	const all = await points();
	expect([...all].filter(([key]) => key.includes(" bugs/"))).toEqual([
		["reported pull:1:3 bugs/escaped/count/found:person", 1],
		["reported pull:2:3 bugs/escaped/count/found:person", 1],
		["revert #4 #1 bugs/escaped/count/found:unknown", 1],
	]);

	// A later upload of the fix's sessions moves both culprits, though neither changed itself.
	await upload([
		session("fix", {
			pulls: [3],
			branch: "fix",
			models: [{ ...session("x").models[0], cost: 4 } as SessionRecord["models"][number]],
		}),
	]);
	await sweep();
	expect(await of("#2")).toMatchObject({ "rework/spend/usd/": 2 });

	// The revert reopens, so its culprit no longer carries it.
	await viewsOf(EXAMPLE).prepare("DELETE FROM closed_pulls WHERE repository_id = ? AND number = 4").bind(EXAMPLE).run();
	await sweep();
	expect(await of("#1")).toMatchObject({ "rework/reverts/count/": 0, "rework/spend/usd/": 2 });
});

test("a red run counts once with a fix that reports it found by check or reverts it unreported, found when it went red", async () => {
	behindTheLog();
	// PR 2 broke main and PR 3 fixed it forward, reporting it; PR 4 broke it again and PR 5 reverted it unreported. PR 6
	// broke main too, and PR 7 fixed a bug of its that a customer reported, which a culprit alone can't tell apart.
	for (const n of [1, 2, 3, 4, 5, 6, 7])
		await closed(n, {
			merged_at: NOW + n * MIN,
			closed_at: NOW + n * MIN,
			reverts: n === 5 ? "[4]" : "[]",
		});
	const run = viewsOf(EXAMPLE).prepare(
		`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion, started_at,
			runner_ms, jobs, on_default) VALUES (?, ?, 1, 'check', 'push', 'main', ?, ?, ?, 0, ?, 1)`,
	);
	const outcomes = ["success", "failure", "success", "failure", "success", "failure", "success"];
	await viewsOf(EXAMPLE).batch(
		outcomes.map((conclusion, i) =>
			run.bind(
				EXAMPLE,
				10 + i,
				`m${i + 1}`.padEnd(40, "0"),
				conclusion,
				NOW + (i + 1) * MIN + 1,
				JSON.stringify(conclusion === "success" ? [] : [{ conclusion, failed: true }]),
			),
		),
	);
	const culprit = (number: number) => ({
		number,
		merged: at(number),
		tier: null,
		size: null,
		writers: [],
		reviewers: [],
	});
	await upload(
		[],
		[
			{ repository: "moq-dev/example", culprit: culprit(2), fix: 3, incident: null, found: "check", at: at(3) },
			{ repository: "moq-dev/example", culprit: culprit(6), fix: 7, incident: null, found: "customer", at: at(30) },
		],
	);
	await sweep();
	expect((await records.breakages(env, ALICE)).map((b) => [b.source, b.culprit, b.fix, b.found, b.at, b.run])).toEqual([
		["reported", 6, 7, "customer", NOW + 30 * MIN, null],
		["red", 6, null, "check", NOW + 6 * MIN + 1, 15],
		["revert", 4, 5, "check", NOW + 4 * MIN + 1, 13],
		["reported", 2, 3, "check", NOW + 2 * MIN + 1, 11],
	]);
	expect(
		await sql(
			`SELECT p.subject, p.at FROM workflow_points p JOIN workflow_series s ON s.id = p.series_id
			WHERE s.repository_id = ? AND s.axis = 'bugs' ORDER BY p.at`,
			EXAMPLE,
		),
	).toEqual([
		{ subject: "reported pull:2:3", at: NOW + 2 * MIN + 1 },
		{ subject: "revert #5 #4", at: NOW + 4 * MIN + 1 },
		{ subject: "red 15", at: NOW + 6 * MIN + 1 },
		{ subject: "reported pull:6:7", at: NOW + 30 * MIN },
	]);
	// The unreported revert's red run found it, so it counts as found by check.
	expect([...(await points())].filter(([key]) => key.includes(" bugs/"))).toEqual([
		["red 15 bugs/escaped/count/found:check", 1],
		["reported pull:2:3 bugs/escaped/count/found:check", 1],
		["reported pull:6:7 bugs/escaped/count/found:customer", 1],
		["revert #5 #4 bugs/escaped/count/found:check", 1],
	]);
});

test("friction reads whether an iterate or a session it spawned pushed", async () => {
	await closed(1);
	const call = (command: string) => ({ calls: [{ command, start: at(1), end: at(2) }], cpu: null, shared: false });
	await upload([
		// Iterates that pushed nothing, that pushed, and whose child pushed for it.
		session("idle", { role: "iterating", shell: [call("git status; git diff")] }),
		session("pusher", { role: "iterating", shell: [call("cd; git push")] }),
		session("parent", { role: "iterating", shell: [call("git fetch")] }),
		session("child", { role: "implementing", parent: "parent", shell: [call("git push")] }),
		// One on another host says nothing of its pushes.
		session("remote", { role: "iterating" }),
	]);
	await sweep();
	expect(await of("#1")).toMatchObject({
		"friction/iterates/count/iterate:idle": 1,
		"friction/iterates/count/rest": 2,
	});
});

test("friction reads each shell call's exit status and each tool's refusals, and nothing from a sender without them", async () => {
	await closed(1);
	const calls = (...runs: [string, number | null][]) => [
		{
			calls: runs.map(([command, exit], i) => ({ command, start: at(i), end: at(i), exit })),
			cpu: null,
			shared: false,
		},
	];
	await upload([
		// `cargo test` fails three times running: the second and third repeat a failure. The refused call between the
		// `just check` runs has no exit status, so it counts as one refusal and parts the failures around it.
		session("retrier", {
			shell: calls(
				["cargo test", 101],
				["cargo test", 101],
				["cargo test", 101],
				["just check", 1],
				["just check", null],
				["just check", 1],
				["git status", 0],
			),
			tools: [
				{ tool: "Bash", requests: 7, refused: 1 },
				{ tool: "Edit", requests: 3, refused: 0 },
			],
		}),
		// A sender older than the fields: its calls fail nothing and it asked for no tools.
		session("older", {
			shell: [{ calls: [{ command: "cargo test", start: at(0), end: at(1) }], cpu: null, shared: false }],
		}),
	]);
	await sweep();
	const friction = Object.fromEntries(
		Object.entries(await of("#1")).filter(([key]) => /^friction\/(repeated-failures|refusals)\//.test(key)),
	);
	expect(friction).toEqual({
		"friction/repeated-failures/count/command:cargo test": 2,
		"friction/repeated-failures/count/rest": 5,
		"friction/refusals/count/tool:Bash": 1,
		"friction/refusals/count/rest": 9,
	});

	// Only the older sender's sessions, and the PR ranks neither.
	await upload([session("retrier", { pulls: [] })]);
	await sweep();
	expect(Object.keys(await of("#1")).filter((key) => /repeated-failures|refusals/.test(key))).toEqual([]);
});

test("a child uploaded later with no PR still moves its parent's iterate, and a derivation that reads more derives again", async () => {
	await closed(1);
	const call = (command: string) => ({ calls: [{ command, start: at(1), end: at(2) }], cpu: null, shared: false });
	await upload([session("parent", { role: "iterating", shell: [call("git fetch")] })]);
	await sweep();
	expect(await of("#1")).toMatchObject({ "friction/iterates/count/iterate:idle": 1 });
	await upload([session("child", { parent: "parent", pulls: [], shell: [call("git push")] })]);
	await sweep();
	expect(await of("#1")).toMatchObject({
		"friction/iterates/count/iterate:idle": 0,
		"friction/iterates/count/rest": 1,
	});

	// Points derived by an older version, as before friction, are derived again once.
	await viewsOf(EXAMPLE).batch([
		viewsOf(EXAMPLE).prepare("DELETE FROM workflow_points"),
		viewsOf(EXAMPLE).prepare("UPDATE workflow_versions SET version = 0"),
	]);
	await sweep();
	expect(await of("#1")).toMatchObject({ "friction/iterates/count/rest": 1 });
});

test("a reported fix counts against its culprit only while it is merged", async () => {
	await closed(1);
	await upload(
		[session("fix", { pulls: [3], branch: "fix" })],
		[
			{
				repository: "moq-dev/example",
				culprit: { number: 1, merged: at(60), tier: null, size: null, writers: [], reviewers: [] },
				fix: 3,
				incident: null,
				found: "person",
				at: at(80),
			},
		],
	);
	await sweep();
	expect(await of("#1")).toMatchObject({ "rework/fixes/count/": 0 });
	expect(await of("#1")).not.toHaveProperty("rework/spend/usd/");

	// It merges, and the culprit carries it.
	await closed(3, { merged_at: NOW + 90 * MIN, closed_at: NOW + 90 * MIN });
	await sweep();
	expect(await of("#1")).toMatchObject({ "rework/fixes/count/": 1, "rework/spend/usd/": 2 });

	// It reopens, and the culprit no longer does.
	await viewsOf(EXAMPLE).prepare("DELETE FROM closed_pulls WHERE repository_id = ? AND number = 3").bind(EXAMPLE).run();
	await sweep();
	expect(await of("#1")).toMatchObject({ "rework/fixes/count/": 0 });
	expect(await of("#1")).not.toHaveProperty("rework/spend/usd/");
});

test("each local reviewer's findings, fixes, and refutations are a point, and a review that found nothing counts", async () => {
	await closed(1, {
		reviewers: JSON.stringify([
			{ seat: "Codex, gpt-6.1-sol, high effort", shadow: false, findings: 3, fixed: 2, refuted: 1, score: null },
			{ seat: "Claude Code, claude-opus-5-5, medium effort", shadow: true, findings: 0, fixed: 0, score: null },
		]),
	});
	await sweep();
	expect(await of("#1 review 0")).toEqual({
		"reviews/findings/count/reviewer:Codex, gpt-6.1-sol, high effort": 3,
		"reviews/fixed/count/reviewer:Codex, gpt-6.1-sol, high effort": 2,
		"reviews/refuted/count/reviewer:Codex, gpt-6.1-sol, high effort": 1,
		"reviews/empty/count/reviewer:Codex, gpt-6.1-sol, high effort": 0,
	});
	// Recorded before refutations were read, it has none rather than zero.
	expect(await of("#1 review 1")).toEqual({
		"reviews/findings/count/shadow:Claude Code, claude-opus-5-5, medium effort": 0,
		"reviews/fixed/count/shadow:Claude Code, claude-opus-5-5, medium effort": 0,
		"reviews/empty/count/shadow:Claude Code, claude-opus-5-5, medium effort": 1,
	});
});

test("each sweep snapshots the open PRs and the first milestone's quests by age, replacing the day's earlier snapshot", async () => {
	// The quest already there as the repository was installed has no known age; one added since does. A later
	// milestone's quests are not counted.
	await github.push(EXAMPLE, {
		"quest/m10/README.md": "# Later\n\n## Goal\n\nLater.\n",
		"quest/m10/later.md": "# [S] Later\n\n## Goal\n\nLater.\n",
	});
	await pushQuest("quest/m0/fresh.md");
	github.setPull(EXAMPLE, { number: 5 });
	await pullEvent("opened", 5);
	vi.setSystemTime(NOW + 3 * 60 * MIN);
	await sweep();
	const day = new Date(NOW).toISOString().slice(0, 10);
	const hours = async () =>
		Object.fromEntries(
			Object.entries(await of(day)).map(([key, value]) => [
				key,
				key.includes("/ms/") ? Math.round(value / (60 * MIN)) : value,
			]),
		);
	expect(await hours()).toEqual({
		"ship/open-pulls/count/": 1,
		"ship/open-pull-age-median/ms/": 3,
		"ship/open-pull-age-max/ms/": 3,
		"ship/first-milestone-quests/count/": 2,
		"ship/first-milestone-quest-age-median/ms/": 3,
		"ship/first-milestone-quest-age-max/ms/": 3,
	});
	vi.setSystemTime(NOW + 4 * 60 * MIN);
	await sweep();
	expect((await hours())["ship/open-pull-age-max/ms/"]).toBe(4);
	// Once it closes, the day's snapshot has no open PR, and so no age of one.
	github.setPull(EXAMPLE, { number: 5, state: "closed" });
	await pullEvent("closed", 5);
	await sweep();
	expect(await hours()).toMatchObject({ "ship/open-pulls/count/": 0 });
	expect(Object.keys(await hours()).filter((key) => key.startsWith("ship/open-pull-age"))).toEqual([]);
	// A PR opened while the sweep read GitHub, after its instant, is not yet open as of it, so no age goes negative.
	github.setPull(EXAMPLE, { number: 6, created: new Date(NOW + 5 * 60 * MIN).toISOString() });
	await pullEvent("opened", 6);
	await sweep();
	expect(await hours()).toMatchObject({ "ship/open-pulls/count/": 0 });
	expect(Object.keys(await hours()).filter((key) => key.startsWith("ship/open-pull-age"))).toEqual([]);
});

test("a quest's history keeps when it was seen and first ready past its deletion, and a returning path starts anew", async () => {
	// Found on the repository's first read, it may be of any age, so its times are only when the history began.
	const history = async (query: string) => (await fanout.index(env, EXAMPLE).prepare(query).all()).results;
	const [first] = await history(
		"SELECT seen_at, ready_at, observed FROM quest_history WHERE path = 'quest/m0/ready.md'",
	);
	expect(first).toEqual({ seen_at: NOW, ready_at: NOW, observed: 0 });
	vi.setSystemTime(NOW + MIN);
	await github.push(EXAMPLE, {
		"quest/m0/ready.md": null,
		"quest/m0/later.md": "# [S] Later\n\n## Goal\n\nLater.\n\n## Required\n\n- [Ready](/quest/m0/ready.md) - x\n",
	});
	await deliver("push", { ref: "refs/heads/main", installation: { id: INSTALLATION }, repository: { id: EXAMPLE } });
	await settle();
	vi.setSystemTime(NOW + 2 * MIN);
	await github.push(EXAMPLE, { "quest/m0/ready.md": TREE["quest/m0/ready.md"] });
	await deliver("push", { ref: "refs/heads/main", installation: { id: INSTALLATION }, repository: { id: EXAMPLE } });
	await settle();
	expect(
		await history(
			"SELECT path, seen_at, ready_at, gone_at, observed FROM quest_history WHERE path GLOB 'quest/m0/[lr]*' ORDER BY path, seen_at",
		),
	).toEqual([
		// Blocked on a quest that came back, it is not ready yet.
		{ path: "quest/m0/later.md", seen_at: NOW + MIN, ready_at: null, gone_at: null, observed: 1 },
		{ path: "quest/m0/ready.md", seen_at: NOW, ready_at: NOW, gone_at: NOW + MIN, observed: 0 },
		{ path: "quest/m0/ready.md", seen_at: NOW + 2 * MIN, ready_at: NOW + 2 * MIN, gone_at: null, observed: 1 },
	]);
});

/** A small deterministic generator, so a failure replays. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

function facts(next: () => number): PullFacts {
	const t = () => Math.floor(next() * 1000) * MIN;
	const created = t();
	const merged = created + t();
	const maybe = <T>(value: T): T | null => (next() < 0.2 ? null : value);
	return {
		number: 1,
		created,
		merged,
		claims: next() < 0.7,
		// Any order: a boundary may fall before the last, or after the landing.
		questReady: maybe(t()),
		heads: Array.from({ length: Math.floor(next() * 4) }, () => maybe(t())),
		ready: maybe(t()),
		picked: maybe(t()),
		reviews: Array.from({ length: Math.floor(next() * 3) }, t),
		reviewers: [],
		size: null,
		drops: [],
		sessions: [],
		fixes: [],
	};
}

test("whatever order the facts come in, the known phases never run backwards and sum to the lead time when all are known", () => {
	const next = random(7);
	let complete = 0;
	for (let i = 0; i < 2000; i++) {
		const f = facts(next);
		const bounds = boundaries(f);
		const known = bounds.filter((b): b is number => b !== null);
		for (let j = 1; j < known.length; j++) expect(known[j]).toBeGreaterThanOrEqual(known[j - 1] as number);
		const points = pullPoints(f);
		const value = (measure: string) => points.find((p) => p.measure === measure)?.value;
		const phases = PHASES.map(value);
		for (const phase of phases) if (phase !== undefined) expect(phase).toBeGreaterThanOrEqual(0);
		expect(value("cycle")).toBe(f.merged - f.created);
		if (bounds.every((b) => b !== null)) {
			complete++;
			expect(phases.reduce((sum = 0, p) => sum + (p ?? 0), 0)).toBe(value("lead"));
			// Every instant in its span falls in a named phase.
			expect(phaseAt(bounds, f.created)).not.toBe("unknown");
		}
	}
	expect(complete).toBeGreaterThan(100);
});

const rebase = (start: number, share = 1, merged = start + 1): SessionFacts => ({
	role: "iterating",
	start,
	end: start + MIN,
	share,
	merges: [merged],
	models: [],
	gated: null,

	pushed: null,
	calls: null,
	tools: null,
});

test("a conflict drop and the base merge after it count once; a merge with no drop before it, or a drop with none after, count alone", () => {
	const base: PullFacts = { ...facts(random(1)), drops: [], sessions: [] };
	const events = (f: Partial<PullFacts>) =>
		pullPoints({ ...base, ...f }).find((p) => p.axis === "conflicts" && p.measure === "events")?.value;
	const drop = (at: number) => ({ reason: "merge_conflict", at });
	expect(events({ drops: [drop(10)], sessions: [rebase(11)] })).toBe(1);
	expect(events({ drops: [drop(10)], sessions: [rebase(5), rebase(11)] })).toBe(2);
	// Two drops before one merge: the merge answers the second, and the first stands alone.
	expect(events({ drops: [drop(10), drop(20)], sessions: [rebase(25)] })).toBe(2);
	expect(events({ drops: [drop(10), drop(20)], sessions: [rebase(15), rebase(25)] })).toBe(2);
	// A session already running at the drop answers it with the merge it ran after.
	expect(events({ drops: [drop(10)], sessions: [rebase(5, 1, 12)] })).toBe(1);
	// Another reason for a drop is no conflict; a session shared with another PR counts by its part.
	expect(events({ drops: [{ reason: "failed_checks", at: 10 }], sessions: [rebase(11, 0.5)] })).toBe(0.5);
});

test("a snapshot of nothing open counts zero and has no age", () => {
	expect(snapshotPoints([], [null], NOW).map((p) => [p.measure, p.value])).toEqual([
		["open-pulls", 0],
		["first-milestone-quests", 1],
	]);
});
