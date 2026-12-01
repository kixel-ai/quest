import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import * as incidents from "../src/incidents";
import * as views from "../src/views";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw, stored, viewRows } from "./raw";

const EXAMPLE = 100;
const OTHER = 101;
const INSTALLATION = 7;
const ALICE = 1;
const BOB = 2;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const TREE = { "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;
let bob: Browser;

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
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).remove(id, INSTALLATION);
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"alert_keys",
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
	// Alice owns the organization, so she maintains its repositories; Bob is a member, who only reads and writes.
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(OTHER, "moq-dev", "other", TREE);
	github.memberships.set("moq-dev/alice", "admin");
	github.memberships.set("moq-dev/bob", "member");
	github.installations.set(INSTALLATION, {
		account: "moq-dev",
		repositories: new Set([EXAMPLE, OTHER]),
		suspended: false,
	});
	await deliver("installation", { action: "created", installation: { id: INSTALLATION } });
	alice = new Browser();
	bob = new Browser();
	await alice.signIn(github, "alice");
	await bob.signIn(github, "bob");
	await resetRaw();
});

// Every test's incidents must rebuild from the raw log to the rows they hold, an independent check of each derivation.
afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

/** Mints a key in the browser, as a maintainer does on /alerts/keys, and returns its secret, which the page shows once. */
async function mint(source: string, repository = EXAMPLE, browser = alice): Promise<string> {
	const res = await browser.post("/alerts/keys", { repository: String(repository), source, label: `${source} key` });
	const html = await res.text();
	expect(res.status, html).toBe(200);
	const secret = /kq_alert_[A-Za-z0-9_-]+/.exec(html)?.[0];
	if (secret === undefined) throw new Error(`no key on the page: ${main(html)}`);
	return secret;
}

const alertOf = (over: Record<string, unknown> = {}) => ({
	env: "prod",
	severity: "warning",
	fingerprint: "healthcheck",
	title: "Health check failing",
	detail: "GET /health answered 502",
	...over,
});

const send = (key: string | null, body: unknown, path = "/alerts") =>
	SELF.fetch(`${ORIGIN}${path}`, {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
		headers: { ...(key === null ? {} : { Authorization: `Bearer ${key}` }), "Content-Type": "application/json" },
	});

async function raised(key: string, over: Record<string, unknown> = {}) {
	const res = await send(key, alertOf(over));
	const body = await res.json<{ id: string; status: string; hits: number; opened: boolean }>();
	expect(res.status, JSON.stringify(body)).toBe(200);
	return body;
}

const rows = async (sql: string, id = EXAMPLE) =>
	(await fanout.index(env, id).prepare(sql).all<Record<string, unknown>>()).results;

const routes = async () =>
	(await env.DB.prepare("SELECT alert_id, repository_id FROM alert_routes ORDER BY alert_id").all()).results;

/** The alerts log's entries of repository `id`, oldest first. */
async function logged(id = EXAMPLE): Promise<{ kind: string; context: Record<string, unknown>; body: string }[]> {
	return [...(await stored(`log/alerts/${id}/`)).entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => JSON.parse(text));
}

test("a post opens an incident in the key's repository, routes it in D1, and keeps the hit in the raw log", async () => {
	const key = await mint("probe:prod");
	const first = await raised(key, { url: "https://status.example.com/checks/1", metadata: { host: "web-1" } });
	expect(first).toEqual({ id: expect.stringMatching(/^[0-9a-z]{10}$/), status: "open", hits: 1, opened: true });

	expect(await rows("SELECT id, repository_id, namespace, source, fingerprint, status, hit_count FROM alerts")).toEqual(
		[
			{
				id: first.id,
				repository_id: EXAMPLE,
				namespace: "ext",
				source: "probe:prod",
				fingerprint: "healthcheck",
				status: "open",
				hit_count: 1,
			},
		],
	);
	expect(await rows("SELECT * FROM alerts", OTHER)).toEqual([]);
	expect(await routes()).toEqual([{ alert_id: first.id, repository_id: EXAMPLE }]);
	const [entry] = await logged();
	expect(entry).toMatchObject({
		kind: "alert.hit",
		context: { alert: first.id, opened: true, namespace: "ext", source: "probe:prod" },
	});
	// The body is the alert as sent, byte for byte.
	expect(entry?.body).toBe(
		JSON.stringify(alertOf({ url: "https://status.example.com/checks/1", metadata: { host: "web-1" } })),
	);
	const [sample] = await rows("SELECT alert_id, env, severity, detail, truncated, url, metadata FROM alert_samples");
	expect(sample).toEqual({
		alert_id: first.id,
		env: "prod",
		severity: "warning",
		detail: "GET /health answered 502",
		truncated: 0,
		url: "https://status.example.com/checks/1",
		metadata: '{"host":"web-1"}',
	});
	expect(await incidents.incident(env, EXAMPLE, first.id)).toMatchObject({ id: first.id, hitCount: 1, link: {} });
});

