import { applyD1Migrations, env, evictAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { points } from "@kixel-ai/quest-core/github/points";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Api, GitHubError } from "../src/github";
import * as spend from "../src/spend";

const INSTALLATION = 7;
const OTHER = 8;
const QUOTA = 5000;

/**
 * A GitHub whose REST limit, per installation, falls with every request that costs one, whoever made it, as the real
 * one does: the Worker's, and those `outside` makes on tokens that never pass through it. Each window resets at the
 * `reset` it is given; a `304` and a refusal once spent cost nothing.
 */
class Limited {
	used = new Map<number, number>();
	/** GraphQL's limit, which GitHub keeps apart from REST's. */
	graphql = new Map<number, number>();
	/** Each installation's limit, of either resource, when not GitHub's least. */
	quotas = new Map<number, number>();
	reset = 1_900_000_000;
	/** Seconds each response moves its reported reset on, as GitHub's do within one window. */
	jitter = 0;
	/** Paths GitHub answers with an error page naming no limit, which still costs one. */
	bare: string | null = null;
	/** The clock, epoch ms, once such an error page arrives, as when it was sent just before a reset. */
	bareAt: number | null = null;
	sent = 0;
	/** Answers any request, and one with `If-None-Match` with a 304. */
	readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		this.sent++;
		const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
		const installation = Number(token.replace("inst-", ""));
		const resource = new URL(String(input)).pathname === "/graphql" ? "graphql" : "core";
		const limit = resource === "core" ? this.used : this.graphql;
		const before = limit.get(installation) ?? 0;
		const quota = this.quotas.get(installation) ?? QUOTA;
		const conditional = new Headers(init?.headers).has("If-None-Match");
		const spent = before >= quota;
		const used = spent || conditional ? before : before + 1;
		limit.set(installation, used);
		if (this.bare !== null && String(input).includes(this.bare)) {
			if (this.bareAt !== null) vi.setSystemTime(this.bareAt);
			return new Response("Bad gateway", { status: 502 });
		}
		const reset = this.reset;
		this.reset += this.jitter;
		const status = spent ? 403 : conditional ? 304 : 200;
		const ok = resource === "graphql" ? '{"data":{}}' : "{}";
		return new Response(status === 200 ? ok : status === 304 ? null : '{"message":"API rate limit exceeded"}', {
			status,
			headers: {
				"x-ratelimit-resource": resource,
				"x-ratelimit-limit": String(quota),
				"x-ratelimit-used": String(used),
				"x-ratelimit-remaining": String(quota - used),
				"x-ratelimit-reset": String(reset),
			},
		});
	};

	/** Requests made on the installation's limit by something other than the Worker. */
	outside(installation: number, n: number): void {
		this.used.set(installation, (this.used.get(installation) ?? 0) + n);
	}
}

let github: Limited;
const client = (installation: number) => new Api(`inst-${installation}`, installation);

/** A GET on `installation`'s token sent with `etag`, which GitHub answers 304 at no cost when it still holds. */
async function revalidate(installation: number, path: string, etag: string): Promise<Response> {
	const res = await client(installation).fetch(`https://api.github.com${path}`, {
		headers: { Authorization: `Bearer inst-${installation}`, "If-None-Match": etag },
	});
	if (!res.ok && res.status !== 304)
		throw new GitHubError(`GitHub GET ${path}: ${res.status} ${await res.text()}`, res.status);
	return res;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	await env.DB.batch(
		["github_windows", "github_graphql_windows", "github_spend", "github_routes", "installations", "people"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
	await env.DB.batch(
		[
			[INSTALLATION, "kixel-ai"],
			[OTHER, "moq-dev"],
		].map(([id, account]) =>
			env.DB.prepare("INSERT INTO installations (id, account, updated_at) VALUES (?, ?, 0)").bind(id, account),
		),
	);
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new Limited();
	github.reset = Math.floor(Date.now() / 1000) + 1800;
	vi.spyOn(globalThis, "fetch").mockImplementation(github.fetch);
	// Each test's gates start having seen nothing.
	for (const installation of [INSTALLATION, OTHER, 21, 22, 23, 24])
		await inGate(installation, (sql) => {
			sql.exec("DELETE FROM gate_windows");
			sql.exec("DELETE FROM gate_spend");
			sql.exec("DELETE FROM gate_tickets");
			sql.exec("DELETE FROM gate_used");
			sql.exec("DELETE FROM gate_unplaced");
		});
});

/** Each caller's requests in each of `installation`'s windows, as `github_spend` holds them. */
const spentBy = async (installation: number) =>
	(
		await env.DB.prepare(
			"SELECT reset, caller, requests FROM github_spend WHERE installation_id = ? ORDER BY reset, caller",
		)
			.bind(installation)
			.all()
	).results;

const byAccount = async () => Object.fromEntries((await spend.spent(env, Date.now())).map((s) => [s.account, s]));

test("each caller is charged the requests it made, and what the limit fell by beyond them is charged to none", async () => {
	await spend.charged(env, "webhook", async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2");
		// Unchanged by ETag, which costs nothing.
		await revalidate(INSTALLATION, "/repos/kixel-ai/a/git/ref/heads/main", '"etag"');
	});
	github.outside(INSTALLATION, 40);
	await spend.charged(env, { asker: 1 }, async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/3");
		// Another installation's repository, read on its own token, spends its own limit.
		await client(OTHER).get("/repos/moq-dev/b/pulls/1");
	});
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/4"));

	const spent = await byAccount();
	expect(spent["kixel-ai"]).toEqual({
		installationId: INSTALLATION,
		account: "kixel-ai",
		latest: { reset: github.reset, quota: QUOTA, used: 44 },
		callers: [
			{ caller: "webhook", requests: 3 },
			{ caller: "forge", requests: 1 },
		],
		outside: 40,
	});
	expect(spent["moq-dev"]).toMatchObject({ callers: [{ caller: "forge", requests: 1 }], outside: 0 });
});

