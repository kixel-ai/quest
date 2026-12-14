import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { QUOTA_AGE, parseQuota, type QuotaUpload } from "../packages/core/src/core";
import { attributeGitHubRequests, countGitHubRequests, gitHubRequests } from "../packages/cli/src/github-requests";
import { diskResponseCache } from "../packages/cli/src/response-cache";
import { GitHub, METADATA_TTL } from "../packages/core/src/github/client";
import { type QuotaDependencies, quotaPass } from "../packages/cli/src/quota";
import { stateDirectory } from "../packages/cli/src/send";
import { createHash } from "node:crypto";
import { tempDir } from "./fixture";
import { writeTokens } from "./kixel-fakes";

const URL_ = "https://kixel.example";
const HOUR = 3_600_000;
const MINUTE = 60_000;
const digest = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 32);

/** A host signed in to `URL_` whose clock the test moves, with GitHub answering and Kixel Quest answering `answers`. */
function host(answers: (() => Response)[] = [], countAnswers?: (() => Response)[], observed = true) {
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir(), QUEST_KIXEL_URL: URL_ };
	writeTokens(env, { [URL_]: "secret" });
	const clock = { now: Date.parse("2026-11-30T12:00:00Z"), github: true };
	// Counting began before the previous hour, so it is whole.
	if (observed) gitHubRequests(env, 0, clock.now - HOUR);
	const posted: { token: string; body: unknown; at: number }[] = [];
	const counts: QuotaUpload[] = [];
	const lookups: string[] = [];
	const deps: QuotaDependencies = {
		env,
		github: () => ({
			fetch,
			now: () => clock.now,
			sleep: async () => {},
			token: "gh",
			quota: "fail",
			warn: () => {},
		}),
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url === "https://api.github.com/rate_limit") {
				lookups.push(String((init?.headers as Record<string, string>).authorization));
				if (!clock.github) return new Response("down", { status: 502 });
				const reset = Math.floor(clock.now / 1000) + 1800;
				return Response.json({
					resources: {
						core: { limit: 5000, used: 12, remaining: 4988, reset },
						graphql: { limit: 5000, used: 3, remaining: 4997, reset },
						search: { limit: 30, used: 0, remaining: 30, reset },
					},
				});
			}
			expect(url).toBe(`${URL_}/quota`);
			if (init?.method === "PUT") {
				counts.push(parseQuota(JSON.parse(String(init.body)), clock.now));
				if (countAnswers === undefined) return ok();
				const answer = countAnswers.shift();
				if (answer === undefined) throw new Error("offline");
				return answer();
			}
			posted.push({
				token: (init?.headers as Record<string, string>).authorization!,
				body: JSON.parse(String(init?.body)),
				at: clock.now,
			});
			const answer = answers.shift();
			if (answer === undefined) throw new Error("offline");
			return answer();
		}) as typeof fetch,
		now: () => clock.now,
		host: "fedora",
	};
	const pending = () => {
		const dir = join(stateDirectory(env), "quota", digest(URL_), "pending");
		return existsSync(dir) ? readdirSync(dir).sort() : [];
	};
	return {
		env,
		clock,
		deps,
		posted,
		counts,
		lookups,
		queued: () => pending().filter((name) => !name.endsWith(".requests.json")),
		queuedCounts: () => pending().filter((name) => name.endsWith(".requests.json")),
	};
}

const ok = () => new Response("", { status: 204 });
const status =
	(code: number, headers: Record<string, string> = {}) =>
	() =>
		new Response("no", { status: code, headers });