test("repeated hits count toward one open incident, raise its severity, and keep only the latest samples", async () => {
	const key = await mint("probe:prod");
	const first = await raised(key);
	for (let i = 2; i <= incidents.SAMPLES + 2; i++) {
		vi.setSystemTime(NOW + i * 1000);
		const again = await raised(key, {
			severity: i === 3 ? "critical" : "info",
			detail: `attempt ${i}`,
			title: `Health check failing (${i})`,
		});
		expect(again).toEqual({ id: first.id, status: "open", hits: i, opened: false });
	}
	const [incident] = await rows("SELECT severity, title, hit_count, first_seen_at, last_seen_at FROM alerts");
	expect(incident).toEqual({
		// Raised by the third hit; later info hits never lower it.
		severity: "critical",
		title: `Health check failing (${incidents.SAMPLES + 2})`,
		hit_count: incidents.SAMPLES + 2,
		first_seen_at: NOW,
		last_seen_at: NOW + (incidents.SAMPLES + 2) * 1000,
	});
	const samples = await rows("SELECT detail FROM alert_samples ORDER BY key");
	expect(samples.map((s) => s.detail)).toEqual(Array.from({ length: incidents.SAMPLES }, (_, i) => `attempt ${i + 3}`));
	expect(await routes()).toHaveLength(1);
	expect(await logged()).toHaveLength(incidents.SAMPLES + 2);
});

test("a long detail is kept whole in the log and cut short in its sample, never inside a surrogate pair", async () => {
	const key = await mint("probe:prod");
	const detail = `${"x".repeat(incidents.SAMPLE_DETAIL - 1)}😀 and more`;
	await raised(key, { detail });
	const [sample] = await rows("SELECT detail, truncated FROM alert_samples");
	expect(sample).toEqual({ detail: "x".repeat(incidents.SAMPLE_DETAIL - 1), truncated: 1 });
	const [entry] = await logged();
	expect(JSON.parse(entry?.body ?? "").detail).toBe(detail);
});

test("each source keeps its own incidents, however its fingerprints are spelled", async () => {
	const probe = await mint("probe");
	const prod = await mint("probe:prod");
	const staging = await mint("probe:staging");
	const a = await raised(prod, { fingerprint: "healthcheck" });
	const b = await raised(probe, { fingerprint: "prod:healthcheck" });
	const c = await raised(staging, { fingerprint: "healthcheck", env: "staging" });
	expect(new Set([a.id, b.id, c.id]).size).toBe(3);
	expect([a, b, c].every((hit) => hit.opened && hit.hits === 1)).toBe(true);
	// A second key bound to the same source, as when rotating one, shares its incidents.
	const rotated = await mint("probe:prod");
	expect(await raised(rotated, { fingerprint: "healthcheck" })).toMatchObject({ id: a.id, hits: 2 });
	// So does a post naming its key's own source.
	expect(await raised(prod, { source: "probe:prod" })).toMatchObject({ id: a.id, hits: 3 });
	const mismatched = await send(prod, alertOf({ source: "probe:staging" }));
	expect(mismatched.status).toBe(400);
	expect(await mismatched.json()).toEqual({ error: "The key is bound to source probe:prod, not probe:staging." });
	// A key for another repository opens that repository's incident, never this one's.
	const other = await mint("probe:prod", OTHER);
	const elsewhere = await raised(other);
	expect(elsewhere.opened).toBe(true);
	expect(await routes()).toEqual(
		[
			{ alert_id: a.id, repository_id: EXAMPLE },
			{ alert_id: b.id, repository_id: EXAMPLE },
			{ alert_id: c.id, repository_id: EXAMPLE },
			{ alert_id: elsewhere.id, repository_id: OTHER },
		].sort((x, y) => x.alert_id.localeCompare(y.alert_id)),
	);
});