test("a request's route names its method, the shape of its path, and its query's parameters, never a repository, number, or branch", () => {
	const route = (url: string, init?: RequestInit) => spend.route(`https://api.github.com${url}`, init);
	const sha = "0123456789abcdef0123456789abcdef01234567";
	// The reads the reconcile and the Worker's other callers make, each as the path its template spells.
	const reads: [string, string][] = [
		["/repos/kixel-ai/a/pulls?state=open&per_page=100&state=all", "/repos/:owner/:repo/pulls?per_page,state"],
		["/repos/kixel-ai/a/pulls/12", "/repos/:owner/:repo/pulls/:x"],
		["/repos/kixel-ai/a/pulls/12/files?per_page=100", "/repos/:owner/:repo/pulls/:x/files?per_page"],
		["/repos/kixel-ai/a/pulls/12/reviews?per_page=100", "/repos/:owner/:repo/pulls/:x/reviews?per_page"],
		[
			"/repos/kixel-ai/a/issues/3/comments?since=2030-03-04&per_page=100",
			"/repos/:owner/:repo/issues/:x/comments?per_page,since",
		],
		["/repos/kixel-ai/a/issues/3/events?per_page=100", "/repos/:owner/:repo/issues/:x/events?per_page"],
		[`/repos/kixel-ai/a/commits/${sha}/status?per_page=100`, "/repos/:owner/:repo/commits/:x/status?per_page"],
		[
			`/repos/kixel-ai/a/commits/${sha}/check-runs?check_name=r&per_page=100`,
			"/repos/:owner/:repo/commits/:x/check-runs?check_name,per_page",
		],
		["/repos/kixel-ai/a/commits?sha=main&path=RISK.md&per_page=1", "/repos/:owner/:repo/commits?path,per_page,sha"],
		["/repos/kixel-ai/a/compare/main...quest%2Fm0%2Fa?per_page=1", "/repos/:owner/:repo/compare/:x?per_page"],
		[`/repos/kixel-ai/a/git/trees/${sha}?recursive=1`, "/repos/:owner/:repo/git/trees/:x?recursive"],
		["/repos/kixel-ai/a/git/trees/refs/heads/quest/m0/a", "/repos/:owner/:repo/git/trees/refs/heads/*"],
		[`/repos/kixel-ai/a/git/blobs/${sha}`, "/repos/:owner/:repo/git/blobs/:x"],
		["/repos/kixel-ai/a/git/matching-refs/heads/quest/", "/repos/:owner/:repo/git/matching-refs/heads/*"],
		["/repos/kixel-ai/a/git/ref/heads/quest/m0/a%20b", "/repos/:owner/:repo/git/ref/heads/*"],
		["/repos/kixel-ai/a/contents/quest/m0/a.md?ref=main", "/repos/:owner/:repo/contents/*?ref"],
		["/repos/kixel-ai/a/actions/runs?head_sha=abc&per_page=100", "/repos/:owner/:repo/actions/runs?head_sha,per_page"],
		[
			"/repos/kixel-ai/a/actions/runs/9/attempts/2/jobs?per_page=100",
			"/repos/:owner/:repo/actions/runs/:x/attempts/:x/jobs?per_page",
		],
		["/repos/kixel-ai/a/actions/jobs/5/logs", "/repos/:owner/:repo/actions/jobs/:x/logs"],
		["/repos/kixel-ai/a/branches/main/protection", "/repos/:owner/:repo/branches/*/protection"],
		["/installation/repositories?per_page=100", "/installation/repositories?per_page"],
		["/app/installations?per_page=100", "/app/installations?per_page"],
		["/repos/kixel-ai/a/commits/main/statuses?per_page=100", "/repos/:owner/:repo/commits/:x/statuses?per_page"],
		["/repos/kixel-ai/a", "/repos/:owner/:repo"],
		["/repos/kixel-ai/a/collaborators/alice/permission", "/repos/:owner/:repo/collaborators/:x/permission"],
		["/user/1234", "/user/:x"],
		// A repository named by its id, as GitHub's pagination links do, takes its endpoint's route.
		["/repositories/123/pulls?state=open&per_page=100&page=2", "/repos/:owner/:repo/pulls?page,per_page,state"],
		["/repositories/123", "/repos/:owner/:repo"],
		// A repository, branch, or file spelled like a path's words is still a name, slashes and all.
		["/repos/kixel-ai/pulls/pulls/1", "/repos/:owner/:repo/pulls/:x"],
		["/repos/kixel-ai/a/git/ref/heads/quest/m0/status", "/repos/:owner/:repo/git/ref/heads/*"],
		["/repos/kixel-ai/a/branches/issues/protection", "/repos/:owner/:repo/branches/*/protection"],
		["/repos/kixel-ai/a/contents/.github/workflows/ci.yml?ref=abc", "/repos/:owner/:repo/contents/*?ref"],
		// A read no shape matches keeps its first word and says so, so it stands out and can join the shapes.
		["/repos/kixel-ai/a/widgets/3", "/repos/:owner/:repo/widgets/UNKNOWN"],
	];
	for (const [url, expected] of reads) expect(route(url), url).toBe(`GET ${expected}`);
	expect(route("/app/installations/7/access_tokens", { method: "post" })).toBe(
		"POST /app/installations/:x/access_tokens",
	);
	expect(spend.route(new Request("https://api.github.com/repos/o/r", { method: "PATCH" }))).toBe(
		"PATCH /repos/:owner/:repo",
	);
});

test("each route is counted as the requests it cost and those that cost nothing, and its costs add up to the caller's", async () => {
	await spend.charged(env, "reconcile", async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls?state=open&per_page=100");
		await client(INSTALLATION).get("/repos/kixel-ai/b/pulls?state=open&per_page=100");
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		await revalidate(INSTALLATION, "/repos/kixel-ai/a/pulls?state=open&per_page=100", '"etag"');
		await revalidate(INSTALLATION, "/repos/kixel-ai/b/pulls?state=open&per_page=100", '"etag"');
	});
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"));
	await spend.charged(env, { asker: 1 }, () => client(OTHER).get("/repos/moq-dev/b/pulls/1"));
	const rows = (
		await env.DB.prepare(
			"SELECT installation_id AS i, caller, route, requests, free FROM github_routes ORDER BY 1, 2, 3",
		).all()
	).results;
	expect(rows).toEqual([
		{ i: INSTALLATION, caller: "reconcile", route: "GET /repos/:owner/:repo/pulls/:x", requests: 1, free: 0 },
		{
			i: INSTALLATION,
			caller: "reconcile",
			route: "GET /repos/:owner/:repo/pulls?per_page,state",
			requests: 2,
			free: 2,
		},
		{ i: INSTALLATION, caller: "webhook", route: "GET /repos/:owner/:repo/pulls/:x", requests: 1, free: 0 },
		{ i: OTHER, caller: "forge", route: "GET /repos/:owner/:repo/pulls/:x", requests: 1, free: 0 },
	]);
	// A second way to the same count: the callers' totals the routes sum to are the ones `github_spend` holds.
	const sum = (table: string) =>
		env.DB.prepare(`SELECT installation_id, caller, SUM(requests) AS n FROM ${table} GROUP BY 1, 2 ORDER BY 1, 2`)
			.all()
			.then((r) => r.results);
	expect(await sum("github_routes")).toEqual(await sum("github_spend"));
});

test("each installation's GraphQL window is recorded beside REST's, and only REST's requests are charged", async () => {
	await spend.charged(env, "webhook", async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		await client(INSTALLATION).graphql("query { viewer { login } }", {});
		await client(INSTALLATION).graphql("query { viewer { login } }", {});
	});
	const resets = { reset: github.reset, quota: QUOTA };
	expect((await env.DB.prepare("SELECT reset, quota, used FROM github_windows").all()).results).toEqual([
		{ used: 1, ...resets },
	]);
	expect((await env.DB.prepare("SELECT reset, quota, used FROM github_graphql_windows").all()).results).toEqual([
		{ used: 2, ...resets },
	]);
	expect((await byAccount())["kixel-ai"]).toMatchObject({
		latest: { reset: github.reset, quota: QUOTA, used: 1 },
		callers: [{ caller: "webhook", requests: 1 }],
		outside: 0,
	});
});