test("samples core and graphql once an hour, free of the search limit, and posts what quest/core's parser takes", async () => {
	const h = host([ok, ok]);
	await quotaPass(h.deps);
	await quotaPass(h.deps);
	h.clock.now += HOUR - 1;
	await quotaPass(h.deps);
	expect(h.posted).toHaveLength(1);
	h.clock.now += 1;
	await quotaPass(h.deps);
	expect(h.posted).toHaveLength(2);
	expect(h.lookups).toEqual(["Bearer gh", "Bearer gh"]);
	expect(h.posted[0]!.token).toBe("Bearer secret");
	const body = h.posted[0]!.body as { host: string; at: number; samples: { resource: string }[] };
	expect(parseQuota(body, h.posted[0]!.at)).toEqual(body as never);
	expect(body.host).toBe("fedora");
	expect(body.at).toBe(Date.parse("2026-11-30T12:00:00Z") / 1000);
	expect(body.samples.map((s) => s.resource)).toEqual(["core", "graphql"]);
	expect(h.counts.map((p) => p.requests)).toEqual([0, 0]);
	expect(h.queued()).toEqual([]);
});

test("the sender picks up requests and retries from independent clients in the preceding UTC hour", async () => {
	const h = host([ok, ok]);
	const first = h.clock.now;
	h.clock.now -= 1000;
	let attempt = 0;
	const transport = (async () =>
		++attempt === 1 ? new Response("offline", { status: 503 }) : Response.json({})) as typeof fetch;
	const client = () =>
		new GitHub({
			...h.deps.github(),
			fetch: countGitHubRequests(transport, h.env, h.deps.now, (warning) => {
				throw new Error(warning);
			}),
		});
	await client().request("/user");
	await client().request("/user");
	h.clock.now = first;
	await client().request("/user");
	await quotaPass(h.deps);
	h.clock.now += HOUR;
	await quotaPass(h.deps);
	expect(h.counts.map((p) => p.requests)).toEqual([3, 1]);
});

