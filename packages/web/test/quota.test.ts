import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as quota from "../src/quota";
import * as spend from "../src/spend";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";

const ALICE = 1;
const BOB = 2;
const CAROL = 3;
const INSTALLATION = 7;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const RESET = NOW / 1000 + 1800;
let github: FakeGitHub;

const sample = (resource: string, used: number, extra: Partial<Record<string, unknown>> = {}) => ({
	resource,
	limit: 5000,
	used,
	reset: RESET,
	...extra,
});

/** Posts an upload as `quest`'s sender does, sampled now unless it says when. */
const send = (token: string, upload: Record<string, unknown>, method = "POST") =>
	SELF.fetch(`${ORIGIN}/quota`, {
		method,
		body: JSON.stringify({ at: Date.now() / 1000, ...upload }),
		headers: { Authorization: `Bearer ${token}` },
	});

/** Everyone's access as GitHub last listed it, at `at`: the Worker reads it again once it is old. */
const listed = (at: number) => env.DB.prepare("UPDATE people SET members_at = ?").bind(at);

const rows = () =>
	env.DB.prepare("SELECT github_id, host, resource, hour, reset, quota, used FROM github_samples ORDER BY 1, 2, 3, 4")
		.all()
		.then((r) => r.results);

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	github.users.set("bob", BOB);
	github.users.set("carol", CAROL);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await env.DB.batch(
		[
			"github_samples",
			"github_request_counts",
			"github_windows",
			"github_graphql_windows",
			"github_spend",
			"org_memberships",
			"repositories",
			"installations",
			"sessions",
			"record_tokens",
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
	await auth.join(env, { id: CAROL, login: "carol" }, NOW);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(ALICE).run();
	await env.DB.prepare(
		"INSERT INTO installations (id, account, account_id, updated_at) VALUES (?, 'kixel-ai', 355263551, 0)",
	)
		.bind(INSTALLATION)
		.run();
	github.installations.set(INSTALLATION, { account: "kixel-ai", repositories: new Set(), suspended: false });
	// All three belong to kixel-ai, as GitHub last said.
	await env.DB.batch([
		listed(NOW),
		...[ALICE, BOB, CAROL].map((id) =>
			env.DB.prepare(
				"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, 355263551, 'member', ?)",
			).bind(id, NOW),
		),
	]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("a host's sample is kept once an hour, its window's most used wins, and a later window replaces an earlier one", async () => {
	const token = await issue(ALICE, "laptop", NOW);
	const sent = await send(token, { host: "fedora", samples: [sample("core", 400), sample("graphql", 30)] });
	expect(sent.status).toBe(200);
	expect(await sent.json()).toEqual({ samples: 2 });
	// A lower reading in the hour keeps the higher, and a sample of an earlier window never replaces a later one's reset.
	await send(token, { host: "fedora", samples: [sample("core", 100)] });
	await send(token, { host: "fedora", samples: [sample("core", 300, { reset: RESET - 1000 })] });
	const hour = Math.floor(NOW / HOUR);
	expect(await rows()).toEqual([
		{ github_id: ALICE, host: "fedora", resource: "core", hour, reset: RESET, quota: 5000, used: 400 },
		{ github_id: ALICE, host: "fedora", resource: "graphql", hour, reset: RESET, quota: 5000, used: 30 },
	]);
	// The hour's window reset: the hour keeps its peak, and the later window's reset and limit.
	await send(token, { host: "fedora", samples: [sample("core", 7, { reset: RESET + 600 })] });
	expect(await rows()).toContainEqual({
		github_id: ALICE,
		host: "fedora",
		resource: "core",
		hour,
		reset: RESET + 600,
		quota: 5000,
		used: 400,
	});
	// A limit that changed within the hour keeps the reading nearest its own limit, whole.
	await send(token, { host: "fedora", samples: [sample("core", 7, { limit: 1000, reset: RESET + 600 })] });
	expect(await rows()).toContainEqual({
		github_id: ALICE,
		host: "fedora",
		resource: "core",
		hour,
		reset: RESET + 600,
		quota: 5000,
		used: 400,
	});
	// The next hour is a row of its own.
	vi.setSystemTime(NOW + HOUR);
	await listed(NOW + HOUR).run();
	await send(token, { host: "fedora", samples: [sample("core", 1, { reset: RESET + HOUR / 1000 })] });
	expect((await rows()).length).toBe(3);
});

test("an upload that is malformed, or sent with a token never issued, stores nothing", async () => {
	const token = await issue(ALICE, "laptop", NOW);
	const refused = async (upload: Record<string, unknown>) => {
		const res = await send(token, upload);
		expect(res.status, JSON.stringify(upload)).toBe(400);
		return ((await res.json()) as { error: string }).error;
	};
	await refused({ host: "fedora", samples: [] });
	await refused({ host: "fedora", samples: [sample("core", 1), sample("core", 2)] });
	await refused({ host: "fedora", samples: [sample("search", 1)] });
	await refused({ host: "fedora", samples: [sample("core", 5001)] });
	await refused({ host: "fedora", samples: [sample("core", -1)] });
	await refused({ host: "fedora", samples: [sample("core", 1.5)] });
	await refused({ host: "fedora", samples: [sample("core", 1, { limit: 0 })] });
	await refused({ host: "fedora", samples: [sample("core", 1, { reset: NOW / 1000 + 2 * 3600 })] });
	await refused({ host: "fedora", samples: [sample("core", 1, { reset: NOW / 1000 - 3600 })] });
	await refused({ host: "fedora", samples: [sample("core", 1, { token: "ghp_secret" })] });
	await refused({ host: "fedora\nlaptop", samples: [sample("core", 1)] });
	await refused({ host: "x".repeat(101), samples: [sample("core", 1)] });
	await refused({ host: "fedora", samples: [sample("core", 1)], extra: 1 });
	expect((await send(token, { host: "fedora", samples: [], requests: -1 }, "PUT")).status).toBe(400);
	// When it was sampled: present, whole, in the last week, and not ahead of the clock; a window resets within an hour of it.
	await refused({ host: "fedora", at: undefined, samples: [sample("core", 1)] });
	await refused({ host: "fedora", at: "now", samples: [sample("core", 1)] });
	await refused({ host: "fedora", at: NOW / 1000 + 3600, samples: [sample("core", 1)] });
	await refused({ host: "fedora", at: NOW / 1000 - spend.RETENTION / 1000 - 60, samples: [sample("core", 1)] });
	await refused({ host: "fedora", at: NOW / 1000 - 3 * 3600, samples: [sample("core", 1)] });
	// One bad sample refuses them all.
	await refused({ host: "fedora", samples: [sample("core", 1), sample("graphql", 9999)] });
	expect(
		(await SELF.fetch(`${ORIGIN}/quota`, { method: "POST", body: "{", headers: { Authorization: `Bearer ${token}` } }))
			.status,
	).toBe(400);
	expect((await send("not-a-token", { host: "fedora", samples: [sample("core", 1)] })).status).toBe(401);
	expect(await rows()).toEqual([]);
	const huge = await SELF.fetch(`${ORIGIN}/quota`, {
		method: "POST",
		body: "x".repeat(5000),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(huge.status).toBe(413);
});

test("the factory shows two hosts' request counts beside shared headroom and accepts an older sender", async () => {
	const fedora = await issue(BOB, "fedora", NOW);
	const laptop = await issue(BOB, "laptop", NOW);
	const old = await issue(BOB, "older-cli", NOW);
	const accountSample = { samples: [sample("core", 120), sample("graphql", 35)] };
	for (const [token, host] of [
		[fedora, "fedora"],
		[laptop, "laptop"],
		[old, "older-cli"],
	] as const) {
		expect((await send(token, { host, ...accountSample })).status).toBe(200);
	}
	for (const [token, host, count, at, partial] of [
		[fedora, "fedora", 87, NOW],
		[laptop, "laptop", 0, NOW],
		[fedora, "claimed-name", 12, NOW],
		[fedora, "fedora", 99, NOW, true],
		[fedora, "fedora", 31, NOW - HOUR, true],
	] as const) {
		expect((await send(token, { host, at: at / 1000, samples: [], requests: count, partial }, "PUT")).status).toBe(200);
	}
	const quotas = await quota.series(env, NOW, 1);
	expect(quotas.series.filter((s) => s.resource === "core").map((s) => [s.subject, s.latest.used])).toEqual([
		["bob on fedora", 120],
		["bob on laptop", 120],
		["bob on older-cli", 120],
	]);
	expect(quotas.requests).toEqual([
		{
			subject: "bob on fedora",
			points: [
				{ at: NOW - HOUR, requests: 87, partial: false },
				{ at: NOW - 2 * HOUR, requests: 31, partial: true },
			],
		},
		{ subject: "bob on laptop", points: [{ at: NOW - HOUR, requests: 0, partial: false }] },
	]);
	const admin = new Browser();
	await admin.signIn(github, "alice");
	const front = main(await admin.page("/factory"));
	expect(front).toMatch(/<td>bob on fedora<\/td><td>[^<]+<\/td><td>87<\/td>/);
	expect(front).toMatch(/<td>bob on laptop<\/td><td>[^<]+<\/td><td>0<\/td>/);
	expect(front).toContain("bob on older-cli");
	const details = main(await admin.page("/factory/quota?resource=requests"));
	expect(details).toMatch(/<td>bob on fedora<\/td><td>[^<]+<\/td><td>31 \(partial hour\)<\/td>/);
	expect(details).not.toContain("bob on older-cli");
	await spend.prune(env, NOW + spend.RETENTION);
	expect((await env.DB.prepare("SELECT 1 FROM github_request_counts").all()).results).toEqual([]);
});

test("the series are every installation's and every host's, with their limits, and only an admin's factory page draws them", async () => {
	const token = await issue(BOB, "laptop", NOW);
	await send(token, { host: "fedora", samples: [sample("core", 4800), sample("graphql", 30)] });
	await env.DB.batch([
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 15000, 900)").bind(
			INSTALLATION,
			RESET,
		),
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 15000, 700)").bind(
			INSTALLATION,
			RESET - 3600,
		),
	]);
	const { series, since, until } = await quota.series(env, NOW, 1);
	expect(until).toBe(NOW + HOUR);
	expect(since).toBe(NOW - 24 * HOUR);
	expect(series.map((s) => [s.kind, s.subject, s.resource, s.points.map((p) => [p.used, p.quota])])).toEqual([
		["person", "bob on fedora", "core", [[4800, 5000]]],
		[
			"installation",
			"kixel-ai",
			"core",
			[
				[700, 15000],
				[900, 15000],
			],
		],
		["person", "bob on fedora", "graphql", [[30, 5000]]],
	]);
	// A span past what is kept draws only what is.
	expect((await quota.series(env, NOW, 30)).since).toBe(NOW - 7 * 24 * HOUR);

	const admin = new Browser();
	await admin.signIn(github, "alice");
	const page = main(await admin.page("/factory"));
	expect(page).toContain("GitHub quota");
	expect(page).toContain("bob on fedora");
	expect(page).toContain("4800 of 5000 used (96%)");
	const other = new Browser();
	await other.signIn(github, "bob");
	expect(main(await other.page("/factory"))).not.toContain("GitHub quota");
	expect((await new Browser().fetch("/factory")).status).toBe(302);
});

test("overlapping windows of an installation draw the most used one for their hour", async () => {
	// Some responses report a window with nothing used beside the busy one, its reset a little later.
	await env.DB.batch([
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 5000, 5000)").bind(
			INSTALLATION,
			RESET,
		),
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 5000, 0)").bind(
			INSTALLATION,
			RESET + 5,
		),
	]);
	const { series } = await quota.series(env, NOW, 1);
	expect(series.map((s) => s.points.map((p) => [p.used, p.quota]))).toEqual([[[5000, 5000]]]);
	expect(series[0]?.latest.used).toBe(5000);
});