test("work a caller runs under its own scope is charged to that scope alone", async () => {
	await spend.charged(env, "webhook", async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		await spend.charged(env, "releases", async () => {
			await client(INSTALLATION).get("/repos/kixel-ai/a/check-runs");
			await client(INSTALLATION).get("/repos/kixel-ai/a/check-runs/2");
			await client(INSTALLATION).get("/repos/kixel-ai/a/check-runs/3");
		});
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2");
	});
	expect((await byAccount())["kixel-ai"]?.callers).toEqual([
		{ caller: "releases", requests: 3 },
		{ caller: "webhook", requests: 2 },
	]);
});

test("a caller that fails is still charged what it spent", async () => {
	const failing = spend.charged(env, "queue", async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		throw new Error("the pass failed");
	});
	await expect(failing).rejects.toThrow("the pass failed");
	expect((await byAccount())["kixel-ai"]?.callers).toEqual([{ caller: "queue", requests: 1 }]);
});

test("a request still in flight when its caller fails is charged, and one sent after the scope ends is refused", async () => {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
		if (String(input).endsWith("/slow")) await held;
		return github.fetch(input, init);
	});
	let late: Promise<string> = Promise.resolve("never sent");
	const failing = spend.charged(env, "webhook", () =>
		Promise.all([
			client(INSTALLATION).get("/repos/kixel-ai/a/slow"),
			(async () => {
				await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
				throw new Error("one side failed");
			})(),
		]).finally(() => {
			// Held until after the failure has reached `charged`, which records the spend in the same run of microtasks.
			setTimeout(release, 0);
			// Registered inside the scope, so it carries the scope's caller, but runs after the scope ends.
			late = failing
				.catch(() => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"))
				.then(
					() => "sent",
					(e: Error) => e.message,
				);
		}),
	);
	await expect(failing).rejects.toThrow("one side failed");
	expect((await byAccount())["kixel-ai"]?.callers).toEqual([{ caller: "webhook", requests: 2 }]);
	expect(await late).toContain("outlived its webhook scope");
	expect(github.sent).toBe(2);
});

test("refusals once the limit is spent cost nothing, so they are charged to no one", async () => {
	github.outside(INSTALLATION, QUOTA);
	await spend.charged(env, "reconcile", async () => {
		await expect(client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1")).rejects.toThrow("rate limit");
	});
	expect((await byAccount())["kixel-ai"]).toMatchObject({
		latest: { used: QUOTA },
		callers: [{ caller: "reconcile", requests: 0 }],
		outside: QUOTA,
	});
});

test("each window of the limit is kept apart, so one window's spend never covers another's remainder", async () => {
	await spend.charged(env, "webhook", async () => {
		for (let i = 0; i < 5; i++) await client(INSTALLATION).get(`/repos/kixel-ai/a/pulls/${i}`);
	});
	// The window resets: GitHub starts counting again from the next request.
	vi.setSystemTime(github.reset * 1000);
	github.reset += 3600;
	github.used.set(INSTALLATION, 0);
	github.outside(INSTALLATION, 3);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/9"));
	expect((await byAccount())["kixel-ai"]).toMatchObject({
		latest: { reset: github.reset, used: 4 },
		callers: [{ caller: "webhook", requests: 6 }],
		outside: 3,
	});
});

test("one window GitHub reports under several reset seconds is still one window, beside an empty one that moves with the clock", async () => {
	github.jitter = 1;
	await spend.charged(env, "webhook", async () => {
		for (let i = 0; i < 5; i++) await client(INSTALLATION).get(`/repos/kixel-ai/a/pulls/${i}`);
	});
	github.outside(INSTALLATION, 3);
	await spend.charged(env, "runs", async () => {
		for (let i = 0; i < 4; i++) await client(INSTALLATION).get(`/repos/kixel-ai/a/actions/runs/${i}`);
	});
	// A response naming a window with nothing used, its reset a minute on, as GitHub sends beside the one its callers fill.
	await env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, ?, 0)")
		.bind(INSTALLATION, github.reset + 60, QUOTA)
		.run();
	const reported = await env.DB.prepare("SELECT count(*) AS n FROM github_windows WHERE installation_id = ?")
		.bind(INSTALLATION)
		.first<{ n: number }>();
	expect(reported?.n).toBe(10);
	expect((await byAccount())["kixel-ai"]).toMatchObject({
		callers: [
			{ caller: "webhook", requests: 5 },
			{ caller: "runs", requests: 4 },
		],
		outside: 3,
	});
});

test("a response naming no limit, as GitHub's error pages, is charged to its caller in the window it was sent in", async () => {
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1"));
	const first = github.reset;
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName("999"));
	// A webhook pass whose run read is sent just before the window resets, and answered after it with a bare 502.
	await runInDurableObject(object, (_, state) =>
		spend.charged(env, { storage: state.storage, trigger: "push" }, async () => {
			vi.setSystemTime(first * 1000 - 1000);
			github.bare = "/actions/runs/";
			github.bareAt = first * 1000;
			await expect(client(INSTALLATION).get("/repos/kixel-ai/a/actions/runs/1")).rejects.toThrow("502");
			github.bare = null;
			github.reset += 3600;
			github.used.set(INSTALLATION, 0);
			await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2");
		}),
	);
	expect(await spentBy(INSTALLATION)).toEqual([
		{ reset: first, caller: "webhook", requests: 2 },
		{ reset: first + 3600, caller: "webhook", requests: 1 },
	]);
	// The pass's own route counts have it too.
	const routes = await runInDurableObject(object, (_, state) =>
		state.storage.sql
			.exec("SELECT reset, route, requests FROM github_webhook_routes WHERE route LIKE '%/actions/runs/%'")
			.toArray(),
	);
	expect(routes).toEqual([{ reset: first, route: expect.stringContaining("/actions/runs/:x"), requests: 1 }]);
});

test("a request naming no limit that its scope cannot place waits for a later scope to report its window", async () => {
	// The first request after a reset fails bare, before any response reports the new window.
	github.bare = "/actions/runs/";
	await spend.charged(env, "runs", () =>
		expect(client(OTHER).get("/repos/moq-dev/b/actions/runs/1")).rejects.toThrow("502"),
	);
	github.bare = null;
	expect(await spentBy(OTHER)).toEqual([]);
	// Another caller reports the window it was sent in, which resets well within the hour after it was sent.
	await spend.charged(env, "webhook", () => client(OTHER).get("/repos/moq-dev/b/pulls/1"));
	expect(await spentBy(OTHER)).toEqual([
		{ reset: github.reset, caller: "runs", requests: 1 },
		{ reset: github.reset, caller: "webhook", requests: 1 },
	]);
	expect((await byAccount())["moq-dev"]).toMatchObject({ outside: 0 });
	const routes = await env.DB.prepare("SELECT caller, route, requests FROM github_routes WHERE installation_id = ?")
		.bind(OTHER)
		.all();
	expect(routes.results).toContainEqual({
		caller: "runs",
		route: "GET /repos/:owner/:repo/actions/runs/:x",
		requests: 1,
	});
});

