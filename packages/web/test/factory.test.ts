import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import type { LowPath } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as coverage from "../src/coverage";
import * as factory from "../src/factory";
import * as fanout from "../src/fanout";
import * as metrics from "../src/metrics";
import * as overview from "../src/overview";
import * as records from "../src/records";
import { type LocalReview, localReviews } from "../src/review";
import { type BreakageRecord, type SessionRecord, type SessionWait, WAIT_KINDS } from "../src/schema";
import type { Query } from "../src/store";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { behindTheLog, expectRebuilt, resetRaw, viewsOf } from "./raw";
import { elapse } from "./runs";

const EXAMPLE = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, EXAMPLE);
const OTHER = 101;
const INSTALLATION = 7;
const ALICE = 1;
const BOB = 2;
const TREE = { "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
const NOW = Date.parse("2030-03-04T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const WEEK: factory.Scope = { days: 7, repository: null };
let github: FakeGitHub;
let deliveries = 0;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `factory-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A session of `cost` on `pulls`, from `start` for an hour, changed by `fields`. */
function session(id: string, start: number, fields: Partial<SessionRecord> = {}): SessionRecord {
	const cost = fields.cost ?? 1;
	return {
		harness: "claude",
		session: id,
		parent: null,
		repository: "moq-dev/example",
		branch: null,
		quest: null,
		pulls: [1],
		role: "implementing",
		models: [
			{
				model: "claude-opus-5-5",
				effort: "high",
				input: 100,
				cacheWrite: 10,
				cacheRead: 1000,
				output: 50,
				cost,
				complete: true,
			},
		],
		cost,
		complete: true,
		start: iso(start),
		end: iso(start + 60 * 60 * 1000),
		waits: [],

		gated: null,
		shell: null,
		...fields,
	};
}

async function upload(records_: SessionRecord[], breakages: BreakageRecord[] = []): Promise<void> {
	const token = await issue(ALICE, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({ records: records_, breakages }),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(res.status).toBe(200);
}

/** A closed PR as the index records one, merged at `closed` unless `merged` says not. */
async function closed(
	repository: number,
	number: number,
	closedAt: number,
	fields: {
		merged?: boolean;
		tier?: string | null;
		/** The low paths it merged on its own under. */
		mergedLow?: string | null;
		paths?: string[] | null;
		/** Whether it adds to plans; by default whether its paths are read. */
		plansAdded?: boolean | null;
		reviewers?: LocalReview[] | null;
		queued?: number;
	} = {},
): Promise<void> {
	const name = repository === EXAMPLE ? "example" : "other";
	// Rows of the views written here, which no log holds.
	behindTheLog();
	await viewsOf(repository)
		.prepare(
			`INSERT INTO closed_pulls (repository_id, number, title, url, author, base, head_ref, head_sha, created_at,
			closed_at, merged_at, merge_sha, tier, reason, size, reviews, queued_ms, reverts, reverted_commits,
			merged_class, summary, paths, reviewers, plans_added)
		VALUES (?1, ?2, ?3, ?4, 'alice', 'main', ?5, ?6, ?7, ?7, ?8, NULL, ?9, 'why', NULL, '[]', ?10, '[]', '[]', ?11,
			?12, ?13, ?14, ?15)`,
		)
		.bind(
			repository,
			number,
			`PR ${number}`,
			`https://github.com/moq-dev/${name}/pull/${number}`,
			`branch-${number}`,
			number.toString(16).padStart(40, "c"),
			closedAt,
			fields.merged === false ? null : closedAt,
			fields.tier === undefined ? "low" : fields.tier,
			fields.queued ?? 0,
			fields.mergedLow ?? null,
			`What #${number} does.`,
			fields.paths === undefined ? JSON.stringify(["src/a.ts"]) : fields.paths && JSON.stringify(fields.paths),
			fields.reviewers === undefined ? "[]" : fields.reviewers && JSON.stringify(fields.reviewers),
			fields.plansAdded === undefined
				? fields.paths === null
					? null
					: 0
				: fields.plansAdded === null
					? null
					: Number(fields.plansAdded),
		)
		.run();
}

/** A finished run attempt of `ms` testing `pulls`, or none, as a push to the default branch does. */
async function run(id: number, startedAt: number, ms: number, pulls: number[], conclusion = "success"): Promise<void> {
	// Rows of the views written here, which no log holds.
	behindTheLog();
	await viewsOf(EXAMPLE).batch([
		viewsOf(EXAMPLE)
			.prepare(
				`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion, started_at,
				runner_ms, jobs, on_default) VALUES (?, ?, 1, 'ci', ?, NULL, ?, ?, ?, ?, '[]', 0)`,
			)
			.bind(EXAMPLE, id, pulls.length > 0 ? "pull_request" : "push", `h${id}`, conclusion, startedAt, ms),
		...pulls.map((n) =>
			viewsOf(EXAMPLE)
				.prepare("INSERT INTO run_pulls (repository_id, id, number) VALUES (?, ?, ?)")
				.bind(EXAMPLE, id, n),
		),
	]);
}

/** Has the index of `repository` have read each source since `since` alone, or `spans` in place of it. */
async function indexed(
	repository: number,
	since: number | null,
	spans: { since: number; until: number | null }[] = [],
): Promise<void> {
	const db = fanout.index(env, repository);
	const all = [...(since === null ? [] : [{ since, until: null }]), ...spans];
	await db.batch([
		db.prepare("DELETE FROM coverage"),
		...coverage.SOURCES.flatMap((source) =>
			all.map((span) =>
				db.prepare("INSERT INTO coverage (source, since, until) VALUES (?, ?, ?)").bind(source, span.since, span.until),
			),
		),
	]);
}

/** Lists `docs/` as a low path in the repository's risk file, as the index read it. */
async function docsLow(repository: number, extra: LowPath[] = []): Promise<void> {
	const rules = {
		sha: "f".repeat(40),
		high: [{ pattern: "docs/secret/", reason: "keys" }],
		low: [{ pattern: "docs/", reason: "prose" }, ...extra],
		problems: [],
	};
	await env.DB.prepare("UPDATE repositories SET risk = ? WHERE id = ?").bind(JSON.stringify(rules), repository).run();
}

/** The PRs a number opens, by their amounts. */
function opened(report: factory.Report, set: string): factory.Line[] {
	const found = report.sets.get(set);
	if (!found) throw new Error(`no set ${set}`);
	return found.lines;
}