test("an installation's latest reading is its most used window still running, across clock hours", async () => {
	await env.DB.batch([
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 5000, 5000)").bind(
			INSTALLATION,
			RESET,
		),
		// Begins in the next clock hour while the busy window still runs.
		env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, 5000, 0)").bind(
			INSTALLATION,
			NOW / 1000 + 3605,
		),
	]);
	const { series } = await quota.series(env, NOW, 1);
	expect(series[0]?.points.map((p) => p.used)).toEqual([5000, 0]);
	expect(series[0]?.latest.used).toBe(5000);
	// Each window's hover target ends where the next begins, so hovering the busy one shows its own reading.
	const admin = new Browser();
	await admin.signIn(github, "alice");
	const page = main(await admin.page("/factory"));
	const targets = [
		...page.slice(page.indexOf("GitHub quota")).matchAll(/d="M([\d.]+) 6h([\d.]+)v[^"]*" class="opacity-0/g),
	].map((m) => [Number(m[1]), Number(m[2])] as const);
	expect(targets).toHaveLength(2);
	const [[x0, w0], [x1]] = targets as [readonly [number, number], readonly [number, number]];
	expect(x0 + w0).toBeLessThanOrEqual(x1);
	// Once both ended, the newest is the latest.
	expect((await quota.series(env, NOW + 3 * HOUR, 1)).series[0]?.latest.used).toBe(0);
});

