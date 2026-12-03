import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as login from "../src/login";
import * as members from "../src/members";
import { disallow } from "../src/repos";
import type { BreakageRecord, SessionRecord } from "../src/schema";
import * as spend from "../src/spend";
import * as transcripts from "../src/transcripts";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw, viewsOf } from "./raw";
import { elapse } from "./runs";

// Who may read, post, and spend the App's quota, checked against a model of the rules written apart from the code:
// members of an allowed account read and act on its repositories, its owners maintain them, and external contributors
// can sign in for `/login` and `/tokens` while seeing no dashboards, stats, or repositories.

const KIXEL_AI = 355263551;
const MOQ_DEV = 248218914;
/** `moq-dev`'s public and private repositories, and `kixel-ai`'s private one. */
const OPEN = 300;
const CLOSED = 301;
const INTERNAL = 302;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const NAMES: Record<number, string> = {
	[OPEN]: "moq-dev/open",
	[CLOSED]: "moq-dev/closed",
	[INTERNAL]: "kixel-ai/internal",
};

/**
 * The people: `owner` owns moq-dev, `member` belongs to it, `other` belongs to kixel-ai alone, and `outsider` belongs to
 * neither, though they run this deployment.
 */
const ROLES = ["owner", "member", "other", "outsider"] as const;
type Role = (typeof ROLES)[number];
const IDS: Record<Role | "stranger", number> = { owner: 1, member: 2, other: 3, outsider: 4, stranger: 6 };

/** The rules: which repositories each person reads and acts on, and which they maintain. */
function may(role: Role | "signed-out", repository: number) {
	const org = repository === INTERNAL ? "kixel-ai" : "moq-dev";
	const read =
		((role === "owner" || role === "member") && org === "moq-dev") || (role === "other" && org === "kixel-ai");
	return { read, write: read, maintain: role === "owner" && org === "moq-dev" };
}

const TREE = {
	"quest/README.md": "# Repo\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/asks.md": "# [S] Asks\n\n## Goal\n\nDecide.\n\n## Waiting\n\n- Maintainer: pick a name\n",
};

let github: FakeGitHub;
let deliveries = 0;
const browsers = new Map<Role, Browser>();
const tokens = new Map<Role, string>();

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "owner" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `access-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** Asks for the status of `repository`'s pull request 1 with `token`, as a host's `quest` asks a forge read. */
function ask(repository: string, token: string): Promise<Response> {
	const [owner, repo] = repository.split("/");
	return post("/forge/status", { pull: { owner, repo, number: 1 } }, token);
}

function post(path: string, body: unknown, token?: string): Promise<Response> {
	return SELF.fetch(`${ORIGIN}${path}`, {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
		headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
	});
}

const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

/** A session in `repository` that worked on `pulls`. */
function session(id: string, repository: number, pulls: number[]): SessionRecord {
	return {
		harness: "claude",
		session: id,
		parent: null,
		repository: NAMES[repository] ?? "",
		branch: "quest/m0/asks",
		quest: "quest/m0/asks.md",
		pulls,
		role: "implementing",
		models: [
			{
				model: "claude-opus-5-5",
				effort: "high",
				input: 1,
				cacheWrite: 0,
				cacheRead: 0,
				output: 1,
				cost: 1,
				complete: true,
			},
		],
		cost: 1,
		complete: true,
		start: at(0),
		end: at(1),
		waits: [],
		gated: null,
		shell: null,
	};
}

/** A breakage in `repository`, of PR 2 fixed by PR 9. */
function breakage(repository: number, found: string): BreakageRecord {
	return {
		repository: NAMES[repository] ?? "",
		culprit: { number: 2, merged: at(-60), tier: "low", size: "S", writers: [], reviewers: [] },
		fix: 9,
		incident: null,
		found,
		at: at(0),
	} as BreakageRecord;
}

/**
 * What an upload of one record or breakage says became of it: "stored" or "refused" when it was accepted, or the
 * status of a refusal of the whole.
 */
async function _outcome(res: Response): Promise<"stored" | "refused" | number> {
	if (res.status !== 200) return res.status;
	const { records, breakages, refused } = (await res.json()) as {
		records: number;
		breakages: number;
		refused: string[];
	};
	expect(records + breakages + refused.length).toBe(1);
	return refused.length === 0 ? "stored" : "refused";
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	for (const [name, id] of Object.entries(IDS)) github.users.set(name, id);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [OPEN, CLOSED, INTERNAL])
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).remove(id, id === INTERNAL ? 31 : 30);
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"org_memberships",
			"record_tokens",
			"session_owners",
			"logins",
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
	for (const [id, owner, name, isPrivate] of [
		[OPEN, "moq-dev", "open", false],
		[CLOSED, "moq-dev", "closed", true],
		[INTERNAL, "kixel-ai", "internal", true],
	] as const) {
		const repo = await github.createRepo(id, owner, name, TREE);
		repo.private = isPrivate;
		// PR 1 is a member's, PR 2 the owner's, and PR 3 a stranger's from a fork.
		github.setPull(id, { number: 1, user: "member" });
		github.setPull(id, { number: 2, user: "owner" });
		github.setPull(id, { number: 3, user: "stranger" });
	}
	// Who belongs to what, as GitHub says: the outsider and the stranger belong to neither account.
	for (const [who, org, role] of [
		["owner", "moq-dev", "admin"],
		["member", "moq-dev", "member"],
		["other", "kixel-ai", "member"],
	] as const)
		github.memberships.set(`${org}/${who}`, role);
	for (const who of ["owner", "member", "other", "outsider", "stranger"])
		for (const org of ["moq-dev", "kixel-ai"])
			if (!github.memberships.has(`${org}/${who}`)) github.memberships.set(`${org}/${who}`, "none");
	github.installations.set(30, { account: "moq-dev", repositories: new Set([OPEN, CLOSED]), suspended: false });
	github.installations.set(31, { account: "kixel-ai", repositories: new Set([INTERNAL]), suspended: false });
	for (const installation of [30, 31])
		await deliver("installation", { action: "created", installation: { id: installation } });
	for (const id of [OPEN, CLOSED, INTERNAL]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
	browsers.clear();
	tokens.clear();
	for (const role of ROLES) {
		const browser = new Browser();
		expect((await browser.signIn(github, role)).headers.get("Location")).toBe("/");
		browsers.set(role, browser);
		tokens.set(role, await issue(IDS[role], "host", NOW));
	}
	// Running this deployment grants nothing in a repository.
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(IDS.outsider).run();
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

const browser = (role: Role | "signed-out") =>
	role === "signed-out" ? new Browser() : (browsers.get(role) as Browser);
const token = (role: Role) => tokens.get(role) ?? "";

describe.each([OPEN, CLOSED, INTERNAL])("repository %s", (repository) => {
	const name = NAMES[repository] ?? "";

	test.each(["signed-out", ...ROLES] as const)("%s reads its pages as their accounts allow", async (role) => {
		const { read, maintain } = may(role, repository);
		const visitor = browser(role);
		// Signed out is sent to sign in; signed-in visitors without read access get 404.
		const list = await visitor.fetch(`/list?kind=quest&state=waiting&repo=${name}`);
		expect(list.status).toBe(read ? 200 : role === "signed-out" ? 302 : 404);
		if (read) expect((await visitor.page("/")).includes(name)).toBe(true);
		// The inbox, its prompts, and the queue are an owner's.
		const inbox = await visitor.fetch(`/inbox?repo=${name}`);
		expect(inbox.status).toBe(role === "signed-out" ? 302 : maintain ? 200 : 404);
		if (maintain) expect(await inbox.text()).toContain("pick a name");
	});

	test.each(ROLES)("%s's quest spends the App's quota only where their account is", async (role) => {
		const { write } = may(role, repository);
		const info = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token(role)}` } });
		expect(info.status).toBe(200);
		expect(((await info.json()) as { repositories: string[] }).repositories.includes(name)).toBe(write);
		const [owner, repo] = name.split("/");
		const status = await post("/forge/status", { pull: { owner, repo, number: 1 } }, token(role));
		expect(status.status, await status.clone().text()).toBe(write ? 200 : 404);
		// A refusal reads as one for a repository not indexed at all, so it tells no one a private one exists.
		if (!write) {
			const missing = { owner: "moq-dev", repo: "missing", number: 1 };
			const unread = await post("/forge/status", { pull: missing }, token(role));
			const blank = async (res: Response, named: string) => (await res.text()).replace(named, "?");
			expect(await blank(status, name)).toBe(await blank(unread, "moq-dev/missing"));
		}
	});

	test.each(ROLES)("%s posts sessions and breakages only into their accounts' repositories", async (role) => {
		const { write } = may(role, repository);
		const id = `${role}-${repository}`;
		const sent = await post(
			"/records",
			{ records: [session(`${id}-own`, repository, [1])], breakages: [breakage(repository, "check")] },
			token(role),
		);
		expect(sent.status).toBe(write ? 200 : 404);
		if (write) expect(await sent.json()).toMatchObject({ records: 1, breakages: 1, refused: [] });
	});
});