function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) % 2 ** 31;
		return state / 2 ** 31;
	};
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
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"session_owners",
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
	await auth.join(env, { id: BOB, login: "bob" }, NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(OTHER, "moq-dev", "other", TREE);
	for (const repo of github.repos.values()) repo.maintainers.delete("bob");
	// The other repository sits under an installation of kixel-ai, which Bob does not belong to.
	github.memberships.set("kixel-ai/bob", "none");
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	github.installations.set(INSTALLATION + 1, { account: "kixel-ai", repositories: new Set([OTHER]), suspended: false });
	for (const id of [INSTALLATION, INSTALLATION + 1])
		await deliver("installation", { action: "created", installation: { id } });
	for (const id of [EXAMPLE, OTHER]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
	// Read from long before any period a test compares, unless a test says otherwise.
	for (const id of [EXAMPLE, OTHER]) await indexed(id, NOW - 365 * DAY);
	for (const login of ["alice", "bob"]) await new Browser().signIn(github, login);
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

test("each axis's total, in either period, equals the sum of the PRs behind it and what no PR holds", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	const next = random(88);
	const int = (n: number) => Math.floor(next() * n);
	const sessions: SessionRecord[] = [];
	for (let i = 0; i < 30; i++) {
		// Over both weeks, and some before either.
		const start = NOW - 1 - int(15 * DAY);
		const waits: SessionWait[] = WAIT_KINDS.filter(() => next() > 0.5).map((kind) => ({
			kind,
			start: iso(start + 60_000),
			end: iso(start + 60_000 + int(30 * 60_000)),
			until: null,
		}));
		sessions.push(
			session(`s${i}`, start, {
				// Some sessions hold no PR.
				pulls: [...new Set(Array.from({ length: int(3) }, () => 1 + int(4)))],
				cost: int(1000) / 100,
				// Some advise a stuck agent, which the page also totals apart.
				role: next() > 0.7 ? "advising" : "implementing",
				waits,
			}),
		);
	}
	await upload(sessions);
	for (const n of [1, 2, 3, 4]) await closed(EXAMPLE, n, NOW - int(14 * DAY), { queued: int(60_000) });
	await run(10, NOW - DAY, 600_000, [1, 2]);
	await run(11, NOW - 9 * DAY, 300_000, [3]);
	// A push run tests no PR.
	await run(12, NOW - 2 * DAY, 120_000, []);

	const report = await factory.report(env, ALICE, WEEK, NOW);
	expect(report.advising.map((row) => row.id)).toEqual(["advising-price", "advising-sessions"]);
	for (const row of [...report.cost, ...report.advising, ...report.time])
		for (const count of [row.now, row.before]) {
			const lines = opened(report, count.set);
			expect(
				lines.reduce((sum, l) => sum + l.amount, 0),
				`${row.label} ${count.set}`,
			).toBeCloseTo(count.amount, 6);
		}
	// The same price, summed here from what was sent, PR by PR.
	const week = (s: SessionRecord) => Date.parse(s.start) >= NOW - 7 * DAY;
	const price = report.cost.find((row) => row.label.startsWith("Price"));
	expect(price?.now.amount).toBeCloseTo(
		sessions.filter(week).reduce((sum, s) => sum + s.cost, 0),
		6,
	);
	for (const l of opened(report, price?.now.set ?? "")) {
		const want =
			l.number === null
				? sessions.filter((s) => week(s) && s.pulls.length === 0).reduce((sum, s) => sum + s.cost, 0)
				: sessions
						.filter((s) => week(s) && s.pulls.includes(l.number ?? 0))
						.reduce((sum, s) => sum + s.cost / s.pulls.length, 0);
		expect(l.amount, l.title).toBeCloseTo(want, 6);
	}
	const advised = sessions.filter((s) => week(s) && s.role === "advising");
	expect(advised.length).toBeGreaterThan(0);
	expect(report.advising[0]?.now.amount).toBeCloseTo(
		advised.reduce((sum, s) => sum + s.cost, 0),
		6,
	);
	expect(report.advising[1]?.now.amount).toBe(advised.length);
	const runner = report.cost.find((row) => row.label === "CI runner time");
	expect(opened(report, runner?.now.set ?? "").map((l) => [l.title, l.amount])).toEqual([
		["moq-dev/example#1 PR 1", 300_000],
		["moq-dev/example#2 PR 2", 300_000],
		["Not tied to a PR", 120_000],
	]);
	expect(runner?.before.amount).toBe(300_000);
	// Time is ranked, most first.
	const ranked = report.time.map((row) => row.now.amount);
	expect(ranked).toEqual([...ranked].sort((a, b) => b - a));
});

test("a first culprit with nothing merged the period before is flagged without a rate to compare", async () => {
	await docsLow(EXAMPLE);
	await closed(EXAMPLE, 7, NOW - DAY, { tier: "low", paths: ["docs/a.md"] });
	await upload(
		[],
		[
			{
				repository: "moq-dev/example",
				culprit: { number: 7, merged: iso(NOW - DAY), tier: "low", size: null, writers: [], reviewers: [] },
				fix: 9,
				incident: null,
				found: "customer",
				at: iso(NOW - 60 * 60 * 1000),
			},
		],
	);
	const html = main(await (await signedIn("alice")).page("/factory"));
	expect(html).toMatch(
		/id="anomalies"[\s\S]*Culprits: <a [^>]*>1 of 1 \(100%\)<\/a> merged, with no merges the period before/,
	);
	expect(html).not.toContain("The culprit rate rose:");
	// So is its low path, there and on the home page, without claiming its breakage rose.
	expect(html).toMatch(/First culprits for low path[\s\S]*: 1 of 1 \(100%\), with none merged the period before\./);
	expect(html).toContain("It broke with nothing it covers merged the period before. Return it to a tap?");
	expect(html).not.toContain("Breakage rose");
	expect(html).not.toContain("Its breakage rose");
	const home = main(await (await signedIn("alice")).page("/"));
	expect(home).toContain("low changes under <code>docs/</code> broke</a>");
	expect(home).toContain("with none merged the week before to compare.");
});

test("a week the index read whole before a repository's first merged PR compares against zero", async () => {
	// Read for a month, with nothing merged until yesterday.
	await indexed(EXAMPLE, NOW - 30 * DAY);
	await closed(EXAMPLE, 7, NOW - DAY);
	const report = await factory.report(env, ALICE, WEEK, NOW);
	expect(report.shipped.history).toBe(true);
	expect(report.shipped.before.amount).toBe(0);
	expect(report.guardrails.find((row) => row.label === "CI")?.before).toBe("none merged");
	const html = main(await (await signedIn("alice")).page("/factory"));
	expect(html).toMatch(/Merged PRs[\s\S]*▲ <\/span>new/);
	expect(html).not.toContain(coverage.NO_HISTORY);
});

test("the index's history of a repository begins when it starts indexing it", async () => {
	await indexed(EXAMPLE, null);
	await deliver("installation", { action: "created", installation: { id: INSTALLATION } });
	const { results } = await index().prepare(coverage.READ).all<coverage.Span>();
	expect(results.sort((a, b) => a.source.localeCompare(b.source))).toEqual(
		[...coverage.SOURCES].sort().map((source) => ({ source, since: NOW, until: null, unread: 0 })),
	);
	// Tracked again, it keeps the span it opened.
	vi.setSystemTime(NOW + DAY);
	await deliver("installation", { action: "created", installation: { id: INSTALLATION } });
	expect((await index().prepare(coverage.READ).all()).results).toHaveLength(coverage.SOURCES.length);
	expect((await factory.report(env, ALICE, WEEK, NOW + DAY)).shipped.history).toBe(false);
	expect((await factory.report(env, ALICE, WEEK, NOW + 14 * DAY)).shipped.history).toBe(true);

	// Another installation taking it over starts it again, since the index may have missed what happened between.
	vi.setSystemTime(NOW + 20 * DAY);
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set(), suspended: false });
	github.installations.set(INSTALLATION + 2, {
		account: "moq-dev",
		repositories: new Set([EXAMPLE]),
		suspended: false,
	});
	await deliver("installation", { action: "created", installation: { id: INSTALLATION + 2 } });
	expect((await index().prepare(coverage.READ).all<coverage.Span>()).results.map((s) => s.since)).toEqual(
		coverage.SOURCES.map(() => NOW + 20 * DAY),
	);
});

test("a run attempt the index failed to read leaves every period it spans without the history of runs", async () => {
	await indexed(EXAMPLE, NOW - 30 * DAY);
	const days = (n: 1 | 7, at = NOW) => factory.report(env, ALICE, { days: n, repository: null }, at);
	// Given up on, from its start the day before yesterday until GitHub last updated it yesterday.
	await index()
		.prepare(
			`INSERT INTO run_unread (run_id, attempt, branch, workflow, main, error, given_up_at, status, conclusion, updated_at,
			started_at) VALUES (5, 1, 'main', 'ci', 1, 'GitHub failed', ?, 'completed', 'failure', ?, ?)`,
		)
		.bind(NOW - 1, iso(NOW - 23 * 60 * 60 * 1000), iso(NOW - 25 * 60 * 60 * 1000))
		.run();
	const day = await days(1);
	expect(day.shipped.history).toBe(true);
	expect(day.broke.history).toBe(false);
	expect(day.cost.find((row) => row.id === "runner")?.history).toBe(false);
	expect(day.cost.find((row) => row.id === "price")?.history).toBe(true);
	// The week before ended before it began.
	expect((await days(7)).broke.history).toBe(true);
	// With no start known, it reaches back as far as a run can last.
	await index().prepare("UPDATE run_unread SET started_at = NULL").run();
	expect((await days(7)).broke.history).toBe(false);

	// A read failing still spans from its attempt's start, as last seen, to its first failure.
	await index().prepare("DELETE FROM run_unread").run();
	const known = {
		branch: "main",
		workflow: "ci",
		seen: { status: "completed", conclusion: null, updated: "", started: iso(NOW - 4 * DAY) },
	};
	await index()
		.prepare("INSERT INTO run_reads (key, read, due, failed_at, known) VALUES ('k', '{}', ?, ?, ?)")
		.bind(NOW + DAY, NOW - 3 * DAY, JSON.stringify(known))
		.run();
	expect((await days(7)).broke.history).toBe(true);
	expect((await days(7, NOW + 5 * DAY)).broke.history).toBe(false);
	// With nothing learnt by its own requests, the start the run that named it gave still bounds it.
	await index()
		.prepare("UPDATE run_reads SET known = NULL, read = ?")
		.bind(JSON.stringify({ kind: "run", id: 5, attempt: 1, known }))
		.run();
	expect((await days(7)).broke.history).toBe(true);
	// Parked once given up on the default branch, it spans only as listed unread, from its start to its last update.
	await index()
		.prepare("UPDATE run_reads SET read = ?, parked = 1")
		.bind(JSON.stringify({ kind: "run", id: 5, attempt: 1 }))
		.run();
	await index()
		.prepare(
			`INSERT INTO run_unread (run_id, attempt, branch, workflow, main, error, given_up_at, status, conclusion, updated_at,
			started_at) VALUES (5, 1, 'main', 'ci', 1, 'GitHub failed', ?, 'completed', 'failure', ?, ?)`,
		)
		.bind(NOW - 2 * DAY, iso(NOW - 3 * DAY), iso(NOW - 4 * DAY))
		.run();
	expect((await days(7)).broke.history).toBe(true);
});