test("each attempt records the command that made it, its route without IDs, and what GitHub charged it", async () => {
	const h = host([ok, ok]);
	h.clock.now -= 1000;
	const answers = [
		new Response(null, { status: 304, headers: { "x-ratelimit-resource": "core" } }),
		Response.json({}, { headers: { "x-ratelimit-resource": "graphql" } }),
		Response.json({}, { status: 403, headers: { "x-ratelimit-resource": "core" } }),
		Response.json({}, { status: 403, headers: { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "0" } }),
		Response.json(
			{ errors: [{ type: "RATE_LIMITED" }] },
			{ headers: { "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "0" } },
		),
	];
	const transport = (async () => answers.shift() ?? Response.json({})) as typeof fetch;
	const count = countGitHubRequests(
		transport,
		h.env,
		h.deps.now,
		(warning) => {
			throw new Error(warning);
		},
		new Map([
			["kixel-ai/quest", false],
			["acme/compare", false],
		]),
	);
	attributeGitHubRequests("pr view");
	await count(`https://api.github.com/repos/kixel-ai/quest/commits/${"a1".repeat(20)}/check-runs?per_page=100`);
	attributeGitHubRequests("wait");
	await count("https://api.github.com/graphql", {
		method: "POST",
		body: JSON.stringify({ query: "query($n: Int!) { repository(owner: $o) { pullRequest(number: $n) { id } } }" }),
	});
	await count("https://api.github.com/repos/kixel-ai/quest/issues/12/labels", { method: "post" });
	await count("https://api.github.com/repos/kixel-ai/quest/issues/12/labels", { method: "post" });
	await count("https://api.github.com/graphql", {
		method: "POST",
		body: JSON.stringify({
			query: "query Hold($n: Int!) { repository(owner: $o) { pullRequest(number: $n) { id } } }",
		}),
	});
	await count("https://api.github.com/graphql", {
		method: "POST",
		body: JSON.stringify({
			query: "{ repository(owner: $o) { pullRequest(number: 1) { labels(first: 9) { nodes { name } } } } }",
		}),
	});
	await count(`https://api.github.com/repos/kixel-ai/quest/compare/main...${"b2".repeat(20)}`);
	await count("https://api.github.com/repos/acme/compare/pulls/42");
	attributeGitHubRequests("-");
	const dropped = countGitHubRequests(
		(async () => {
			throw new TypeError("connection reset");
		}) as unknown as typeof fetch,
		h.env,
		h.deps.now,
		(warning) => {
			throw new Error(warning);
		},
	);
	await expect(dropped("https://api.github.com/user")).rejects.toThrow("connection reset");
	const hour = join(h.env.XDG_STATE_HOME, "quest", "github-requests", String(Math.floor(h.clock.now / HOUR)));
	expect(readFileSync(hour, "utf8")).toBe(".........");
	expect(readFileSync(`${hour}.routes`, "utf8")).toBe(
		"pr view\tGET /repos/kixel-ai/quest/commits/:sha/check-runs\t304 core\n" +
			"wait\tPOST /graphql repository.pullRequest\t200 graphql 1\n" +
			"wait\tPOST /repos/kixel-ai/quest/issues/:n/labels\t403 core\n" +
			"wait\tPOST /repos/kixel-ai/quest/issues/:n/labels\t403 core refused\n" +
			"wait\tPOST /graphql Hold\t200 graphql refused\n" +
			"wait\tPOST /graphql repository.pullRequest.labels\t200 -\n" +
			"wait\tGET /repos/kixel-ai/quest/compare/:base...:head\t200 -\n" +
			"wait\tGET /repos/acme/compare/pulls/:n\t200 -\n" +
			"-\tGET /user\terror\n",
	);
	h.clock.now += 1000;
	await quotaPass(h.deps);
	expect(h.counts.map((p) => p.requests)).toEqual([9]);
	h.clock.now += QUOTA_AGE + 2 * HOUR;
	await count("https://api.github.com/user");
	expect(existsSync(hour)).toBe(false);
	expect(existsSync(`${hour}.routes`)).toBe(false);
});

test("the first partial hour reports recorded attempts and leaves an unobserved zero unknown", async () => {
	const h = host([ok, ok], undefined, false);
	const first = h.clock.now;
	h.clock.now -= HOUR / 2;
	await quotaPass(h.deps);
	expect(h.counts).toEqual([]);
	await countGitHubRequests((async () => Response.json({})) as typeof fetch, h.env, h.deps.now, () => {})(
		"https://api.github.com/user",
	);
	h.clock.now = first;
	await quotaPass(h.deps);
	expect(h.counts).toEqual([{ host: "fedora", at: first / 1000, samples: [], requests: 1, partial: true }]);
});

test("a pass hours after the last counts every hour completed between, back a week", async () => {
	const h = host(Array.from({ length: 3 }, () => ok));
	const first = h.clock.now;
	await quotaPass(h.deps);
	const count = countGitHubRequests((async () => Response.json({})) as typeof fetch, h.env, h.deps.now, () => {});
	// Attempts in the first hour and the third, then no pass until three hours after the first.
	h.clock.now = first + HOUR / 2;
	await count("https://api.github.com/user");
	h.clock.now = first + 2 * HOUR + HOUR / 2;
	await count("https://api.github.com/user");
	await count("https://api.github.com/user");
	h.clock.now = first + 3 * HOUR + MINUTE;
	await quotaPass(h.deps);
	const hours = (from: number, n: number) => Array.from({ length: n }, (_, i) => from / 1000 + 3600 * (i + 1));
	expect(h.counts.map((p) => p.at)).toEqual([first / 1000, ...hours(first, 3)]);
	expect(h.counts.map((p) => p.requests)).toEqual([0, 1, 0, 2]);
	// After more than a week idle, only the hours Kixel Quest still takes, each once.
	h.counts.length = 0;
	h.clock.now += 2 * QUOTA_AGE;
	await quotaPass(h.deps);
	expect(h.counts).toHaveLength(QUOTA_AGE / HOUR);
	expect(h.counts[0]!.at * 1000).toBeGreaterThan(h.clock.now - QUOTA_AGE);
	expect(h.counts.at(-1)!.at * 1000).toBe(Math.floor(h.clock.now / HOUR) * HOUR);
	expect(h.queuedCounts()).toEqual([]);
});

test("a sample queued through an outage posts later with its original at, oldest first", async () => {
	const h = host([], []);
	const first = Date.parse("2026-11-30T12:00:00Z") / 1000;
	h.clock.now -= 1000;
	await countGitHubRequests((async () => Response.json({})) as typeof fetch, h.env, h.deps.now, () => {})(
		"https://api.github.com/user",
	);
	h.clock.now += 1000;
	expect((await quotaPass(h.deps)).join()).toContain("unreachable");
	expect(h.queued()).toEqual([`${first}.json`]);
	h.clock.now += HOUR;
	await quotaPass(h.deps);
	expect(h.queued()).toEqual([`${first}.json`, `${first + 3600}.json`]);
	expect(h.queuedCounts()).toEqual([`${first}.requests.json`, `${first + 3600}.requests.json`]);
	h.posted.length = 0;
	h.counts.length = 0;
	// Kixel Quest is back.
	const back = h.deps.fetch;
	h.deps.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		if (!String(input).endsWith("/quota")) return back(input, init);
		if (init?.method === "PUT") {
			h.counts.push(parseQuota(JSON.parse(String(init.body)), h.clock.now));
			return Promise.resolve(ok());
		}
		h.posted.push({
			token: "",
			body: JSON.parse(String(init?.body)),
			at: h.clock.now,
		});
		return Promise.resolve(ok());
	}) as typeof fetch;
	h.clock.now += 1000;
	await quotaPass(h.deps);
	expect(h.posted.map((p) => (p.body as { at: number }).at)).toEqual([first, first + 3600]);
	expect(h.counts.map((p) => [p.at, p.requests])).toEqual([
		[first, 1],
		[first + 3600, 0],
	]);
	expect(h.queued()).toEqual([]);
	expect(h.queuedCounts()).toEqual([]);
});

