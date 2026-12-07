import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Cache, type Limits } from "../src/cache";
import * as spend from "../src/spend";

const INSTALLATION = 7;
const API = "https://api.github.com";

/** A GitHub that answers each GET with its body's ETag, and a request already holding it with a free 304. */
class Etagged {
	readonly bodies = new Map<string, string>();
	/** Each request: its method, path and query, the ETag it held, and the status it got. */
	readonly sent: { method: string; path: string; held: string | null; since: string | null; status: number }[] = [];
	used = 0;
	/** Whether GitHub answers every request with a 502. */
	down = false;

	readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		const path = `${url.pathname}${url.search}`;
		const held = req.headers.get("If-None-Match");
		const since = req.headers.get("If-Modified-Since");
		const body = this.bodies.get(`${req.headers.get("Accept")} ${path}`) ?? this.bodies.get(path);
		const respond = (status: number, text: string | null, headers: Record<string, string> = {}) => {
			if (status !== 304) this.used++;
			this.sent.push({ method: req.method, path, held, since, status });
			return new Response(text, {
				status,
				headers: {
					"x-ratelimit-resource": "core",
					"x-ratelimit-limit": "5000",
					"x-ratelimit-used": String(this.used),
					"x-ratelimit-reset": "1900000000",
					...headers,
				},
			});
		};
		if (this.down) return respond(502, '{"message":"Bad Gateway"}');
		if (req.method !== "GET") return respond(201, "{}");
		if (body === undefined) return respond(404, '{"message":"Not Found"}');
		const etag = `"${body.length}-${[...body].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)}"`;
		const link: Record<string, string> =
			url.searchParams.get("page") === "1" ? { Link: `<${API}${url.pathname}?page=2>; rel="next"` } : {};
		if (held === etag) return respond(304, null, { ETag: etag });
		return respond(200, body, { ETag: etag, "Content-Type": "application/json", ...link });
	};
}

let github: Etagged;

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	await env.DB.batch(["github_spend", "github_windows"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
	github = new Etagged();
	vi.spyOn(globalThis, "fetch").mockImplementation(github.fetch);
});

let objects = 1_000_000;

/** Runs `op` on a cache in a fresh Durable Object's storage, charging its requests to the webhook caller. */
async function cached<T>(
	op: (cache: Cache, get: (path: string, accept?: string) => Promise<Response>, sql: SqlStorage) => Promise<T>,
	limits?: Limits,
) {
	// The object names a repository, which none in D1 is, so it opens with an empty index.
	const stub = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(++objects)));
	return runInDurableObject(stub, (_, state) => {
		const cache = new Cache(state.storage.sql, limits);
		const get = (path: string, accept = "application/vnd.github+json") =>
			cache.fetch(INSTALLATION, `${API}${path}`, { headers: { Accept: accept, Authorization: "Bearer t" } });
		return spend.charged(env, "webhook", () => op(cache, get, state.storage.sql));
	});
}

/** The requests the Worker was charged. */
async function charged(): Promise<number> {
	const row = await env.DB.prepare("SELECT coalesce(sum(requests), 0) AS n FROM github_spend").first<{ n: number }>();
	return row?.n ?? 0;
}

test("an unchanged answer is served from what was kept, under the 304's own headers, at no cost to the limit", async () => {
	github.bodies.set("/repos/o/r/pulls/1", '{"number":1}');
	await cached(async (_, get) => {
		const first = await get("/repos/o/r/pulls/1");
		expect(await first.json()).toEqual({ number: 1 });
		const again = await get("/repos/o/r/pulls/1");
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ number: 1 });
		expect(again.headers.get("Content-Type")).toBe("application/json");
		expect(again.headers.get("x-ratelimit-used")).toBe("1");
	});
	expect(github.sent.map((r) => [r.held !== null, r.status])).toEqual([
		[false, 200],
		[true, 304],
	]);
	expect(await charged()).toBe(1);
});

