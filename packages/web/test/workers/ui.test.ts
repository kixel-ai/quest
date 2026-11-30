import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { ASSETS } from "../../src/ui/assets.gen";
import { type Browser, createApp, ORIGIN } from "../browser";
import { FakeGitHub } from "../fake-github";
import { issue } from "../issue";

let github: FakeGitHub;
let alice: Browser;

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	await env.DB.batch(["sessions", "tokens", "people", "app"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
	github = new FakeGitHub();
	github.users.set("alice", 1);
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	alice = await createApp(github);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("the built stylesheet and script are served by their hashed names, cached for good", async () => {
	for (const [path, type, holds] of [
		[ASSETS.css, "text/css", "--color-canvas"],
		[ASSETS.js, "text/javascript", "data-live-region"],
	] as const) {
		expect(path).toMatch(/^\/assets\/app\.[0-9a-f]{16}\.(css|js)$/);
		const res = await env.ASSETS.fetch(`${ORIGIN}${path}`);
		expect(res.status, path).toBe(200);
		expect(res.headers.get("Content-Type"), path).toContain(type);
		expect(res.headers.get("Cache-Control"), path).toBe("public, max-age=31536000, immutable");
		expect(await res.text(), path).toContain(holds);
	}
	const page = await alice.page("/");
	expect(page).toContain(`<link rel="stylesheet" href="${ASSETS.css}"/>`);
	expect(page).toContain(`<script type="module" src="${ASSETS.js}"></script>`);
});

test("the favicon is an SVG, and the header draws the same mark", async () => {
	const res = await env.ASSETS.fetch(`${ORIGIN}/favicon.svg`);
	expect(res.status).toBe(200);
	expect(res.headers.get("Content-Type")).toContain("image/svg+xml");
	const icon = await res.text();
	const shapes = icon.match(/^<svg [^>]*>(.+)<\/svg>$/)?.[1];
	expect(shapes).toContain('fill="#ffb020"');
	const page = await alice.page("/");
	expect(page).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml"/>');
	expect(page.match(/<a href="\/"[^>]*><svg [^>]*>(.+?)<\/svg>/)?.[1]).toBe(shapes);
});

test("every page runs only this origin's script and styles", async () => {
	const res = await alice.fetch("/factory");
	const policy = res.headers.get("Content-Security-Policy") ?? "";
	expect(policy).toContain("script-src 'self'");
	expect(policy).toContain("style-src 'self'");
	expect(policy).toContain("connect-src 'self' wss://kixel.quest");
	expect(policy).toContain("form-action 'self' https://github.com");
	expect(policy).toContain("frame-ancestors 'none'");
	// Nothing inline that the policy would block.
	const html = await res.text();
	expect(html).not.toMatch(/<style|style="|<script>/);
});

test("the header marks the route shown, and its account menu holds signing out", async () => {
	const inbox = await alice.page("/inbox");
	expect(inbox).toMatch(/<a href="\/inbox" aria-current="page"[^>]*>Inbox<span[^>]*>0<\/span><\/a>/);
	expect(inbox).not.toMatch(/<a href="\/factory" aria-current/);
	expect(inbox).toContain("<title>Inbox · Kixel Quest</title>");
	// The list a home number opens is the overview's.
	expect(await alice.page("/list?kind=dropped")).toMatch(/<a href="\/" aria-current="page"/);

	const menu = inbox.slice(inbox.indexOf("<details data-menu"), inbox.indexOf("</details>"));
	expect(menu).toMatch(/Signed in as <strong[^>]*>alice<\/strong> \(admin\)/);
	expect(menu).toContain('href="/tokens"');
	expect(menu).toContain('action="/sign-out"');
	// Signing out everywhere asks first, saying it revokes the hosts' tokens.
	expect(menu).toMatch(/action="\/sign-out\/everywhere" data-confirm="[^"]*revoke every token your hosts use/);
	// Nothing destructive sits outside it.
	expect(inbox.replace(menu, "")).not.toContain("/sign-out");
	// The dialog that asks.
	expect(inbox).toContain('<dialog id="confirm"');
});

test("a theme picked in the menu sticks to every page until set back to the system's", async () => {
	expect(await alice.page("/")).toContain('<html lang="en"><head>');
	const res = await alice.post("/theme", { theme: "dark", back: "/factory?days=7" });
	expect(res.status).toBe(303);
	const site = new URL(res.headers.get("Location") ?? "");
	expect(site.pathname + site.search).toBe("/factory?days=7");
	expect(await alice.page("/factory?days=7")).toContain('<html lang="en" data-theme="dark">');
	expect(await alice.page("/inbox")).toMatch(/name="theme" value="dark" aria-pressed="true"/);

	await alice.post("/theme", { theme: "light", back: "/" });
	expect(await alice.page("/")).toContain('<html lang="en" data-theme="light">');
	await alice.post("/theme", { theme: "system", back: "/" });
	expect(await alice.page("/")).toContain('<html lang="en"><head>');

	expect((await alice.post("/theme", { theme: "neon", back: "/" })).status).toBe(400);
	// Never back to another site.
	for (const back of [
		"https://evil.example/",
		"//evil.example/",
		"/\\evil.example/",
		"/.//evil.example/",
		"/./\\evil.example/",
	]) {
		const away = new URL((await alice.post("/theme", { theme: "dark", back })).headers.get("Location") ?? "");
		expect(away.origin, back).toBe(site.origin);
	}
});

test("revoking a token asks first", async () => {
	await issue(1, "fedora", Date.now());
	expect(await alice.page("/tokens")).toMatch(
		/action="\/tokens\/\d+\/revoke" data-confirm="Revoke fedora&#39;s token\?/,
	);
});