test("a pre-cutover session and token of someone in no allowed account see no org data, and a member's are read again", async () => {
	await auth.join(env, { id: IDS.stranger, login: "stranger" }, NOW);
	await env.DB.prepare("INSERT INTO tokens (github_id, access_token, updated_at) VALUES (?, 'x', ?)")
		.bind(IDS.stranger, NOW)
		.run();
	const session = await auth.startSession(env, IDS.stranger, NOW);
	const held = await issue(IDS.stranger, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/`, { headers: { Cookie: `__Host-session=${session}` }, redirect: "manual" });
	expect(res.status).toBe(200);
	const html = await res.text();
	expect(html).toContain("Contributor access");
	expect(html).not.toContain("moq-dev");
	expect(html).not.toContain("kixel-ai");
	expect((await ask("moq-dev/closed", held)).status).toBe(404);
	const forge = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${held}` } });
	expect(forge.status).toBe(200);
	expect(await forge.json()).toEqual({ login: "stranger", repositories: [], slugs: {} });
	// A member whose row from before the cutover holds no membership yet gets it from GitHub at their next request.
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(IDS.member).run();
	await env.DB.batch([
		env.DB.prepare("UPDATE people SET members_at = NULL WHERE github_id = ?").bind(IDS.member),
		env.DB.prepare("DELETE FROM membership_reads WHERE github_id = ?").bind(IDS.member),
	]);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
});

test.each(["/", "/inbox", "/factory", "/queue", "/list?kind=quest&state=ready"])(
	"signed out, %s redirects to sign-in, and an external contributor sees no org data",
	async (path) => {
		const res = await new Browser().fetch(path);
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toMatch(/^\/sign-in(\?back=|$)/);
		const outsider = await browser("outsider").fetch(path);
		expect(outsider.status).toBe(path === "/" ? 200 : 404);
		const body = await outsider.text();
		expect(body).not.toContain("moq-dev");
		expect(body).not.toContain("kixel-ai");
		if (path === "/") {
			expect(body).toContain("Contributor access");
			expect(body).not.toContain('href="/factory"');
			expect(body).not.toContain('href="/inbox"');
		}
	},
);