test("a period after a lone backfilled row, which the index never read, has no history to compare", async () => {
	await docsLow(EXAMPLE);
	// The index began reading three days ago; a session and a PR from ten days ago arrived as backfills.
	await indexed(EXAMPLE, NOW - 3 * DAY);
	await closed(EXAMPLE, 3, NOW - 10 * DAY, { paths: ["docs/old.md"] });
	await upload([session("old", NOW - 10 * DAY, { pulls: [3] }), session("new", NOW - DAY, { pulls: [7] })]);
	await closed(EXAMPLE, 7, NOW - DAY, { paths: ["docs/a.md"] });
	await upload(
		[],
		[
			{
				repository: "moq-dev/example",
				culprit: { number: 7, merged: iso(NOW - DAY), tier: "low", size: null, writers: [], reviewers: [] },
				fix: 9,
				incident: null,
				found: "customer",
				at: iso(NOW - 60 * 60 * 1000),
			},
		],
	);
	const report = await factory.report(env, ALICE, WEEK, NOW);
	expect(report.shipped.history).toBe(false);
	expect(report.shipped.culpritHistory).toBe(false);
	expect(report.broke.history).toBe(false);
	expect(report.cost.every((row) => !row.history)).toBe(true);
	// The culprit's rate goes amber, not red, and names no rise.
	const ci = report.guardrails.find((row) => row.label === "CI");
	expect(ci).toMatchObject({ before: coverage.NO_HISTORY, tone: "warning" });
	expect(report.tiers.find((row) => row.tier === "low")).toMatchObject({
		before: coverage.NO_HISTORY,
		tone: "warning",
	});
	const docs = report.low.find((row) => row.pattern === "docs/");
	expect(docs).toMatchObject({ before: coverage.NO_HISTORY, flagged: false, first: false, tone: "warning" });
	expect(await factory.flagged(env, ALICE, 7, NOW)).toEqual([]);
	const pulse = await overview.pulse(env, ALICE, NOW);
	expect(pulse.week.history).toEqual({ pulls: false, runs: false, posts: false });
	// The day before is held whole.
	expect(pulse.day.history).toEqual({ pulls: true, runs: true, posts: true });

	const html = main(await (await signedIn("alice")).page("/factory"));
	expect(html).toContain(coverage.NO_HISTORY);
	expect(html).not.toMatch(/>(▲ |▼ )?<\/span>new</);
	expect(html).not.toMatch(/[+−]\d+%|<1%/);
	expect(html).not.toContain('id="anomalies"');
	expect(html).not.toContain("before 0");
	// Every low path of the repository with no history says so, rather than that nothing merged; another repository's
	// built-in one has history of its own.
	const example = report.low.filter((row) => row.repository === "moq-dev/example");
	expect(example.map((row) => row.before)).toEqual([coverage.NO_HISTORY, coverage.NO_HISTORY]);

	// A backfill recorded as read whole, up to where the index's own reading began, gives the week its history.
	await indexed(EXAMPLE, NOW - 3 * DAY, [{ since: NOW - 20 * DAY, until: NOW - 3 * DAY }]);
	const filled = await factory.report(env, ALICE, WEEK, NOW);
	expect(filled.shipped.history).toBe(true);
	expect(filled.low.find((row) => row.pattern === "docs/")).toMatchObject({ flagged: true, before: "0 of 1 (0%)" });
	// One repository with no history leaves the period across both without it.
	await indexed(OTHER, NOW - DAY);
	expect((await factory.report(env, ALICE, WEEK, NOW)).shipped.history).toBe(false);
	expect(
		(await factory.report(env, ALICE, { days: 7, repository: { id: EXAMPLE, name: "moq-dev/example" } }, NOW)).shipped
			.history,
	).toBe(true);
});

test("a merged PR counts toward each low path that covers it, when the low paths cover all its paths", async () => {
	await docsLow(EXAMPLE, [{ pattern: "**/*.md", reason: "prose" }]);
	await closed(EXAMPLE, 1, NOW - DAY, { paths: ["docs/a.md"] });
	await closed(EXAMPLE, 2, NOW - DAY, { paths: ["docs/b.txt"] });
	// A path no low path covers leaves it out of every one.
	await closed(EXAMPLE, 3, NOW - DAY, { paths: ["docs/c.md", "src/c.ts"] });
	// So does a path held high, though a low path names it.
	await closed(EXAMPLE, 4, NOW - DAY, { paths: ["docs/secret/d.md"] });
	// The built-in plans path counts in every repository.
	await closed(EXAMPLE, 5, NOW - DAY, { paths: ["quest/e.txt", "notes/e.md"] });
	// Its paths are unread, so no low path can be judged for them.
	await closed(EXAMPLE, 6, NOW - DAY, { paths: null });
	// A medium PR needed a pick whatever its paths, so it counts toward none.
	await closed(EXAMPLE, 7, NOW - DAY, { tier: "medium", paths: ["docs/f.md"] });
	// One adding to plans needed a pick whatever tier it recorded, so it counts toward none.
	await closed(EXAMPLE, 8, NOW - DAY, { paths: ["quest/g.md"], plansAdded: true });
	// Whether one adds to plans is unread, so no low path can be judged for it either.
	await closed(EXAMPLE, 9, NOW - DAY, { paths: ["docs/h.md"], plansAdded: null });
	const report = await factory.report(env, ALICE, WEEK, NOW);
	const merged = (pattern: string) =>
		opened(report, report.low.find((c) => c.pattern === pattern)?.merged.set ?? "").map((l) => l.number);
	expect(merged("docs/")).toEqual([1, 2]);
	expect(merged("**/*.md")).toEqual([1, 5]);
	expect(merged("quest/")).toEqual([5]);
	expect(report.low.find((c) => c.pattern === "docs/")).toMatchObject({ also: ["**/*.md"], builtIn: false });
	expect(report.low.find((c) => c.pattern === "quest/")).toMatchObject({ builtIn: true, sha: null });
	expect(report.unread.amount).toBe(2);
});

