import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	runInDurableObject,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { describe, overloaded, type Pager, QUIET } from "../src/alert";
import worker from "../src/index";
import type { Repository } from "../src/repository";

// The error every query of the site failed with on 2026-11-25, after about four factory report loads in a row.
const RECORDED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.: SQLITE_ERROR";

const NOW = Date.UTC(2026, 10, 26, 12);

let posts: { url: string; body: { content: string; allowed_mentions: unknown } }[];
/** The status the webhook answers next; built in the mock, since a Response cannot cross into the object. */
let status: number;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	posts = [];
	status = 204;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		posts.push({ url: String(input), body: JSON.parse(String(init?.body)) });
		const res = new Response(status === 204 ? null : "unknown webhook", { status });
		status = 204;
		return res;
	});
	for (const name of ["pager", "pager:nix"])
		await runInDurableObject(env.PAGER.get(env.PAGER.idFromName(name)), async (_, state) => {
			await state.storage.deleteAll();
		});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** Makes every D1 query of the Worker fail with the recorded overload. */
function overload() {
	vi.spyOn(env.DB, "prepare").mockImplementation(() => {
		throw new Error(RECORDED);
	});
}

test("a request failing on the recorded overload pages the alert webhook once an hour", async () => {
	overload();
	const res = await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	expect(res.status).toBe(500);
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.url).toBe(env.ALERT_WEBHOOK);
	expect(posts[0]?.body.content).toContain("D1 is overloaded");
	expect(posts[0]?.body.content).toContain(RECORDED);
	expect(posts[0]?.body.allowed_mentions).toEqual({ parse: [] });

	// The same burst stays quiet; one after the quiet hour pages again.
	await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	vi.setSystemTime(NOW + QUIET - 1);
	await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	vi.setSystemTime(NOW + QUIET);
	await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	await vi.waitFor(() => expect(posts).toHaveLength(2));
});

/** Makes every D1 query of the Worker fail with an error that is not an overload. */
function broken() {
	vi.spyOn(env.DB, "prepare").mockImplementation(() => {
		throw new Error("D1_ERROR: no such table: people: SQLITE_ERROR");
	});
}

test("a request failing with an unhandled error answers its ray and pages once an hour, apart from an overload", async () => {
	broken();
	const headers = { "cf-ray": "9f1c2d3e4a5b6c7d-AMS", Cookie: "__Host-session=x" };
	const res = await SELF.fetch("https://kixel.quest/", { headers });
	expect(res.status).toBe(500);
	const body = await res.text();
	expect(JSON.parse(body)).toEqual({
		error: "D1_ERROR: no such table: people: SQLITE_ERROR",
		ray: "9f1c2d3e4a5b6c7d-AMS",
	});
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.url).toBe(env.ALERT_WEBHOOK);
	expect(posts[0]?.body.content).toContain("route GET /");
	expect(posts[0]?.body.content).toContain(`version ${env.VERSION.id}`);
	expect(posts[0]?.body.content).toContain("ray 9f1c2d3e4a5b6c7d-AMS");
	expect(posts[0]?.body.content).toContain("no such table");

	// A second error within the hour posts nothing more; an overload in it still pages, and one after it pages again.
	await SELF.fetch("https://kixel.quest/", { headers });
	overload();
	await SELF.fetch("https://kixel.quest/", { headers });
	await vi.waitFor(() => expect(posts).toHaveLength(2));
	expect(posts[1]?.body.content).toContain("D1 is overloaded");
	broken();
	vi.setSystemTime(NOW + QUIET);
	await SELF.fetch("https://kixel.quest/", { headers });
	await vi.waitFor(() => expect(posts).toHaveLength(3));
});

test("an API route's failure names the route, not the middleware it runs under", async () => {
	broken();
	const res = await SELF.fetch("https://kixel.quest/forge", { headers: { Authorization: "Bearer x" } });
	expect(res.status).toBe(500);
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.body.content).toContain("route GET /forge,");
});

test("a Nix cache request failing with an unhandled error pages with its ray, as a site route does", async () => {
	broken();
	const res = await SELF.fetch("https://nix.kixel.quest/private/nix-cache-info", {
		headers: { Authorization: "Bearer x", "cf-ray": "8e0b1c2d3f4a5b6c-AMS" },
	});
	expect(res.status).toBe(500);
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.body.content).toContain("route GET nix,");
	expect(posts[0]?.body.content).toContain("ray 8e0b1c2d3f4a5b6c-AMS");
	// It has a quiet hour of its own, so a site route failing within the hour still pages.
	await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	await vi.waitFor(() => expect(posts).toHaveLength(2));
	expect(posts[1]?.body.content).toContain("route GET /");
});