test("external contributors can sign in, complete quest login (with or without deadline), and get no org stats or admin access", async () => {
	const visitor = new Browser();
	const signed = await visitor.signIn(github, "stranger");
	expect(signed.status).toBe(302);
	expect(signed.headers.get("Location")).toBe("/");
	expect(await visitor.page("/")).toContain("Contributor access");
	expect(await visitor.page("/login")).toContain("Approve a host");
	expect(await visitor.page("/tokens")).toContain("Record tokens");
	for (const blocked of [
		"/factory",
		"/factory/metrics",
		"/factory/pulls?days=7&set=merged",
		"/factory/quota?days=7&resource=core",
		"/list?kind=quest&state=ready",
		"/inbox",
		"/queue",
		"/alerts/keys",
		"/people",
		"/repos",
		"/live",
	]) {
		expect((await visitor.fetch(blocked)).status, blocked).toBe(404);
	}
	// An outsider with admin = 1 still sees no admin pages or admin bearer routes.
	expect((await browser("outsider").fetch("/people")).status).toBe(404);
	expect((await browser("outsider").fetch("/repos")).status).toBe(404);
	expect((await post("/rebuild", {}, token("outsider"))).status).toBe(403);
	expect(
		(
			await SELF.fetch(`${ORIGIN}/repos/${OPEN}/webhook-spend?from=1&to=100`, {
				headers: { Authorization: `Bearer ${token("outsider")}` },
			})
		).status,
	).toBe(404);

	// Device login works both with the deadline field and for older CLIs that omit it.
	for (const withDeadline of [true, false]) {
		const device = await login.start(env, JSON.stringify({ label: `laptop-${withDeadline}` }), ORIGIN, NOW);
		if (!device) throw new Error("expected device code");
		expect((await visitor.post("/login", { code: device.user_code })).status).toBe(200);
		const payload = withDeadline
			? { device_code: device.device_code, deadline: NOW + 20_000 }
			: { device_code: device.device_code };
		const collected = await post("/login/token", payload);
		expect(collected.status).toBe(200);
		const { access_token } = (await collected.json()) as { access_token: string };
		expect(access_token).toBeTruthy();

		const info = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${access_token}` } });
		expect(info.status).toBe(200);
		expect(await info.json()).toEqual({ login: "stranger", repositories: [], slugs: {} });
		expect((await ask("moq-dev/open", access_token)).status).toBe(404);
		expect((await ask("moq-dev/closed", access_token)).status).toBe(404);
		// Quota and heartbeats drop cleanly without polluting D1 or the raw log.
		const quotaRes = await post(
			"/quota",
			{
				host: "laptop",
				at: Math.floor(NOW / 1000),
				samples: [{ resource: "core", limit: 5000, used: 10, reset: Math.floor(NOW / 1000) + 3600 }],
			},
			access_token,
		);
		expect(quotaRes.status).toBe(200);
		expect(await quotaRes.json()).toEqual({ samples: 0 });
		expect(
			await env.DB.prepare("SELECT COUNT(*) AS n FROM github_samples WHERE github_id = ?")
				.bind(IDS.stranger)
				.first<number>("n"),
		).toBe(0);
		const hbRes = await post(
			"/heartbeats",
			{ ended: [{ harness: "claude", session: "s1", repository: "moq-dev/open" }] },
			access_token,
		);
		expect(hbRes.status).toBe(200);
		expect(await hbRes.json()).toMatchObject({ ended: 0, refused: [expect.stringContaining("moq-dev/open")] });
		expect(
			await env.DB.prepare("SELECT COUNT(*) AS n FROM heartbeats WHERE sender = ?")
				.bind(IDS.stranger)
				.first<number>("n"),
		).toBe(0);
	}

	// Malformed deadlines are still rejected as invalid_request.
	const device = await login.start(env, JSON.stringify({ label: "bad-deadline" }), ORIGIN, NOW);
	if (!device) throw new Error("expected device code");
	for (const bad of [0, -1, "soon", 1.5, null]) {
		const res = await post("/login/token", { device_code: device.device_code, deadline: bad });
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "invalid_request" });
	}

	// Omitting `deadline` still enforces the 20s collection window at D1 (never the 10-minute code expiry).
	const dbNow = await env.DB.prepare("SELECT unixepoch('subsec') * 1000 AS now").first<number>("now");
	if (dbNow === null) throw new Error("expected database time");
	vi.setSystemTime(dbNow - 25_000);
	const stale = await login.start(env, JSON.stringify({ label: "late-old-cli" }), ORIGIN, dbNow - 25_000);
	if (!stale) throw new Error("expected device code");
	// Approve at dbNow - 25_000 (code expires at dbNow + 575_000, well in the future), then collect without deadline:
	// the 20s default window (dbNow - 5_000) is already past D1's wall clock, so D1 refuses and keeps the approval pending.
	expect(
		await login.approve(
			env,
			{ githubId: IDS.stranger, session: await auth.startSession(env, IDS.stranger, dbNow - 25_000) },
			stale.user_code,
			dbNow - 25_000,
		),
	).toBe(true);
	const late = await post("/login/token", { device_code: stale.device_code });
	expect(late.status).toBe(400);
	expect(await late.json()).toEqual({ error: "authorization_pending" });
	// A timely retry (within 20s of D1's clock) collects the same approval, is recoverable on repeat polls,
	// and never revokes an existing working token or alters transcript consent without a client deadline.
	vi.setSystemTime(dbNow);
	const working = await issue(IDS.stranger, "late-old-cli", dbNow - 60_000);
	const timely = await post("/login/token", { device_code: stale.device_code });
	expect(timely.status).toBe(200);
	const { access_token: legacyToken } = (await timely.json()) as { access_token: string };
	expect(legacyToken).toBeTruthy();
	// Existing working token stays valid and repeating the legacy poll returns the same token without minting duplicates.
	expect((await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${working}` } })).status).toBe(200);
	const retryLegacy = await post("/login/token", { device_code: stale.device_code });
	expect(retryLegacy.status).toBe(200);
	expect(((await retryLegacy.json()) as { access_token: string }).access_token).toBe(legacyToken);
	// A legacy poll with transcripts: true does not flip transcripts_at without a client deadline.
	const consentCode = await login.start(
		env,
		JSON.stringify({ label: "legacy-consent", transcripts: true }),
		ORIGIN,
		dbNow,
	);
	if (!consentCode) throw new Error("expected device code");
	expect(
		await login.approve(
			env,
			{ githubId: IDS.stranger, session: await auth.startSession(env, IDS.stranger, dbNow) },
			consentCode.user_code,
			dbNow,
		),
	).toBe(true);
	expect((await post("/login/token", { device_code: consentCode.device_code })).status).toBe(200);
	expect(
		await env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?")
			.bind(IDS.stranger)
			.first<number | null>("transcripts_at"),
	).toBeNull();
});