test("a person's samples older than spend is kept are forgotten", async () => {
	const token = await issue(ALICE, "laptop", NOW);
	await send(token, { host: "fedora", samples: [sample("core", 1)] });
	await spend.prune(env, NOW + spend.RETENTION);
	expect((await rows()).length).toBe(1);
	await spend.prune(env, NOW + spend.RETENTION + HOUR);
	expect(await rows()).toEqual([]);
	expect((await env.DB.prepare("SELECT 1 FROM github_hosts").all()).results).toEqual([]);
});

test("only a member of an allowed account sends samples", async () => {
	const carol = await issue(CAROL, "laptop", NOW);
	expect((await send(carol, { host: "fedora", samples: [sample("core", 1)] })).status).toBe(200);
	// As a read that found they left and were invited nowhere records it.
	await env.DB.batch([
		env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(CAROL),
		env.DB.prepare("INSERT OR REPLACE INTO account_reads SELECT ?1, github_id, ?2 FROM accounts").bind(CAROL, NOW),
	]);
	await env.DB.prepare("DELETE FROM github_samples").run();
	expect((await send(carol, { host: "fedora", samples: [sample("core", 1)] })).status).toBe(401);
	expect(await rows()).toEqual([]);
});

test("a sample queued past its hour is filed under the hour it was taken", async () => {
	const token = await issue(ALICE, "laptop", NOW);
	// Sampled at 11:50 with a window resetting at 12:30, and sent at 12:00.
	const at = NOW / 1000 - 600;
	expect((await send(token, { host: "fedora", at, samples: [sample("core", 9, { reset: at + 2400 })] })).status).toBe(
		200,
	);
	expect((await rows()).map((r) => r.hour)).toEqual([Math.floor((NOW - 600_000) / HOUR)]);
});

