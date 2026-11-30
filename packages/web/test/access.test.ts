import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { Access } from "../src/access";
import * as auth from "../src/auth";
import { seal } from "../src/crypto";
import * as login from "../src/login";
import * as members from "../src/members";
import { disallow } from "../src/repos";
import type { BreakageRecord, SessionRecord } from "../src/schema";
import * as transcripts from "../src/transcripts";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw, viewsOf } from "./raw";
import { reviewRun } from "./review-run";
import { elapse } from "./runs";

// Who may read, post, and spend the App's quota, checked against a model of the rules written apart from the code:
// members of an allowed account read and act on its repositories, its owners maintain them, an outside collaborator's
// `quest` reads and posts their own records on the repositories they were invited to and nothing else, writing only
// where GitHub lets them push, and everyone else, signed in or not, gets nothing, through every surface a person or
// their `quest` reaches.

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
 * neither, though they run this deployment. The outside collaborators belong to neither: `reader` was invited to read
 * moq-dev/open and to triage kixel-ai/internal, and `writer` to write moq-dev/closed and to administer kixel-ai/internal.
 * `mixed` belongs to moq-dev and was invited to write kixel-ai/internal.
 */
const ROLES = ["owner", "member", "other", "outsider", "reader", "writer", "mixed"] as const;
type Role = (typeof ROLES)[number];
const IDS: Record<Role | "stranger", number> = {
	owner: 1,
	member: 2,
	other: 3,
	outsider: 4,
	stranger: 6,
	reader: 7,
	writer: 8,
	mixed: 9,
};
/** Each outside collaborator's GitHub role on the repositories they were invited to. */
const INVITED: Partial<Record<Role, Map<number, "read" | "triage" | "write" | "maintain" | "admin">>> = {
	reader: new Map([
		[OPEN, "read"],
		[INTERNAL, "triage"],
	]),
	writer: new Map([
		[CLOSED, "write"],
		[INTERNAL, "admin"],
	]),
	mixed: new Map([[INTERNAL, "write"]]),
};
/** Who belongs to an allowed account, so sees member pages at all. */
const MEMBERS: readonly (Role | "signed-out")[] = ["owner", "member", "other", "mixed"];

/**
 * The rules: which repositories each person reads on this site's pages, which their `quest` reads and posts their own
 * records on, where they write (breakages, and reviews that count), and which they maintain. A grant never reaches a
 * page, and never maintains.
 */