test("a breakage shows under its culprit's tier and low paths, and a low path whose culprits rose is flagged", async () => {
	await docsLow(EXAMPLE);
	const seat = { seat: "Codex, gpt-6.1-sol, high effort", shadow: false, findings: 0, fixed: 0, refuted: 0 };
	const reviewers = [{ ...seat, rounds: 1, score: 9, rationale: "Fine." }];
	await closed(EXAMPLE, 7, NOW - DAY, { tier: "low", paths: ["docs/a.md"], reviewers });
	await closed(EXAMPLE, 8, NOW - DAY, { tier: "high", paths: ["src/x.ts"] });
	// The week before, a docs PR broke nothing.
	await closed(EXAMPLE, 6, NOW - 8 * DAY, { tier: "low", paths: ["docs/b.md"], mergedLow: "docs/" });
	await upload(
		[],
		[
			{
				repository: "moq-dev/example",
				culprit: { number: 7, merged: iso(NOW - DAY), tier: "low", size: null, writers: [], reviewers: [] },
				fix: 9,
				incident: null,
				found: "customer",
				at: iso(NOW - 60 * 60 * 1000),
			},
		],
	);
	const report = await factory.report(env, ALICE, WEEK, NOW);
	const [broke] = report.broke.rows;
	expect(broke).toMatchObject({ culprit: 7, tier: "low", found: "customer", merged: NOW - DAY });
	expect(broke && report.broke.low.get(broke)).toBe("docs/");
	const low = report.tiers.find((row) => row.label === "Low risk");
	expect([low?.merged.value, low?.culprits.value, low?.culprits.amount, low?.before]).toEqual([
		"1",
		"1 of 1 (100%)",
		1,
		"0 of 1 (0%)",
	]);
	expect(report.tiers.find((row) => row.label === "High risk")?.rate).toBe("0 of 1 (0%)");
	const docs = report.low.find((row) => row.pattern === "docs/");
	expect(docs).toMatchObject({
		pattern: "docs/",
		rate: "1 of 1 (100%)",
		before: "0 of 1 (0%)",
		flagged: true,
		sha: "f".repeat(40),
	});
	expect(opened(report, docs?.culprits.set ?? "").map((l) => l.number)).toEqual([7]);
	expect(opened(report, `before:${docs?.own.set}`).map((l) => l.number)).toEqual([6]);

	const html = await (await signedIn("alice")).page("/factory");
	expect(html).toContain("found by a customer</span>");
	expect(html).toContain("low docs/</span>");
	expect(html).toContain("23h 0m after it merged");
	expect(html).toContain('id="anomalies"');
	expect(html).toContain("1 of 1 (100%) now, 0 of 1 (0%) before.");
	expect(html).toContain("The culprit rate rose:");
	expect(html).toContain("Its breakage rose. Return it to a tap?");
	// Bob can read the repository but does not maintain it, so he is shown the flag and not the button.
	expect(await (await signedIn("bob")).page("/factory")).toContain("Its breakage rose; a maintainer can return it");
	// Its drill-down lists it as the page does, finder, low paths, and fix included.
	const list = await (await signedIn("alice")).page(`/factory/pulls?days=7&until=${NOW}&set=${report.broke.count.set}`);
	for (const shown of [
		"found by a customer</span>",
		"low docs/</span>",
		"23h 0m after it merged",
		'href="/example/9">#9</a>',
	])
		expect(list).toContain(shown);
	// Its culprit's reviewers and their scores show in the drill-down only, as the page keeps lists short.
	expect(list).toMatch(/>9\/10</);
	expect(html).not.toMatch(/>9\/10</);
	// So does who wrote it, as every other drill-down line shows.
	expect(list).toContain("No writing session recorded");

	// A rate that fell is not flagged.
	behindTheLog();
	await closed(EXAMPLE, 5, NOW - 9 * DAY, { tier: "low", paths: ["docs/c.md"] });
	await viewsOf(EXAMPLE)
		.prepare(
			`INSERT INTO breakages (repository_id, key, culprit, fix, incident, found, culprit_record, at, sender, received_at)
		VALUES (?, 'pull:5:6', 5, 6, NULL, 'person', NULL, ?, 1, ?)`,
		)
		.bind(EXAMPLE, NOW - 8 * DAY, NOW)
		.run();
	await closed(EXAMPLE, 11, NOW - DAY, { tier: "low", paths: ["docs/d.md"] });
	expect((await factory.report(env, ALICE, WEEK, NOW)).low.find((row) => row.pattern === "docs/")).toMatchObject({
		rate: "1 of 2 (50%)",
		before: "1 of 2 (50%)",
		flagged: false,
	});
});

test("the home page's numbers and flagged low paths are the factory page's, for the day and the week", async () => {
	// It writes closed PRs, breakages, and runs itself, after the repository's log began.
	behindTheLog();
	const seen = { flagged: 0, culprits: 0, incomplete: 0, broke: 0, history: 0, none: 0 };
	for (const seed of [3, 17, 42, 99]) {
		for (const id of [EXAMPLE, OTHER])
			await viewsOf(id).batch(
				[
					"closed_pulls",
					"breakages",
					"runs",
					"session_records",
					"session_pulls",
					"session_models",
					"session_times",
				].map((t) => viewsOf(id).prepare(`DELETE FROM ${t}`)),
			);
		const next = random(seed);
		const int = (n: number) => Math.floor(next() * n);
		// Each repository read from some time in the last three weeks, so some periods before have no history.
		for (const id of [EXAMPLE, OTHER]) await indexed(id, NOW - int(21 * DAY));
		await docsLow(EXAMPLE);
		const at = () => NOW - 1 - int(15 * DAY);
		for (let n = 1; n <= 40; n++) {
			const docs = next() > 0.5;
			await closed(n % 3 === 0 ? OTHER : EXAMPLE, n, at(), {
				merged: next() > 0.2,
				// Mostly low, which alone counts toward a low path.
				tier: ["low", "low", "low", "medium", "high", null][int(6)],
				paths: docs ? [`docs/${n}.md`] : next() > 0.9 ? null : [`src/${n}.ts`],
				mergedLow: docs && next() > 0.5 ? "docs/" : null,
			});
		}
		for (let i = 0; i < 12; i++)
			await viewsOf(EXAMPLE)
				.prepare(
					`INSERT INTO breakages (repository_id, key, culprit, fix, incident, found, culprit_record, at, sender, received_at)
				VALUES (?, ?, ?, NULL, NULL, 'person', NULL, ?, 1, ?)`,
				)
				.bind(EXAMPLE, `b${i}`, 1 + int(40), at(), NOW)
				.run();
		// Every other way a breakage is found: a merged PR reverting another, and a red run on the default branch,
		// some on a PR's merge.
		for (let i = 0; i < 6; i++)
			await viewsOf(EXAMPLE)
				.prepare("UPDATE closed_pulls SET reverts = ? WHERE repository_id = ? AND number = ?")
				.bind(JSON.stringify([1 + int(40)]), EXAMPLE, 1 + int(40))
				.run();
		// Each failed run after a pass starts a break.
		for (let i = 0; i < 8; i++) {
			const sha = `red-${i}`;
			const failed = next() > 0.5;
			await viewsOf(EXAMPLE)
				.prepare(
					`INSERT INTO runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion, started_at,
					runner_ms, jobs, on_default) VALUES (?, ?, 1, 'ci', 'push', 'main', ?, ?, ?, 0, ?, 1)`,
				)
				.bind(
					EXAMPLE,
					900 + i,
					sha,
					failed ? "failure" : "success",
					at(),
					JSON.stringify(failed ? [{ conclusion: "failure", failed: true }] : []),
				)
				.run();
			if (next() > 0.5)
				await viewsOf(EXAMPLE)
					.prepare("UPDATE closed_pulls SET merge_sha = ? WHERE repository_id = ? AND number = ?")
					.bind(sha, EXAMPLE, 1 + int(40))
					.run();
		}
		await upload(
			Array.from({ length: 20 }, (_, i) =>
				session(`p${seed}-${i}`, at(), { cost: int(1000) / 100, complete: next() > 0.1, pulls: [] }),
			),
		);

		const pulse = await overview.pulse(env, ALICE, NOW);
		for (const [days, period] of [
			[1, pulse.day],
			[7, pulse.week],
		] as const) {
			const report = await factory.report(env, ALICE, { days, repository: null }, NOW);
			const price = report.cost.find((row) => row.label.startsWith("Price"));
			const why = `seed ${seed}, ${days}d`;
			expect(period.merged, why).toBe(report.shipped.count.amount);
			expect(period.mergedBefore, why).toBe(report.shipped.before.amount);
			expect(period.broke, why).toBe(report.broke.count.amount);
			expect(period.brokeBefore, why).toBe(report.broke.before.amount);
			expect(period.culprits, why).toBe(report.tiers.reduce((sum, t) => sum + t.culprits.amount, 0));
			expect(period.spend, why).toBeCloseTo(price?.now.amount ?? Number.NaN, 6);
			expect(period.spendBefore, why).toBeCloseTo(price?.before.amount ?? Number.NaN, 6);
			expect(period.complete, why).toBe(!price?.now.value.startsWith("at least"));
			expect(period.completeBefore, why).toBe(!price?.before.value.startsWith("at least"));
			expect(price?.exact, why).toBe(period.complete && period.completeBefore);
			expect(period.history.pulls, why).toBe(report.shipped.history);
			expect(coverage.has(period.history, coverage.SOURCES), why).toBe(report.broke.history);
			expect(period.history.posts, why).toBe(price?.history);
			seen[report.shipped.history ? "history" : "none"] += 1;
			const flagged = report.low
				.filter((c) => c.flagged)
				.map(({ repository, pattern, rate, before, first }) => ({ repository, name: pattern, rate, before, first }));
			expect(await factory.flagged(env, ALICE, days, NOW), why).toEqual(flagged);
			seen.flagged += flagged.length;
			seen.culprits += period.culprits;
			seen.incomplete += period.complete ? 0 : 1;
			seen.broke += period.broke;
		}
	}
	// The seeds reach every case the comparison is about, so it is not vacuous.
	expect(
		Object.values(seen).every((n) => n > 0),
		JSON.stringify(seen),
	).toBe(true);
});