test("a Nix cache read no bucket could answer pages, though Nix is only told to retry", async () => {
	// Every bucket read fails, as in a B2 outage: the mock's JSON parse of a read's empty body throws.
	const res = await SELF.fetch(`https://nix.kixel.quest/${"0".repeat(32)}.narinfo`, {
		headers: { "cf-ray": "7d0a1b2c3e4f5a6b-AMS" },
	});
	expect(res.status).toBe(503);
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.body.content).toContain("route GET nix,");
	expect(posts[0]?.body.content).toContain("could be read");
	expect(posts[0]?.body.content).toContain("ray 7d0a1b2c3e4f5a6b-AMS");
});

test("a malformed form is the sender's mistake, not a page", async () => {
	const res = await SELF.fetch("https://kixel.quest/theme", {
		method: "POST",
		headers: { "Content-Type": "multipart/form-data; boundary=x", Origin: "https://kixel.quest" },
		body: "not multipart",
	});
	expect(res.status).toBe(400);
	broken();
	await SELF.fetch("https://kixel.quest/", { headers: { Cookie: "__Host-session=x" } });
	await vi.waitFor(() => expect(posts).toHaveLength(1));
});

test("an overload pages only as an overload, even through a request", async () => {
	overload();
	const res = await SELF.fetch("https://kixel.quest/", {
		headers: { Cookie: "__Host-session=x", "cf-ray": "abc-AMS" },
	});
	expect(res.status).toBe(500);
	expect(await res.json()).toMatchObject({ ray: "abc-AMS" });
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.body.content).toContain("D1 is overloaded");
	expect(posts[0]?.body.content).not.toContain("a request failed");
});

test("a failed post leaves the next overload free to page", async () => {
	status = 404;
	await runInDurableObject(env.PAGER.get(env.PAGER.idFromName("pager")), async (pager: Pager) => {
		await expect(pager.page("overload", RECORDED, NOW)).rejects.toThrow("answered 404");
		expect(await pager.page("overload", RECORDED, NOW + 1)).toBe(true);
	});
});

test("an overload a background job catches and logs pages", async () => {
	console.error("acme/widgets runs:", new Error("reading runs failed", { cause: new Error(RECORDED) }));
	await vi.waitFor(() => expect(posts).toHaveLength(1));
	expect(posts[0]?.body.content).toContain(RECORDED);
	expect(posts[0]?.body.content).not.toContain("reading runs failed");
});

test("a logged error keeps its message, frames, and cause as text", () => {
	const text = describe(new TypeError("no such method", { cause: new Error("the object restarted") }));
	expect(text).toMatch(/^TypeError: no such method\n {4}at .+\n/);
	expect(text).toContain("\ncaused by Error: the object restarted\n");
	const sweep = describe(new AggregateError([new Error("GitHub 502"), "not an error"], "1 of 2 reads failed"));
	expect(sweep).toMatch(/^AggregateError: 1 of 2 reads failed\n/);
	expect(sweep).toContain("\ncaused by Error: GitHub 502\n");
});

test("only an overload pages, however deeply it is wrapped", () => {
	const overload = new Error(RECORDED);
	expect(overloaded(overload)).toBe(overload);
	expect(overloaded(new Error("reading the factory failed", { cause: overload }))).toBe(overload);
	expect(overloaded(new AggregateError([new Error("GitHub 502"), overload], "sweeping 3 repositories failed"))).toBe(
		overload,
	);
	expect(overloaded(new Error("D1_ERROR: UNIQUE constraint failed: people.github_id: SQLITE_CONSTRAINT"))).toBeNull();
	expect(overloaded(["reading access failed", [new Error("GitHub 502"), overload]])).toBe(overload);
	expect(overloaded(new Error("D1_ERROR: UNIQUE constraint failed: people.github_id: SQLITE_CONSTRAINT"))).toBeNull();
	expect(overloaded(new Error(`GitHub 422: {"message":"${RECORDED}"}`))).toBeNull();
	expect(overloaded(RECORDED)).toBeNull();
});

test("an alarm the overload fails uncaught pages", async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	const repository = env.REPOSITORY.get(env.REPOSITORY.idFromName("1"));
	await runInDurableObject(repository, async (instance: Repository, state) => {
		const info = { id: 1, installationId: 1, owner: "acme", name: "widgets", defaultBranch: "main", private: false };
		await state.storage.put({ info: { ...info, generation: 0 }, "due:index": NOW });
		overload();
		await expect(instance.alarm()).rejects.toThrow("D1 DB is overloaded");
	});
	await vi.waitFor(() => expect(posts).toHaveLength(1));
});

test("a sweep failing on the recorded overload pages", async () => {
	overload();
	const ctx = createExecutionContext();
	worker.scheduled(createScheduledController(), env, ctx);
	await expect(waitOnExecutionContext(ctx)).rejects.toThrow("D1 DB is overloaded");
	await vi.waitFor(() => expect(posts).toHaveLength(1));
});