function may(role: Role | "signed-out", repository: number) {
	const org = repository === INTERNAL ? "kixel-ai" : "moq-dev";
	const member =
		((role === "owner" || role === "member" || role === "mixed") && org === "moq-dev") ||
		(role === "other" && org === "kixel-ai");
	const invited = role === "signed-out" ? undefined : INVITED[role]?.get(repository);
	const pushes = invited === "write" || invited === "maintain" || invited === "admin";
	return {
		read: member,
		served: member || invited !== undefined,
		write: member || pushes,
		maintain: role === "owner" && org === "moq-dev",
	};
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

/** No GitHub token to read grants with, for a lookup of memberships alone. */
const NONE = async () => null;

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
			"repo_grants",
			"account_reads",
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
		["mixed", "moq-dev", "member"],
	] as const)
		github.memberships.set(`${org}/${who}`, role);
	for (const [who, invited] of Object.entries(INVITED)) github.collaborators.set(who, new Map(invited));
	for (const who of [...ROLES, "stranger"])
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
		// An outsider is refused at sign-in, so only their row, as one from before this site was internal, is made.
		if (role === "outsider") await auth.join(env, { id: IDS.outsider, login: role }, NOW);
		else {
			const res = await browser.signIn(github, role);
			expect(res.headers.get("Location"), `${role}: ${res.status} ${await res.clone().text()}`).toBe("/");
		}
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
		const { read, served, maintain } = may(role, repository);
		const visitor = browser(role);
		const member = MEMBERS.includes(role);
		const collaborator = role === "reader" || role === "writer";
		// Signed out, and signed in as someone who belongs to no allowed account, are sent to sign in; an outside
		// collaborator is sent to their own repositories.
		const list = await visitor.fetch(`/list?kind=quest&state=waiting&repo=${name}`);
		expect(list.status).toBe(read ? 200 : member ? 404 : 302);
		if (collaborator) expect(list.headers.get("Location")).toBe("/grants");
		if (member) expect((await visitor.page("/")).includes(name)).toBe(read);
		// The inbox, its prompts, and the queue are an owner's.
		const inbox = await visitor.fetch(`/inbox?repo=${name}`);
		expect(inbox.status).toBe(member ? (maintain ? 200 : 404) : 302);
		if (maintain) expect(await inbox.text()).toContain("pick a name");
		// Anyone's own page lists what they were invited to, a member's too, as their member pages never do.
		const grants = await visitor.fetch("/grants");
		if (collaborator || member) {
			expect(grants.status).toBe(200);
			expect((await grants.text()).includes(name)).toBe(served && !read);
		} else expect(grants.status).toBe(302);
	});

	test.each(ROLES)("%s's quest spends the App's quota only where they work", async (role) => {
		const { served, read } = may(role, repository);
		const info = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token(role)}` } });
		if (role === "outsider") return expect(info.status).toBe(401);
		expect(info.status).toBe(200);
		expect(((await info.json()) as { repositories: string[] }).repositories.includes(name)).toBe(served);
		const [owner, repo] = name.split("/");
		const status = await post("/forge/status", { pull: { owner, repo, number: 1 } }, token(role));
		expect(status.status, await status.clone().text()).toBe(served ? 200 : 404);
		// A review finds its pull request through the same reads.
		const pulls = await post("/forge/pulls", { repository: { owner, repo } }, token(role));
		expect(pulls.status, await pulls.clone().text()).toBe(served ? 200 : 404);
		// Who wrote a pull request, with what each session cost, is a member's to read.
		const writers = await post("/forge/writers", { pull: { owner, repo, number: 1 } }, token(role));
		expect(writers.status).toBe(read ? 200 : 404);
		// A refusal reads as one for a repository not indexed at all, so it tells no one a private one exists.
		if (!served) {
			const missing = { owner: "moq-dev", repo: "missing", number: 1 };
			const unread = await post("/forge/status", { pull: missing }, token(role));
			const blank = async (res: Response, named: string) => (await res.text()).replace(named, "?");
			expect(await blank(status, name)).toBe(await blank(unread, "moq-dev/missing"));
		}
	});

	test.each(ROLES)("%s posts their own sessions where they work, and breakages only where they push", async (role) => {
		const { served, write } = may(role, repository);
		const id = `${role}-${repository}`;
		const sent = await post(
			"/records",
			{ records: [session(`${id}-own`, repository, [1])], breakages: [breakage(repository, "check")] },
			token(role),
		);
		if (role === "outsider") return expect(sent.status).toBe(401);
		expect(sent.status).toBe(served ? 200 : 404);
		if (served)
			expect(await sent.json()).toMatchObject({
				records: 1,
				breakages: write ? 1 : 0,
				refused: write ? [] : [expect.any(String)],
			});
		const beat = await post(
			"/heartbeats",
			{ ended: [{ harness: "claude", session: `${id}-own`, repository: name }] },
			token(role),
		);
		expect(beat.status).toBe(200);
		expect(await beat.json()).toMatchObject({ ended: served ? 1 : 0 });
	});
});

test("a pre-cutover session and token of someone in no allowed account serve nothing, and a member's are read again", async () => {
	const stranger = new Browser();
	await auth.join(env, { id: IDS.stranger, login: "stranger" }, NOW);
	// One GitHub has since revoked, as nothing here can read their invitations with.
	await env.DB.prepare("INSERT INTO tokens (github_id, access_token, updated_at) VALUES (?, ?, ?)")
		.bind(IDS.stranger, await seal(env, `token:${IDS.stranger}:access`, "ghu_revoked"), NOW)
		.run();
	const session = await auth.startSession(env, IDS.stranger, NOW);
	const held = await issue(IDS.stranger, "host", NOW);
	const res = await SELF.fetch(`${ORIGIN}/`, { headers: { Cookie: `__Host-session=${session}` }, redirect: "manual" });
	expect(res.status).toBe(302);
	expect(res.headers.get("Location")).toBe("/sign-in");
	expect((await ask("moq-dev/closed", held)).status).toBe(401);
	expect((await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${held}` } })).status).toBe(401);
	expect(stranger.fetch).toBeDefined();
	// A member whose row from before the cutover holds no membership yet gets it from GitHub at their next request.
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(IDS.member).run();
	await env.DB.prepare("UPDATE people SET members_at = NULL WHERE github_id = ?").bind(IDS.member).run();
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
});

test.each(["/", "/inbox", "/factory", "/queue", "/list?kind=quest&state=ready"])(
	"signed out, %s redirects to sign-in",
	async (path) => {
		const res = await new Browser().fetch(path);
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toMatch(/^\/sign-in(\?back=|$)/);
		// A signed-in outsider's old session is sent the same way, with nothing of the page.
		const outsider = await browser("outsider").fetch(path);
		expect(outsider.status).toBe(302);
		expect(await outsider.text()).not.toContain("moq-dev");
	},
);