test("a guardrail with no catches shows its cost and a zero, never a blank", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	const seat = (fixed: number): LocalReview[] => [
		{ seat: "Codex, gpt-6.1-sol, high effort", shadow: false, findings: fixed, fixed, refuted: 0 },
		{ seat: "Codex, gpt-6.1-sol, medium effort", shadow: true, findings: 3, fixed: 3, refuted: 0 },
	];
	await closed(EXAMPLE, 1, NOW - DAY, { reviewers: seat(0) });
	await closed(EXAMPLE, 2, NOW - DAY, { reviewers: [] });
	await closed(EXAMPLE, 3, NOW - DAY, { merged: false });
	await upload([
		session("review", NOW - 2 * DAY, { pulls: [1], role: "reviewing", cost: 2.5 }),
		session("write", NOW - 2 * DAY, { pulls: [1], cost: 1 }),
	]);
	// A run on PR 1 took ten minutes and passed.
	await run(20, NOW - DAY, 600_000, [1]);
	const report = await factory.report(env, ALICE, WEEK, NOW);
	const rows = Object.fromEntries(
		report.guardrails.map((row) => [row.label, [row.pulls.value, row.cost.value, row.caught.value, row.none]]),
	);
	expect(rows).toEqual({
		"Online reviewer only": ["1", "$0.00", "0", true],
		"One local review": ["1", "$2.50", "0", true],
		"Two or more local reviews": ["0", "$0.00", "0", true],
		CI: ["2", "10m", "0", true],
		Tap: ["0", "0 taps", "0", true],
	});

	// A later round's fixes, a failed run, and a Delete each catch something. A Merge tap that a push undid costs a
	// tap, but did not land PR 1.
	const tap = (number: number, action: string, head: string) =>
		index()
			.prepare("INSERT INTO taps (repository_id, number, action, head, github_id, at) VALUES (?, ?, ?, ?, ?, ?)")
			.bind(EXAMPLE, number, action, head, ALICE, NOW - DAY);
	await viewsOf(EXAMPLE)
		.prepare("UPDATE closed_pulls SET reviewers = ? WHERE number = 1")
		.bind(JSON.stringify(seat(2)))
		.run();
	await index().batch([tap(3, "delete", "3".padStart(40, "c")), tap(1, "merge", "d".repeat(40))]);
	// A failure counts only before the PR merged, so one a minute after it does not.
	await run(21, NOW - DAY - 120_000, 60_000, [2], "failure");
	await run(22, NOW - DAY + 60_000, 0, [1], "failure");
	const after = await factory.report(env, ALICE, WEEK, NOW);
	const caught = Object.fromEntries(after.guardrails.map((row) => [row.label, [row.caught.value, row.cost.value]]));
	expect(caught).toMatchObject({ "One local review": ["2", "$2.50"], CI: ["1", "11m"], Tap: ["1", "2 taps"] });
	const outside = opened(after, "landed:outside").find((l) => l.number === 1)?.pull;
	expect(outside && factory.landed(outside)).toBe("landed by a pick outside the inbox");

	const html = await (await signedIn("alice")).page("/factory");
	expect(html).toContain("caught nothing");
	expect(html).not.toMatch(/<td[^>]*><\/td>/);
});

test("a kept trend set is read again once the person loses any repository it summed, even one no line names", async () => {
	behindTheLog();
	await closed(EXAMPLE, 1, NOW - DAY);
	// Only moq-dev/other's session no PR claims puts it in the trends, on the line that names no repository.
	await upload([
		session("e", NOW - DAY, { cost: 2 }),
		session("u", NOW - DAY, { repository: "moq-dev/other", pulls: [], cost: 7 }),
	]);
	const kept = new Map<string, string>();
	const keeping: Promise<void>[] = [];
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
		put: (key: string, res: Response) => {
			const put = (async () => void kept.set(key, await res.text()))();
			keeping.push(put);
			return put;
		},
	} as unknown as Cache);
	const alice = await signedIn("alice");
	await alice.page("/factory");
	await Promise.all(keeping);
	const unclaimed = `/factory/pulls?days=7&until=${NOW}&set=trend:agents`;
	expect(main(await alice.page(unclaimed))).toContain("$7.00");
	// A set the kept trends lack, as one a later load's chart drew, is read again rather than missing.
	const key = [...kept.keys()].find((k) => k.includes("/trends/")) ?? "";
	const whole = kept.get(key) ?? "{}";
	const trends = JSON.parse(whole) as { sets: { entries: [string, unknown][] } };
	trends.sets.entries = trends.sets.entries.filter(([id]) => id !== "trend:agents");
	kept.set(key, JSON.stringify(trends));
	expect(main(await alice.page(unclaimed))).toContain("$7.00");
	// The kept set, still summing $7.00, is what the access check must refuse.
	kept.set(key, whole);
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ? AND account_id = 355263551").bind(ALICE).run();
	const after = main(await alice.page(unclaimed));
	expect(after).toContain("moq-dev/example#1");
	expect(after).not.toContain("$7.00");
});

test("a person sees only the repositories they can read, and each number opens its PRs", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	await docsLow(OTHER);
	await closed(EXAMPLE, 1, NOW - DAY, {
		reviewers: localReviews(
			"## Review\n\nRewritten by `quest review` after each round.\n\n- Reviewer: Codex, gpt-6.1-sol, high effort\n- Score: 5/10, `Needs rework.`\n- Rounds: 3; findings 0: fixed 0, refuted 0, open 0\n",
		),
	});
	await closed(OTHER, 2, NOW - DAY, { paths: ["docs/x.md"], mergedLow: "docs/" });
	await upload(
		[session("o", NOW - DAY, { repository: "moq-dev/other", pulls: [2], cost: 4 })],
		[
			{
				repository: "moq-dev/other",
				culprit: { number: 2, merged: null, tier: null, size: null, writers: [], reviewers: [] },
				fix: 3,
				incident: null,
				found: "person",
				at: iso(NOW - 60_000),
			},
		],
	);
	const alice = await factory.report(env, ALICE, WEEK, NOW);
	const bob = await factory.report(env, BOB, WEEK, NOW);
	expect(
		opened(alice, "shipped")
			.map((l) => l.repository)
			.sort(),
	).toEqual(["moq-dev/example", "moq-dev/other"]);
	expect(opened(bob, "shipped").map((l) => l.repository)).toEqual(["moq-dev/example"]);
	// Only the low paths of the repository it can read, built in or listed.
	expect(bob.low.every((row) => row.repository === "moq-dev/example")).toBe(true);
	expect(bob.broke.rows).toEqual([]);
	for (const set of bob.sets.values()) for (const l of set.lines) expect(l.repository).not.toBe("moq-dev/other");
	const bobs = await signedIn("bob");
	const page = await bobs.page("/factory");
	expect(page).not.toContain("moq-dev/other");
	// The page lists no PR: what shipped opens its list.
	expect(page).not.toContain("moq-dev/example#1 PR 1");
	const list = await bobs.page("/factory/pulls?days=7&set=shipped");
	expect(list).toContain("moq-dev/example#1 PR 1");
	// Its reviewers as its card shows them: each tally, the score in its band's tone, and its rationale on demand.
	expect(list).toContain(": 3 rounds, no findings");
	expect(list).toMatch(/bg-warning-soft[^"]*" title="needs rework"><span class="truncate">5\/10</);
	expect(list).toContain("needs rework: Needs rework.");
	expect((await bobs.fetch("/factory?repo=moq-dev/other")).status).toBe(404);
	expect((await bobs.fetch("/factory/pulls?days=7&set=shipped&repo=moq-dev/other")).status).toBe(404);

	const browser = await signedIn("alice");
	const shipped = await browser.page("/factory/pulls?days=7&set=shipped");
	expect(shipped).toContain("moq-dev/other#2");
	expect(shipped).toContain("$4.00");
	// Each number links its report's end, which the list keeps; a later one is now.
	expect(await browser.page("/factory")).toContain(`/factory/pulls?days=7&amp;until=${NOW}&amp;set=shipped`);
	expect(await browser.page(`/factory/pulls?days=7&until=${NOW - 8 * DAY}&set=shipped`)).not.toContain(
		"moq-dev/other#2",
	);
	expect(await browser.page(`/factory/pulls?days=7&until=${NOW + DAY}&set=shipped`)).toContain("moq-dev/other#2");
	expect((await browser.fetch("/factory/pulls?days=7&set=nothing")).status).toBe(404);
	expect((await browser.fetch("/factory?days=5")).status).toBe(404);
	// Signed out, the page is a sign-in.
	expect((await new Browser().fetch("/factory")).status).toBe(302);
});