test("an older Worker takes headroom while counts wait for the reader", async () => {
	const h = host([ok, ok], [status(404), ok, ok]);
	const first = h.clock.now / 1000;
	expect((await quotaPass(h.deps)).join()).toContain("does not serve request counts yet");
	expect(h.queued()).toEqual([]);
	expect(h.queuedCounts()).toEqual([`${first}.requests.json`]);
	h.clock.now += MINUTE;
	await quotaPass(h.deps);
	expect(h.counts).toHaveLength(1);
	h.clock.now += HOUR - MINUTE;
	await quotaPass(h.deps);
	expect(h.counts.slice(1).map((p) => p.at)).toEqual([first, first + 3600]);
	expect(h.queuedCounts()).toEqual([]);
});

test("a sample older than a week is dropped, not posted", async () => {
	const h = host();
	await quotaPass(h.deps);
	expect(h.queued()).toHaveLength(1);
	h.clock.now += QUOTA_AGE + 1000;
	h.deps.fetch = (async (input: string | URL | Request) => {
		if (String(input).endsWith("/quota")) throw new Error("must not post a stale sample");
		return Response.json({ resources: {} });
	}) as typeof fetch;
	const lines = await quotaPass(h.deps);
	expect(lines.join("\n")).toContain("older than a week");
	expect(h.queued()).toEqual([]);
});

test("a 503 keeps the queue and waits out its Retry-After", async () => {
	const h = host([status(503, { "retry-after": "120" }), ok]);
	await quotaPass(h.deps);
	expect(h.queued()).toHaveLength(1);
	h.clock.now += 60_000;
	await quotaPass(h.deps);
	expect(h.posted).toHaveLength(1);
	h.clock.now += 60_000;
	await quotaPass(h.deps);
	expect(h.posted).toHaveLength(2);
	expect(h.queued()).toEqual([]);
});

test("a 403 drops that upload, and a refused body does too", async () => {
	const h = host([status(403), status(409)]);
	await quotaPass(h.deps);
	expect(h.queued()).toEqual([]);
	h.clock.now += HOUR;
	expect((await quotaPass(h.deps)).join()).toContain("409");
	expect(h.queued()).toEqual([]);
});