test("every series of a resource is a page of the factory's drill-down, for an admin only", async () => {
	const token = await issue(ALICE, "laptop", NOW);
	for (let i = 0; i < quota.SHOWN + 2; i++)
		await send(token, { host: `host-${i}`, samples: [sample("core", 100 + i)] });
	const admin = new Browser();
	await admin.signIn(github, "alice");
	// The quota section is the page's last, so what follows its heading is its own.
	const figures = (html: string) => html.slice(html.indexOf('id="quota"') + 1).split("<figure").length - 1;
	// The factory draws the first page's charts without their numbers, and links to the rest.
	const front = main(await admin.page("/factory"));
	expect(figures(front)).toBe(quota.SHOWN);
	expect(front).not.toContain("Sample hour (UTC)");
	expect(front).toContain("/factory/quota?resource=core&amp;days=7");
	const first = main(await admin.page("/factory/quota?resource=core"));
	expect(figures(first)).toBe(quota.SHOWN);
	expect(first).toContain("Sample hour (UTC)");
	expect(figures(main(await admin.page("/factory/quota?resource=core&page=2")))).toBe(2);
	expect((await admin.fetch("/factory/quota?resource=core&page=3")).status).toBe(404);
	expect((await admin.fetch("/factory/quota?resource=search")).status).toBe(404);
	const other = new Browser();
	await other.signIn(github, "bob");
	expect((await other.fetch("/factory/quota?resource=core")).status).toBe(404);
});