test("every number the page links opens from the page's own reads, kept per person and end", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	await closed(EXAMPLE, 1, NOW - DAY, { tier: "high" });
	await closed(OTHER, 2, NOW - DAY);
	await upload([session("o", NOW - DAY, { repository: "moq-dev/other", pulls: [2], cost: 4 })]);
	await run(900, NOW - DAY, 60_000, [1]);
	// The Cache API is off in tests, so one that holds what it is given stands in for the data center's. A page keeps
	// what it read after answering, which `settled` waits for.
	const kept = new Map<string, string>();
	const keeping: Promise<void>[] = [];
	const settled = () => Promise.all(keeping);
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
		put: (key: string, res: Response) => {
			const put = (async () => void kept.set(key, await res.text()))();
			keeping.push(put);
			return put;
		},
	} as unknown as Cache);
	const alice = await signedIn("alice");
	const page = await alice.page("/factory");
	await settled();
	// The report's reads and the trends' sets, beside what the header's inbox count keeps.
	const reports = () => [...kept.keys()].filter((key) => key.includes("/.kept/factory/")).length;
	expect(reports()).toBe(2);
	const hrefs = [...new Set([...page.matchAll(/href="(\/factory\/pulls\?[^"]+)"/g)].map((m) => m[1] ?? ""))];
	// A trend's columns open sets the trends read for themselves.
	const links = hrefs.filter((l) => !l.includes("set=trend"));
	const trend = hrefs.find((l) => l.includes("set=trend"))?.replaceAll("&amp;", "&") ?? "";
	expect(trend).toContain(`until=${NOW}`);
	const trendBefore = main(await alice.page(trend));
	expect(trendBefore).toContain("moq-dev/other#2 PR 2");
	expect(links.some((l) => l.includes("set=axis%3Asessions"))).toBe(true);
	// What the views hold now no longer matters to them: each opens what the page counted.
	for (const id of [EXAMPLE, OTHER])
		await viewsOf(id).batch(
			["closed_pulls", "session_records", "session_pulls", "runs", "run_pulls"].map((t) =>
				viewsOf(id).prepare(`DELETE FROM ${t}`),
			),
		);
	const statuses = await Promise.all(
		links.map(async (l) => [l, (await alice.fetch(l.replaceAll("&amp;", "&"))).status]),
	);
	expect(statuses.filter(([, s]) => s !== 200)).toEqual([]);
	expect(await alice.page(`/factory/pulls?days=7&until=${NOW}&set=shipped`)).toContain("moq-dev/other#2 PR 2");
	expect(await alice.page(`/factory/pulls?days=7&until=${NOW}&set=axis:price`)).toContain("$4.00");
	// Its PRs as kept, though who wrote each is read as it is now.
	const trendAfter = main(await alice.page(trend));
	for (const pull of trendBefore.matchAll(/>(moq-dev\/[^<]+)<\/a>/g)) expect(trendAfter).toContain(pull[1]);
	// Loaded again within the minute, the page ends where it did, so it builds from what it kept.
	vi.setSystemTime(NOW + 59_000);
	const again = await alice.page("/factory");
	expect(again).toContain(`/factory/pulls?days=7&amp;until=${NOW}&amp;set=shipped`);
	// A link naming no end opens the page's.
	expect(await alice.page("/factory/pulls?days=7&set=shipped")).toContain("moq-dev/other#2 PR 2");
	await settled();
	expect(reports()).toBe(2);
	// Another end, or another person, reads for itself.
	expect(await alice.page(`/factory/pulls?days=7&until=${NOW - 1}&set=shipped`)).not.toContain("moq-dev/other#2");
	expect(await (await signedIn("bob")).page(`/factory/pulls?days=7&until=${NOW}&set=shipped`)).not.toContain(
		"moq-dev/other#2",
	);
	await settled();
	expect(reports()).toBe(4);
	// Once Alice no longer belongs to kixel-ai, what she kept while she could read moq-dev/other is read again.
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ? AND account_id = 355263551").bind(ALICE).run();
	expect(await alice.page(`/factory/pulls?days=7&until=${NOW}&set=shipped`)).not.toContain("moq-dev/other#2");
	expect(await (await alice.fetch(trend)).text()).not.toContain("moq-dev/other");
});

test("advising shows apart only once a period has some", async () => {
	await upload([session("write", NOW - DAY, { cost: 1 })]);
	expect((await factory.report(env, ALICE, WEEK, NOW)).advising).toEqual([]);

	await upload([session("advise", NOW - DAY, { role: "advising", cost: 2 })]);
	const report = await factory.report(env, ALICE, WEEK, NOW);
	expect(report.advising.map((row) => [row.label, row.now.value, row.before.value])).toEqual([
		["Advising price", "$2.00", "$0.00"],
		["Advising sessions", "1", "0"],
	]);
	expect(opened(report, report.advising[0]?.now.set ?? "").map((l) => [l.title, l.value])).toEqual([
		["moq-dev/example#1", "$2.00"],
	]);
	expect(await (await signedIn("alice")).page("/factory")).toContain("Advising price");
});

test("a session two closed PRs share counts once toward its model, and an incomplete cost is a lower bound", async () => {
	// It writes closed PRs and runs itself, after the repository's log began.
	behindTheLog();
	await closed(EXAMPLE, 1, NOW - DAY);
	await closed(EXAMPLE, 2, NOW - DAY);
	const models = session("x", 0).models.map((m) => ({ ...m, cost: 2, complete: false }));
	await upload([
		session("both", NOW - 2 * DAY, { pulls: [1, 2], cost: 2, complete: false, models }),
		session("loose", NOW - 2 * DAY, { pulls: [], cost: 3, complete: false, models }),
	]);
	const got = await records.rollup(env, ALICE, "model", { closed: { since: NOW - 7 * DAY, until: NOW } });
	expect(got.map((t) => [t.key, t.sessions])).toEqual([["claude-opus-5-5", 1]]);
	expect(got[0]?.cost).toBeCloseTo(2, 6);

	const report = await factory.report(env, ALICE, WEEK, NOW);
	const priceRow = report.cost.find((row) => row.label === "Price at API list rates");
	expect(priceRow?.now.value).toBe("at least $5.00");
	// Against a lower bound, a change means nothing, so none is shown; time is exact.
	expect(priceRow?.exact).toBe(false);
	expect(report.cost.find((row) => row.id !== "price")?.exact).toBe(true);
	const untied = report.sets.get(priceRow?.now.set ?? "")?.lines.find((l) => l.repository === null);
	expect(untied?.value).toBe("at least $3.00");
	expect(opened(report, "shipped").map((l) => l.value)).toEqual(["at least $1.00", "at least $1.00"]);
	expect(report.tiers.find((row) => row.label === "Low risk")?.cost.value).toBe("at least $2.00");
});

test("a PR's summary is the first paragraph of its own words, on one line and cut short", async () => {
	const { summaryLine } = await import("../src/forge");
	expect(summaryLine("Adds the\nwidget.\n\nMore.\n\n## Review\n")).toBe("Adds the widget.");
	expect(summaryLine("## Summary\n\n- one\n- two\n\n## Review\n")).toBe("- one - two");
	expect(summaryLine("## Review\n\nonly\n")).toBeNull();
	expect(summaryLine("x".repeat(400))).toBe(`${"x".repeat(299)}…`);
});