test("a 401 drops the queue and posts nothing more until quest login signs in again", async () => {
	const h = host([status(401)]);
	const lines = await quotaPass(h.deps);
	expect(lines.join()).toContain("quest login");
	expect(h.queued()).toEqual([]);
	h.clock.now += HOUR;
	expect(await quotaPass(h.deps)).toEqual([]);
	expect(h.posted).toHaveLength(1);
	// A new sign-in clears the refusal.
	writeTokens(h.env, { [URL_]: "fresh" });
	await quotaPass(h.deps);
	expect(h.posted).toHaveLength(2);
	expect(h.posted[1]!.token).toBe("Bearer fresh");
});

test("a GitHub outage skips headroom for that hour and still posts the request count", async () => {
	const h = host();
	h.clock.github = false;
	expect((await quotaPass(h.deps)).join()).toContain("502");
	expect(h.queued()).toEqual([]);
	expect(h.posted).toEqual([]);
	expect(h.counts).toEqual([{ host: "fedora", at: h.clock.now / 1000, samples: [], requests: 0 }]);
});

test("a host without a token samples nothing", async () => {
	const h = host();
	writeTokens(h.env, {});
	expect(await quotaPass(h.deps)).toEqual([]);
	expect(h.lookups).toEqual([]);
});

test("a sample queued for one Kixel Quest is never posted to another", async () => {
	const h = host([]);
	await quotaPass(h.deps);
	expect(h.queued()).toHaveLength(1);
	const other = "https://production.example";
	writeTokens(h.env, { [URL_]: "secret", [other]: "prod" });
	h.env.QUEST_KIXEL_URL = other;
	const back = h.deps.fetch;
	h.deps.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		if (String(input).startsWith(`${other}/quota`)) {
			expect((JSON.parse(String(init?.body)) as { samples: unknown[] }).samples).toHaveLength(
				init?.method === "PUT" ? 0 : 2,
			);
			return Promise.resolve(ok());
		}
		return String(input).endsWith("/quota") ? Promise.reject(new Error("wrong server")) : back(input, init);
	}) as typeof fetch;
	expect((await quotaPass(h.deps)).join()).toContain("sent the quota");
	expect(h.queued()).toHaveLength(1);
});

test("a sample older than a week is dropped from every destination's queue", async () => {
	const h = host();
	await quotaPass(h.deps);
	h.env.QUEST_KIXEL_URL = "https://other.example";
	h.clock.now += QUOTA_AGE + 1000;
	expect((await quotaPass(h.deps)).join()).toContain("older than a week");
	h.env.QUEST_KIXEL_URL = URL_;
	expect(h.queued()).toEqual([]);
});

test("ingest receives both count and sample as POST with the host token", async () => {
	const { deps } = host();
	const worker = deps.fetch;
	Object.assign(deps.env, { QUEST_INGEST_URL: URL_, QUEST_INGEST_TOKEN: "static" });
	const posts: QuotaUpload[] = [];
	deps.fetch = (async (input, init) => {
		if (String(input).startsWith("https://api.github.com/")) return worker(input, init);
		expect(String(input)).toBe(URL_ + "/ingest/quota");
		expect([init?.method, new Headers(init?.headers).get("authorization")]).toEqual(["POST", "Bearer static"]);
		posts.push(parseQuota(JSON.parse(String(init?.body)), deps.now()));
		return Response.json({ rows: {} });
	}) as typeof fetch;
	await quotaPass(deps);
	expect(posts.map((p) => p.samples.length).sort()).toEqual([0, 2]);
});

test("a failed metadata body read leaves a redacted route and propagates the failure", async () => {
	const h = host();
	const response = Response.json({});
	await response.text();
	const count = countGitHubRequests((async () => response) as typeof fetch, h.env, h.deps.now, () => {});
	await expect(count("https://api.github.com/repos/me/secret")).rejects.toThrow();
	const hour = join(h.env.XDG_STATE_HOME, "quest", "github-requests", String(Math.floor(h.clock.now / HOUR)));
	expect(readFileSync(hour, "utf8")).toBe(".");
	expect(readFileSync(`${hour}.routes`, "utf8")).toBe("-\tGET :private\terror\n");
});

