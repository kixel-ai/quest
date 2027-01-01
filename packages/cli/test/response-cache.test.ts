import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CachedResponse, GitHub, METADATA_TTL, type ResponseCache } from "@kixel-ai/quest-github/client";
import { history } from "@kixel-ai/quest-github/history";
import { canPush } from "@kixel-ai/quest-github/signals";
import { diskResponseCache } from "../src/sys/response-cache";
import { closeSqliteCaches } from "../src/sys/sqlite-caches";
import { acquire, unlock } from "../src/sys/state-io";
import { onTestEnd, tempDir } from "./fixture";

const repo = "/repos/example/project";

beforeEach(() => onTestEnd(async () => closeSqliteCaches()));

function directory(): string {
	return join(tempDir(), "github.sqlite");
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status: 200, headers });
}

function queryOne<T>(path: string, sql: string): T {
	const database = new Database(path);
	try {
		return database.query<T, []>(sql).get()!;
	} finally {
		database.close();
	}
}

const notModified = (headers: Record<string, string> = {}) => new Response(null, { status: 304, headers });

/** A client for `token` answering from `replies`, recording each request's If-None-Match. */
function client(cache: ResponseCache, replies: Response[], token = "token", now = () => 0) {
	const sent: (string | null)[] = [];
	const github = new GitHub({
		token,
		quota: "fail",
		now,
		sleep: async () => {},
		warn: () => {},
		cache,
		isolation: new Map([["example/project", false]]),
		fetch: (async (_input, init) => {
			sent.push(new Headers(init?.headers).get("If-None-Match"));
			const reply = replies.shift();
			if (!reply) throw new Error("unexpected request");
			return reply;
		}) as typeof fetch,
	});
	return { github, sent };
}

test("immutable history skips revalidation across readers", async () => {
	const cache = diskResponseCache(directory());
	const a = "a".repeat(40),
		b = "b".repeat(40);
	const pr = { owner: "example", repo: "project" };
	const replies = [{ tree: { sha: b } }, { truncated: false, tree: [] }, { merge_base_commit: { sha: a } }].map(
		(body) => json(body, { etag: '"v"' }),
	);
	const first = client(cache, replies);
	const second = client(cache, [], "token", () => 1e12);
	for (const { github } of [first, second]) {
		const read = history(github, pr);
		await read.root(a);
		await read.tree(b);
		expect(await read.mergeBase(a, b)).toBe(a);
	}
	expect(first.sent).toHaveLength(3);
	expect(second.sent).toEqual([]);
});