test("concurrent first hits of one fingerprint open one incident", async () => {
	const key = await mint("probe:prod");
	const hits = await Promise.all(Array.from({ length: 4 }, () => raised(key)));
	expect(new Set(hits.map((hit) => hit.id)).size).toBe(1);
	expect(hits.filter((hit) => hit.opened)).toHaveLength(1);
	expect(await rows("SELECT hit_count FROM alerts")).toEqual([{ hit_count: 4 }]);
	expect(await routes()).toHaveLength(1);
});

test("only a live alert key posts alerts, and it opens nothing else", async () => {
	const key = await mint("probe:prod");
	const record = await issue(ALICE, "host", NOW);
	expect((await send(null, alertOf())).status).toBe(401);
	expect((await send(record, alertOf())).status).toBe(401);
	expect((await send("kq_alert_unknown", alertOf())).status).toBe(401);
	// An alert key is no `quest login` token anywhere else.
	for (const path of ["/records", "/decisions", "/heartbeats", "/reviews", "/rebuild"])
		expect((await send(key, {}, path)).status, path).toBe(401);
	expect((await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(401);
	await raised(key);

	const [listed] = await env.DB.prepare("SELECT id, last_used_at FROM alert_keys")
		.all<{ id: number }>()
		.then((r) => r.results);
	expect(listed).toEqual({ id: expect.any(Number), last_used_at: NOW });
	// Bob, who does not maintain the repository, can neither see nor revoke it.
	expect(main(await bob.page("/alerts/keys"))).not.toContain("probe:prod key");
	await bob.post(`/alerts/keys/${listed?.id}/revoke`);
	expect((await send(key, alertOf())).status).toBe(200);
	const page = main(await alice.page("/alerts/keys"));
	expect(page).toContain("probe:prod key");
	expect(page).not.toContain(key);
	const revoked = await alice.post(`/alerts/keys/${listed?.id}/revoke`);
	expect(revoked.status).toBe(303);
	const refused = await send(key, alertOf());
	expect(refused.status).toBe(401);
	expect(main(await alice.page("/alerts/keys"))).toContain("revoked 2030-03-04");
});

test("a key stops posting once its repository moves to another account", async () => {
	const key = await mint("probe:prod");
	await raised(key);
	// As when the repository is transferred and installed under another account, keeping its id.
	await env.DB.prepare("UPDATE installations SET account_id = account_id + 1000").run();
	const moved = await send(key, alertOf());
	expect(moved.status).toBe(404);
	expect(await moved.json()).toEqual({
		error: "The key's repository is not indexed here under the account that minted it.",
	});
	expect(await rows("SELECT hit_count FROM alerts")).toEqual([{ hit_count: 1 }]);
	// The new account's owners see the key, which they never minted, as inactive.
	await env.DB.prepare(
		"UPDATE org_memberships SET account_id = account_id + 1000 WHERE github_id = ? AND account_id IN (SELECT account_id - 1000 FROM installations)",
	)
		.bind(ALICE)
		.run();
	expect(main(await alice.page("/alerts/keys"))).toContain("inactive: the repository moved to another account");
});

test("a link may name its host by IPv6 address and port", async () => {
	const key = await mint("probe:prod");
	const url = "https://[fd00::10]:8443/checks/1";
	await raised(key, { url });
	expect(await rows("SELECT url FROM alerts")).toEqual([{ url }]);
});

test("a link that embeds credentials before its host is refused, and an `@` after it is kept", async () => {
	const key = await mint("probe:prod");
	const credentials = "malformed alert: url embeds credentials before its host";
	for (const [url, error] of [
		["https://probe:password@status.example.com/checks/1", credentials],
		["https://probe@status.example.com", credentials],
		// Empty userinfo, which the parser drops.
		["https://@status.example.com/", credentials],
		["https://status.example.com@evil.example.com?q=1", credentials],
		// Extra slashes, past which the parser reads the authority.
		[
			"https:///probe:password@status.example.com/",
			"malformed alert: url is not an https URL of at most 2048 characters",
		],
	]) {
		const res = await send(key, alertOf({ url }));
		expect({ status: res.status, body: await res.json() }, url).toEqual({ status: 400, body: { error } });
	}
	expect(await logged()).toEqual([]);
	const url = "https://status.example.com/users/@probe?by=ops@example.com#@top";
	await raised(key, { url });
	expect(await rows("SELECT url FROM alerts")).toEqual([{ url }]);
});

test("a key is minted only by a maintainer of its repository, for a source and label in bounds", async () => {
	const res = await bob.post("/alerts/keys", { repository: String(EXAMPLE), source: "probe", label: "mine" });
	expect(res.status).toBe(400);
	expect(await res.text()).toContain("You don&#39;t maintain that repository.");
	expect(main(await bob.page("/alerts/keys"))).toContain("You maintain no repository here");
	for (const [source, label] of [
		["Probe", "upper case"],
		["-probe", "leading dash"],
		["p".repeat(65), "too long"],
		["probe", ""],
		["probe", "x".repeat(101)],
	])
		expect((await alice.post("/alerts/keys", { repository: String(EXAMPLE), source, label })).status).toBe(400);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM alert_keys").first("n")).toBe(0);
});

test("a malformed or oversized alert is refused before anything is kept", async () => {
	const key = await mint("probe:prod");
	const refusals: [unknown, string][] = [
		["{", "Not JSON."],
		[[], "malformed alert: not an object"],
		[alertOf({ extra: 1 }), "malformed alert: the alert has an unknown field extra"],
		[alertOf({ severity: "page" }), "malformed alert: severity is not one of info, warning, critical"],
		[alertOf({ fingerprint: "" }), "malformed alert: fingerprint is not one line of 1 to 200 characters"],
		[alertOf({ title: "two\nlines" }), "malformed alert: title is not one line of 1 to 200 characters"],
		[alertOf({ title: "t".repeat(201) }), "malformed alert: title is not one line of 1 to 200 characters"],
		[alertOf({ env: "Prod" }), "malformed alert: env does not match /^[a-z0-9][a-z0-9._-]{0,31}$/"],
		[alertOf({ url: "http://example.com" }), "malformed alert: url is not an https URL of at most 2048 characters"],
		[
			alertOf({ url: "https://status.example.com:99999/checks/1" }),
			"malformed alert: url is not an https URL of at most 2048 characters",
		],
		[alertOf({ occurred_at: "yesterday" }), "malformed alert: occurred_at is not ISO 8601 UTC"],
		[alertOf({ metadata: { a: 1 } }), "malformed alert: metadata a is not a string of at most 256 characters"],
		[alertOf({ detail: null }), "malformed alert: detail is not a string"],
	];
	for (const [body, error] of refusals) {
		const res = await send(key, body);
		expect({ status: res.status, body: await res.json() }, JSON.stringify(body)).toEqual({
			status: 400,
			body: { error },
		});
	}
	const oversized = await send(key, alertOf({ detail: "x".repeat(64 * 1024) }));
	expect(oversized.status).toBe(413);
	expect(await logged()).toEqual([]);
	expect(await rows("SELECT * FROM alerts")).toEqual([]);
});

test("each key is limited to a burst, then one alert a minute", async () => {
	const key = await mint("probe:prod");
	const other = await mint("probe:staging");
	for (let i = 0; i < incidents.LIMIT.burst; i++) await raised(key);
	const limited = await send(key, alertOf());
	expect(limited.status).toBe(429);
	expect(limited.headers.get("Retry-After")).toBe("60");
	// Another key's rate is its own.
	await raised(other);
	vi.setSystemTime(NOW + incidents.LIMIT.interval);
	expect(await raised(key)).toMatchObject({ hits: incidents.LIMIT.burst + 1 });
	expect((await send(key, alertOf())).status).toBe(429);
});

test("changes and built-in incidents are kept in the log, and a rebuild keeps their ids and states", async () => {
	const key = await mint("probe:prod");
	const muted = await raised(key, { fingerprint: "muted" });
	const resolved = await raised(key, { fingerprint: "resolved" });
	const linked = await raised(key, { fingerprint: "linked" });
	const ci = await incidents.raise(
		env,
		EXAMPLE,
		{ namespace: "ci", source: "probe:prod", key: null, text: JSON.stringify(alertOf({ fingerprint: "muted" })) },
		NOW,
	);
	// A built-in producer's incident never meets a key's, whatever their source and fingerprint.
	expect(ci.opened).toBe(true);
	expect(ci.id).not.toBe(muted.id);

	vi.setSystemTime(NOW + 1000);
	expect(await incidents.change(env, EXAMPLE, muted.id, { kind: "mute" }, ALICE, Date.now())).toMatchObject({
		status: "muted",
		statusBy: ALICE,
	});
	await incidents.change(env, EXAMPLE, resolved.id, { kind: "resolve" }, ALICE, Date.now());
	const link = { fixPr: 12, quest: "quest/m0/fix.md" };
	expect(await incidents.change(env, EXAMPLE, linked.id, { kind: "link", link }, null, Date.now())).toMatchObject({
		status: "linked",
		link,
	});
	expect(await incidents.change(env, EXAMPLE, "nosuchalert", { kind: "resolve" }, ALICE, Date.now())).toBeNull();
	const entries = (await logged()).length;
	// Resolving a resolved incident appends nothing.
	await incidents.change(env, EXAMPLE, resolved.id, { kind: "resolve" }, ALICE, Date.now());
	expect(await logged()).toHaveLength(entries);

	vi.setSystemTime(NOW + 2000);
	// A muted or linked incident counts a hit and keeps its status; a resolved one reopens under its own id.
	expect(await raised(key, { fingerprint: "muted" })).toEqual({
		id: muted.id,
		status: "muted",
		hits: 2,
		opened: false,
	});
	expect(await raised(key, { fingerprint: "linked" })).toEqual({
		id: linked.id,
		status: "linked",
		hits: 2,
		opened: false,
	});
	expect(await raised(key, { fingerprint: "resolved", severity: "info" })).toEqual({
		id: resolved.id,
		status: "open",
		hits: 2,
		opened: false,
	});
	await incidents.change(env, EXAMPLE, muted.id, { kind: "reopen" }, BOB, Date.now());
	expect(await logged().then((all) => all.map((e) => e.kind))).toEqual([
		"alert.hit",
		"alert.hit",
		"alert.hit",
		"alert.hit",
		"alert.mute",
		"alert.resolve",
		"alert.link",
		"alert.hit",
		"alert.hit",
		"alert.hit",
		"alert.reopen",
	]);

	// Dropping every view, D1's routes included, and rebuilding from the log gives back the same rows.
	const before = await viewRows();
	await fanout
		.index(env, EXAMPLE)
		.batch([
			fanout.index(env, EXAMPLE).prepare("DELETE FROM alerts"),
			fanout.index(env, EXAMPLE).prepare("DELETE FROM alert_samples"),
		]);
	await env.DB.prepare("DELETE FROM alert_routes").run();
	const rebuilt: string[] = [];
	for await (const done of views.rebuild(env)) {
		expect(done.skipped, done.stream).toBe(0);
		rebuilt.push(done.stream);
	}
	expect(rebuilt).toContain(`alerts/${EXAMPLE}`);
	expect(await viewRows()).toEqual(before);
	expect(
		await rows(
			"SELECT id, namespace, fingerprint, status, status_by, linked_fix_pr, linked_quest FROM alerts ORDER BY id",
		),
	).toEqual(
		[
			{
				id: muted.id,
				namespace: "ext",
				fingerprint: "muted",
				status: "open",
				status_by: BOB,
				linked_fix_pr: null,
				linked_quest: null,
			},
			{
				id: resolved.id,
				namespace: "ext",
				fingerprint: "resolved",
				status: "open",
				status_by: null,
				linked_fix_pr: null,
				linked_quest: null,
			},
			{
				id: linked.id,
				namespace: "ext",
				fingerprint: "linked",
				status: "linked",
				status_by: null,
				linked_fix_pr: 12,
				linked_quest: "quest/m0/fix.md",
			},
			{
				id: ci.id,
				namespace: "ci",
				fingerprint: "muted",
				status: "open",
				status_by: null,
				linked_fix_pr: null,
				linked_quest: null,
			},
		].sort((x, y) => x.id.localeCompare(y.id)),
	);
});