test("a request naming no limit is placed only once its window is sure, and dropped once it never can be", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const now = Date.now();
	const bare = async () => {
		github.bare = "/actions/runs/";
		await spend.charged(env, "runs", () =>
			expect(client(INSTALLATION).get("/repos/kixel-ai/a/actions/runs/1")).rejects.toThrow("502"),
		);
		github.bare = null;
	};
	// Sent with no window reported, and the next report resets an hour and a second on: a window no response reported
	// may have held it, ending a second after it was sent, so it is not counted in the next.
	await bare();
	github.reset = Math.floor(now / 1000) + 3601;
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1"));
	expect(await spentBy(INSTALLATION)).toEqual([{ reset: github.reset, caller: "webhook", requests: 1 }]);
	// Once every window that could have held it has been reported, it is dropped.
	vi.setSystemTime(now + 2 * HOUR);
	github.reset = Math.floor(Date.now() / 1000) + 3600;
	github.used.set(INSTALLATION, 0);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"));
	expect(warn).toHaveBeenCalledWith(expect.stringContaining("has no sure window"));
	expect(await inGate(INSTALLATION, (sql) => sql.exec("SELECT * FROM gate_unplaced").toArray())).toEqual([]);

	// Sent past the jitter after the window before resets, it is sure to be in the next one, however far its reset jitters.
	const before = github.reset;
	vi.setSystemTime(before * 1000 + 121_000);
	await bare();
	github.reset = before + 3601 + 60;
	github.used.set(INSTALLATION, 0);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/3"));
	expect(await spentBy(INSTALLATION)).toContainEqual({ reset: github.reset, caller: "runs", requests: 1 });
});

test("a request naming no limit sent within the jitter after the window before's last reported reset waits to learn which window it was in", async () => {
	const sent = Math.floor(Date.now() / 1000) + 600;
	// The window before is reported only under a reset a second before the send, though it may really end after it.
	github.reset = sent - 1;
	github.used.set(INSTALLATION, 50);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1"));
	vi.setSystemTime(sent * 1000);
	github.bare = "/actions/runs/";
	await spend.charged(env, "runs", () =>
		expect(client(INSTALLATION).get("/repos/kixel-ai/a/actions/runs/1")).rejects.toThrow("502"),
	);
	github.bare = null;
	// The next window, reported an hour on, may not be the one it was sent in.
	github.reset = sent - 1 + 3600;
	github.used.set(INSTALLATION, 0);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"));
	expect(await spentBy(INSTALLATION)).not.toContainEqual(expect.objectContaining({ caller: "runs" }));
	// A response then reports the window before under a reset after the send, so it was sent in that one.
	github.reset = sent + 1;
	github.used.set(INSTALLATION, 1);
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/3"));
	expect(await spentBy(INSTALLATION)).toContainEqual({ reset: sent + 1, caller: "runs", requests: 1 });
	// Each reset keeps what it reported, for the charts that show each as its own point.
	const used = await env.DB.prepare("SELECT reset, used FROM github_windows WHERE installation_id = ? ORDER BY reset")
		.bind(INSTALLATION)
		.all();
	expect(used.results).toEqual([
		{ reset: sent - 1, used: 51 },
		{ reset: sent + 1, used: 2 },
		{ reset: sent - 1 + 3600, used: 1 },
	]);
});

test("empty windows that move with the clock never join two hours into one", async () => {
	const reset = Math.floor(Date.now() / 1000);
	const rows: [number, number, number][] = [
		[reset, 100, 60],
		// One a minute, so each gap between the hours' resets is under the merge's.
		...Array.from({ length: 59 }, (_, i): [number, number, number] => [reset + 60 * (i + 1), 0, 0]),
		[reset + 3600, 100, 60],
	];
	await env.DB.batch(
		rows.flatMap(([at, used, requests]) => [
			env.DB.prepare("INSERT INTO github_windows (installation_id, reset, quota, used) VALUES (?, ?, ?, ?)").bind(
				INSTALLATION,
				at,
				QUOTA,
				used,
			),
			env.DB.prepare(
				"INSERT INTO github_spend (installation_id, reset, caller, requests) VALUES (?, ?, 'webhook', ?)",
			).bind(INSTALLATION, at, requests),
		]),
	);
	expect((await byAccount())["kixel-ai"]).toMatchObject({ outside: 80 });
});

test("a request on an installation's token outside any caller is refused before it is sent", async () => {
	await expect(client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1")).rejects.toThrow("no caller to charge");
	expect(github.sent).toBe(0);
	// The App's own JWT, or a person's token, spends no installation's limit.
	await new Api("jwt").get("/app");
	expect(github.sent).toBe(1);
});

test("spend older than a week is forgotten", async () => {
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1"));
	await spend.prune(env, (github.reset + 7 * 24 * 3600) * 1000);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM github_spend").first("n")).toBe(1);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM github_routes").first("n")).toBe(1);
	await spend.prune(env, (github.reset + 7 * 24 * 3600 + 1) * 1000);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM github_windows").first("n")).toBe(0);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM github_spend").first("n")).toBe(0);
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM github_routes").first("n")).toBe(0);
});

const HOUR = 60 * 60 * 1000;
const ALICE = 1;
const BOB = 2;

/** Runs `op` on the SQL of `installation`'s gate. */
const inGate = <T>(installation: number, op: (sql: SqlStorage) => T) =>
	runInDurableObject(env.INSTALLATION.get(env.INSTALLATION.idFromName(String(installation))), (_, state) =>
		op(state.storage.sql),
	);

/** What `person` was charged this hour of `installation`'s `resource`, null for nothing. */
const asked = (person: number, installation = INSTALLATION, resource = "core") =>
	inGate(
		installation,
		(sql) =>
			sql
				.exec<{ points: number }>(
					"SELECT points FROM gate_spend WHERE github_id = ? AND resource = ? AND hour = ?",
					person,
					resource,
					Math.floor(Date.now() / HOUR),
				)
				.toArray()[0]?.points ?? null,
	);

/** Sets what `person` spent this hour of `installation`'s `resource`. */
const spent = (person: number, points: number, installation = INSTALLATION, resource = "core") =>
	inGate(installation, (sql) =>
		sql.exec(
			"UPDATE gate_spend SET points = ? WHERE github_id = ? AND resource = ? AND hour = ?",
			points,
			person,
			resource,
			Math.floor(Date.now() / HOUR),
		),
	);