/** Merges `n` PRs into `repository` over the last six days, numbered from `from`, cycling through tiers and sizes. */
async function merges(repository: number, from: number, n: number): Promise<void> {
	// Rows of the views written here, which no log holds.
	behindTheLog();
	await viewsOf(repository)
		.prepare(
			`WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ?3 - 1)
		INSERT INTO closed_pulls (repository_id, number, title, url, author, base, head_ref, head_sha, created_at,
			closed_at, merged_at, merge_sha, tier, reason, size, reviews, queued_ms, reverts, reverted_commits,
			merged_class, summary, paths, reviewers)
		SELECT ?1, ?2 + i, 'PR ' || (?2 + i), 'https://github.com/moq-dev/' || ?4 || '/pull/' || (?2 + i), 'alice', 'main',
			'branch-' || i, printf('%040x', ?2 + i), ?5 - i * ?6, ?5 - i * ?6, ?5 - i * ?6, NULL,
			CASE i % 4 WHEN 0 THEN 'low' WHEN 1 THEN 'medium' WHEN 2 THEN 'high' END, 'why',
			CASE i % 3 WHEN 0 THEN 'XS' WHEN 1 THEN 'M' END, '[]', 0, '[]', '[]', NULL, 'What it **does**.',
			'["src/a.ts"]', '[]'
		FROM k`,
		)
		.bind(repository, from, n, repository === EXAMPLE ? "example" : "other", NOW - 60_000, Math.floor((6 * DAY) / n))
		.run();
}

/**
 * Measures `n` default branch series of `repository`, each in a folder `rust/crate<c>/group_<g>/` of five groups a
 * crate, at `points` hourly runs, in its object. Each series' id is unique across repositories, as its hash is.
 */
async function measure(repository: number, n: number, points: number): Promise<void> {
	// Written into the object's views, which no log entry holds.
	behindTheLog();
	const db = fanout.index(env, repository);
	await db.batch([
		db
			.prepare(
				`WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ?2 - 1)
				INSERT INTO metric_runs (repository_id, run_id, attempt, branch, workflow_id, workflow, head_sha, at, points, main)
				SELECT ?1, 5000 + i, 1, 'main', 1, 'Nightly', printf('%040x', 5000 + i), ?3 - i * 3600000, ?4, 1 FROM k`,
			)
			.bind(repository, points, NOW - 60_000, n),
		db
			.prepare(
				`WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ?2 - 1)
				INSERT INTO metric_series (id, repository_id, branch, benchmark, measure, unit, main)
				SELECT ?1 * 100000 + i, ?1, 'main', 'rust/crate' || (i % 8) || '/group_' || (i % 40) || '/bench_' || i, 'time',
					'ns', 1 FROM k`,
			)
			.bind(repository, n),
		db
			.prepare(
				`INSERT INTO metric_points (series_id, run_id, attempt, artifact, sample, commit_sha, at, value)
				SELECT s.id, r.run_id, 1, 'kixel-metrics', 0, r.head_sha, r.at, s.id % 100000 + r.run_id % 7
				FROM metric_series s JOIN metric_runs r ON r.repository_id = s.repository_id WHERE s.repository_id = ?`,
			)
			.bind(repository),
	]);
}

/** Forgets every measurement of `repository`, in its object. */
async function unmeasure(repository: number): Promise<void> {
	const db = fanout.index(env, repository);
	await db.batch(["metric_points", "metric_series", "metric_runs"].map((t) => db.prepare(`DELETE FROM ${t}`)));
}

/**
 * A copy of `env` that sums the rows its queries read, in D1 as D1 reports them and in each repository's object as its
 * SQLite counts them, which its answers do not report.
 */
function counting(): { env: Env; read: () => number } {
	let read = 0;
	const real = new WeakMap<object, D1PreparedStatement>();
	const add = <T extends D1Result | D1Result[]>(result: T): T => {
		for (const r of [result].flat()) read += r.meta.rows_read ?? 0;
		return result;
	};
	const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
		const wrapped = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values)),
			all: async () => add(await statement.all()),
			run: async () => add(await statement.run()),
		} as unknown as D1PreparedStatement;
		real.set(wrapped, statement);
		return wrapped;
	};
	const db = {
		prepare: (query: string) => wrap(env.DB.prepare(query)),
		batch: async (statements: D1PreparedStatement[]) =>
			add(await env.DB.batch(statements.map((s) => real.get(s) ?? s))),
	} as unknown as D1Database;
	const objects = {
		idFromName: (name: string) => env.REPOSITORY.idFromName(name),
		get: (id: DurableObjectId) => {
			const stub = env.REPOSITORY.get(id);
			return {
				// The object's own answer, then the rows the same reads take there.
				sql: async (queries: Query[]) => {
					const results = await stub.sql(queries);
					read += await runInDurableObject(stub, (_, state) => {
						let n = 0;
						for (const query of queries) {
							const cursor = state.storage.sql.exec(query.sql, ...query.params);
							cursor.toArray();
							n += cursor.rowsRead;
						}
						return n;
					});
					return results;
				},
			};
		},
	} as unknown as Env["REPOSITORY"];
	return { env: { ...env, DB: db, REPOSITORY: objects }, read: () => read };
}

test("the page stays the same size however many PRs merge and series are measured", async () => {
	const alice = await signedIn("alice");
	await merges(EXAMPLE, 1, 20);
	await measure(EXAMPLE, 25, 3);
	const small = main(await alice.page("/factory"));
	await viewsOf(EXAMPLE).prepare("DELETE FROM closed_pulls").run();
	await unmeasure(EXAMPLE);
	await merges(EXAMPLE, 1, 520);
	await measure(EXAMPLE, 2600, 3);
	const html = await alice.page("/factory");
	const big = main(html);
	// Only its numbers grow a digit or two: no PR and no series is listed, only counted.
	expect(Math.abs(big.length - small.length)).toBeLessThan(500);
	expect(big).not.toContain("PR 17");
	expect(big).not.toContain("bench_");
	expect(big).toContain(">520</a>");
	expect(big).toContain("2,600");
	expect(html).toContain(`/factory/pulls?days=7&amp;until=${NOW}&amp;set=shipped`);
	expect(html).toContain('href="/factory/metrics?repo=moq-dev%2Fexample"');

	// The summary reads one index probe a series and no history, so ten times the points read no more rows.
	const rows = async () => {
		const db = counting();
		const [glance] = await metrics.glance(db.env, ALICE, NOW);
		expect(glance).toMatchObject({ repository: "moq-dev/example", main: 2600, unread: 0 });
		return db.read();
	};
	const few = await rows();
	await unmeasure(EXAMPLE);
	await measure(EXAMPLE, 2600, 30);
	expect(await rows()).toBeLessThan(few * 1.5);
});