test("signing in is refused with a 403 to someone in no allowed account, and stores nothing of them", async () => {
	const visitor = new Browser();
	const res = await visitor.signIn(github, "stranger");
	expect(res.status).toBe(403);
	expect(await res.text()).toContain("Not a member");
	expect(
		(await env.DB.prepare("SELECT 1 FROM people WHERE github_id = ?").bind(IDS.stranger).first()) ?? null,
	).toBeNull();
	expect(
		(await env.DB.prepare("SELECT 1 FROM sessions WHERE github_id = ?").bind(IDS.stranger).first()) ?? null,
	).toBeNull();
	expect((await visitor.fetch("/")).status).toBe(302);
});

test("an invitation not yet accepted is no membership", async () => {
	github.memberships.set("moq-dev/stranger", "pending");
	const res = await new Browser().signIn(github, "stranger");
	expect(res.status).toBe(403);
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
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(401);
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

test("a `quest login` code approved by someone who left every account issues no token", async () => {
	const approver = { githubId: IDS.member, session: await auth.startSession(env, IDS.member, NOW) };
	const device = await login.start(env, JSON.stringify({ label: "laptop" }), ORIGIN, NOW);
	expect(device).not.toBeNull();
	expect(await login.approve(env, approver, device?.user_code, NOW)).toBe(true);
	await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(IDS.member).run();
	const body = JSON.stringify({ device_code: device?.device_code });
	const collected = await login.collect(env, body, NOW + 1);
	expect(collected.status).toBe(400);
});

test("a `quest login` code collected after its approver lapsed keeps the host's old token", async () => {
	const approver = { githubId: IDS.member, session: await auth.startSession(env, IDS.member, NOW) };
	const device = await login.start(env, JSON.stringify({ label: "host", transcripts: true }), ORIGIN, NOW);
	expect(await login.approve(env, approver, device?.user_code, NOW)).toBe(true);
	// As a read that found they left and were invited nowhere records it.
	await env.DB.batch([
		env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(IDS.member),
		env.DB.prepare("INSERT OR REPLACE INTO account_reads SELECT ?1, github_id, ?2 FROM accounts").bind(IDS.member, NOW),
	]);
	const body = JSON.stringify({ device_code: device?.device_code });
	expect((await login.collect(env, body, NOW + 1)).status).toBe(400);
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(401);
	// Nor is their agreement to share transcripts taken from a code that issued nothing.
	expect(
		await env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?")
			.bind(IDS.member)
			.first<number | null>("transcripts_at"),
	).toBeNull();
	// The same code, once they belong again, replaces it.
	await env.DB.prepare(
		"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
	)
		.bind(IDS.member, MOQ_DEV, NOW)
		.run();
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	const again = await login.collect(env, body, NOW + 2);
	expect(again).toEqual({ status: 200, body: expect.anything() });
});

test("an account taken off the allow-list holds none of its members, at once", async () => {
	expect((await ask("moq-dev/closed", token("member"))).status).toBe(200);
	try {
		await disallow(env, MOQ_DEV, NOW);
		expect((await ask("moq-dev/closed", token("member"))).status).toBe(401);
		expect((await browser("member").fetch("/")).status).toBe(302);
		// Someone in another allowed account is untouched.
		expect((await ask("kixel-ai/internal", token("other"))).status).toBe(200);
	} finally {
		await env.DB.prepare("INSERT OR IGNORE INTO accounts (github_id, login, added_at) VALUES (?, 'moq-dev', 0)")
			.bind(MOQ_DEV)
			.run();
	}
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

test("a person's membership is each allowed account's, with owners as admins", async () => {
	const user = { id: IDS.owner, login: "owner" };
	expect((await members.lookup(env, user, NOW, NONE)).found).toEqual([{ accountId: MOQ_DEV, role: "admin" }]);
	expect((await members.lookup(env, { id: IDS.other, login: "other" }, NOW, NONE)).found).toEqual([
		{ accountId: KIXEL_AI, role: "member" },
	]);
	const outsider = await members.lookup(env, { id: IDS.outsider, login: "outsider" }, NOW, NONE);
	expect([outsider.found, outsider.failed]).toEqual([[], []]);
});

test("one account GitHub cannot read leaves the person's other memberships standing", async () => {
	github.memberships.set("moq-dev/other", "down");
	const read = await members.lookup(env, { id: IDS.other, login: "other" }, NOW, NONE);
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
	const read = await members.lookup(env, { id: IDS.member, login: "member" }, NOW, NONE);
	expect(read.login).toBe("member-renamed");
	expect(read.found).toEqual([{ accountId: MOQ_DEV, role: "member" }]);
	// Someone else now bears the old login.
	github.users.set("member", 99);
	github.memberships.set("moq-dev/member", "member");
	github.memberships.set("moq-dev/member-renamed", "none");
	github.memberships.set("kixel-ai/member", "none");
	expect((await members.lookup(env, { id: IDS.member, login: "member" }, NOW, NONE)).found).toEqual([]);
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
	const read = await members.lookup(env, { id: IDS.other, login: "other" }, NOW, NONE);
	expect(github.nameFailures).toBe(0);
	expect(read.login).toBe("other");
	expect(read.found).toEqual([{ accountId: KIXEL_AI, role: "member" }]);
	expect(read.failed).toEqual([]);
});

describe("outside collaborators", () => {
	test("land on their own repositories and see no member page, nor the links to one", async () => {
		const reader = browser("reader");
		const home = await reader.fetch("/");
		expect(home.status).toBe(302);
		expect(home.headers.get("Location")).toBe("/grants");
		for (const path of [
			"/factory",
			"/factory/pulls",
			"/factory/metrics",
			"/queue",
			"/inbox",
			"/list?kind=quest&state=ready",
		]) {
			const res = await reader.fetch(path);
			expect(res.status, path).toBe(302);
			expect(res.headers.get("Location"), path).toBe("/grants");
		}
		expect((await reader.post("/factory/classes", { class: "docs" })).status).toBe(404);
		const page = await reader.page("/grants");
		expect(page).not.toContain('href="/factory"');
		expect(page).not.toContain('href="/inbox"');
		expect(page).toContain("moq-dev/open");
		expect(page).not.toContain("moq-dev/closed");
		// Their own sign-ins are theirs to manage.
		expect((await reader.fetch("/tokens")).status).toBe(200);
		// A member invited nowhere has none.
		expect(await browser("member").page("/grants")).toContain("None right now.");
	});

	test("approve their own hosts' `quest login`", async () => {
		const reader = browser("reader");
		expect((await reader.fetch("/login")).status).toBe(200);
		const device = await login.start(env, JSON.stringify({ label: "laptop" }), ORIGIN, NOW);
		const approved = await reader.post("/login", { code: device?.user_code ?? "" });
		expect(approved.status).toBe(200);
		const collected = await login.collect(env, JSON.stringify({ device_code: device?.device_code }), NOW + 1);
		expect(collected.status).toBe(200);
		const issued = (collected.body as { access_token: string }).access_token;
		expect((await ask("moq-dev/open", issued)).status).toBe(200);
	});

	test("count toward merging only where GitHub lets them push", async () => {
		const body = (sha: string) =>
			`Fixes it.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${sha}\n- Class: \`docs\`\n`;
		for (const id of [OPEN, CLOSED]) {
			const head = await github.commit(id, github.repos.get(id)?.commit ?? null, { "fix.txt": "fixed\n" });
			github.setPull(id, { number: 1, sha: head, body: body(head) });
		}
		const posted = async (role: Role, id: number, number = 1) => {
			const res = await post("/reviews", { runs: [reviewRun(github, id, number)], outcomes: [] }, token(role));
			expect(res.status, await res.clone().text()).toBe(200);
			return viewsOf(id)
				.prepare("SELECT writer FROM review_records WHERE sender = ? AND number = ?")
				.bind(IDS[role], number)
				.first<number>("writer");
		};
		expect(await posted("reader", OPEN)).toBe(0);
		expect(await posted("writer", CLOSED)).toBe(1);
		// Promoted since their grants were last read: GitHub's answer now decides, not the cached read grant.
		github.collaborators.get("reader")?.set(OPEN, "write");
		const head = await github.commit(OPEN, github.repos.get(OPEN)?.commit ?? null, { "again.txt": "again\n" });
		github.setPull(OPEN, { number: 4, sha: head, body: body(head) });
		expect(await posted("reader", OPEN, 4)).toBe(1);
	});

	test("read a second repository they were invited to under another installation on their own token", async () => {
		const held = (role: Role, upstream: string, fork: string) => {
			const [owner, repo] = upstream.split("/");
			const [forkOwner, forkRepo] = fork.split("/");
			return post(
				"/forge/held",
				{
					sources: {
						upstream: { repository: { owner, repo } },
						fork: { repository: { owner: forkOwner, repo: forkRepo } },
					},
					branches: ["quest/m0/asks"],
				},
				token(role),
			);
		};
		const before = github.log.length;
		const read = await held("writer", "moq-dev/closed", "kixel-ai/internal");
		expect(read.status, await read.clone().text()).toBe(200);
		const reached = github.log.slice(before).filter((call) => call.path.startsWith("/repos/kixel-ai/internal"));
		expect(reached.length).toBeGreaterThan(0);
		expect(reached.every((call) => call.by === "person")).toBe(true);
		// One they were not invited to stays refused, under the same installation as their upstream or not.
		expect((await held("reader", "moq-dev/open", "moq-dev/closed")).status).toBe(404);
	});

	test("are listed no short links, which open only for members, and never read an admin's webhook spend", async () => {
		const listing = async (role: Role) =>
			(await (await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token(role)}` } })).json()) as {
				repositories: string[];
				slugs: Record<string, string>;
			};
		const writer = await listing("writer");
		expect(writer.repositories).toContain("moq-dev/closed");
		expect(writer.slugs).toEqual({});
		expect((await listing("member")).slugs["moq-dev/closed"]).toBeDefined();
		await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(IDS.writer).run();
		const spend = await SELF.fetch(`${ORIGIN}/repos/${CLOSED}/webhook-spend?from=1&to=2`, {
			headers: { Authorization: `Bearer ${token("writer")}` },
		});
		expect(spend.status).toBe(404);
	});

	test("a member who just became one is never signed out while GitHub cannot list their grant", async () => {
		github.memberships.set("moq-dev/member", "none");
		github.collaborators.set("member", new Map([[CLOSED, "write"]]));
		github.grantsDown = true;
		const at = NOW + 1000;
		vi.setSystemTime(at);
		await auth.reread(env, IDS.member, at - 1, at);
		const page = () => browser("member").fetch("/grants");
		expect((await page()).status).toBe(503);
		github.grantsDown = false;
		vi.setSystemTime(at + auth.ACCESS_RETRY + 1);
		expect((await page()).status).toBe(200);
	});

	test("a session ended while their grants are read again serves nothing", async () => {
		github.memberships.set("moq-dev/member", "none");
		github.collaborators.set("member", new Map([[CLOSED, "write"]]));
		github.grantsDown = true;
		const at = NOW + 1000;
		vi.setSystemTime(at);
		await auth.reread(env, IDS.member, at - 1, at);
		github.grantsDown = false;
		vi.setSystemTime(at + auth.ACCESS_RETRY + 1);
		// Signing out everywhere lands while GitHub lists their grants.
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname === "/user/installations") await env.DB.batch([auth.endSessions(env, IDS.member)]);
			return github.fetch(input, init);
		});
		expect((await browser("member").fetch("/grants")).status).toBe(302);
	});

	test("never read the private Nix cache on a grant alone", async () => {
		const res = await SELF.fetch("https://nix.kixel.quest/private/nix-cache-info", {
			headers: { Authorization: `Basic ${btoa(`quest:${token("writer")}`)}` },
		});
		expect(res.status).toBe(403);
	});

	test("lose a repository once GitHub drops their invitation and it is read again", async () => {
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
		github.collaborators.get("reader")?.delete(OPEN);
		vi.setSystemTime(NOW + auth.ACCESS_AGE - 1);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(404);
		expect((await ask("kixel-ai/internal", token("reader"))).status).toBe(200);
		// With none left, they are no one this site serves.
		github.collaborators.delete("reader");
		vi.setSystemTime(NOW + 2 * auth.ACCESS_AGE + 2);
		expect((await ask("kixel-ai/internal", token("reader"))).status).toBe(401);
		expect((await browser("reader").fetch("/grants")).headers.get("Location")).toMatch(/^\/sign-in/);
	});

	test("keep their grants for a bounded time while GitHub cannot list them", async () => {
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
		// `quest` asks this first, so the listing stands as last read too.
		const listing = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("reader")}` } });
		expect(listing.status).toBe(200);
		expect(((await listing.json()) as { repositories: string[] }).repositories).toEqual([
			"kixel-ai/internal",
			"moq-dev/open",
		]);
		vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + 1);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(503);
		github.grantsDown = false;
		vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + auth.ACCESS_RETRY + 2);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
	});

	test("a member invited to another account's repository sees none of it on member pages", async () => {
		const mixed = browser("mixed");
		for (const path of ["/", "/factory"]) expect(await mixed.page(path), path).not.toContain("kixel-ai/internal");
		// Their `quest` still works there, as the grant's.
		expect((await ask("kixel-ai/internal", token("mixed"))).status).toBe(200);
	});

	test("an account taken off the allow-list takes its collaborators' grants with it", async () => {
		try {
			await disallow(env, MOQ_DEV, NOW);
			expect((await ask("moq-dev/closed", token("writer"))).status).toBe(404);
			expect((await ask("kixel-ai/internal", token("writer"))).status).toBe(200);
		} finally {
			await env.DB.prepare("INSERT OR IGNORE INTO accounts (github_id, login, added_at) VALUES (?, 'moq-dev', 0)")
				.bind(MOQ_DEV)
				.run();
		}
	});

	test("a membership GitHub drops ends though their grants cannot be listed, and a member's listing never waits on grants", async () => {
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		// Only the grants failed: the member's listing stands on their membership.
		const listing = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("member")}` } });
		expect(listing.status).toBe(200);
		github.memberships.set("moq-dev/member", "none");
		vi.setSystemTime(NOW + auth.ACCESS_AGE + auth.ACCESS_RETRY + 2);
		expect((await ask("moq-dev/closed", token("member"))).status).not.toBe(200);
		// Whether an invitation stands for them is in doubt until their grants are listed, then they sign in again.
		const page = () => browser("member").fetch("/list?kind=quest&state=waiting&repo=moq-dev/closed");
		expect((await page()).status).toBe(503);
		github.grantsDown = false;
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 2 * auth.ACCESS_RETRY + 3);
		expect((await page()).status).toBe(302);
	});

	test("a step that writes or maintains never stands on a fresh read grant beside a stale membership", async () => {
		github.memberships.set("kixel-ai/reader", "down");
		const later = NOW + auth.ACCESS_AGE + 1;
		vi.setSystemTime(later);
		expect(await auth.reread(env, IDS.reader, later - 1, later, [INTERNAL])).toBe(true);
		expect(await auth.reread(env, IDS.reader, later - 1, later, [INTERNAL], Access.write)).toBe(false);
		expect(await auth.reread(env, IDS.writer, later - 1, later, [INTERNAL], Access.write)).toBe(true);
		expect(await auth.reread(env, IDS.reader, later - 1, later, [INTERNAL], Access.maintain)).toBe(false);
	});

	test("never rebuild the views, whatever their row says", async () => {
		await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = ?").bind(IDS.writer).run();
		expect((await post("/rebuild", {}, token("writer"))).status).toBe(403);
	});

	test("post their own decisions only where GitHub lets them push", async () => {
		const decision = {
			repository: "moq-dev/open",
			number: 1,
			session: "reader-s",
			index: 1,
			at: at(0),
			title: "Ship it",
			actor: {
				role: "implementing",
				harness: "claude",
				model: "claude-opus-5-5",
				effort: "high",
				arm: "B",
				cohort: "c1",
			},
			category: "plan",
			surfaced: true,
			recommended: "Ship",
			picked: "Ship",
			answer: "agreed",
			outcome: null,
			load: { prompts: 1, waiting: 0, answerMs: 1000 },
			disputes: [],
			rulesVersion: "rules-1",
		};
		// These weigh on relaxing merge gates, so a read grant posts none.
		const read = await post("/decisions", { decisions: [decision] }, token("reader"));
		expect(read.status, await read.clone().text()).toBe(200);
		expect(await read.json()).toMatchObject({ decisions: 0 });
		const res = await post(
			"/decisions",
			{ decisions: [{ ...decision, repository: "moq-dev/closed", session: "writer-s" }] },
			token("writer"),
		);
		expect(res.status, await res.clone().text()).toBe(200);
		expect(await res.json()).toMatchObject({ decisions: 1, refused: [] });
		const elsewhere = await post(
			"/decisions",
			{ decisions: [{ ...decision, repository: "moq-dev/closed" }] },
			token("reader"),
		);
		expect(elsewhere.status).toBe(404);
	});

	test("a listing whose grants were never read in full, or not within the grace, is asked again rather than served short", async () => {
		const listing = () => SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("mixed")}` } });
		// As a Tokens object from before grants leaves them.
		await env.DB.prepare("DELETE FROM account_reads WHERE github_id = ?").bind(IDS.mixed).run();
		github.grantsDown = true;
		expect((await listing()).status).toBe(503);
		github.grantsDown = false;
		vi.setSystemTime(NOW + auth.ACCESS_RETRY + 1);
		expect((await listing()).status).toBe(200);
		// GitHub cannot list them for longer than the grace: the grant lapsed, so the listing would lack it.
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + auth.ACCESS_RETRY + 2);
		expect((await listing()).status).toBe(503);
	});

	test("a sign-in GitHub half answers still takes away the membership it said ended", async () => {
		github.memberships.set("moq-dev/member", "none");
		github.grantsDown = true;
		const res = await new Browser().signIn(github, "member");
		expect(res.status).toBe(503);
		expect(
			await env.DB.prepare("SELECT 1 FROM org_memberships WHERE github_id = ?").bind(IDS.member).first(),
		).toBeNull();
	});

	test("page through a repository's open pull requests on this site", async () => {
		const views = viewsOf(OPEN);
		await views.batch(
			Array.from({ length: 60 }, (_, i) =>
				views
					.prepare(
						`INSERT OR REPLACE INTO pulls (repository_id, number, title, url, author, base, head_ref, head_sha, draft, held,
							handed_back, waits, updated_at) VALUES (?, ?, ?, ?, 'member', 'main', 'b', 'x', 0, 0, 0, '[]', '')`,
					)
					.bind(OPEN, 100 + i, `Change ${100 + i}`, `https://github.com/moq-dev/open/pull/${100 + i}`),
			),
		);
		const first = await browser("reader").page("/grants");
		expect(first).toContain("Change 159");
		expect(first).not.toContain("Change 109");
		const older = /href="(\/grants\?repo=moq-dev%2Fopen&amp;before=\d+)"/.exec(first)?.[1];
		expect(older).toBeDefined();
		const next = await browser("reader").page((older ?? "").replaceAll("&amp;", "&"));
		expect(next).toContain("Change 109");
		expect(next).not.toContain("Change 159");
		expect(next).not.toContain("kixel-ai/internal");
		// Past the oldest, it says so rather than that none are open.
		expect(await browser("reader").page("/grants?repo=moq-dev%2Fopen&before=1")).toContain(
			"No older open pull requests.",
		);
		// Another person's repository is no page of theirs.
		expect(await browser("reader").page("/grants?repo=moq-dev%2Fclosed&before=999")).not.toContain("moq-dev/closed");
	});

	test("a sign-in GitHub half answers lapses grants past the grace at once", async () => {
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + 1);
		expect((await new Browser().signIn(github, "reader")).status).toBe(503);
		expect(await env.DB.prepare("SELECT 1 FROM repo_grants WHERE github_id = ?").bind(IDS.reader).first()).toBeNull();
		expect((await ask("moq-dev/open", token("reader"))).status).not.toBe(200);
	});

	test("someone who just left an account is never listed short of the grants it was never read for", async () => {
		// mixed leaves moq-dev, where they hold no invitation, while GitHub cannot list their grants.
		github.memberships.set("moq-dev/mixed", "none");
		github.grantsDown = true;
		expect((await new Browser().signIn(github, "mixed")).status).toBe(503);
		const listing = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("mixed")}` } });
		expect(listing.status).toBe(503);
		github.grantsDown = false;
		vi.setSystemTime(NOW + auth.ACCESS_RETRY + 1);
		const whole = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("mixed")}` } });
		expect(whole.status).toBe(200);
		expect(((await whole.json()) as { repositories: string[] }).repositories).toEqual(["kixel-ai/internal"]);
	});
	test("a member whose own account and grants GitHub cannot read just now is still listed within the grace", async () => {
		github.memberships.set("moq-dev/member", "down");
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		const listing = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("member")}` } });
		expect(listing.status).toBe(200);
		expect(((await listing.json()) as { repositories: string[] }).repositories).toEqual([
			"moq-dev/closed",
			"moq-dev/open",
		]);
	});

	test("two reads that each list another account's grants together make a listing whole", async () => {
		// mixed leaves moq-dev, where they were since invited to read moq-dev/open.
		github.memberships.set("moq-dev/mixed", "none");
		github.collaborators.get("mixed")?.set(OPEN, "read");
		const listing = () => SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("mixed")}` } });
		github.grantsDownIn.add(30);
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		expect((await listing()).status).toBe(503);
		github.grantsDownIn.clear();
		github.grantsDownIn.add(31);
		vi.setSystemTime(NOW + auth.ACCESS_AGE + auth.ACCESS_RETRY + 2);
		const whole = await listing();
		expect(whole.status).toBe(200);
		expect(((await whole.json()) as { repositories: string[] }).repositories).toEqual([
			"kixel-ai/internal",
			"moq-dev/open",
		]);
	});

	test("a sign-in that succeeds on a membership still lapses another account's grants past the grace", async () => {
		github.grantsDown = true;
		vi.setSystemTime(NOW + auth.MEMBERSHIP_GRACE + 1);
		expect((await new Browser().signIn(github, "mixed")).headers.get("Location")).toBe("/");
		expect(await env.DB.prepare("SELECT 1 FROM repo_grants WHERE github_id = ?").bind(IDS.mixed).first()).toBeNull();
	});
	test("a returning collaborator whose last invitation ended is refused at sign-in, and their hosts with them", async () => {
		github.collaborators.delete("reader");
		expect((await new Browser().signIn(github, "reader")).status).toBe(403);
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(401);
	});

	test("never send quota samples into the factory's charts", async () => {
		const upload = {
			host: "laptop",
			at: NOW / 1000,
			samples: [{ resource: "core", limit: 5000, used: 1, reset: NOW / 1000 + 1800 }],
		};
		expect((await post("/quota", upload, token("reader"))).status).toBe(403);
		expect((await post("/quota", upload, token("member"))).status).toBe(200);
	});

	test("a granted repository dropped and indexed again is served at once, with no GitHub read", async () => {
		const listing = async () => {
			const res = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("reader")}` } });
			expect(res.status).toBe(200);
			return ((await res.json()) as { repositories: string[] }).repositories;
		};
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(OPEN))).remove(OPEN, 30);
		expect(await listing()).toEqual(["kixel-ai/internal"]);
		await deliver("installation", { action: "created", installation: { id: 30 } });
		await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(OPEN))));
		const before = github.log.length;
		expect(await listing()).toEqual(["kixel-ai/internal", "moq-dev/open"]);
		expect(github.log.slice(before).filter((call) => call.path.startsWith("/user/installations"))).toEqual([]);
	});

	test("a reinstall under a new installation keeps serving the grant", async () => {
		github.installations.delete(30);
		github.installations.set(33, { account: "moq-dev", repositories: new Set([OPEN, CLOSED]), suspended: false });
		await deliver("installation", { action: "created", installation: { id: 33 } });
		for (const id of [OPEN, CLOSED]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
		await deliver("installation", { action: "deleted", installation: { id: 30 } });
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
		expect((await ask("moq-dev/closed", token("writer"))).status).toBe(200);
	});

	test("a refresh while a granted repository is not indexed still serves it once it is", async () => {
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(OPEN))).remove(OPEN, 30);
		vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
		expect((await ask("kixel-ai/internal", token("reader"))).status).toBe(200);
		expect(
			await env.DB.prepare("SELECT 1 FROM repo_grants WHERE github_id = ? AND repository_id = ?")
				.bind(IDS.reader, OPEN)
				.first(),
		).not.toBeNull();
		await deliver("installation", { action: "created", installation: { id: 30 } });
		await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(OPEN))));
		expect((await ask("moq-dev/open", token("reader"))).status).toBe(200);
	});

	test("a repository added to an installation after a listing is served from the next refresh", async () => {
		const added = 303;
		await github.createRepo(added, "moq-dev", "added", TREE);
		github.setPull(added, { number: 1, user: "member" });
		github.collaborators.get("reader")?.set(added, "read");
		github.installations.get(30)?.repositories.add(added);
		await deliver("installation", { action: "created", installation: { id: 30 } });
		await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(added))));
		try {
			expect((await ask("moq-dev/added", token("reader"))).status).toBe(404);
			vi.setSystemTime(NOW + auth.ACCESS_AGE + 1);
			expect((await ask("moq-dev/added", token("reader"))).status).toBe(200);
		} finally {
			await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(added))).remove(added, 30);
		}
	});
	test("keep their hosts signed in while their only repository's installation is reinstalled", async () => {
		// The old installation goes first, so the repository leaves the index before the new one indexes it.
		github.installations.delete(30);
		await deliver("installation", { action: "deleted", installation: { id: 30 } });
		const gap = await SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token("writer")}` } });
		expect(gap.status).toBe(200);
		github.installations.set(33, { account: "moq-dev", repositories: new Set([OPEN, CLOSED]), suspended: false });
		await deliver("installation", { action: "created", installation: { id: 33 } });
		for (const id of [OPEN, CLOSED]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
		expect((await ask("moq-dev/closed", token("writer"))).status).toBe(200);
	});

	test("read a public repository they were not invited to beside one they were", async () => {
		const read = await post(
			"/forge/held",
			{
				sources: {
					upstream: { repository: { owner: "moq-dev", repo: "closed" } },
					fork: { repository: { owner: "moq-dev", repo: "open" } },
				},
				branches: ["quest/m0/asks"],
			},
			token("writer"),
		);
		expect(read.status, await read.clone().text()).toBe(200);
	});
});