/** The `Refused` a promise fails with. */
async function refusal(promise: Promise<unknown>): Promise<spend.Refused> {
	const err = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	if (!(err instanceof spend.Refused)) throw new Error(`expected a refusal, got ${err}`);
	return err;
}

/** A fetch that holds requests to paths ending `/slow` until `release`, counting those held. */
function slowly(): { held: () => number; release: () => void } {
	let held = 0;
	let release = () => {};
	const slow = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
		if (String(input).endsWith("/slow")) {
			held++;
			await slow;
		}
		return github.fetch(input, init);
	});
	return { held: () => held, release: () => release() };
}

test("an asker is charged each request GitHub charged, and the hour turns the count", async () => {
	await spend.charged(env, { asker: ALICE }, async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1");
		await client(INSTALLATION).graphql("query { viewer { login } }", {});
		// A 304 is refunded, as GitHub charged nothing.
		await revalidate(INSTALLATION, "/repos/kixel-ai/a/git/ref/heads/main", '"etag"');
	});
	expect(await asked(ALICE)).toBe(1);
	expect(await asked(ALICE, INSTALLATION, "graphql")).toBe(1);
	expect((await byAccount())["kixel-ai"]?.callers).toEqual([{ caller: "forge", requests: 1 }]);

	// No person is capped: a heavy asker, another installation's, another person, and the Worker's own callers all run.
	const hour = Math.floor(Date.now() / HOUR);
	await spent(ALICE, 1000);
	const sent = github.sent;
	await spend.charged(env, { asker: ALICE }, async () => {
		await client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2");
		await client(OTHER).get("/repos/moq-dev/b/pulls/1");
	});
	await spend.charged(env, { asker: BOB }, () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"));
	await spend.charged(env, "webhook", () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/2"));
	expect(github.sent).toBe(sent + 4);
	await env.DB.prepare("INSERT INTO people (github_id, login, added_at) VALUES (?, 'alice', 0), (?, 'bob', 0)")
		.bind(ALICE, BOB)
		.run();
	expect(await spend.asked(env)).toEqual([
		{ login: "alice", hour: 1003, day: 1003 },
		{ login: "bob", hour: 1, day: 1 },
	]);
	vi.setSystemTime((hour + 1) * HOUR);
	await spend.charged(env, { asker: ALICE }, () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/3"));
	expect(await asked(ALICE)).toBe(1);
});

test("a GraphQL query is priced in the points GitHub's formula gives it", async () => {
	const priced = (query: string, variables?: Record<string, unknown>) => points(JSON.stringify({ query, variables }));
	// GitHub's own example: 1 request for the repositories, 100 for their issues, and 5,000 for those issues' labels.
	const example = `query { viewer { login repositories(first: 100) { edges { repository: node { name
		issues(first: 50) { edges { node { title labels(first: 60) { edges { node { name } } } } } } } } } } }`;
	expect(priced(example)).toBe(51);
	// A size from the variables, or GitHub's most when they lack it; a directive and a string's braces change nothing.
	const sized = `query($n: Int) { repository { reviews(first: $n) @include(if: true) { nodes {
		body(format: "{ (") reactions(last: 100) { nodes { users(first: 100) { nodes { login } } } } } } } }`;
	expect(priced(sized, { n: 1000 })).toBe(1010);
	expect(priced(sized)).toBe(101);
	// A fragment's connections count under every spread of it.
	expect(
		priced(`query { a: issues(first: 100) { nodes { ...f } } b: issues(first: 100) { nodes { ...f } } }
		fragment f on Issue { labels(first: 100) { nodes { users(first: 100) { nodes { login } } } } }`),
	).toBe(202);
	expect(priced("query { viewer { login } }")).toBe(1);
	expect(() => priced("query { ...f } fragment f on Query { ...f }")).toThrow("spreads itself");

	await spend.charged(env, { asker: ALICE }, () => client(INSTALLATION).graphql(example, {}));
	expect(await asked(ALICE, INSTALLATION, "graphql")).toBe(51);
});

test("a request GitHub never answered stays charged to the person, as GitHub may have charged it", async () => {
	vi.mocked(globalThis.fetch).mockRejectedValue(new Error("network down"));
	await expect(
		spend.charged(env, { asker: ALICE }, () => client(INSTALLATION).get("/repos/kixel-ai/a/pulls/1")),
	).rejects.toThrow("network down");
	expect(await asked(ALICE)).toBe(1);
});

test("a request GitHub never saw or refused for its limit is not charged, nor is a report missing a number kept", async () => {
	const url = "https://api.github.com/repos/kixel-ai/a/pulls/1";
	const ask = (signal: AbortSignal) =>
		spend.charged(env, { asker: ALICE }, () =>
			spend.send(INSTALLATION, url, { headers: { Authorization: `Bearer inst-${INSTALLATION}` }, signal }),
		);
	// Given up on before it reached the gate, and while the gate admitted it: neither is sent.
	await expect(ask(AbortSignal.abort(new Error("gave up")))).rejects.toThrow("gave up");
	expect(await asked(ALICE)).toBeNull();
	const late = new AbortController();
	const admitting = ask(late.signal);
	late.abort(new Error("gave up late"));
	await expect(admitting).rejects.toThrow("gave up late");
	expect([await asked(ALICE), github.sent]).toEqual([0, 0]);
	// Its time limit runs from before it asks the gate, so one that ran out while admitted is not sent after its ticket.
	const timers = vi.spyOn(globalThis, "setTimeout");
	const timing = ask(new AbortController().signal);
	const limit = timers.mock.calls.find(([, ms]) => ms === 60_000)?.[0];
	timers.mockRestore();
	expect(limit).toBeTypeOf("function");
	(limit as () => void)();
	await expect(timing).rejects.toThrow("The operation timed out.");
	expect([await asked(ALICE), github.sent]).toEqual([0, 0]);

	// GraphQL may refuse for its limit with a 200, which only its errors tell from a query that spent the last point.
	const headers = (remaining: number) => ({
		"x-ratelimit-resource": "graphql",
		"x-ratelimit-limit": String(QUOTA),
		"x-ratelimit-used": String(QUOTA - remaining),
		"x-ratelimit-remaining": String(remaining),
		"x-ratelimit-reset": String(github.reset),
	});
	// On two installations, as each spends its last point.
	const query = (installation: number) =>
		spend.charged(env, { asker: ALICE }, () => client(installation).graphql("query { viewer { login } }", {}));
	vi.mocked(globalThis.fetch).mockResolvedValueOnce(
		Response.json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { headers: headers(0) }),
	);
	await expect(query(INSTALLATION)).rejects.toThrow("rate limit");
	expect(await asked(ALICE, INSTALLATION, "graphql")).toBe(0);
	vi.mocked(globalThis.fetch).mockResolvedValueOnce(
		Response.json({ data: { viewer: { login: "a" } } }, { headers: headers(0) }),
	);
	await query(21);
	expect(await asked(ALICE, 21, "graphql")).toBe(1);

	// Without its limit, a report would read as a quota of nothing, and refuse every request until its reset.
	const { "x-ratelimit-limit": _, ...partial } = { ...headers(10), "x-ratelimit-resource": "core" };
	vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({}, { headers: partial }));
	await spend.charged(env, "webhook", () => client(OTHER).get("/repos/moq-dev/b/pulls/1"));
	expect(await inGate(OTHER, (sql) => sql.exec("SELECT * FROM gate_windows").toArray())).toEqual([]);
});

