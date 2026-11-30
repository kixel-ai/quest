import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import type { DecisionRecord } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import worker from "../src/index";
import * as raw from "../src/raw";
import * as records from "../src/records";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw, stored } from "./raw";
import { alarm } from "./runs";

const EXAMPLE = 100;
const OTHER = 101;
const INSTALLATION = 7;
const ALICE = 1;
const BOB = 2;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const TREE = { "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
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

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	github.users.set("bob", BOB);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [EXAMPLE, OTHER])
		for (const owner of [INSTALLATION, INSTALLATION + 1])
			await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).remove(id, owner);
	for (const id of [EXAMPLE, OTHER]) await fanout.index(env, id).prepare("DELETE FROM own_stretches").run();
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
			"closed_pulls",
			"own_stretches",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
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
	// Bob belongs to moq-dev, which holds the example repository, and not to kixel-ai, which holds the other.
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(OTHER, "kixel-ai", "other", TREE);
	github.memberships.set("kixel-ai/bob", "none");
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	github.installations.set(INSTALLATION + 1, { account: "kixel-ai", repositories: new Set([OTHER]), suspended: false });
	for (const id of [INSTALLATION, INSTALLATION + 1])
		await deliver("installation", { action: "created", installation: { id } });
	for (const id of [EXAMPLE, OTHER]) await alarm(id);
	for (const login of ["alice", "bob"]) await new Browser().signIn(github, login);
	await env.DB.prepare("DELETE FROM quest_days").run();
	await resetRaw();
});

// Every test's views must rebuild from the raw log to the rows they hold, an independent check of each derivation.
afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

/** The cron sweep, which is what makes a repository count as public once GitHub says it is. */
async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
}

const decision = (over: Partial<DecisionRecord> = {}): DecisionRecord => ({
	repository: "moq-dev/example",
	number: 7,
	session: "s-1",
	index: 1,
	at: new Date(NOW).toISOString(),
	title: "Ship the plan as one quest",
	actor: {
		role: "implementing",
		harness: "claude",
		model: "claude-sonnet-5-5",
		effort: "high",
		arm: "B",
		cohort: "c1",
	},
	category: "plan",
	surfaced: true,
	recommended: "One quest",
	picked: "One quest",
	answer: "agreed",
	outcome: null,
	load: { prompts: 2, waiting: 1, answerMs: 4000 },
	disputes: [],
	rulesVersion: "rules-1",
	...over,
});

const dispute = (finding: number, sidedWith: "writer" | "reviewer") => ({
	roundId: "claude:r-1:1",
	finding,
	reviewer: { harness: "codex", model: "gpt-6.2-astra", effort: "high" },
	writer: { harness: "claude", model: "claude-sonnet-5-5", effort: "high" },
	ruledBy: "maintainer" as const,
	sidedWith,
});

const post = (token: string, body: unknown) =>
	SELF.fetch(`${ORIGIN}/decisions`, {
		method: "POST",
		body: JSON.stringify(body),
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
	});

const rows = (sql: string) => fanout.index(env, EXAMPLE).prepare(sql).all<Record<string, unknown>>();

/** The raw log's decision entries, oldest first. */
async function logged(): Promise<{ kind: string; body: string; context: { repositories: Record<string, number> } }[]> {
	return [...(await stored("log/posts/")).values()]
		.map((text) => JSON.parse(text))
		.filter((e) => e.kind === "decision-records");
}