test("the metrics listing pages through folders, counts what each holds, and finds series by search", async () => {
	await measure(EXAMPLE, 2600, 2);
	await measure(OTHER, 3, 2);
	const alice = await signedIn("alice");
	const repo = "/factory/metrics?repo=moq-dev/example";
	const series = (html: string) => (html.match(/id="series-\d+"/g) ?? []).length;
	// The top holds one folder with every series under it counted, none of them read.
	const top = main(await alice.page(repo));
	expect(top).toContain("rust/");
	expect(top).toContain("2,600");
	expect(series(top)).toBe(0);
	const crate = main(await alice.page(`${repo}&prefix=rust/crate3/`));
	expect(crate.match(/>group_\d+\//g)).toEqual([">group_11/", ">group_19/", ">group_27/", ">group_3/", ">group_35/"]);
	// A folder of 65 series shows 50, then the rest, and nothing past them.
	const group = `${repo}&prefix=rust/crate3/group_3/`;
	const first = main(await alice.page(group));
	expect(series(first)).toBe(50);
	expect(first).toContain("Page 1 of 2");
	expect(first).toContain(">bench_3</a>");
	expect(series(main(await alice.page(`${group}&page=2`)))).toBe(15);
	expect((await alice.fetch(`${group}&page=3`)).status).toBe(404);

	// A search lists every match flat, in any case, in one repository or across all of them.
	const found = main(await alice.page(`${repo}&q=BENCH_1234`));
	expect(series(found)).toBe(1);
	expect(found).toContain(">rust/crate2/group_34/bench_1234</a>");
	expect(series(main(await alice.page("/factory/metrics?q=group_0/bench_0")))).toBe(2);
	expect(series(main(await alice.page(`${repo}&prefix=rust/crate3/&q=bench_1`)))).toBe(50);
	expect(main(await alice.page("/factory/metrics?q=nothing like it"))).toContain("No series matches");
	expect(main(await alice.page("/factory/metrics"))).toContain("moq-dev/other");

	for (const bad of [
		`${repo}&prefix=rust`,
		`${repo}&page=0`,
		`${repo}&page=02`,
		`${repo}&q=${"x".repeat(201)}`,
		"/factory/metrics?prefix=rust/",
		"/factory/metrics?page=2",
		`${repo}&prefix=${encodeURIComponent(`${"😀".repeat(1024)}/`)}`,
		"/factory/metrics?branch=main",
		"/factory/metrics?repo=moq-dev/nothing",
	])
		expect((await alice.fetch(bad)).status, bad).toBe(404);
	// A folder's name is bounded in characters, as a benchmark's is, not in UTF-16 units.
	expect((await alice.fetch(`${repo}&prefix=${encodeURIComponent(`${"😀".repeat(600)}/`)}`)).status).toBe(200);
	// Bob cannot read the other repository: it is missing from his listing, and its page is not found.
	const bob = await signedIn("bob");
	expect(main(await bob.page("/factory/metrics"))).not.toContain("moq-dev/other");
	expect(series(main(await bob.page("/factory/metrics?q=group_0/bench_0")))).toBe(1);
	expect((await bob.fetch("/factory/metrics?repo=moq-dev/other")).status).toBe(404);
});

test("a name naming its own folder keeps its link, and an empty part keeps its folder in the trail", async () => {
	await measure(EXAMPLE, 2, 1);
	await index()
		.prepare(
			"UPDATE metric_series SET benchmark = CASE WHEN benchmark LIKE '%/bench_0' THEN 'rust/' ELSE 'rust//crate/bench' END",
		)
		.run();
	const alice = await signedIn("alice");
	const repo = "/factory/metrics?repo=moq-dev/example";
	expect(main(await alice.page(`${repo}&prefix=rust/`))).toMatch(/id="series-\d+"[\s\S]*>rust\/<\/a>/);
	const deep = main(await alice.page(`${repo}&prefix=rust//crate/`));
	expect(deep).toContain('prefix=rust%2F%2F">');
	expect(deep).toContain('prefix=rust%2F">');
});

test("a run marks only the series of its own default-ness unread, and any later run on its branch clears it", async () => {
	behindTheLog();
	const db = index();
	await db.batch([
		db
			.prepare(
				`INSERT INTO metric_runs (repository_id, run_id, attempt, branch, workflow_id, workflow, head_sha, at, points, main,
				error) VALUES (?1, 6000, 1, 'dev', 1, 'Nightly', ?2, ?3, 1, 0, NULL), (?1, 6001, 1, 'dev', 1, 'Nightly', ?2, ?4, 0, 1, 'bad')`,
			)
			.bind(EXAMPLE, "e".repeat(40), NOW - 2 * 3_600_000, NOW - 3_600_000),
		db
			.prepare(
				"INSERT INTO metric_series (repository_id, branch, benchmark, measure, unit, main) VALUES (?, 'dev', 'b', 'time', 'ns', 0)",
			)
			.bind(EXAMPLE),
		db
			.prepare(
				`INSERT INTO metric_points (series_id, run_id, attempt, artifact, sample, commit_sha, at, value)
				SELECT id, 6000, 1, 'kixel-metrics', 0, ?, ?, 1 FROM metric_series`,
			)
			.bind("e".repeat(40), NOW - 2 * 3_600_000),
	]);
	const alice = await signedIn("alice");
	const branch = main(await alice.page("/factory/metrics?repo=moq-dev/example&branch=dev"));
	expect(branch).toContain('id="series-');
	expect(branch).not.toContain("went unread");
	expect(main(await alice.page("/factory/metrics?repo=moq-dev/example"))).toContain("went unread: bad");
	// Once the branch stops being the default, its next run clears what it left unread there.
	await db
		.prepare(
			`INSERT INTO metric_runs (repository_id, run_id, attempt, branch, workflow_id, workflow, head_sha, at, points, main)
			VALUES (?, 6002, 1, 'dev', 1, 'Nightly', ?, ?, 1, 0)`,
		)
		.bind(EXAMPLE, "e".repeat(40), NOW - 1_800_000)
		.run();
	expect(main(await alice.page("/factory/metrics?repo=moq-dev/example"))).not.toContain("went unread");
});

test("a series' history is paged newest first, and links back to its folder", async () => {
	await measure(EXAMPLE, 1, 230);
	const [series] = (await index().prepare("SELECT id FROM metric_series").all<{ id: number }>()).results;
	const alice = await signedIn("alice");
	const rows = (html: string) => (main(html).match(/<tr>/g) ?? []).length - 1;
	const first = await alice.page(`/factory/series/${series?.id}`);
	expect(rows(first)).toBe(100);
	expect(first).toContain("230 points in all");
	expect(first).toContain('href="/factory/metrics?repo=moq-dev%2Fexample&amp;prefix=rust%2Fcrate0%2Fgroup_0%2F"');
	// Newest first: the first page holds the latest run, the last the earliest.
	expect(first).toContain(`/actions/runs/5000/attempts/1`);
	const last = await alice.page(`/factory/series/${series?.id}?page=3`);
	expect(rows(last)).toBe(30);
	expect(last).toContain(`/actions/runs/5229/attempts/1`);
	expect((await alice.fetch(`/factory/series/${series?.id}?page=4`)).status).toBe(404);
});

test("a series the person cannot read reads none of its points", async () => {
	await measure(OTHER, 1, 2000);
	const [series] = (await fanout.index(env, OTHER).prepare("SELECT id FROM metric_series").all<{ id: number }>())
		.results;
	const read = async (person: number) => {
		const db = counting();
		const found = await metrics.history(db.env, person, { id: series?.id ?? 0, repositoryId: null, page: 10 });
		return { found: found !== null, rows: db.read() };
	};
	const alice = await read(ALICE);
	expect(alice.found).toBe(true);
	expect(alice.rows).toBeGreaterThan(1000);
	const bob = await read(BOB);
	expect(bob.found).toBe(false);
	// Without the visibility check on the points, a deep page would skip a thousand of them for anyone.
	expect(bob.rows).toBeLessThan(100);
});

test("a number's PRs are listed a page at a time with their size, tier, and summary, and a repository narrows them", async () => {
	await merges(EXAMPLE, 1, 120);
	await merges(OTHER, 1000, 3);
	const alice = await signedIn("alice");
	const items = (html: string) => (main(html).match(/<li>/g) ?? []).length;
	const shipped = `/factory/pulls?days=7&until=${NOW}&set=shipped`;
	const first = await alice.page(shipped);
	expect(items(first)).toBe(50);
	expect(first).toContain("Page 1 of 3");
	expect(first).toMatch(/>XS<\/span>[\s\S]*>Low risk<\/span>/);
	expect(first).toContain("What it <strong>does</strong>.");
	expect(items(await alice.page(`${shipped}&page=3`))).toBe(23);
	expect((await alice.fetch(`${shipped}&page=4`)).status).toBe(404);

	// One repository's report counts only its PRs, and its numbers open only them.
	const report = await factory.report(env, ALICE, { days: 7, repository: { id: OTHER, name: "moq-dev/other" } }, NOW);
	expect(report.shipped.count.amount).toBe(3);
	expect(new Set(opened(report, "shipped").map((l) => l.repository))).toEqual(new Set(["moq-dev/other"]));
	expect(report.tiers.map((t) => t.merged.amount)).toEqual([1, 1, 1, 0]);
	expect(report.shipped.sizes.map((s) => [s.size, s.count.amount])).toEqual([
		["XS", 1],
		["S", 0],
		["M", 1],
		["L", 0],
		["XL", 0],
		[null, 1],
	]);
	const page = await alice.page("/factory?repo=moq-dev/other&days=30");
	expect(page).toContain(`/factory/pulls?days=30&amp;repo=moq-dev%2Fother&amp;until=${NOW}&amp;set=shipped`);
	expect(items(await alice.page(`/factory/pulls?days=7&repo=moq-dev/other&set=shipped`))).toBe(3);
});

async function signedIn(login: string): Promise<Browser> {
	const browser = new Browser();
	await browser.signIn(github, login);
	return browser;
}