test("every request in flight counts against the limit until it settles", async () => {
	const installation = 23;
	// Two points above the reserve, as the Worker's own request reports it.
	github.outside(installation, Math.ceil(QUOTA * (1 - spend.RESERVE)) - 3);
	await spend.charged(env, "webhook", () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	const { held, release } = slowly();
	// Bob's two revalidations, which GitHub will charge nothing for, are in flight.
	const bob = spend.charged(env, { asker: BOB }, () =>
		Promise.all([1, 2].map((n) => revalidate(installation, `/repos/kixel-ai/a/${n}/slow`, '"etag"'))),
	);
	await vi.waitFor(() => expect(held()).toBe(2));
	// The gate idles while they fly, so its Durable Object may be evicted, as workerd does one 10 seconds after its last
	// request. Evicting every running one stops the gate whether or not workerd already has, where evicting the gate alone
	// throws on one already stopped.
	await evictAllDurableObjects();
	const sent = github.sent;
	await expect(
		refusal(spend.charged(env, { asker: ALICE }, () => client(installation).get("/repos/kixel-ai/a/pulls/1"))),
	).resolves.toBeInstanceOf(spend.Refused);
	expect(github.sent).toBe(sent);
	release();
	await bob;
	expect(await asked(BOB, installation)).toBe(0);
	await spend.charged(env, { asker: ALICE }, () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	expect(github.sent).toBe(sent + 3);
});

test("a membership read is sent while the limit as reported can pay for it, whatever is in flight, and answered as GitHub would once it cannot", async () => {
	const installation = 24;
	github.outside(installation, QUOTA - 2);
	await spend.charged(env, "members", () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	const { held, release } = slowly();
	// In flight, and perhaps already counted in the next report, so it holds back no membership read.
	const flying = spend.charged(env, "members", () => revalidate(installation, "/repos/kixel-ai/a/slow", '"e"'));
	await vi.waitFor(() => expect(held()).toBe(1));
	await spend.charged(env, "members", () => client(installation).get("/repos/kixel-ai/a/pulls/2"));
	const sent = github.sent;
	const refused = await spend
		.charged(env, "members", () => client(installation).get("/repos/kixel-ai/a/pulls/3"))
		.catch((e: unknown) => e);
	expect(refused).toMatchObject({ status: 403, limited: true });
	expect(github.sent).toBe(sent);
	// A primary limit's refusal, with no `retry-after` to wait out before a reader told to fail on a spent limit can.
	const res = await spend.charged(env, "members", () =>
		spend.send(installation, "https://api.github.com/repos/kixel-ai/a/pulls/3", {
			headers: { Authorization: `Bearer inst-${installation}` },
		}),
	);
	expect([res.status, res.headers.get("retry-after"), res.headers.get("x-ratelimit-remaining")]).toEqual([
		403,
		null,
		"0",
	]);
	expect(Number(res.headers.get("x-ratelimit-reset"))).toBe(github.reset);
	expect(github.sent).toBe(sent);
	// Sent before the limit was spent, it is GitHub that refuses it.
	release();
	await expect(flying).rejects.toMatchObject({ status: 403, limited: true });
});

test("a window spent down to the members' slice still admits a membership read, and refuses the Worker's other callers unsent", async () => {
	const installation = 23;
	const kept = Math.ceil(QUOTA * spend.MEMBERS_RESERVE);
	github.outside(installation, QUOTA - kept - 1);
	await spend.charged(env, "webhook", () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	const sent = github.sent;
	for (const caller of ["webhook", "reconcile", "runs", "forge", "queue", "installation", "backfill"] as const) {
		const ask =
			caller === "forge"
				? spend.charged(env, { asker: ALICE }, () => client(installation).get("/repos/kixel-ai/a/pulls/1"))
				: spend.charged(env, caller, () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
		await expect(ask, caller).rejects.toBeTruthy();
	}
	expect(github.sent).toBe(sent);
	// The slice is the members' to spend, to the last point GitHub gives.
	for (let n = 0; n < kept; n++)
		await spend.charged(env, "members", () => client(installation).get(`/orgs/kixel-ai/memberships/p${n}`));
	expect(github.sent).toBe(sent + kept);
	await expect(
		spend.charged(env, "members", () => client(installation).get("/orgs/kixel-ai/memberships/late")),
	).rejects.toMatchObject({ status: 403, limited: true });
	expect(github.sent).toBe(sent + kept);
});

test("below the reserve of a limit an asker's or a backfill's request on it is refused unsent, and the Worker's own still run", async () => {
	const installation = 21;
	const reserved = Math.floor(QUOTA * (1 - spend.RESERVE)) + 1;
	github.outside(installation, reserved);
	// Whichever caller's response reports the limit, the gate holds every later request to it.
	await spend.charged(env, "webhook", () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	const sent = github.sent;
	const refused = await refusal(
		spend.charged(env, { asker: ALICE }, () => client(installation).get("/repos/kixel-ai/a/pulls/1")),
	);
	expect(refused).toMatchObject({ retryAfter: github.reset - Math.floor(Date.now() / 1000) });
	expect(github.sent).toBe(sent);
	expect(await asked(ALICE, installation)).toBeNull();
	await spend.charged(env, "webhook", () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	expect(github.sent).toBe(sent + 1);
	// A backfill keeps out of the reserve too, answered unsent as GitHub would refuse it.
	await expect(
		spend.charged(env, "backfill", () => client(installation).get("/repos/kixel-ai/a/pulls/1")),
	).rejects.toMatchObject({ limited: true });
	expect(github.sent).toBe(sent + 1);

	// GraphQL's limit is its own.
	github.graphql.set(installation, reserved);
	await spend.charged(env, { asker: ALICE }, () => client(installation).graphql("query { viewer { login } }", {}));
	await expect(
		refusal(spend.charged(env, { asker: ALICE }, () => client(installation).graphql("query { viewer { login } }", {}))),
	).resolves.toBeInstanceOf(spend.Refused);
	await spend.charged(env, "webhook", () => client(installation).graphql("query { viewer { login } }", {}));
	expect(github.sent).toBe(sent + 3);

	// Once the window resets, so does the reserve.
	vi.setSystemTime((github.reset + 1) * 1000);
	await spend.charged(env, { asker: ALICE }, () => client(installation).get("/repos/kixel-ai/a/pulls/1"));
	expect(github.sent).toBe(sent + 4);
});

test("review permission checks can use a slice of the reserve, with an hourly budget for each sender", async () => {
	await inGate(INSTALLATION, (sql) => {
		const gate = new spend.Gate(sql);
		const limit = { resource: "core", quota: 100, used: 75, reset: github.reset } as const;
		const own = gate.admit({ resource: "core", cost: 1, asker: null });
		if (!("ticket" in own)) throw new Error("expected the Worker's own request to pass");
		gate.settle(own.ticket, { limit, free: false });
		const alice = { resource: "core", cost: 1, asker: ALICE, review: true } as const;
		expect(gate.admit({ resource: "core", cost: 1, asker: ALICE })).toMatchObject({ refused: "reserve" });
		const first = gate.admit(alice);
		if (!("ticket" in first)) throw new Error("expected the review permission check to pass");
		expect(gate.admit(alice)).toEqual({ refused: "budget", retryAfter: 3600 });
		gate.settle(first.ticket, { limit, free: true });
		expect(gate.admit(alice)).toHaveProperty("ticket");
		for (const asker of [BOB, 3, 4, 5]) expect(gate.admit({ ...alice, asker })).toHaveProperty("ticket");
		expect(gate.admit({ ...alice, asker: 6 })).toMatchObject({ refused: "reserve" });
		expect(gate.admit({ resource: "core", cost: 1, asker: null })).toHaveProperty("ticket");
		vi.setSystemTime(Date.now() + HOUR);
		expect(gate.admit(alice)).toHaveProperty("ticket");
	});
});

test("a review's membership reads spend down to the members' slice, and its other permission checks stop above it", async () => {
	await inGate(INSTALLATION, (sql) => {
		const gate = new spend.Gate(sql);
		sql.exec("DELETE FROM gate_spend");
		sql.exec("DELETE FROM gate_tickets");
		// Eight points left after each check: twice the members' slice of four.
		const limit = { resource: "core", quota: 100, used: 91, reset: github.reset } as const;
		const own = gate.admit({ resource: "core", cost: 1, asker: null });
		if (!("ticket" in own)) throw new Error("expected the Worker's own request to pass");
		gate.settle(own.ticket, { limit, free: false });
		const alice = { resource: "core", cost: 1, asker: ALICE, review: true, members: true } as const;
		// A review's push-access check is held where it was, out of the last fifth of the reserve.
		expect(gate.admit({ resource: "core", cost: 1, asker: ALICE, review: true })).toMatchObject({ refused: "reserve" });
		const first = gate.admit(alice);
		if (!("ticket" in first)) throw new Error("expected the review membership read to pass");
		expect(gate.admit(alice)).toEqual({ refused: "budget", retryAfter: 3600 });
		for (const asker of [BOB, 3, 4]) expect(gate.admit({ ...alice, asker })).toHaveProperty("ticket");
		// Four reads in flight leave four points, the members' slice, which the Worker's other callers share.
		expect(gate.admit({ ...alice, asker: 5 })).toHaveProperty("ticket");
		expect(gate.admit({ ...alice, asker: 6 })).toMatchObject({ refused: "reserve" });
		expect(gate.admit({ resource: "core", cost: 1, asker: null })).toMatchObject({ refused: "reserve" });
		expect(gate.admit({ resource: "core", cost: 1, asker: null, members: true })).toHaveProperty("ticket");
	});
});

test("against a plain model of its rules, the gate admits exactly what the rules allow through requests in flight, refunds, hours and resets", async () => {
	type Resource = "core" | "graphql";
	const RESOURCES: Resource[] = ["core", "graphql"];
	// Deterministic, so a failure replays.
	let state = 7;
	const next = () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
	const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)] as T;
	await inGate(99, (sql) => {
		const gate = new spend.Gate(sql);
		sql.exec("DELETE FROM gate_windows");
		sql.exec("DELETE FROM gate_spend");
		sql.exec("DELETE FROM gate_tickets");
		// GitHub: each resource's window, and what it has charged in it.
		const github = new Map(RESOURCES.map((r) => [r, { reset: Math.floor(Date.now() / 1000) + 600, used: 0 }]));
		// The model: every window reported, the points in flight, and each person's points by hour.
		const reported = new Map<string, { resource: Resource; reset: number; used: number }>();
		// Every request admitted and not settled, whose points count until it is TICKET_LIFE old.
		const inFlight = new Map<string, { resource: Resource; cost: number; at: number }>();
		const flying = (resource: Resource, now: number) =>
			[...inFlight.values()].filter((t) => t.resource === resource && now - t.at < spend.TICKET_LIFE);
		const people = new Map<string, number>();
		const tickets = new Map<
			string,
			{ ticket: spend.Ticket; resource: Resource; cost: number; asker: number | null; hour: number }
		>();
		let admitted = 0;
		const refused = new Map<string, number>();
		let backgroundRefused = 0;
		let membersRefused = 0;
		let ownRefused = 0;
		for (let step = 0; step < 4000; step++) {
			const now = Date.now();
			const seconds = Math.floor(now / 1000);
			for (const window of github.values())
				if (window.reset <= seconds) {
					window.reset += 3600;
					window.used = 0;
				}
			const roll = next();
			if (roll < 0.01) vi.setSystemTime(now + Math.floor(next() * 20 * 60_000));
			else if (roll < 0.05) vi.setSystemTime(now + Math.floor(next() * spend.TICKET_LIFE));
			// A request whose settlement never comes, as when the call to settle it fails: its ticket expires.
			else if (roll < 0.08 && tickets.size > 0) tickets.delete(pick([...tickets.keys()]));
			else if (roll < 0.5 && tickets.size > 0) {
				const ticket = pick([...tickets.keys()]);
				const t = tickets.get(ticket) as {
					ticket: spend.Ticket;
					resource: Resource;
					cost: number;
					asker: number | null;
					hour: number;
				};
				tickets.delete(ticket);
				const fate = next();
				// Answered and charged, answered free, or never answered.
				const free = fate < 0.2;
				const answered = fate < 0.9;
				const window = github.get(t.resource) as { reset: number; used: number };
				if (answered && !free) window.used += t.cost;
				// Now and then a response reports another window than the one its callers fill: one with nothing used whose
				// reset is an hour on, later than the real one's.
				const phantom = next() < 0.1;
				const shown = phantom ? { reset: Math.floor(Date.now() / 1000) + 3600, used: 0 } : window;
				gate.settle(t.ticket, {
					limit: answered ? { resource: t.resource, reset: shown.reset, quota: QUOTA, used: shown.used } : null,
					free: answered && free,
				});
				inFlight.delete(t.ticket.id);
				if (answered) {
					const key = `${t.resource}:${shown.reset}`;
					const seen = reported.get(key);
					reported.set(key, { resource: t.resource, reset: shown.reset, used: Math.max(seen?.used ?? 0, shown.used) });
				}
				if (answered && free && t.asker !== null) {
					const key = `${t.asker}:${t.resource}:${t.hour}`;
					people.set(key, Math.max(0, (people.get(key) ?? 0) - t.cost));
				}
			} else {
				const resource = pick(RESOURCES);
				const asker = next() < 0.3 ? null : pick([ALICE, BOB, 3]);
				// The Worker's own background reads, held to the reserve but to no person's budget.
				const background = asker === null && step % 4 === 0;
				// Its membership reads, held to nothing short of GitHub's refusal.
				const members = asker === null && step % 4 === 1;
				// Now and then a query that costs more than the reserve leaves of the limit.
				const cost = resource === "core" ? 1 : next() < 0.02 ? 4000 : 1 + Math.floor(next() * 40);
				// Outside spend GitHub has charged unseen, as tokens minted for `quest` do.
				if (next() < (resource === "core" ? 0.3 : 0.03))
					(github.get(resource) as { used: number }).used += Math.floor(next() * (resource === "core" ? 400 : 200));
				const hour = Math.floor(now / HOUR);
				// The most used window still running, the later on a tie.
				const seen = [...reported.values()]
					.filter((w) => w.resource === resource && w.reset > seconds)
					.sort((a, b) => b.used - a.used || b.reset - a.reset)[0];
				const running = seen !== undefined;
				const left = QUOTA - (running ? seen.used : 0) - cost;
				const inAir = flying(resource, now);
				const points = inAir.reduce((sum, t) => sum + t.cost, 0);
				const key = `${asker}:${resource}:${hour}`;
				const spentNow = people.get(key) ?? 0;
				const untilReset = running ? seen.reset - seconds : 3600;
				const untilLanded = Math.ceil((Math.max(0, ...inAir.map((t) => t.at + spend.TICKET_LIFE)) - now) / 1000);
				const reserve = QUOTA * (asker === null && !background ? spend.MEMBERS_RESERVE : spend.RESERVE);
				const expected = members
					? running && left < 0
						? { refused: "spent", retryAfter: untilReset }
						: null
					: left < reserve
						? { refused: "reserve", retryAfter: untilReset }
						: left - points < reserve
							? { refused: "reserve", retryAfter: untilLanded }
							: null;
				const admission = gate.admit({ resource, cost, asker, background, ...(members ? { members } : {}) });
				expect("refused" in admission ? admission : null).toEqual(expected);
				if ("ticket" in admission) {
					admitted++;
					tickets.set(admission.ticket.id, { ticket: admission.ticket, resource, cost, asker, hour });
					inFlight.set(admission.ticket.id, { resource, cost, at: now });
					if (asker !== null) people.set(key, spentNow + cost);
				} else {
					refused.set(admission.refused, (refused.get(admission.refused) ?? 0) + 1);
					if (background) backgroundRefused++;
					if (members) membersRefused++;
					if (asker === null && !background && !members) ownRefused++;
				}
			}
		}
		// Every kind of answer came up.
		expect(admitted).toBeGreaterThan(500);
		for (const why of ["spent", "reserve"]) expect(refused.get(why) ?? 0).toBeGreaterThan(10);
		expect(backgroundRefused).toBeGreaterThan(10);
		expect(membersRefused).toBeGreaterThan(10);
		expect(ownRefused).toBeGreaterThan(10);
	});
});

test("a request admitted before the gate restarts still counts in flight, and settles its own spend and no later request's", async () => {
	await inGate(98, (sql) => {
		const before = new spend.Gate(sql);
		sql.exec("DELETE FROM gate_windows");
		sql.exec("DELETE FROM gate_spend");
		sql.exec("DELETE FROM gate_tickets");
		const old = before.admit({ resource: "core", cost: 1, asker: ALICE });
		const after = new spend.Gate(sql);
		const fresh = after.admit({ resource: "core", cost: 1, asker: BOB });
		if (!("ticket" in old && "ticket" in fresh)) throw new Error("expected both admitted");
		expect(old.ticket.id).not.toBe(fresh.ticket.id);
		// Two points above the reserve, and both requests still in flight, the old one's ticket outliving the restart.
		const reset = Math.floor(Date.now() / 1000) + 600;
		const used = QUOTA * (1 - spend.RESERVE) - 1;
		const own = after.admit({ resource: "core", cost: 1, asker: null });
		if (!("ticket" in own)) throw new Error("expected the Worker's own admitted");
		after.settle(own.ticket, { limit: { resource: "core", reset, quota: QUOTA, used: used - 1 }, free: false });
		expect(after.admit({ resource: "core", cost: 1, asker: 3 })).toMatchObject({ refused: "reserve" });
		// The old request's 304 is refunded and its limit report kept: one point above the reserve.
		after.settle(old.ticket, { limit: { resource: "core", reset, quota: QUOTA, used }, free: true });
		expect(after.people()).toEqual([{ githubId: BOB, hour: 1, day: 1 }]);
		// Bob's request is still in flight, so it holds that point.
		expect(after.admit({ resource: "core", cost: 1, asker: 3 })).toMatchObject({ refused: "reserve" });
		after.settle(fresh.ticket, { limit: null, free: false });
		expect(after.admit({ resource: "core", cost: 1, asker: 3 })).toHaveProperty("ticket");
	});
});

test("a request whose settlement never comes stops counting once its request must have ended", async () => {
	await inGate(97, (sql) => {
		sql.exec("DELETE FROM gate_windows");
		sql.exec("DELETE FROM gate_spend");
		sql.exec("DELETE FROM gate_tickets");
		const gate = new spend.Gate(sql);
		// Before any report, a query costing more than the reserve leaves of GitHub's least limit waits out a window.
		const costly = QUOTA * (1 - spend.RESERVE) + 1;
		expect(gate.admit({ resource: "graphql", cost: costly, asker: ALICE })).toEqual({
			refused: "reserve",
			retryAfter: 3600,
		});
		const reset = Math.floor(Date.now() / 1000) + 3600;
		const first = gate.admit({ resource: "core", cost: 1, asker: null });
		if (!("ticket" in first)) throw new Error("expected it admitted");
		const used = QUOTA * (1 - spend.RESERVE) - 1;
		gate.settle(first.ticket, { limit: { resource: "core", reset, quota: QUOTA, used }, free: false });
		// The last point above the reserve goes to a request that never settles.
		expect(gate.admit({ resource: "core", cost: 1, asker: ALICE })).toHaveProperty("ticket");
		const life = spend.TICKET_LIFE / 1000;
		expect(gate.admit({ resource: "core", cost: 1, asker: BOB })).toEqual({ refused: "reserve", retryAfter: life });
		vi.setSystemTime(Date.now() + spend.TICKET_LIFE - 1000);
		expect(gate.admit({ resource: "core", cost: 1, asker: BOB })).toEqual({ refused: "reserve", retryAfter: 1 });
		vi.setSystemTime(Date.now() + 1000);
		expect(gate.admit({ resource: "core", cost: 1, asker: BOB })).toHaveProperty("ticket");
	});
});