test("a security advisory or a private fork of a public repository is counted without naming it", async () => {
	const h = host();
	const answers = [
		Response.json({}, { headers: { "x-ratelimit-resource": "core" } }),
		Response.json([], { headers: { "x-ratelimit-resource": "core" } }),
		Response.json(
			{ full_name: "me/quest-ghsa-xxxx", private: true, fork: true, parent: { private: false } },
			{ headers: { "x-ratelimit-resource": "core" } },
		),
		Response.json({}, { headers: { "x-ratelimit-resource": "core" } }),
		Response.json(
			{ id: 9, full_name: "me/by-id-ghsa", private: true, fork: true, parent: { private: false } },
			{ headers: { "x-ratelimit-resource": "core" } },
		),
		Response.json({}, { headers: { "x-ratelimit-resource": "core" } }),
		Response.json(
			{ full_name: "me/private", private: true, fork: false },
			{ headers: { "x-ratelimit-resource": "core" } },
		),
	];
	const count = countGitHubRequests(
		(async () => answers.shift()!) as unknown as typeof fetch,
		h.env,
		h.deps.now,
		(warning) => {
			throw new Error(warning);
		},
	);
	attributeGitHubRequests("advisories");
	await count("https://api.github.com/repos/me/unknown/pulls/1");
	await count("https://api.github.com/repos/kixel-ai/quest/security-advisories?state=draft");
	const metadata = await count("https://api.github.com/repos/me/quest-ghsa-xxxx");
	// The caller still reads the whole answer.
	expect(((await metadata.json()) as { private: boolean }).private).toBe(true);
	await count("https://api.github.com/repos/me/quest-ghsa-xxxx/pulls/1");
	// Read by ID, as a sender reads a fork its review was recorded on.
	await count("https://api.github.com/repositories/9");
	await count("https://api.github.com/repos/me/by-id-ghsa/pulls/1");
	await count("https://api.github.com/repos/me/private");
	attributeGitHubRequests("-");
	const hour = join(h.env.XDG_STATE_HOME, "quest", "github-requests", String(Math.floor(h.clock.now / HOUR)));
	expect(readFileSync(hour, "utf8")).toBe(".......");
	expect(readFileSync(`${hour}.routes`, "utf8")).toBe(
		"advisories\tGET :private\t200 core\n".repeat(6) + "advisories\tGET /repos/me/private\t200 core\n",
	);
});

test("write routes use only fresh cached visibility without a metadata request", async () => {
	const h = host();
	const cache = diskResponseCache(tempDir());
	const headers = { "x-ratelimit-resource": "core", etag: '"m"' };
	const methods: string[] = [];
	const client = () => {
		const isolation = new Map<string, boolean>();
		const transport = (async (_input, init) => {
			methods.push(init?.method ?? "GET");
			return Response.json({ private: false }, { headers });
		}) as typeof fetch;
		return new GitHub({
			...h.deps.github(),
			cache,
			isolation,
			fetch: countGitHubRequests(transport, h.env, h.deps.now, () => {}, isolation),
		});
	};
	await client().request("/repos/me/project");
	for (const advance of [METADATA_TTL - 1, 1]) {
		h.clock.now += advance;
		await client().request("/repos/me/project/issues/1", {
			method: "PATCH",
			body: {},
		});
	}
	expect(methods).toEqual(["GET", "PATCH", "PATCH"]);
	const hour = join(h.env.XDG_STATE_HOME, "quest", "github-requests", String(Math.floor(h.clock.now / HOUR)));
	expect(
		readFileSync(hour + ".routes", "utf8")
			.split("\n")
			.slice(1, 3)
			.map((line) => line.split("\t")[1]),
	).toEqual(["PATCH /repos/me/project/issues/:n", "PATCH :private"]);
});