describe("ETag revalidation", () => {
	test("a second identical GET sends If-None-Match and serves the cached body on 304", async () => {
		const path = directory();
		const cache = diskResponseCache(path);
		const first = client(cache, [json({ id: 1 }, { etag: '"a"', link: '<x>; rel="last"' })]);
		expect(await (await first.github.request(`${repo}/pulls/1`)).json()).toEqual({ id: 1 });
		expect(first.sent).toEqual([null]);

		// A new process: only the disk carries the answer over.
		const second = client(diskResponseCache(path), [notModified({ etag: '"a"', "x-ratelimit-remaining": "4999" })]);
		const response = await second.github.request(`${repo}/pulls/1`);
		expect(second.sent).toEqual(['"a"']);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: 1 });
		// The 304's own headers win; the ones it omits, such as Link, come from the cached answer.
		expect(response.headers.get("x-ratelimit-remaining")).toBe("4999");
		expect(response.headers.get("link")).toBe('<x>; rel="last"');
	});

	test("a digest read is cached apart from a text read of the same URL, and revalidates to the same digest", async () => {
		const cache = diskResponseCache(directory());
		const diff = "diff --git a/x b/x\n+y\n";
		const reply = (etag: string) => new Response(diff, { status: 200, headers: { etag } });
		const { github, sent } = client(cache, [reply('"d"'), reply('"d"'), notModified()]);
		const path = `${repo}/compare/main...head`;
		const accept = "application/vnd.github.diff";
		const digest = await github.digest(path, { accept });
		// A text read of the same URL and media type neither revalidates nor serves the digest.
		expect(await (await github.request(path, { accept })).text()).toBe(diff);
		expect(await github.digest(path, { accept })).toBe(digest);
		expect(sent).toEqual([null, null, '"d"']);
		expect(digest).toBe(createHash("sha256").update(diff).digest("hex"));
	});

	test("a changed answer replaces the cached one", async () => {
		const cache = diskResponseCache(directory());
		const { github, sent } = client(cache, [
			json({ v: 1 }, { etag: '"1"' }),
			json({ v: 2 }, { etag: '"2"' }),
			notModified(),
		]);
		await github.request(`${repo}/pulls/1`);
		await github.request(`${repo}/pulls/1`);
		expect(await (await github.request(`${repo}/pulls/1`)).json()).toEqual({ v: 2 });
		expect(sent).toEqual([null, '"1"', '"2"']);
	});

	test("a different token never reads another's entry", async () => {
		const path = directory();
		const cache = diskResponseCache(path);
		await client(cache, [json({ secret: true }, { etag: '"s"' })], "alice").github.request(`${repo}/pulls/1`);
		const bob = client(cache, [json({ secret: false }, { etag: '"t"' })], "bob");
		expect(await (await bob.github.request(`${repo}/pulls/1`)).json()).toEqual({ secret: false });
		expect(bob.sent).toEqual([null]);
		// No token reaches the disk.
		const database = new Database(path);
		try {
			for (const { value } of database.query<{ value: string }, []>("SELECT value FROM entries").all())
				expect(value).not.toMatch(/alice|bob/);
		} finally {
			database.close();
		}
	});

	test("a different media type is its own entry", async () => {
		const cache = diskResponseCache(directory());
		const { github, sent } = client(cache, [
			json({}, { etag: '"j"' }),
			new Response("diff", { headers: { etag: '"d"' } }),
		]);
		await github.request(`${repo}/pulls/1`);
		await github.request(`${repo}/pulls/1`, { accept: "application/vnd.github.diff" });
		expect(sent).toEqual([null, null]);
	});

	test("a full last page is reread whole, since a 304 cannot show that a next page appeared", async () => {
		const cache = diskResponseCache(directory());
		const full = Array.from({ length: 2 }, (_, id) => ({ id }));
		const { github, sent } = client(cache, [
			json(full, { etag: '"full"' }),
			json(full, { etag: '"full"' }),
			json(full.slice(1), { etag: '"part"', link: '<https://api.github.com/x>; rel="next"' }),
			notModified(),
			json(full.slice(1), { etag: '"tail"' }),
			notModified(),
		]);
		await github.list(`${repo}/pulls?per_page=2`);
		await github.list(`${repo}/pulls?per_page=2`);
		// A full page with a next link, and a page not full, both revalidate.
		await github.list(`${repo}/issues?per_page=2`);
		expect((await github.list(`${repo}/issues?per_page=2`)).response.headers.get("link")).toContain('rel="next"');
		await github.list(`${repo}/labels?per_page=2`);
		await github.list(`${repo}/labels?per_page=2`);
		expect(sent).toEqual([null, null, null, '"part"', null, '"tail"']);
	});

	test("writes, GraphQL, and answers without an ETag are never cached", async () => {
		const cache = diskResponseCache(directory());
		const { github, sent } = client(cache, [
			json({}, { etag: '"p"' }),
			json({ data: {} }, { etag: '"g"' }),
			json({}),
			json({}, { etag: '"p"' }),
			json({ data: {} }, { etag: '"g"' }),
			json({}),
		]);
		for (let round = 0; round < 2; round++) {
			await github.request(`${repo}/issues/1/labels`, { body: { labels: ["x"] } });
			await github.graphql("query { viewer { login } }", {});
			await github.request(`${repo}/pulls/2`);
		}
		expect(sent).toEqual([null, null, null, null, null, null]);
	});

	test("a failing cache warns once and leaves reads uncached", async () => {
		const warnings: string[] = [];
		const sent: (string | null)[] = [];
		const broken: ResponseCache = {
			get: async () => {
				throw new Error("EACCES: permission denied");
			},
			set: async () => {
				throw new Error("ENOSPC: no space left on device");
			},
		};
		const github = new GitHub({
			token: "token",
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: (text) => warnings.push(text),
			cache: broken,
			fetch: (async (_input, init) => {
				sent.push(new Headers(init?.headers).get("If-None-Match"));
				return json({ id: 1 }, { etag: '"a"' });
			}) as typeof fetch,
		});
		for (let round = 0; round < 2; round++)
			expect(await (await github.request(`${repo}/pulls/1`)).json()).toEqual({ id: 1 });
		expect(sent).toEqual([null, null]);
		expect(warnings).toEqual(["GitHub response cache failed, reading uncached: EACCES: permission denied"]);
	});

	test("a 304 to a request that sent no ETag fails", async () => {
		const { github } = client(diskResponseCache(directory()), [notModified()]);
		await expect(github.request(`${repo}/pulls/1`)).rejects.toThrow("unexpected GitHub 304");
	});
});