test("a changed answer replaces the one kept, and one GitHub no longer has is forgotten", async () => {
	github.bodies.set("/repos/o/r/pulls/1", '{"title":"a"}');
	await cached(async (_, get) => {
		await get("/repos/o/r/pulls/1");
		github.bodies.set("/repos/o/r/pulls/1", '{"title":"b"}');
		expect(await (await get("/repos/o/r/pulls/1")).json()).toEqual({ title: "b" });
		expect(await (await get("/repos/o/r/pulls/1")).json()).toEqual({ title: "b" });
		github.bodies.delete("/repos/o/r/pulls/1");
		expect((await get("/repos/o/r/pulls/1")).status).toBe(404);
		github.bodies.set("/repos/o/r/pulls/1", '{"title":"b"}');
		await get("/repos/o/r/pulls/1");
	});
	expect(github.sent.map((r) => [r.held !== null, r.status])).toEqual([
		[false, 200],
		[true, 200],
		[true, 304],
		[true, 404],
		[false, 200],
	]);
});

test("a write is sent as it is and keeps nothing, and a GET naming its own validator is refused unsent", async () => {
	github.bodies.set("/repos/o/r/pulls/1", '{"number":1}');
	await cached(async (cache, get) => {
		const url = `${API}/repos/o/r/pulls/1`;
		await cache.fetch(INSTALLATION, url, { method: "POST", body: "{}" });
		await expect(cache.fetch(INSTALLATION, url, { headers: { "If-None-Match": '"stale"' } })).rejects.toThrow(
			/names its own validator/,
		);
		await get("/repos/o/r/pulls/1");
	});
	expect(github.sent.map((r) => [r.method, r.held])).toEqual([
		["POST", null],
		["GET", null],
	]);
});

test("a full last page of a list is read whole each time, since a page joining after it leaves its ETag alone", async () => {
	const rows = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ i })));
	github.bodies.set("/repos/o/r/pulls?per_page=2", rows(2));
	github.bodies.set("/repos/o/r/pulls?per_page=3", rows(2));
	github.bodies.set("/repos/o/r/pulls?page=1", rows(30));
	github.bodies.set("/repos/o/r/pulls", '{"total_count":30,"items":[]}');
	await cached(async (_, get) => {
		for (const path of ["/repos/o/r/pulls?per_page=2", "/repos/o/r/pulls?per_page=3", "/repos/o/r/pulls?page=1"]) {
			await get(path);
			await get(path);
		}
		await get("/repos/o/r/pulls");
		await get("/repos/o/r/pulls");
	});
	expect(github.sent.map((r) => `${r.path} ${r.status}`)).toEqual([
		"/repos/o/r/pulls?per_page=2 200",
		"/repos/o/r/pulls?per_page=2 200",
		"/repos/o/r/pulls?per_page=3 200",
		"/repos/o/r/pulls?per_page=3 304",
		// A page with one after it, which its body names nothing of.
		"/repos/o/r/pulls?page=1 200",
		"/repos/o/r/pulls?page=1 304",
		// An object, whose count changes as a list in it grows.
		"/repos/o/r/pulls 200",
		"/repos/o/r/pulls 304",
	]);
});

test("answers are kept apart by installation and by media type", async () => {
	github.bodies.set("application/vnd.github.diff /repos/o/r/compare/a...b", "diff --git");
	github.bodies.set("/repos/o/r/compare/a...b", '{"ahead_by":1}');
	await cached(async (cache, get) => {
		expect(await (await get("/repos/o/r/compare/a...b", "application/vnd.github.diff")).text()).toBe("diff --git");
		expect(await (await get("/repos/o/r/compare/a...b")).json()).toEqual({ ahead_by: 1 });
		expect(await (await get("/repos/o/r/compare/a...b", "application/vnd.github.diff")).text()).toBe("diff --git");
		const other = await cache.fetch(INSTALLATION + 1, `${API}/repos/o/r/compare/a...b`, {
			headers: { Accept: "application/vnd.github+json", Authorization: "Bearer t" },
		});
		expect(await other.json()).toEqual({ ahead_by: 1 });
	});
	expect(github.sent.map((r) => r.status)).toEqual([200, 200, 304, 200]);
});

