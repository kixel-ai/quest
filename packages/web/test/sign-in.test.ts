import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import { Browser, createApp as create, ORIGIN } from "./browser";
import { FakeGitHub, TOKEN_LIFETIME } from "./fake-github";
import { expectRebuilt, resetRaw } from "./raw";

let github: FakeGitHub;

const createApp = (login?: string, owner?: string) => create(github, login, owner);

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	await env.DB.batch(["sessions", "tokens", "people", "app"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
	github = new FakeGitHub();
	github.users.set("alice", 1);
	github.users.set("bob", 2);
	github.users.set("carol", 3);
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-12T12:00:00Z") });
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

test("a fresh deployment offers the manifest to the configured organization", async () => {
	const html = await new Browser().page();
	expect(html).toContain("https://github.com/organizations/kixel-ai/settings/apps/new?state=");
	expect(html).toContain("/sign-in/callback");
});

test("the manifest flow stores the App sealed and makes its creator the first admin", async () => {
	const alice = await createApp();
	expect(await alice.page()).toMatch(/Signed in as <strong[^>]*>alice<\/strong>/);
	expect(await alice.page("/people")).toContain("Admins: alice");

	const row = await env.DB.prepare("SELECT * FROM app").first<Record<string, string>>();
	expect(row?.client_id).toBe(github.clientId);
	for (const secret of [github.clientSecret, github.pem, github.webhookSecret]) {
		expect(JSON.stringify(row)).not.toContain(secret.slice(0, 20));
	}
	const tokens = await env.DB.prepare("SELECT * FROM tokens").all();
	expect(JSON.stringify(tokens.results)).not.toMatch(/gh[ur]_/);

	// The setup page is gone once the App exists: a signed-out visitor is sent to sign in.
	const out = await new Browser().fetch("/");
	expect([out.status, out.headers.get("Location")]).toEqual([302, "/sign-in"]);
});

test("an App owned by anyone but the organization is refused", async () => {
	const browser = new Browser();
	const state = (await browser.page()).match(/state=([\w-]+)/)?.[1];
	github.conversions.set("conversion", { owner: "mallory", type: "User" });
	const res = await browser.fetch(`/setup/callback?code=conversion&state=${state}`);
	expect(res.status).toBe(403);
	expect(await auth.loadApp(env)).toBeNull();
});

test("a setup callback without its browser's state is refused", async () => {
	await new Browser().page();
	github.conversions.set("conversion", { owner: "kixel-ai", type: "Organization" });
	const res = await new Browser().fetch("/setup/callback?code=conversion&state=guess");
	expect(res.status).toBe(400);
	expect(await auth.loadApp(env)).toBeNull();
});

test("a setup callback whose code GitHub does not know asks to start again", async () => {
	const browser = new Browser();
	const state = (await browser.page()).match(/state=([\w-]+)/)?.[1];
	const res = await browser.fetch(`/setup/callback?code=made-up&state=${state}`);
	expect(res.status).toBe(400);
	expect(await res.text()).toBe("Setup expired; start again.");
	expect(await auth.loadApp(env)).toBeNull();
});

test("a sign-in callback whose code GitHub rejects asks to start again", async () => {
	await createApp();
	const browser = new Browser();
	const state = new URL((await browser.fetch("/sign-in")).headers.get("Location") ?? "").searchParams.get("state");
	const res = await browser.fetch(`/sign-in/callback?code=made-up&state=${state}`);
	expect(res.status).toBe(400);
	expect(await res.text()).toBe("Sign-in expired; start again.");
});

test("a member of an allowed account signs in, and is no admin", async () => {
	await createApp();
	const bob = new Browser();
	const res = await bob.signIn(github, "bob");
	expect(res.headers.get("Location")).toBe("/");
	expect(github.hasGrant("bob")).toBe(true);
	expect(await bob.page()).toMatch(/Signed in as <strong[^>]*>bob<\/strong><\/p>/);
	expect((await bob.fetch("/people")).status).toBe(404);
	expect((await bob.fetch("/repos")).status).toBe(404);
	// Signing in again keeps one row, with the login GitHub has now.
	github.users.delete("bob");
	github.users.set("robert", 2);
	await new Browser().signIn(github, "robert");
	expect(await env.DB.prepare("SELECT login FROM people WHERE github_id = 2").all()).toMatchObject({
		results: [{ login: "robert" }],
	});
});

test("signing in returns to the page that sent there, and only ever on this site", async () => {
	await createApp();
	for (const [back, to] of [
		["/login?code=BCDF-GHJK", "https://kixel.quest/login?code=BCDF-GHJK"],
		["//evil.example/x", "https://kixel.quest/"],
		["https://evil.example/", "https://kixel.quest/"],
		["http://[", "https://kixel.quest/"],
	] as const) {
		const browser = new Browser();
		const start = await browser.fetch(`/sign-in?back=${encodeURIComponent(back)}`);
		const res = await browser.fetch(github.authorize(start.headers.get("Location") ?? "", "bob"));
		expect(res.headers.get("Location"), back).toBe(to);
	}
});

test("an hour later a request still acts as the person after a refresh", async () => {
	const alice = await createApp();
	vi.setSystemTime(Date.now() + TOKEN_LIFETIME + 1);

	// Allowing an account looks it up on GitHub as alice, which needs a live token.
	const res = await alice.post("/accounts", { login: "carol" });
	expect(res.headers.get("Location")).toBe("/people");
	expect(github.refreshes).toBe(1);
	expect(await alice.page("/people")).toContain("carol");
	expect(await alice.page()).toMatch(/Signed in as <strong[^>]*>alice<\/strong>/);
});

test("concurrent refreshes both get a working token", async () => {
	await createApp();
	vi.setSystemTime(Date.now() + TOKEN_LIFETIME + 1);
	const tokens = await Promise.all([1, 2].map(() => auth.userToken(env, 1, Date.now())));
	expect(github.refreshes).toBe(1);
	for (const token of tokens) {
		const res = await github.fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}` } });
		expect(res.status).toBe(200);
	}
});

test("a session ends after its lifetime even while the person's token lives on", async () => {
	const old = await createApp();
	vi.setSystemTime(Date.now() + auth.SESSION_AGE - TOKEN_LIFETIME);
	const fresh = new Browser();
	expect((await fresh.signIn(github, "alice")).headers.get("Location")).toBe("/");
	vi.setSystemTime(Date.now() + 2 * TOKEN_LIFETIME);
	expect((await old.fetch("/")).status).toBe(302);
	expect(await fresh.page()).toMatch(/Signed in as <strong[^>]*>alice<\/strong>/);
});

test("the person stays signed in on a second device, and signing out everywhere revokes the token", async () => {
	const desktop = await createApp();
	const phone = new Browser();
	expect((await phone.signIn(github, "alice")).headers.get("Location")).toBe("/");
	expect(await phone.page()).toMatch(/Signed in as <strong[^>]*>alice<\/strong>/);

	// Signing out one device leaves the other.
	await phone.post("/sign-out");
	expect((await phone.fetch("/")).status).toBe(302);
	expect(await desktop.page()).toMatch(/Signed in as <strong[^>]*>alice<\/strong>/);

	expect((await phone.signIn(github, "alice")).headers.get("Location")).toBe("/");
	await desktop.post("/sign-out/everywhere");
	expect(github.hasGrant("alice")).toBe(false);
	expect((await desktop.fetch("/")).status).toBe(302);
	expect((await phone.fetch("/")).status).toBe(302);
});

test("allowing an account GitHub does not know is refused", async () => {
	const alice = await createApp();
	expect((await alice.post("/accounts", { login: "nobody" })).status).toBe(400);
	expect((await alice.post("/accounts", { login: "../user" })).status).toBe(400);
});

test("a cross-site post is refused", async () => {
	const alice = await createApp();
	const res = await alice.fetch("/sign-out/everywhere", {
		method: "POST",
		body: new URLSearchParams(),
		headers: { Origin: "https://evil.example" },
	});
	expect(res.status).toBe(403);
	expect(github.hasGrant("alice")).toBe(true);
});

test("a body that is not a form is refused as the sender's mistake, not paged as the site's", async () => {
	const alice = await createApp();
	for (const path of ["/login", "/accounts", "/theme"]) {
		const res = await alice.fetch(path, {
			method: "POST",
			body: JSON.stringify({ code: "BCDF-GHJK" }),
			headers: { Origin: ORIGIN, "Content-Type": "application/json" },
		});
		expect(res.status, path).toBe(400);
		expect(await res.text(), path).toBe("Not a form.");
	}
});