describe("a full page of an object-wrapped listing", () => {
	const listing = (field: string, count: number) => ({ total_count: count, [field]: Array(count).fill({ id: 1 }) });
	const path = `${repo}/commits/x/check-runs?per_page=100`;
	const next = { link: `<https://api.github.com${path}&page=2>; rel="next"` };

	test.each(["workflow_runs", "jobs", "check_runs", "items"])("of %s is reread whole", async (field) => {
		const page = () => json(listing(field, 100), { etag: '"p"' });
		const { github, sent } = client(diskResponseCache(directory()), [page(), page()]);
		await github.request(path);
		await github.request(path);
		expect(sent).toEqual([null, null]);
	});

	test("revalidates when another page follows or it is not full", async () => {
		for (const reply of [
			json(listing("check_runs", 100), { etag: '"p"', ...next }),
			json(listing("check_runs", 99), { etag: '"p"' }),
		]) {
			const { github, sent } = client(diskResponseCache(directory()), [reply, notModified()]);
			await github.request(path);
			await github.request(path);
			expect(sent).toEqual([null, '"p"']);
		}
	});
});

test("GitHub's time follows its Date header, a 304's included, and a spent quota's reset is read by it", async () => {
	const server = Date.parse("2030-01-01T00:00:00Z");
	for (const skew of [-15 * 60_000, 15 * 60_000, 2 * 60 * 60_000]) {
		const date = new Date(server).toUTCString();
		const spent = json({ message: "rate limit" });
		const limited = new Response(spent.body, {
			status: 403,
			headers: { date, "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(server / 1000 + 600) },
		});
		const { github } = client(
			diskResponseCache(directory()),
			[json({}, { etag: '"a"' }), notModified({ date }), limited],
			"token",
			() => server + skew,
		);
		await github.request(`${repo}/pulls/1`);
		expect(github.serverNow()).toBe(server + skew);
		await github.request(`${repo}/pulls/1`);
		expect(github.serverNow()).toBe(server);
		await expect(github.request(`${repo}/pulls/2`)).rejects.toThrow("10 minutes from now");
	}
});

describe("TTL", () => {
	test("a live rename read asks GitHub within the 24 hours", async () => {
		const named = (login: string, etag: string) =>
			json({ owner: { login }, name: "project", private: false }, { etag });
		const { github, sent } = client(diskResponseCache(directory()), [named("example", '"a"'), named("new", '"b"')]);
		const repository = { owner: "example", repo: "project" };
		expect(await github.currentName(repository)).toBe("example/project");
		expect(await github.currentName(repository, { live: true })).toBe("new/project");
		expect(await github.currentName(repository)).toBe("new/project");
		expect(sent).toEqual([null, '"a"']);
	});

	test("rename reads ignore push ETag changes across clients until 24 hours, then follow a transfer", async () => {
		const cache = diskResponseCache(directory());
		let clock = 0;
		const repository = { owner: "example", repo: "project" };
		const first = client(cache, [
			json({ owner: { login: "Example" }, name: "Project", private: false }, { etag: '"a"' }),
		]);
		expect(await first.github.currentName(repository)).toBe("example/project");
		const { github, sent } = client(
			cache,
			[json({ owner: { login: "New" }, name: "Project", private: false }, { etag: '"b"' }), notModified()],
			"token",
			() => clock,
		);
		const day = 24 * 60 * 60_000;
		for (clock of [METADATA_TTL, day - 1]) expect(await github.currentName(repository)).toBe("example/project");
		expect(sent).toEqual([]);
		clock = day;
		expect(await github.currentName(repository)).toBe("new/project");
		clock += day;
		expect(await github.currentName(repository)).toBe("new/project");
		clock += day - 1;
		expect(await github.currentName(repository)).toBe("new/project");
		expect(sent).toEqual(['"a"', '"b"']);
	});

	test("repository metadata serves unasked within the TTL, then revalidates, and a 304 restarts it", async () => {
		const cache = diskResponseCache(directory());
		let clock = 1_000;
		const { github, sent } = client(
			cache,
			[json({ default_branch: "main", private: false }, { etag: '"m"' }), notModified({ etag: '"m"' })],
			"token",
			() => clock,
		);
		const metadata = async () => (await github.request(repo, { ttl: METADATA_TTL })).json();
		expect(await metadata()).toEqual({ default_branch: "main", private: false });
		clock += METADATA_TTL - 1;
		expect(await metadata()).toEqual({ default_branch: "main", private: false });
		expect(sent).toEqual([null]);
		clock += 1;
		expect(await metadata()).toEqual({ default_branch: "main", private: false });
		expect(sent).toEqual([null, '"m"']);
		// The 304 confirmed it, so the window starts again from there.
		clock += METADATA_TTL - 1;
		expect(await metadata()).toEqual({ default_branch: "main", private: false });
		expect(sent).toEqual([null, '"m"']);
	});

	test("an entry from a clock set back is revalidated, not trusted", async () => {
		const cache = diskResponseCache(directory());
		let clock = 10_000;
		const { github, sent } = client(
			cache,
			[json({ v: 1, private: false }, { etag: '"c"' }), notModified()],
			"token",
			() => clock,
		);
		await github.request(repo, { ttl: METADATA_TTL });
		clock = 0;
		expect(await (await github.request(repo, { ttl: METADATA_TTL })).json()).toEqual({ v: 1, private: false });
		expect(sent).toEqual([null, '"c"']);
	});

	test("a collaborator permission read revalidates live, so a downgrade counts at once", async () => {
		const cache = diskResponseCache(directory());
		const { github, sent } = client(cache, [
			json({ permission: "write" }, { etag: '"w"' }),
			json({ permission: "read" }, { etag: '"r"' }),
		]);
		const reviewer = { login: "rabbit", bot: false, association: "COLLABORATOR" };
		const project = { owner: "example", repo: "project" };
		expect(await canPush(github, project, reviewer)).toBe(true);
		expect(await canPush(github, project, reviewer)).toBe(false);
		expect(sent).toEqual([null, '"w"']);
	});
});

describe("disk cache", () => {
	const entry = (body: string): CachedResponse => ({ etag: '"e"', cachedAt: 0, headers: [["etag", '"e"']], body });
	const key = (n: number) => n.toString(16).padStart(64, "0");

	test("concurrent writers leave a readable cache", async () => {
		const path = directory();
		const writers = Array.from({ length: 8 }, () => diskResponseCache(path));
		await Promise.all(
			writers.flatMap((cache, writer) =>
				Array.from({ length: 20 }, (_, round) =>
					cache.set(key(round % 3), entry(`${writer}:${round}:${"x".repeat(5000)}`)),
				),
			),
		);
		for (let n = 0; n < 3; n++) expect((await diskResponseCache(path).get(key(n)))?.body).toMatch(/^\d+:\d+:x{5000}$/);
	});

	test("stays within its bound, evicting the least recently used first", async () => {
		const path = directory();
		const limit = 80_000;
		const cache = diskResponseCache(path, limit);
		const body = "x".repeat(9000);
		for (let n = 0; n < 4; n++) await cache.set(key(n), entry(body));
		// Reading the oldest makes it the most recently used.
		const database = new Database(path);
		database
			.query<unknown, [number, string]>("UPDATE entries SET accessed_at = ? WHERE key <> ?")
			.run(Date.now() - 60_000, key(0));
		database
			.query<unknown, [number, string]>("UPDATE entries SET accessed_at = ? WHERE key = ?")
			.run(Date.now() - 120_000, key(0));
		database.close();
		// A read counts as a use once the last one noted is a minute old.
		setSystemTime(Date.now() + 60_000);
		onTestEnd(async () => void setSystemTime());
		await cache.get(key(0));
		// Nine entries pass the bound, so the three least recently used go.
		for (let n = 4; n < 9; n++) await cache.set(key(n), entry(body));
		expect(await cache.get(key(0))).toBeDefined();
		for (let n = 1; n < 4; n++) expect(await cache.get(key(n))).toBeUndefined();
		for (let n = 9; n < 40; n++) await cache.set(key(n), entry(body));
		const size = queryOne<{ total: number }>(path, "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM entries").total;
		expect(size).toBeLessThanOrEqual(limit);
		// An entry over an eighth of the bound is not kept.
		await cache.set(key(99), entry("y".repeat(limit / 8)));
		expect(await cache.get(key(99))).toBeUndefined();
	});

	test("processes sharing the cache count each other's writes", async () => {
		const path = directory();
		const limit = 80_000;
		const writers = [diskResponseCache(path, limit), diskResponseCache(path, limit)];
		const body = "x".repeat(9000);
		for (let n = 0; n < 40; n++) await writers[n % 2].set(key(n), entry(body));
		const size = queryOne<{ total: number }>(path, "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM entries").total;
		expect(size).toBeLessThanOrEqual(limit);
		expect(queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM entries").count).toBeLessThan(20);
	});

	test("separate processes share WAL storage without busy errors or corrupt entries", async () => {
		const path = directory();
		const module = fileURLToPath(new URL("../src/sys/response-cache.ts", import.meta.url));
		const script = `
			const { diskResponseCache } = await import(process.argv[1]);
			const writer = Number(process.argv[3]);
			const cache = diskResponseCache(process.argv[2], 20_000);
			const key = (n) => n.toString(16).padStart(64, "0");
			for (let n = 0; n < 80; n++) {
				const id = (writer * 40 + n) % 160;
				await cache.set(key(id), { etag: "e", cachedAt: n, headers: [], body: String(writer) + "x".repeat(900) });
				if (n % 2 === 0) await cache.get(key(id));
			}
		`;
		const children = Array.from({ length: 4 }, (_, writer) =>
			spawn(process.execPath, ["-e", script, module, path, String(writer)], { stdio: ["ignore", "ignore", "pipe"] }),
		);
		const results = await Promise.all(
			children.map(async (child) => {
				let stderr = "";
				child.stderr!.setEncoding("utf8");
				const output = (async () => {
					for await (const chunk of child.stderr!) stderr += chunk;
				})();
				const [code] = (await once(child, "close")) as [number | null];
				await output;
				return { code, stderr };
			}),
		);
		for (const [writer, result] of results.entries()) expect(result.code, `writer ${writer}: ${result.stderr}`).toBe(0);
		const database = new Database(path);
		try {
			expect(database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
			const rows = database.query<{ value: string }, []>("SELECT value FROM entries").all();
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.length).toBeLessThan(160);
			expect(
				database.query<{ total: number }, []>("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM entries").get()!.total,
			).toBeLessThanOrEqual(20_000);
			for (const row of rows) expect(JSON.parse(row.value).body).toMatch(/^\d+x{900}$/);
		} finally {
			database.close();
		}
	});

	test("reads run beside a writer, noting their use only when none holds the lock", async () => {
		const path = directory();
		const used = () =>
			queryOne<{ accessed_at: number }>(path, "SELECT accessed_at FROM entries WHERE accessed_at > 0").accessed_at;
		await diskResponseCache(path).set(key(1), entry("kept"));
		const wrote = used();
		const reader = diskResponseCache(path);
		const writer = new Database(path);
		onTestEnd(async () => {
			setSystemTime();
			writer.close();
		});
		writer.run("BEGIN IMMEDIATE");
		// Waiting for the writer would fail these with SQLITE_BUSY.
		expect((await reader.get(key(1)))?.body).toBe("kept");
		expect(await reader.get(key(2))).toBeUndefined();
		setSystemTime(wrote + 60_000);
		expect((await reader.get(key(1)))?.body).toBe("kept");
		expect(used()).toBe(wrote);
		writer.run("COMMIT");
		// Then once a minute at most.
		await reader.get(key(1));
		expect(used()).toBe(wrote + 60_000);
		setSystemTime(wrote + 119_999);
		await reader.get(key(1));
		expect(used()).toBe(wrote + 60_000);
	});

	test("opening a database already set up takes no lock", async () => {
		const path = directory();
		await diskResponseCache(path).set(key(1), entry("kept"));
		closeSqliteCaches();
		const lock = `${path}.init`;
		const token = acquire(lock, "the SQLite cache");
		try {
			expect((await diskResponseCache(path).get(key(1)))?.body).toBe("kept");
		} finally {
			unlock(lock, token);
		}
	});

	test.each([
		[
			"another version's",
			"CREATE TABLE entries (key TEXT PRIMARY KEY); CREATE INDEX entries_size_bytes ON entries(key)",
		],
		["a half-made", "CREATE TABLE cache_meta (id INTEGER PRIMARY KEY)"],
	])("%s database is emptied and set up", async (_, sql) => {
		const path = directory();
		const database = new Database(path);
		database.run("PRAGMA journal_mode = WAL");
		database.run(sql);
		database.close();
		const cache = diskResponseCache(path);
		await cache.set(key(1), entry("kept"));
		expect((await cache.get(key(1)))?.body).toBe("kept");
		expect(
			queryOne<{ names: string }>(path, "SELECT group_concat(name) AS names FROM sqlite_schema").names,
		).not.toContain("entries_size_bytes");
	});

	test("a database that lost or never got WAL keeps its entries", async () => {
		const path = directory();
		await diskResponseCache(path).set(key(1), entry("kept"));
		closeSqliteCaches();
		expect(queryOne<{ journal_mode: string }>(path, "PRAGMA journal_mode = DELETE").journal_mode).toBe("delete");
		expect((await diskResponseCache(path).get(key(1)))?.body).toBe("kept");
	});

	test("a damaged database in use, as Windows keeps it from removal, leaves the process uncached", async () => {
		const path = directory();
		writeFileSync(path, "not sqlite");
		const remove = fs.rmSync;
		const removal = spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if ([path, `${path}-wal`, `${path}-shm`].includes(String(target)))
				throw Object.assign(new Error("busy"), { code: "EBUSY" });
			remove(target, options);
		});
		try {
			const cache = diskResponseCache(path);
			expect(await cache.get(key(1))).toBeUndefined();
			await cache.set(key(1), entry("dropped"));
			expect(await cache.get(key(1))).toBeUndefined();
			expect(removal.mock.calls.filter(([target]) => target === `${path}-wal`)).toHaveLength(1);
		} finally {
			removal.mockRestore();
		}
		// A later process finds it removable and starts over.
		const later = diskResponseCache(path);
		await later.set(key(1), entry("kept"));
		expect((await later.get(key(1)))?.body).toBe("kept");
	});

	test("a damaged entry is a miss, and is removed", async () => {
		const path = directory();
		const cache = diskResponseCache(path);
		await cache.set(key(1), entry("ok"));
		const database = new Database(path);
		database.query<unknown, [string, string]>("UPDATE entries SET value = ? WHERE key = ?").run("{not json", key(1));
		database.close();
		expect(await cache.get(key(1))).toBeUndefined();
		expect(queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM entries").count).toBe(0);
	});

	test("cache initialization is lazy and recreates a corrupt database", async () => {
		const path = directory();
		writeFileSync(path, "not sqlite");
		const cache = diskResponseCache(path);
		expect(await cache.get(key(1))).toBeUndefined();
		await cache.set(key(1), entry("recreated"));
		expect((await cache.get(key(1)))?.body).toBe("recreated");
	});
});

describe("sensitive reads", () => {
	/** How many answers `path` keeps. */
	const kept = (path: string) => {
		try {
			return queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM entries").count;
		} catch (error) {
			if (error instanceof Error && error.message.includes("no such table")) return 0;
			throw error;
		}
	};
	const metadata = (name: string, visibility: { private: boolean; parent?: boolean }) => ({
		full_name: name,
		private: visibility.private,
		fork: visibility.parent !== undefined,
		...(visibility.parent === undefined ? {} : { parent: { full_name: "public/project", private: visibility.parent } }),
	});

	test("a security advisory read is never kept", async () => {
		const path = directory();
		const { github, sent } = client(diskResponseCache(path), [json([], { etag: '"a"' }), json([], { etag: '"a"' })]);
		await github.request("/repos/public/advised/security-advisories?state=draft");
		await github.request("/repos/public/advised/security-advisories?state=draft");
		expect(sent).toEqual([null, null]);
		expect(kept(path)).toBe(0);
	});

	test("a private fork of a public repository is never kept, nor any read of it after", async () => {
		const path = directory();
		const { github, sent } = client(diskResponseCache(path), [
			json(metadata("me/Advisory-ghsa", { private: true, parent: false }), { etag: '"m"' }),
			json({ number: 1 }, { etag: '"p"' }),
			json({ number: 1 }, { etag: '"p"' }),
		]);
		await github.request("/repos/me/advisory-ghsa", { ttl: METADATA_TTL });
		await github.request("/repos/me/advisory-ghsa/pulls/1");
		await github.request("/repos/ME/Advisory-ghsa/pulls/1");
		expect(sent).toEqual([null, null, null]);
		expect(kept(path)).toBe(0);
	});

	test("a private fork read by ID is never kept, nor any read of it by name or ID after", async () => {
		const path = directory();
		const { github, sent } = client(diskResponseCache(path), [
			json({ ...metadata("me/by-id-ghsa", { private: true, parent: false }), id: 77 }, { etag: '"m"' }),
			json({ number: 1 }, { etag: '"p"' }),
			json({ number: 1 }, { etag: '"p"' }),
		]);
		expect(await github.repositoryName(77)).toBe("me/by-id-ghsa");
		await github.request("/repositories/77/pulls/1");
		await github.request("/repos/me/by-id-ghsa/pulls/1");
		expect(sent).toEqual([null, null, null]);
		expect(kept(path)).toBe(0);
	});

	test("only previously cached metadata enables a new process to cache repository reads", async () => {
		const path = directory();
		// A process that read the fork's PR first, before anything told it the fork is private.
		const first = client(diskResponseCache(path), [json({ number: 1 }, { etag: '"p"' })]);
		await first.github.request("/repos/me/first-ghsa/pulls/1");
		expect(first.sent).toEqual([null]);
		expect(kept(path)).toBe(0);
		// A public repository's metadata is kept, so the next process classifies it without asking GitHub again.
		const second = client(diskResponseCache(path), [
			json(metadata("me/public-of-public", { private: false, parent: false }), { etag: '"m"' }),
			json({ number: 1 }, { etag: '"p"' }),
		]);
		await second.github.request("/repos/me/public-of-public");
		await second.github.request("/repos/me/public-of-public/pulls/1");
		const third = client(diskResponseCache(path), [notModified({ etag: '"p"' })]);
		await third.github.request("/repos/me/public-of-public/pulls/1");
		expect(third.sent).toEqual(['"p"']);
	});

	test("a 304 without a ttl renews the metadata that lets later processes cache repository reads", async () => {
		const path = directory();
		const name = "me/long-lived";
		let clock = 1_000;
		// Each client starts with no isolation of its own, as a new process does.
		const process = (...replies: Response[]) => client(diskResponseCache(path), replies, "token", () => clock);
		const first = process(
			json(metadata(name, { private: false, parent: false }), { etag: '"m"' }),
			json({ number: 1 }, { etag: '"p"' }),
		);
		await first.github.request(`/repos/${name}`);
		await first.github.request(`/repos/${name}/pulls/1`);
		clock += METADATA_TTL;
		const second = process(notModified({ etag: '"m"' }));
		await second.github.request(`/repos/${name}`);
		expect(second.sent).toEqual(['"m"']);
		clock += METADATA_TTL - 1;
		const third = process(notModified({ etag: '"p"' }));
		expect(await (await third.github.request(`/repos/${name}/pulls/1`)).json()).toEqual({ number: 1 });
		expect(third.sent).toEqual(['"p"']);
		// Unconfirmed for the whole window, it proves nothing about the repository.
		clock += 1;
		const fourth = process(json({ number: 1 }, { etag: '"p"' }));
		await fourth.github.request(`/repos/${name}/pulls/1`);
		expect(fourth.sent).toEqual([null]);
	});

	test.each([
		{ name: "me/private-own", visibility: { private: true } },
		{ name: "me/private-of-private", visibility: { private: true, parent: true } },
	])("$name is kept as before", async ({ name, visibility }) => {
		const path = directory();
		const { github } = client(diskResponseCache(path), [
			json(metadata(name, visibility), { etag: '"m"' }),
			json({ number: 1 }, { etag: '"p"' }),
		]);
		await github.request(`/repos/${name}`);
		await github.request(`/repos/${name}/pulls/1`);
		expect(kept(path)).toBe(2);
	});
});