test("only the index reuses verified Git objects without asking GitHub", async () => {
	const sha = "a".repeat(40);
	const object = `/repos/o/r/git/trees/${sha}`;
	const ref = "/repos/o/r/git/trees/refs/heads/main";
	const kept = JSON.stringify({ sha, tree: [], truncated: false });
	github.bodies.set(object, kept);
	github.bodies.set(`${object}?recursive=1`, JSON.stringify({ sha, tree: [], truncated: true }));
	github.bodies.set(ref, kept);
	await cached(async (cache, get) => {
		const index = (path: string, installation = INSTALLATION) =>
			cache.fetch(installation, `${API}${path}`, { headers: { Accept: "application/vnd.github+json" } }, "index");
		await index(object);
		const reused = await index(object);
		expect(await reused.text()).toBe(kept);
		expect(reused.headers.get("x-ratelimit-used")).toBeNull();
		await index(object, INSTALLATION + 1);
		await get(object);
		for (const path of [`${object}?recursive=1`, ref]) {
			await index(path);
			await index(path);
		}
	});
	expect(github.sent.map((call) => call.status)).toEqual([200, 200, 200, 200, 200, 200, 304]);
});

test("past its size the least recently used answers are dropped, and one too large to store is answered unkept", async () => {
	// Text gzip cannot shrink much, as a page of JSON can, so each of these is kept at about three quarters its length.
	const noise = (length: number) =>
		btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array((length * 3) / 4))));
	for (let i = 0; i < 64; i++) github.bodies.set(`/r/${i}`, JSON.stringify({ i, pad: noise(4000) }));
	github.bodies.set("/large", JSON.stringify({ pad: noise(8000) }));
	const limits = { size: 100_000, entry: 4096, whole: 1 << 20 };
	const total = await cached(async (_, get, sql) => {
		// /r/0 is used after each other, so it outlives every one older than the last.
		for (let i = 1; i < 64; i++) {
			await get(`/r/${i}`);
			await get("/r/0");
		}
		github.sent.length = 0;
		await get("/r/0");
		await get("/r/1");
		await get("/r/63");
		expect(((await (await get("/large")).json()) as { pad: string }).pad).toHaveLength(8000);
		await get("/large");
		return sql.exec<{ total: number }>("SELECT sum(size) AS total FROM cache").one().total;
	}, limits);
	expect(github.sent.map((r) => `${r.path} ${r.status}`)).toEqual([
		"/r/0 304",
		"/r/1 200",
		"/r/63 304",
		"/large 200",
		"/large 200",
	]);
	expect(total).toBeLessThanOrEqual(limits.size);
});

test("an answer too long to read whole streams through unbuffered and unkept, replacing the one kept", async () => {
	const diff = (line: string) => `diff --git a/x b/x\n${`+${line}\n`.repeat(400)}`;
	const accept = "application/vnd.github.diff";
	github.bodies.set(`${accept} /repos/o/r/compare/main...h`, diff("short").slice(0, 900));
	const limits = { size: 100_000, entry: 4096, whole: 1024 };
	await cached(async (_, get, sql) => {
		await get("/repos/o/r/compare/main...h", accept);
		expect(sql.exec("SELECT key FROM cache").toArray()).toHaveLength(1);
		github.bodies.set(`${accept} /repos/o/r/compare/main...h`, diff("long"));
		const res = await get("/repos/o/r/compare/main...h", accept);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(diff("long"));
		expect(sql.exec("SELECT key FROM cache").toArray()).toHaveLength(0);
		await get("/repos/o/r/compare/main...h", accept);
	}, limits);
	expect(github.sent.map((r) => [r.held !== null, r.status])).toEqual([
		[false, 200],
		[true, 200],
		[false, 200],
	]);
});

test("two reads of one answer at once both keep it, and an error from GitHub keeps what was kept", async () => {
	github.bodies.set("/repos/o/r/pulls/1", '{"number":1}');
	await cached(async (_, get) => {
		const both = await Promise.all([get("/repos/o/r/pulls/1"), get("/repos/o/r/pulls/1")]);
		expect(both.map((res) => res.status)).toEqual([200, 200]);
		github.down = true;
		expect((await get("/repos/o/r/pulls/1")).status).toBe(502);
		github.down = false;
		expect(await (await get("/repos/o/r/pulls/1")).json()).toEqual({ number: 1 });
	});
	expect(github.sent.map((r) => r.status)).toEqual([200, 200, 502, 304]);
});