test("confirmed nonmembers trigger no periodic GitHub membership reads, and pick up new org membership on re-sign-in", async () => {
	const before = github.listings.get("outsider") ?? 0;
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
	expect((await browser("outsider").fetch("/")).status).toBe(200);
	expect((await browser("outsider").fetch("/tokens")).status).toBe(200);
	expect(
		(await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("outsider")}` } })).status,
	).toBe(200);
	const at = Math.floor(Date.now() / 1000);
	expect(
		(
			await post(
				"/quota",
				{ host: "x", at, samples: [{ resource: "core", limit: 5000, used: 1, reset: at + 3600 }] },
				token("outsider"),
			)
		).status,
	).toBe(200);
	expect(github.listings.get("outsider") ?? 0).toBe(before);

	// Joining an allowed organization takes effect on their next sign-in.
	github.memberships.set("moq-dev/outsider", "member");
	const signed = await browser("outsider").signIn(github, "outsider");
	expect(signed.status).toBe(302);
	expect((await browser("outsider").fetch("/factory")).status).toBe(200);
});

test("during a GitHub installation outage, /login and /tokens stay usable while member-gated routes fail closed", async () => {
	github.installationsDown = true;
	const visitor = new Browser();
	const start = await visitor.fetch(`/sign-in?back=${encodeURIComponent("/login")}`);
	const callback = await visitor.fetch(github.authorize(start.headers.get("Location") ?? "", "stranger"));
	expect(callback.status).toBe(302);
	expect(callback.headers.get("Location")).toBe(`${ORIGIN}/login`);
	// Identity-only routes work immediately during the outage.
	expect(await visitor.page("/login")).toContain("Approve a host");
	expect(await visitor.page("/tokens")).toContain("Record tokens");
	const device = await login.start(env, JSON.stringify({ label: "outage-host" }), ORIGIN, NOW);
	if (!device) throw new Error("expected device code");
	expect((await visitor.post("/login", { code: device.user_code })).status).toBe(200);
	const collected = await post("/login/token", { device_code: device.device_code, deadline: NOW + 20_000 });
	expect(collected.status).toBe(200);
	// Member-gated routes fail closed with 503 while membership is unsettled.
	expect((await visitor.fetch("/")).status).toBe(503);
	expect((await visitor.fetch("/factory")).status).toBe(503);
	// A member whose MEMBERSHIP_GRACE lapsed can still open /tokens and revoke a token during the outage.
	vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + 1);
	expect((await browser("member").fetch("/")).status).toBe(503);
	expect((await browser("member").fetch("/tokens")).status).toBe(200);
	// Signing in again after MEMBERSHIP_GRACE during an outage expires stale memberships instead of keeping them alive
	// during the retry backoff.
	const expiredMember = new Browser();
	expect((await expiredMember.signIn(github, "other")).status).toBe(302);
	expect((await expiredMember.fetch("/")).status).toBe(503);
	expect((await expiredMember.fetch("/factory")).status).toBe(503);
	expect((await expiredMember.fetch("/tokens")).status).toBe(200);
	github.installationsDown = false;
});

test("an invitation not yet accepted grants contributor access only, not org membership", async () => {
	github.memberships.set("moq-dev/stranger", "pending");
	const visitor = new Browser();
	const res = await visitor.signIn(github, "stranger");
	expect(res.status).toBe(302);
	expect(await visitor.page("/")).toContain("Contributor access");
	expect((await visitor.fetch("/factory")).status).toBe(404);
});

test("a person is an owner of their own user account and nothing else", async () => {
	github.users.set("kixelated", 432854);
	const repo = await github.createRepo(310, "kixelated", "personal-example", TREE);
	repo.private = true;
	github.installations.set(32, { account: "kixelated", repositories: new Set([310]), suspended: false });
	await deliver("installation", { action: "created", installation: { id: 32 } });
	await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName("310")));
	const owner = new Browser();
	expect((await owner.signIn(github, "kixelated")).headers.get("Location")).toBe("/");
	expect((await owner.fetch("/list?kind=quest&state=waiting&repo=kixelated/personal-example")).status).toBe(200);
	expect(await env.DB.prepare("SELECT role FROM org_memberships WHERE github_id = 432854").first<string>("role")).toBe(
		"admin",
	);
	// Nobody else reads it, though they belong to other accounts.
	expect((await browser("owner").fetch("/list?kind=quest&state=waiting&repo=kixelated/personal-example")).status).toBe(
		404,
	);
	await env.REPOSITORY.get(env.REPOSITORY.idFromName("310")).remove(310, 32);
});

test("a member removed on GitHub stops acting once their membership is read again, and an owner demoted loses the inbox", async () => {
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	expect((await browser("owner").fetch("/inbox?repo=moq-dev/closed")).status).toBe(200);
	github.memberships.set("moq-dev/member", "none");
	github.memberships.set("moq-dev/owner", "member");
	// Still trusted within ACCESS_AGE.
	vi.setSystemTime(NOW + auth.ACCESS_AGE - 1);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(404);
	expect((await browser("member").fetch("/factory")).status).toBe(404);
	expect((await browser("owner").fetch("/inbox?repo=moq-dev/closed")).status).toBe(404);
	expect((await browser("owner").fetch("/list?kind=quest&state=waiting&repo=moq-dev/closed")).status).toBe(200);
});

test("while GitHub cannot say, the membership last read stands for a bounded time, then ends", async () => {
	github.installationsDown = true;
	// One attempt a minute, never one a request.
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	const attempts = github.listings.get("member") ?? 0;
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	expect(github.listings.get("member") ?? 0).toBe(attempts);
	// Nothing left on record and nothing read in time is not a refusal: `quest` stops sending after a 401, and asks
	// again after a 503.
	vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + 1);
	const unknown = await ask("moq-dev/closed", token("member"));
	expect(unknown.status).toBe(503);
	expect(unknown.headers.get("Retry-After")).toBe(String(auth.ACCESS_RETRY / 1000));
	const visitor = browser("member");
	const page = await visitor.fetch("/");
	expect(page.status).toBe(503);
	expect(page.headers.get("Retry-After")).toBe(String(auth.ACCESS_RETRY / 1000));
	expect(page.headers.get("Set-Cookie")).toBeNull();
	// GitHub answering again restores it.
	github.installationsDown = false;
	vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + auth.ACCESS_RETRY + 2);
	expect((await visitor.fetch("/")).status).toBe(200);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
});

test("an installation's limit spent down to the members' slice still reads a member's membership, so their `quest` is served", async () => {
	// moq-dev's installation has reported all but the members' slice used, as the Worker's other callers leave it.
	const reset = Math.floor(NOW / 1000) + 1800;
	const used = 5000 - Math.ceil(5000 * spend.MEMBERS_RESERVE) + 1;
	const gate = (sql: string, ...bindings: number[]) =>
		runInDurableObject(env.INSTALLATION.get(env.INSTALLATION.idFromName("30")), (_, state) => {
			state.storage.sql.exec(sql, ...bindings);
		});
	await gate("INSERT INTO gate_windows (resource, reset, quota, used) VALUES ('core', ?, 5000, ?)", reset, used);
	// The gate outlives the test, so the next one starts from a limit with nothing used.
	onTestFinished(() => gate("DELETE FROM gate_windows"));
	const refused = await spend
		.charged(env, "reconcile", () =>
			spend.send(30, "https://api.github.com/repos/moq-dev/open", { headers: { Authorization: "Bearer inst-30" } }),
		)
		.then((res) => res.status);
	expect(refused).toBe(403);
	// Their membership is stale, so this request reads it again on that installation.
	vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
	const before = github.listings.get("member") ?? 0;
	const res = await SELF.fetch(`${ORIGIN}/forge`, { headers: { authorization: `Bearer ${token("member")}` } });
	expect(res.status).toBe(200);
	expect(((await res.json()) as { repositories: string[] }).repositories).toContain(NAMES[CLOSED]);
	expect(github.listings.get("member") ?? 0).toBeGreaterThan(before);
});

test("a `quest login` code approved by someone who left every account issues a contributor token with no repo access", async () => {
	const approver = { githubId: IDS.member, session: await auth.startSession(env, IDS.member, NOW) };
	const device = await login.start(env, JSON.stringify({ label: "laptop" }), ORIGIN, NOW);
	expect(device).not.toBeNull();
	expect(await login.approve(env, approver, device?.user_code, NOW)).toBe(true);
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(IDS.member).run();
	const body = JSON.stringify({ device_code: device?.device_code, deadline: NOW + 20_000 });
	const collected = await login.collect(env, body);
	expect(collected).toEqual({ status: 200, body: { access_token: expect.any(String), token_type: "Bearer" } });
	if (collected.status !== 200) return;
	expect((await ask("moq-dev/closed", collected.body.access_token)).status).toBe(404);
});

test("an account taken off the allow-list holds none of its members, at once", async () => {
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	try {
		await disallow(env, MOQ_DEV, NOW);
		expect((await ask("moq-dev/closed", token("member"))).status).toBe(404);
		expect((await browser("member").fetch("/factory")).status).toBe(404);
		const home = await browser("member").page("/");
		expect(home).toContain("Contributor access");
		expect(home).not.toContain("moq-dev");
		// Someone in another allowed account is untouched.
		expect((await ask("kixel-ai/internal", token("other"))).status).toBe(200);
	} finally {
		await env.DB.prepare("INSERT OR IGNORE INTO accounts (github_id, login, added_at) VALUES (?, 'moq-dev', 0)")
			.bind(MOQ_DEV)
			.run();
	}
});

test("an account taken off the allow-list leaves no answer of its own standing, for this Worker or one deploy back", async () => {
	const retry = NOW + auth.ACCESS_RETRY;
	await env.DB.prepare("UPDATE people SET members_retry_at = ?1, members_answered = ?2 WHERE github_id = ?3")
		.bind(retry, JSON.stringify({ retry, accounts: [MOQ_DEV, KIXEL_AI] }), IDS.other)
		.run();
	try {
		await disallow(env, MOQ_DEV, NOW);
		const answered = await env.DB.prepare("SELECT members_answered FROM people WHERE github_id = ?")
			.bind(IDS.other)
			.first<string>("members_answered");
		expect(JSON.parse(answered ?? "null")).toEqual({ retry, accounts: [KIXEL_AI] });
		const left = await env.DB.prepare("SELECT DISTINCT account_id FROM membership_reads").all<{ account_id: number }>();
		expect(left.results.map((r) => r.account_id)).toEqual([KIXEL_AI]);
	} finally {
		await env.DB.prepare("INSERT OR IGNORE INTO accounts (github_id, login, added_at) VALUES (?, 'moq-dev', 0)")
			.bind(MOQ_DEV)
			.run();
	}
});

test("an account's cached answers go with its last installation, however it is removed", async () => {
	const retry = NOW + auth.ACCESS_RETRY;
	await env.DB.prepare("UPDATE people SET members_retry_at = ?1, members_answered = ?2 WHERE github_id = ?3")
		.bind(retry, JSON.stringify({ retry, accounts: [MOQ_DEV, KIXEL_AI] }), IDS.other)
		.run();
	const accounts = async () =>
		(
			await env.DB.prepare("SELECT DISTINCT account_id FROM membership_reads ORDER BY account_id").all<{
				account_id: number;
			}>()
		).results.map((r) => r.account_id);
	const answered = async () =>
		JSON.parse(
			(await env.DB.prepare("SELECT members_answered FROM people WHERE github_id = ?")
				.bind(IDS.other)
				.first<string>("members_answered")) ?? "null",
		).accounts;
	const both = [MOQ_DEV, KIXEL_AI].sort((a, b) => a - b);
	expect(await accounts()).toEqual(both);
	// A second installation of kixel-ai keeps its answers standing when one goes.
	await env.DB.prepare("INSERT INTO installations (id, account, account_id, updated_at) VALUES (99, 'kixel-ai', ?, 0)")
		.bind(KIXEL_AI)
		.run();
	github.installations.delete(31);
	await deliver("installation", { action: "deleted", installation: { id: 31 } });
	expect(await accounts()).toEqual(both);
	expect(await answered()).toEqual([MOQ_DEV, KIXEL_AI]);
	// The last one goes as a Worker one deploy back removes it: the row alone, with nothing else cleared.
	await env.DB.prepare("DELETE FROM installations WHERE id = 99").run();
	expect(await accounts()).toEqual([MOQ_DEV]);
	expect(await answered()).toEqual([MOQ_DEV]);
});

test("a transcript read for someone else, or a run posted by a writer, needs a membership read just now", async () => {
	github.installationsDown = true;
	vi.setSystemTime(NOW + 2 * 60_000);
	const read = transcripts.read(
		env,
		{ authorization: `Bearer ${token("owner")}`, harness: "claude", session: "x" },
		Date.now(),
	);
	await expect(read).rejects.toBeInstanceOf(auth.Unknown);
	github.installationsDown = false;
});

test("a transcript asked for during one account's outage is answered alike whether or not its session exists", async () => {
	await env.DB.prepare(
		"INSERT INTO session_owners (harness, session, sender, repository_id) VALUES ('claude', 'real', ?, ?)",
	)
		.bind(IDS.owner, OPEN)
		.run();
	github.memberships.set("kixel-ai/member", "down");
	vi.setSystemTime(NOW + 2 * 60_000);
	const asks = (session: string) =>
		transcripts.read(env, { authorization: `Bearer ${token("member")}`, harness: "claude", session }, Date.now());
	// The session sits in the healthy organization, which would settle it alone, yet each is as unknown as the other.
	await expect(asks("real")).rejects.toBeInstanceOf(auth.Unknown);
	await expect(asks("missing")).rejects.toBeInstanceOf(auth.Unknown);
	// An owner of the healthy account is not held up by the other's outage, and is answered alike too.
	github.memberships.set("kixel-ai/owner", "down");
	vi.setSystemTime(NOW + 4 * 60_000);
	const owns = (session: string) =>
		transcripts.read(env, { authorization: `Bearer ${token("owner")}`, harness: "claude", session }, Date.now());
	expect(await owns("real")).toMatchObject({ status: 404 });
	expect(await owns("missing")).toMatchObject({ status: 404 });
	github.memberships.delete("kixel-ai/member");
	vi.setSystemTime(NOW + 6 * 60_000);
	expect(await asks("real")).toMatchObject({ status: 404 });
	expect(await asks("missing")).toMatchObject({ status: 404 });
});

test("a person's membership is each allowed account's, with owners as admins", async () => {
	const user = { id: IDS.owner, login: "owner" };
	expect((await members.lookup(env, user, NOW)).found).toEqual([{ accountId: MOQ_DEV, role: "admin" }]);
	expect((await members.lookup(env, { id: IDS.other, login: "other" }, NOW)).found).toEqual([
		{ accountId: KIXEL_AI, role: "member" },
	]);
	const outsider = await members.lookup(env, { id: IDS.outsider, login: "outsider" }, NOW);
	expect([outsider.found, outsider.failed]).toEqual([[], []]);
});

test("one account GitHub cannot read leaves the person's other memberships standing", async () => {
	github.memberships.set("moq-dev/other", "down");
	const read = await members.lookup(env, { id: IDS.other, login: "other" }, NOW);
	expect(read.found).toEqual([{ accountId: KIXEL_AI, role: "member" }]);
	expect(read.failed.map((f) => f.accountId)).toEqual([MOQ_DEV]);
	// A row it holds for the account it could not read stays, with the time it was confirmed.
	await env.DB.prepare(
		"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
	)
		.bind(IDS.other, MOQ_DEV, NOW - 1000)
		.run();
	await env.DB.batch(members.record(env, IDS.other, read, NOW + 5000, NOW + 65_000));
	const { results } = await env.DB.prepare(
		"SELECT account_id, checked_at FROM org_memberships WHERE github_id = ? ORDER BY account_id",
	)
		.bind(IDS.other)
		.all();
	expect(results).toEqual([
		{ account_id: MOQ_DEV, checked_at: NOW - 1000 },
		{ account_id: KIXEL_AI, checked_at: NOW + 5000 },
	]);
	// A read that did not answer in full is not a current one.
	const row = await env.DB.prepare("SELECT members_at, members_retry_at FROM people WHERE github_id = ?")
		.bind(IDS.other)
		.first<{ members_at: number; members_retry_at: number }>();
	expect(row?.members_retry_at).toBe(NOW + 65_000);
	expect(row?.members_at).toBe(NOW);
});

test("a person who renamed is read by their id, and a membership of another account with their old login is not theirs", async () => {
	github.users.delete("member");
	github.users.set("member-renamed", IDS.member);
	github.memberships.set("moq-dev/member-renamed", "member");
	github.memberships.set("kixel-ai/member-renamed", "none");
	const read = await members.lookup(env, { id: IDS.member, login: "member" }, NOW);
	expect(read.login).toBe("member-renamed");
	expect(read.found).toEqual([{ accountId: MOQ_DEV, role: "member" }]);
	// Someone else now bears the old login.
	github.users.set("member", 99);
	github.memberships.set("moq-dev/member", "member");
	github.memberships.set("moq-dev/member-renamed", "none");
	github.memberships.set("kixel-ai/member", "none");
	expect((await members.lookup(env, { id: IDS.member, login: "member" }, NOW)).found).toEqual([]);
});

test("what an upload leaves out never reaches the raw store, and a session sent by one person is never replaced by another", async () => {
	const sent = session("shared", OPEN, [1]);
	expect((await post("/records", { records: [sent], breakages: [] }, token("member"))).status).toBe(200);
	expect((await post("/records", { records: [sent], breakages: [] }, token("owner"))).status).toBe(409);
	expect(viewsOf(OPEN)).toBeDefined();
});

test("an account GitHub cannot read holds up only what depends on it", async () => {
	github.memberships.set("moq-dev/other", "down");
	const other = { authorization: `Bearer ${token("other")}` };
	const later = NOW + auth.ACCESS_AGE + 1;
	vi.setSystemTime(later);
	// A step about kixel-ai's repository stands on kixel-ai's own answer; one about moq-dev's does not.
	expect(await auth.reread(env, IDS.other, later - 1, later, [INTERNAL])).toBe(true);
	expect(await auth.reread(env, IDS.other, later - 1, later, [CLOSED])).toBe(false);
	expect(await auth.reread(env, IDS.other, later - 1, later)).toBe(false);
	// A listing missing the account would have `quest` drop its queued records, so it waits for a whole read.
	const unsure = await SELF.fetch(`${ORIGIN}/forge`, { headers: other });
	expect(unsure.status).toBe(503);
	expect(unsure.headers.get("Retry-After")).toBe(String(auth.ACCESS_RETRY / 1000));
	github.memberships.set("moq-dev/other", "none");
	vi.setSystemTime(later + auth.ACCESS_RETRY + 1);
	expect((await SELF.fetch(`${ORIGIN}/forge`, { headers: other })).status).toBe(200);
});

test("an account GitHub cannot read backs off alone, so a step about another account still reads it", async () => {
	github.memberships.set("moq-dev/other", "down");
	const asked = () => [github.asked.get("moq-dev/other") ?? 0, github.asked.get("kixel-ai/other") ?? 0];
	const later = NOW + auth.ACCESS_AGE + 1;
	vi.setSystemTime(later);
	expect(await auth.reread(env, IDS.other, later - 1, later)).toBe(false);
	const [moq, kixel] = asked();
	// Within moq-dev's minute, a step about kixel-ai's repository reads kixel-ai again, and only it, as does a review
	// upload's charged read.
	const soon = later + 30_000;
	vi.setSystemTime(soon);
	expect(await auth.reread(env, IDS.other, soon - 1, soon, [INTERNAL])).toBe(true);
	expect(asked()).toEqual([moq, kixel + 1]);
	const review: auth.ReviewCheck = {};
	expect(await auth.reread(env, IDS.other, soon, soon + 1, [INTERNAL], review)).toBe(true);
	expect(review.result).toEqual({ answered: [KIXEL_AI], refused: [] });
	expect(asked()).toEqual([moq, kixel + 2]);
	// A step about moq-dev's waits out its backoff, whoever asks, and no read is whole meanwhile.
	expect(await auth.reread(env, IDS.other, soon, soon + 1, [CLOSED])).toBe(false);
	expect(await auth.reread(env, IDS.other, soon, soon + 1)).toBe(false);
	expect(asked()).toEqual([moq, kixel + 2]);
	// A Worker one deploy back reads the person-wide backoff, which still says moq-dev is in doubt.
	const legacy = await env.DB.prepare("SELECT members_retry_at, members_answered FROM people WHERE github_id = ?")
		.bind(IDS.other)
		.first<{ members_retry_at: number; members_answered: string }>();
	expect(legacy?.members_retry_at).toBe(later + auth.ACCESS_RETRY);
	expect(JSON.parse(legacy?.members_answered ?? "null")).toMatchObject({ retry: later + auth.ACCESS_RETRY });
	expect(JSON.parse(legacy?.members_answered ?? "null").accounts).not.toContain(MOQ_DEV);
	// Once it passes, moq-dev is asked once more, and its answer makes the membership whole again.
	github.memberships.set("moq-dev/other", "none");
	const retry = later + auth.ACCESS_RETRY + 1;
	vi.setSystemTime(retry);
	// A step about moq-dev's stands on its answer that they are not a member, as a transcript read's does.
	expect(await auth.reread(env, IDS.other, retry - 1, retry, [CLOSED])).toBe(true);
	expect(asked()).toEqual([moq + 1, kixel + 2]);
	expect(await auth.reread(env, IDS.other, soon, retry)).toBe(true);
	expect(asked()).toEqual([moq + 1, kixel + 2]);
	const person = await env.DB.prepare(
		"SELECT members_at, members_retry_at, members_answered FROM people WHERE github_id = ?",
	)
		.bind(IDS.other)
		.first();
	expect(person).toEqual({ members_at: soon + 1, members_retry_at: null, members_answered: null });
});

test("an account that failed since its last answer is asked again once its retry passes, however recent that answer", async () => {
	const asked = () => github.asked.get("moq-dev/other") ?? 0;
	const start = NOW + auth.ACCESS_AGE + 1;
	expect(await auth.reread(env, IDS.other, start - 1, start, [CLOSED])).toBe(true);
	github.memberships.set("moq-dev/other", "down");
	expect(await auth.reread(env, IDS.other, start, start + 1, [CLOSED])).toBe(false);
	const failed = asked();
	github.memberships.set("moq-dev/other", "none");
	// Its answer at `start` is newer than this step needs, but the failure since leaves it unsettled.
	const retry = start + 1 + auth.ACCESS_RETRY;
	expect(await auth.reread(env, IDS.other, start - 1, retry - 1, [CLOSED])).toBe(false);
	expect(asked()).toBe(failed);
	expect(await auth.reread(env, IDS.other, start - 1, retry, [CLOSED])).toBe(true);
	expect(asked()).toBe(failed + 1);
});

test("a transcript read by a nonmaintainer answers as for a missing session, whichever account is down", async () => {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO session_owners (harness, session, sender, repository_id) VALUES ('claude', 'held', ?, ?)",
		).bind(IDS.member, CLOSED),
		env.DB.prepare("UPDATE people SET transcripts_at = ? WHERE github_id = ?").bind(NOW, IDS.member),
	]);
	github.memberships.set("kixel-ai/other", "down");
	const later = NOW + auth.ACCESS_AGE + 1;
	vi.setSystemTime(later);
	const read = (session: string) =>
		transcripts.read(env, { authorization: `Bearer ${token("other")}`, harness: "claude", session }, Date.now());
	// moq-dev answers that they are not its member, but the outage elsewhere is what a missing session meets too.
	await expect(read("missing")).rejects.toBeInstanceOf(auth.Unknown);
	await expect(read("held")).rejects.toBeInstanceOf(auth.Unknown);
	github.memberships.delete("kixel-ai/other");
	vi.setSystemTime(later + auth.ACCESS_RETRY + 1);
	expect((await read("missing")).status).toBe(404);
	expect((await read("held")).status).toBe(404);
});

test("a partial read an older Tokens object recorded settles what it answered for /forge", async () => {
	const doubted = async () =>
		(await auth.doubted(env, IDS.other).all<{ account_id: number }>()).results.map((r) => r.account_id);
	await env.DB.batch(auth.lapse(env, IDS.other, NOW));
	expect((await doubted()).sort()).toEqual([MOQ_DEV].sort());
	// The older object answered for moq-dev on a later retry and wrote only the person-wide columns.
	const retry = NOW + 2 * auth.ACCESS_RETRY;
	await env.DB.prepare("UPDATE people SET members_retry_at = ?1, members_answered = ?2 WHERE github_id = ?3")
		.bind(retry, JSON.stringify({ retry, accounts: [MOQ_DEV] }), IDS.other)
		.run();
	expect(await doubted()).toEqual([]);
	// One that is not this Worker's latest retry says nothing.
	await env.DB.batch(auth.lapse(env, IDS.other, retry));
	expect(await doubted()).toEqual([MOQ_DEV]);
});

test("an account GitHub cannot read lists as it stands while the person's membership of it is on record", async () => {
	github.memberships.set("kixel-ai/other", "down");
	const later = NOW + auth.ACCESS_AGE + 1;
	vi.setSystemTime(later);
	const res = await SELF.fetch(`${ORIGIN}/forge`, { headers: { authorization: `Bearer ${token("other")}` } });
	expect(res.status).toBe(200);
	expect(((await res.json()) as { repositories: string[] }).repositories).toEqual([NAMES[INTERNAL]]);
	const doubted = async () => (await auth.doubted(env, IDS.other).first()) !== null;
	expect(await doubted()).toBe(false);
	// An account indexed since that read never answered for them.
	await env.DB.batch([
		env.DB.prepare("INSERT INTO accounts (github_id, login, added_at) VALUES (77, 'newcomer', 0)"),
		env.DB.prepare("INSERT INTO installations (id, account, account_id, updated_at) VALUES (77, 'newcomer', 77, 0)"),
	]);
	expect(await doubted()).toBe(true);
	await env.DB.prepare("DELETE FROM installations WHERE id = 77").run();
	expect(await doubted()).toBe(false);
	// Nor did one allowed then but installed since, which the read had no installation to ask.
	github.memberships.set("kixel-ai/other", "down");
	await auth.readable(env, IDS.other, later + auth.ACCESS_RETRY).catch(() => {});
	await env.DB.prepare(
		"INSERT INTO installations (id, account, account_id, updated_at) VALUES (77, 'newcomer', 77, 0)",
	).run();
	expect(await doubted()).toBe(true);
	await env.DB.batch([
		env.DB.prepare("DELETE FROM installations WHERE id = 77"),
		env.DB.prepare("DELETE FROM accounts WHERE github_id = 77"),
	]);
	expect(await doubted()).toBe(false);
	// A later read that fails whole leaves every account in doubt, so moq-dev's missing row holds the listing up.
	await env.DB.batch(auth.lapse(env, IDS.other, later + 1));
	expect(await doubted()).toBe(true);
	const unsure = await SELF.fetch(`${ORIGIN}/forge`, { headers: { authorization: `Bearer ${token("other")}` } });
	expect(unsure.status).toBe(503);
});

test("one installation that cannot mint a token does not stop another from naming the person", async () => {
	github.nameFailures = 1;
	const read = await members.lookup(env, { id: IDS.other, login: "other" }, NOW);
	expect(github.nameFailures).toBe(0);
	expect(read.login).toBe("other");
	expect(read.found).toEqual([{ accountId: KIXEL_AI, role: "member" }]);
	expect(read.failed).toEqual([]);
});