test("a posted decision, its load, and its disputes read back from their rows", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const settled = decision({
		index: 2,
		number: null,
		category: "review-dispute",
		surfaced: false,
		recommended: null,
		picked: null,
		answer: null,
		outcome: "reworked",
		load: { prompts: 0, waiting: 0, answerMs: null },
		disputes: [dispute(1, "writer"), dispute(2, "reviewer")],
	});
	const sent = await post(alice, { decisions: [decision(), settled] });
	expect(sent.status).toBe(200);
	expect(await sent.json()).toEqual({ decisions: 2, refused: [] });

	const { results } = await rows(
		`SELECT number, role, model, effort, arm, cohort, category, surfaced, recommended, answer, outcome, prompts,
			waiting, answer_ms, rules_version, sender, idx FROM decision_records ORDER BY idx`,
	);
	expect(results).toEqual([
		{
			idx: 1,
			number: 7,
			role: "implementing",
			model: "claude-sonnet-5-5",
			effort: "high",
			arm: "B",
			cohort: "c1",
			category: "plan",
			surfaced: 1,
			recommended: "One quest",
			answer: "agreed",
			outcome: null,
			prompts: 2,
			waiting: 1,
			answer_ms: 4000,
			rules_version: "rules-1",
			sender: ALICE,
		},
		expect.objectContaining({ idx: 2, number: null, surfaced: 0, answer: null, outcome: "reworked", answer_ms: null }),
	]);
	const found = await rows(
		"SELECT d.idx, x.position, x.finding, x.reviewer_model, x.writer_model, x.ruled_by, x.sided_with FROM decision_record_disputes x JOIN decision_records d ON d.id = x.decision ORDER BY x.position",
	);
	expect(found.results).toEqual([
		{
			idx: 2,
			position: 1,
			finding: 1,
			reviewer_model: "gpt-6.2-astra",
			writer_model: "claude-sonnet-5-5",
			ruled_by: "maintainer",
			sided_with: "writer",
		},
		expect.objectContaining({ position: 2, finding: 2, sided_with: "reviewer" }),
	]);
	const [entry] = await logged();
	expect(entry?.body).toBe(JSON.stringify({ decisions: [decision(), settled] }));

	// The sweep's index of which repositories each post names derives it too, rather than skipping it.
	await sweep();
	expect((await env.DB.prepare("SELECT stream FROM raw_skipped").all()).results).toEqual([]);
	expect((await env.DB.prepare("SELECT count(*) AS n FROM posts_named").first<{ n: number }>())?.n).toBeGreaterThan(0);
});

test("a resend by its sender replaces the decision and its disputes, and counts once", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const first = decision({ number: null, category: "review-dispute", disputes: [dispute(1, "writer")] });
	expect((await post(alice, { decisions: [first] })).status).toBe(200);
	// The PR opened afterwards, the maintainer's answer arrived, and the dispute was ruled the other way.
	const later = { ...first, number: 9, outcome: "reverted" as const, disputes: [dispute(1, "reviewer")] };
	expect((await post(alice, { decisions: [later] })).status).toBe(200);
	const { results } = await rows("SELECT number, outcome FROM decision_records");
	expect(results).toEqual([{ number: 9, outcome: "reverted" }]);
	const found = await rows("SELECT sided_with FROM decision_record_disputes");
	expect(found.results).toEqual([{ sided_with: "reviewer" }]);

	// The same index in another session, or another harness's session of the same ID, is a decision of its own.
	const other = decision({ session: "s-2" });
	const harness = decision({ actor: { ...decision().actor, harness: "codex" } });
	expect((await post(alice, { decisions: [other, harness] })).status).toBe(200);
	expect((await rows("SELECT count(*) AS n FROM decision_records")).results).toEqual([{ n: 3 }]);
});

test("an asked and an unasked decision of one index are two rows, each replaced only by its own resend", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const unasked = (title: string) => {
		// A post without the fields nothing produces, as the sender will send once every Worker takes it.
		const {
			outcome: _,
			disputes: __,
			...rest
		} = decision({
			title,
			surfaced: false,
			recommended: null,
			picked: null,
			answer: null,
			load: { prompts: 0, waiting: 0, answerMs: null },
		});
		return rest;
	};
	expect(await (await post(alice, { decisions: [decision(), unasked("Unasked")] })).json()).toEqual({
		decisions: 2,
		refused: [],
	});
	expect((await post(alice, { decisions: [unasked("Unasked, resent")] })).status).toBe(200);
	const read = () => rows("SELECT surfaced, idx, title, outcome FROM decision_records ORDER BY surfaced");
	const expected = [
		{ surfaced: 0, idx: 1, title: "Unasked, resent", outcome: null },
		{ surfaced: 1, idx: 1, title: "Ship the plan as one quest", outcome: null },
	];
	expect((await read()).results).toEqual(expected);
	expect((await post(alice, { decisions: [decision({ title: "Asked, resent" })] })).status).toBe(200);
	expect((await read()).results).toEqual([expected[0], { ...expected[1], title: "Asked, resent" }]);
});

test("only members of a repository's account post its decisions, and none of the rest is logged", async () => {
	const bob = await issue(BOB, "host", NOW);
	const secret = decision({ title: "Only a member's title", repository: "kixel-ai/other" });
	// Bob does not belong to kixel-ai, so the whole post is a 404, as for a repository not indexed.
	expect((await post(bob, { decisions: [secret] })).status).toBe(404);
	expect((await post(bob, { decisions: [decision({ title: "Kept" }), secret] })).status).toBe(404);
	expect(await logged()).toHaveLength(0);
	expect((await rows("SELECT count(*) AS n FROM decision_records")).results).toEqual([{ n: 0 }]);
	expect([...(await stored("log/")).values()].some((text) => text.includes(secret.title))).toBe(false);
	// His own account's repository takes his decision.
	const kept = decision({ title: "Kept" });
	expect(await (await post(bob, { decisions: [kept] })).json()).toEqual({ decisions: 1, refused: [] });
	const [entry] = await logged();
	expect(entry?.body).toBe(JSON.stringify({ decisions: [kept] }));
	expect(Object.keys(entry?.context.repositories ?? {})).toEqual(["moq-dev/example"]);
});

test("only the first sender replaces a decision; another person's resend is refused and not logged", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bob = await issue(BOB, "host", NOW);
	expect((await post(alice, { decisions: [decision()] })).status).toBe(200);
	github.repos.get(EXAMPLE)?.writers?.add("bob");
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
	const taken = await post(bob, { decisions: [decision({ title: "Bob's take", answer: "override" })] });
	expect(await taken.json()).toEqual({
		decisions: 0,
		refused: ["decision moq-dev/example claude s-1#1: another person sent it, so only they replace it"],
	});
	expect(await logged()).toHaveLength(1);
	expect((await rows("SELECT title, answer, sender FROM decision_records")).results).toEqual([
		{ title: "Ship the plan as one quest", answer: "agreed", sender: ALICE },
	]);
	// His own decision in the same post is kept beside it.
	const both = await post(bob, { decisions: [decision({ title: "Bob's take" }), decision({ session: "s-2" })] });
	expect(await both.json()).toMatchObject({ decisions: 1, refused: [expect.stringContaining("s-1#1")] });
});

test("a log entry another sender wrote over a decision derives nothing, so a rebuild keeps the first", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const first = decision({ category: "review-dispute", disputes: [dispute(1, "writer")] });
	expect((await post(alice, { decisions: [first] })).status).toBe(200);
	// An entry the Worker would never append, as a rebuild of an older log or a bug could hand it.
	const stolen = decision({
		title: "Stolen",
		category: "review-dispute",
		disputes: [dispute(1, "reviewer"), dispute(2, "reviewer")],
	});
	const { key } = await records.replayPosts(env);
	const entry: raw.Entry = {
		kind: "decision-records",
		at: NOW + 1,
		context: { sender: BOB, repositories: { "moq-dev/example": EXAMPLE } },
		body: JSON.stringify({ decisions: [stolen] }),
	};
	expect(await raw.append(env, records.POSTS, entry, key)).not.toBeNull();
	await records.replayPosts(env);
	await records.derived(env, [EXAMPLE]);
	expect((await rows("SELECT title, sender FROM decision_records")).results).toEqual([
		{ title: "Ship the plan as one quest", sender: ALICE },
	]);
	expect((await rows("SELECT sided_with, sender FROM decision_record_disputes")).results).toEqual([
		{ sided_with: "writer", sender: ALICE },
	]);
});

test("a malformed or repeated decision refuses the whole post, and an empty post stores nothing", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const bad = await post(alice, { decisions: [decision(), decision({ index: 2, category: "vibes" as never })] });
	expect(bad.status).toBe(400);
	expect((await post(alice, { decisions: [decision(), decision()] })).status).toBe(400);
	expect((await post(alice, { decisions: [decision({ category: "review-dispute" })] })).status).toBe(400);
	expect((await post("nobody", { decisions: [decision()] })).status).toBe(401);
	expect(await (await post(alice, { decisions: [] })).json()).toEqual({ decisions: 0, refused: [] });
	expect(await logged()).toHaveLength(0);
});

test("a long session name is stored once however many disputes follow it", async () => {
	const alice = await issue(ALICE, "host", NOW);
	const session = "s".repeat(100_000);
	const disputes = Array.from({ length: 1000 }, (_, i) => dispute(i + 1, "writer"));
	const sent = await post(alice, { decisions: [decision({ session, category: "review-dispute", disputes })] });
	expect(sent.status).toBe(200);
	expect((await rows("SELECT count(*) AS n FROM decision_record_disputes")).results).toEqual([{ n: 1000 }]);
	expect((await rows("SELECT length(session) AS n FROM decision_records")).results).toEqual([{ n: 100_000 }]);
});
