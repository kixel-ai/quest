import { describe, expect, test, vi } from "bun:test";
import { createHash } from "node:crypto";
import { CHUNK, eachPull } from "../src/batch";
import {
	GitHub,
	GitHubDeadline,
	type GitHubDependencies,
	GitHubGraphQLError,
	GitHubOutage,
	GitHubRateLimitError,
	GitHubReader,
	memoryResponseCache,
	mutates,
	reading,
	string,
	WRITE,
} from "../src/client";
import { manualPicked, pin, pinned } from "../src/land-markers";
import { reviewStatusesOf } from "../src/review-trust";

const repo = "/repos/example/project";
const HEAD = "a".repeat(40);
const SQUASH = "b".repeat(40);

test("manual land markers stay bound to the pinned head", () => {
	const body = pin(HEAD, true);
	expect(pinned(body)).toBe(HEAD);
	expect(manualPicked(body)).toBe(true);
	expect(manualPicked(pin(HEAD))).toBe(false);
	expect(pinned(pin(SQUASH, true))).toBe(SQUASH);
});

/** One request as the fake saw it. */
interface Call {
	method: string;
	path: string;
	body?: { query?: string; variables?: Record<string, unknown> } & Record<string, unknown>;
}

type Reply = Response | Error | ((call: Call) => Response | Error);

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers });
}

const bad = (status: number, headers: Record<string, string> = {}) =>
	json({ message: "Server Error" }, status, headers);
const dropped = () => new TypeError("fetch failed: connection reset");
/** A response whose connection drops while its body is read. */
const cut = (status = 200) =>
	new Response(
		new ReadableStream({
			start(controller) {
				controller.error(new TypeError("body cut off"));
			},
		}),
		{ status },
	);

/** A client whose fetch answers each request with the next reply, on a clock only its sleeps advance. */
function fixture(replies: Reply[], deadline = Infinity, quota: GitHubDependencies["quota"] = "wait") {
	let now = Date.parse("2026-10-31T12:00:00Z");
	const calls: Call[] = [];
	const sleeps: number[] = [];
	const warnings: string[] = [];
	const deps: GitHubDependencies = {
		token: "token",
		quota,
		now: () => now,
		sleep: async (milliseconds) => {
			sleeps.push(milliseconds);
			now += milliseconds;
		},
		warn: (text) => warnings.push(text),
		fetch: (async (input, init) => {
			const url = new URL(String(input));
			const call: Call = {
				method: init?.method ?? "GET",
				path: url.pathname + url.search,
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
			};
			calls.push(call);
			const next = replies.shift();
			if (next === undefined) throw new Error(`unexpected ${call.method} ${call.path}`);
			const reply = typeof next === "function" ? next(call) : next;
			if (reply instanceof Error) throw reply;
			return reply;
		}) as typeof fetch,
	};
	const github = new GitHub(deps, deadline === Infinity ? Infinity : now + deadline);
	return { github, calls, sleeps, warnings, now: () => now };
}

describe("request cancellation", () => {
	test.each(["GET", "POST", "mutation", "storage", "body"])(
		"a caller can stop a blocked %s without a retry",
		async (kind) => {
			const { github, warnings, sleeps } = fixture([]);
			const stop = new AbortController();
			let blocked!: () => void;
			const ready = new Promise<void>((resolve) => (blocked = resolve));
			let attempts = 0;
			const client = new GitHub({
				...github.deps,
				token: "token",
				credentialSource: undefined,
				signal: stop.signal,
				fetch: (async (url, init) => {
					if (kind === "storage" && !String(url).startsWith("https://storage.test"))
						return new Response(null, { status: 302, headers: { location: "https://storage.test/zip" } });
					attempts++;
					const signal = init!.signal!;
					if (kind === "body")
						return new Response(
							new ReadableStream({
								start(controller) {
									signal.addEventListener("abort", () => controller.error(new Error("read failed")));
									blocked();
								},
							}),
						);
					return new Promise<Response>((_, reject) => {
						signal.addEventListener("abort", () => reject(new Error("socket closed")));
						blocked();
					});
				}) as typeof fetch,
			});
			const request =
				kind === "storage"
					? client.download("/zip", 10)
					: kind === "mutation"
						? client.graphql("mutation { example }", {})
						: client.request("/example", kind === "POST" ? { body: {}, repeat: false } : {});
			await ready;
			stop.abort();
			await expect(request).rejects.toBe(stop.signal.reason);
			expect([attempts, warnings, sleeps]).toEqual([1, [], []]);
		},
	);

	test("without a caller deadline each attempt has a timeout and only repeatable requests retry it", async () => {
		const { github, sleeps } = fixture([]);
		const signals: (AbortSignal | null | undefined)[] = [];
		const client = new GitHubReader({
			...github.deps,
			fetch: (async (_, init) => {
				signals.push(init?.signal);
				if (signals.length === 1) throw new DOMException("timeout", "TimeoutError");
				return json({});
			}) as typeof fetch,
		});
		await client.request("/example");
		expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
		expect(sleeps).toEqual([1000]);
		const write = fixture([new DOMException("timeout", "TimeoutError")]);
		await expect(write.github.request("/example", { body: {}, repeat: false })).rejects.toBeInstanceOf(GitHubOutage);
		expect(write.sleeps).toEqual([]);
	});
});

describe("transient failures", () => {
	test("a read retries a 5xx with backoff and returns the next success", async () => {
		const { github, calls, sleeps, warnings } = fixture([bad(502), bad(500), json({ ok: true })]);
		const response = await github.request(`${repo}/pulls/1`);
		expect(await response.json()).toEqual({ ok: true });
		expect(calls).toHaveLength(3);
		expect(sleeps).toEqual([1000, 2000]);
		expect(warnings[0]).toBe(`GitHub HTTP 502 for ${repo}/pulls/1; Server Error; retrying in 1 seconds`);
	});

	test("a persistent 5xx fails with the last error after bounded retries", async () => {
		const { github, calls, sleeps } = fixture([bad(502), bad(502), bad(502), bad(502), json({}, 503)]);
		await expect(github.request(`${repo}/pulls/1`)).rejects.toThrow(
			`GitHub HTTP 503 for ${repo}/pulls/1; GitHub server error`,
		);
		expect(calls).toHaveLength(5);
		expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
	});

	test("a dropped connection retries, and a persistent one fails as an outage naming its error", async () => {
		const recovered = fixture([dropped(), json([])]);
		await recovered.github.request(`${repo}/pulls`);
		expect(recovered.sleeps).toEqual([1000]);

		const persistent = fixture(Array.from({ length: 5 }, dropped));
		const failure = await persistent.github.request(`${repo}/pulls`).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GitHubOutage);
		expect(String(failure)).toContain("connection reset");
		expect(persistent.calls).toHaveLength(5);
	});

	test("landing an armed PR fails as an outage, not a refusal, when GitHub cannot say which head was armed", async () => {
		const node = {
			headRefOid: HEAD,
			headRefName: "topic",
			headRepository: { nameWithOwner: "example/project" },
			autoMergeRequest: { enabledAt: "2026-10-31T11:00:00Z", commitBody: "" },
		};
		const down = fixture([json({ data: { node } }), ...Array.from({ length: 5 }, () => bad(502))]);
		const failure = await down.github
			.land({ id: "PR", head: HEAD, action: "enqueue" })
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(GitHubOutage);
		expect(down.calls.at(-1)!.path).toContain("/activity");
	});

	test("a read whose body is cut off retries, and the body returned is already read", async () => {
		const { github, calls, sleeps, warnings } = fixture([cut(), json([{ id: 1 }])]);
		const response = await github.request(`${repo}/pulls`);
		expect(await response.json()).toEqual([{ id: 1 }]);
		expect(calls).toHaveLength(2);
		expect(sleeps).toEqual([1000]);
		expect(warnings).toEqual(["body cut off; retrying in 1 seconds"]);
	});

	test("a digest read hashes a body streamed in chunks, retries one cut off, and gives null for an allowed refusal", async () => {
		const chunks = ["diff --git a/x b/x\n", "+".repeat(70_000), "\n-é\n"];
		const encoder = new TextEncoder();
		const streamed = () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
						controller.close();
					},
				}),
			);
		const { github, calls, sleeps } = fixture([cut(), streamed(), bad(406)]);
		const path = `${repo}/compare/main...${HEAD}`;
		const digest = await github.digest(path, { accept: "application/vnd.github.diff", allow: [406] });
		expect(digest).toBe(createHash("sha256").update(chunks.join("")).digest("hex"));
		expect(calls).toHaveLength(2);
		expect(sleeps).toEqual([1000]);
		expect(await github.digest(path, { accept: "application/vnd.github.diff", allow: [406] })).toBeNull();
	});

	test("an accepted status with no body keeps its status and headers", async () => {
		const { github } = fixture([new Response(null, { status: 204, headers: { etag: '"x"' } })]);
		const response = await github.request(`${repo}/pulls`);
		expect(response.status).toBe(204);
		expect(response.headers.get("etag")).toBe('"x"');
	});

	test("a refusal whose body is cut off still acts on its status", async () => {
		const notFound = fixture([cut(404)]);
		await expect(notFound.github.request(`${repo}/pulls/1`)).rejects.toThrow("GitHub HTTP 404");
		expect(notFound.calls).toHaveLength(1);

		const limited = fixture([cut(429), json({})]);
		await limited.github.request(`${repo}/pulls/1`);
		expect(limited.sleeps).toEqual([60_000]);
	});

	test("a 5xx honours Retry-After", async () => {
		const { github, sleeps } = fixture([bad(503, { "retry-after": "30" }), json({})]);
		await github.request(`${repo}/pulls/1`);
		expect(sleeps).toEqual([30_000]);
	});

	test("a 4xx is not retried", async () => {
		const { github, calls, sleeps } = fixture([json({ message: "Not Found" }, 404)]);
		await expect(github.request(`${repo}/pulls/1`)).rejects.toThrow("GitHub HTTP 404");
		expect(calls).toHaveLength(1);
		expect(sleeps).toEqual([]);
	});

	test("the deadline cuts a backoff short", async () => {
		const { github, sleeps } = fixture([bad(502)], 500);
		await expect(github.request(`${repo}/pulls/1`)).rejects.toBeInstanceOf(GitHubDeadline);
		expect(sleeps).toEqual([500]);
	});

	test("PUT, PATCH, DELETE, and adding labels repeat", async () => {
		const { github, calls } = fixture([
			bad(502),
			json({}),
			dropped(),
			json({}),
			bad(504),
			new Response(null, { status: 204 }),
			bad(502),
			json([]),
		]);
		await github.request(`${repo}/pulls/1/update-branch`, { method: "PUT", body: {} });
		await github.request(`${repo}/pulls/1`, { method: "PATCH", body: { state: "closed" } });
		await github.request(`${repo}/issues/1/labels/x`, { method: "DELETE" });
		await github.request(`${repo}/issues/1/labels`, { body: { labels: ["x"] } });
		expect(calls.map(({ method }) => method)).toEqual([
			"PUT",
			"PUT",
			"PATCH",
			"PATCH",
			"DELETE",
			"DELETE",
			"POST",
			"POST",
		]);
	});

	test("a rate-limited POST repeats, since GitHub refused it unprocessed", async () => {
		const { github, calls } = fixture([
			json({ message: "secondary rate limit" }, 403, { "retry-after": "60" }),
			json({}),
		]);
		await github.request(`${repo}/dispatches`, { body: {} });
		expect(calls).toHaveLength(2);
	});

	test("a rate limit is waited out even when the caller allows its status", async () => {
		const { github, calls } = fixture([
			json({ message: "secondary rate limit" }, 403, { "retry-after": "60" }),
			json({ message: "Resource not accessible by integration" }, 403),
		]);
		const response = await github.request(`${repo}/pulls/1/merge`, { method: "PUT", body: {}, allow: [403] });
		expect(calls).toHaveLength(2);
		expect(((await response.json()) as { message: string }).message).toBe("Resource not accessible by integration");
	});

	test("only a definite failure to connect undoes the transport checkpoint", async () => {
		const socket = (code: string) => Object.assign(new Error(code), { code });
		for (const [failure, unsent] of [
			[socket("ECONNREFUSED"), true],
			[new TypeError("fetch failed", { cause: socket("ENOTFOUND") }), true],
			[socket("ECONNRESET"), false],
			[socket("ETIMEDOUT"), false],
			[dropped(), false],
		] as const) {
			const { github } = fixture([failure]);
			const attempts: string[] = [];
			await expect(
				github.request(`${repo}/dispatches`, { body: {}, onAttempt: (state) => attempts.push(state) }),
			).rejects.toBeInstanceOf(GitHubOutage);
			expect(attempts).toEqual(unsent ? ["sending", "refused"] : ["sending"]);
		}
	});

	test("any other POST never repeats after a 5xx or a dropped connection", async () => {
		for (const failure of [bad(502), dropped()]) {
			const { github, calls, sleeps } = fixture([failure]);
			await expect(github.request(`${repo}/dispatches`, { body: {} })).rejects.toThrow();
			expect(calls).toHaveLength(1);
			expect(sleeps).toEqual([]);
		}
	});
});

describe("confirmed writes", () => {
	const text = "landed by quest land";

	test("a comment whose response was lost is found by its body and not posted again", async () => {
		const { github, calls } = fixture([
			json([{ id: 1, body: "older" }]),
			bad(502),
			json([
				{ id: 1, body: "older" },
				{ id: 2, body: text },
			]),
		]);
		const response = await github.request(`${repo}/issues/1/comments`, { body: { body: text } });
		expect(await response.json()).toEqual({ id: 2, body: text });
		// A minute before the first attempt, for GitHub's clock.
		const listing = `GET ${repo}/issues/1/comments?since=2026-10-31T11:59:00.000Z&per_page=100`;
		expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
			listing,
			`POST ${repo}/issues/1/comments`,
			listing,
		]);
	});

	test("an identical comment from before a lost one, as when a PR is ejected again, is posted again", async () => {
		const earlier = { id: 1, body: text };
		const { github, calls } = fixture([json([earlier]), dropped(), json([earlier]), json({ id: 2 }, 201)]);
		await github.request(`${repo}/issues/1/comments`, { body: { body: text } });
		expect(calls.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "POST"]);
	});

	test("a comment whose response body was cut off is confirmed, not posted again", async () => {
		const { github, calls } = fixture([json([]), cut(201), json([{ id: 2, body: text }])]);
		const response = await github.request(`${repo}/issues/1/comments`, { body: { body: text } });
		expect(await response.json()).toEqual({ id: 2, body: text });
		expect(calls.map(({ method }) => method)).toEqual(["GET", "POST", "GET"]);
	});

	test("any other POST whose response body was cut off fails without repeating", async () => {
		const { github, calls } = fixture([cut(201)]);
		await expect(github.request(`${repo}/dispatches`, { body: {} })).rejects.toThrow("body cut off");
		expect(calls).toHaveLength(1);
	});

	test("a pull request whose response was lost is found by its branch", async () => {
		const created = { number: 7, created_at: "2026-10-31T12:00:00Z" };
		const { github, calls } = fixture([bad(502), json([{ number: 3, created_at: "2026-10-01T00:00:00Z" }, created])]);
		const response = await github.request(`${repo}/pulls`, { body: { head: "quest/m0/a", base: "main" } });
		expect(await response.json()).toEqual(created);
		expect(calls[1].path).toBe(`${repo}/pulls?state=open&head=example%3Aquest%2Fm0%2Fa&per_page=100`);
	});

	test("a merge whose response was lost is confirmed from the PR at its pinned head", async () => {
		const merged = { merged: true, merge_commit_sha: SQUASH, head: { sha: HEAD } };
		const { github, calls } = fixture([bad(502), json(merged)]);
		const resend = vi.fn(async () => {});
		const response = await github.request(`${repo}/pulls/1/merge`, {
			method: "PUT",
			body: { merge_method: "squash", sha: HEAD },
			allow: [405, 409],
			resend,
		});
		expect(await response.json()).toMatchObject({ merged: true, sha: SQUASH });
		expect(calls.map(({ method }) => method)).toEqual(["PUT", "GET"]);
		// A merge that took effect is returned, not checked for whether it should be resent.
		expect(resend).not.toHaveBeenCalled();
	});

	test("a resend check that throws stops a request after a rate-limit wait or a transient failure", async () => {
		for (const failure of [json({ message: "rate limit" }, 429, { "retry-after": "60" }), bad(502)]) {
			const { github, calls } = fixture([failure, ...(failure.status === 502 ? [json({ merged: false })] : [])]);
			const request = github.request(`${repo}/pulls/1/merge`, {
				method: "PUT",
				body: { merge_method: "squash", sha: HEAD },
				resend: async () => {
					throw new Error("withdrawn");
				},
			});
			await expect(request).rejects.toThrow("withdrawn");
			expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(1);
		}
	});

	test("a merge not confirmed at its pinned head is sent again, for GitHub to merge or refuse", async () => {
		for (const pull of [
			{ merged: false, merge_commit_sha: null, head: { sha: HEAD } },
			{ merged: true, merge_commit_sha: SQUASH, head: { sha: "c".repeat(40) } },
		]) {
			const refusal = json({ message: "Pull Request is not mergeable" }, 405);
			const { github, calls } = fixture([dropped(), json(pull), refusal]);
			const response = await github.request(`${repo}/pulls/1/merge`, {
				method: "PUT",
				body: { merge_method: "squash", sha: HEAD },
				allow: [405, 409],
			});
			expect(response.status).toBe(405);
			expect(calls.map(({ method }) => method)).toEqual(["PUT", "GET", "PUT"]);
		}
	});
});

test("a read client refuses a mutation however it is written, and nothing that only names one", async () => {
	const { github, calls } = fixture([]);
	const reader = new GitHubReader({ ...github.deps, readToken: "installation" });
	for (const mutation of [
		"mutation { x }",
		"# note\nmutation { x }",
		",mutation { x }",
		"fragment f on X { y }\nmutation { x { ...f } }",
	])
		await expect(reader.graphql(mutation, {})).rejects.toThrow("cannot run a mutation");
	// The word in a string, a block string, a comment, an alias, or a variable is no mutation.
	for (const query of [
		'query { search(query: "mutation } mutation") { x } }',
		'query { search(query: """a \\""" } mutation""") { x } } # mutation',
		"query($mutation: String) { mutation: search(query: $mutation) { x } }",
	])
		expect(mutates(query)).toBe(false);
	expect(calls).toEqual([]);
});

describe("GraphQL", () => {
	const disable =
		"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }";

	test("a query repeats", async () => {
		const { github, calls } = fixture([bad(502), json({ data: { viewer: { login: "bot" } } })]);
		expect(await github.graphql("query { viewer { login } }", {})).toEqual({ viewer: { login: "bot" } });
		expect(calls).toHaveLength(2);
	});

	test("a pull request mutation confirmed to have taken effect is not sent again", async () => {
		const { github, calls } = fixture([bad(502), json({ data: { node: { autoMergeRequest: null } } })]);
		expect(await github.graphql(disable, { id: "PR_1" })).toEqual({});
		expect(calls).toHaveLength(2);
		expect(calls[1].body?.query).toContain(
			"node(id: $id) { ... on PullRequest { headRefOid autoMergeRequest { enabledAt } } }",
		);
		expect(calls[1].body?.variables).toEqual({ id: "PR_1" });
	});

	test("a pull request mutation confirmed missing is sent again", async () => {
		const { github, calls } = fixture([
			dropped(),
			json({ data: { node: { autoMergeRequest: { enabledAt: "2026-10-31T11:00:00Z" } } } }),
			json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } }),
		]);
		await github.graphql(disable, { id: "PR_1" });
		expect(calls.map(({ body }) => body?.query?.split("(")[0])).toEqual(["mutation", "query", "mutation"]);
	});

	test.each([
		["mergePullRequest", { merged: true }],
		["enablePullRequestAutoMerge", { merged: false, autoMergeRequest: null, mergeQueueEntry: { state: "QUEUED" } }],
		["enqueuePullRequest", { merged: false, mergeQueueEntry: { state: "QUEUED" } }],
		["markPullRequestReadyForReview", { isDraft: false }],
	])("%s is confirmed from the pull request at its pinned head", async (mutation, node) => {
		const query = `mutation($id: ID!, $sha: GitObjectID!) { ${mutation}(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId } }`;
		const confirmed = fixture([bad(502), json({ data: { node: { ...node, headRefOid: HEAD } } })]);
		await confirmed.github.graphql(query, { id: "PR_1", sha: HEAD });
		expect(confirmed.calls).toHaveLength(2);

		// Another head took effect, not this mutation: the repeat gets GitHub's refusal.
		const refusal = json({ errors: [{ message: "Head sha didn't match expected head" }] });
		const moved = fixture([bad(502), json({ data: { node: { ...node, headRefOid: SQUASH } } }), refusal]);
		await expect(moved.github.graphql(query, { id: "PR_1", sha: HEAD })).rejects.toThrow("Head sha didn't match");
		expect(moved.calls).toHaveLength(3);
	});

	const limited = (headers: Record<string, string> = {}) =>
		json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, 200, headers);
	const addComment = 'mutation($id: ID!) { addComment(input: { subjectId: $id, body: "x" }) { clientMutationId } }';

	test("a RATE_LIMITED 200 is waited out until the reset, then the operation repeats", async () => {
		const reset = Date.parse("2026-10-31T12:05:00Z") / 1000;
		const { github, calls, sleeps, warnings } = fixture([
			limited({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${reset}` }),
			json({ data: { viewer: { login: "bot" } } }),
		]);
		expect(await github.graphql("query { viewer { login } }", {})).toEqual({ viewer: { login: "bot" } });
		expect(calls).toHaveLength(2);
		expect(sleeps).toEqual([300_000]);
		expect(warnings).toEqual(["GitHub rate limited this request; waiting 300 seconds"]);
	});

	test("an installation RATE_LIMIT / graphql_rate_limit 200 is waited out", async () => {
		const reset = Date.parse("2026-10-31T12:05:00Z") / 1000;
		const headers = {
			"x-ratelimit-resource": "graphql",
			"x-ratelimit-remaining": "0",
			"x-ratelimit-reset": `${reset}`,
		};
		const installationLimit = () =>
			json(
				{
					errors: [
						{
							type: "RATE_LIMIT",
							code: "graphql_rate_limit",
							message: "API rate limit already exceeded for installation ID 99327030.",
						},
					],
				},
				200,
				headers,
			);
		const { github, calls, sleeps, warnings } = fixture([
			installationLimit(),
			json({ data: { viewer: { login: "bot" } } }),
		]);
		expect(await github.graphql("query { viewer { login } }", {})).toEqual({ viewer: { login: "bot" } });
		expect(calls).toHaveLength(2);
		expect(sleeps).toEqual([300_000]);
		expect(warnings).toEqual(["GitHub rate limited this request; waiting 300 seconds"]);
	});

	test("a RATE_LIMITED mutation repeats, since GitHub turned it away unprocessed", async () => {
		const { github, calls, sleeps } = fixture([
			limited({ "retry-after": "30" }),
			json({ data: { addComment: { clientMutationId: null } } }),
		]);
		await github.graphql(addComment, { id: "PR_1" });
		expect(calls.map(({ body }) => body?.query)).toEqual([addComment, addComment]);
		expect(sleeps).toEqual([30_000]);
	});

	test("a spent quota fails at once without waiting when the client may not wait", async () => {
		const reset = Date.parse("2026-10-31T12:22:30Z") / 1000;
		const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${reset}` };
		const rest = fixture(
			[json({ message: "API rate limit exceeded" }, 403, { ...spent, "x-ratelimit-resource": "core" })],
			Infinity,
			"fail",
		);
		await expect(rest.github.request(`${repo}/pulls`)).rejects.toThrow(
			"GitHub's core rate limit for this token is spent until 2026-10-31T12:22:30.000Z, 23 minutes from now",
		);
		expect(rest.sleeps).toEqual([]);

		const graphql = fixture([limited(spent)], Infinity, "fail");
		await expect(graphql.github.graphql("query { viewer { login } }", {})).rejects.toThrow("API rate limit");
		expect(graphql.sleeps).toEqual([]);
	});

	test("a long secondary limit fails at once, with its kind and wait, when the client may not wait", async () => {
		const secondary = (headers: Record<string, string>) => json({ message: "secondary rate limit" }, 403, headers);
		const read = (github: GitHub) => github.request(`${repo}/pulls`);
		const query = (github: GitHub) => github.graphql("query { viewer { login } }", {});
		for (const [reply, run, limitKind, retryAfterSeconds] of [
			[secondary({ "retry-after": "60", "x-ratelimit-remaining": "0" }), read, "secondary", 60],
			[secondary({ "retry-after": "16" }), read, "secondary", 16],
			[secondary({}), read, "secondary", 60],
			[limited({ "retry-after": "3780" }), query, "graphql", 3780],
			[limited(), query, "graphql", 60],
		] as const) {
			const { github, calls, sleeps } = fixture([reply], Infinity, "fail");
			const error = await run(github).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(GitHubRateLimitError);
			expect(error).toMatchObject({ limitKind, retryAfterSeconds });
			expect(calls).toHaveLength(1);
			expect(sleeps).toEqual([]);
		}
	});

	test("a short secondary limit is waited out once, then fails, when the client may not wait", async () => {
		const short = () => json({ message: "secondary rate limit" }, 429, { "retry-after": "15" });
		const recovered = fixture([short(), json({ ok: true })], Infinity, "fail");
		await recovered.github.request(`${repo}/pulls`);
		expect(recovered.sleeps).toEqual([15_000]);

		const persistent = fixture([short(), short()], Infinity, "fail");
		await expect(persistent.github.request(`${repo}/pulls`)).rejects.toBeInstanceOf(GitHubRateLimitError);
		expect(persistent.sleeps).toEqual([15_000]);

		const graphql = fixture([limited({ "retry-after": "1" }), limited({ "retry-after": "1" })], Infinity, "fail");
		await expect(graphql.github.graphql("query { viewer { login } }", {})).rejects.toMatchObject({
			limitKind: "graphql",
			retryAfterSeconds: 1,
		});
		expect(graphql.sleeps).toEqual([1000]);
	});

	test("a persistent RATE_LIMITED fails loudly, and the deadline cuts its wait", async () => {
		const persistent = fixture(Array.from({ length: 7 }, () => limited()));
		await expect(persistent.github.graphql("query { viewer { login } }", {})).rejects.toThrow(
			"GitHub GraphQL query viewer; rate limit persisted",
		);
		expect(persistent.sleeps).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000]);

		const bounded = fixture([limited()], 10_000);
		await expect(bounded.github.graphql("query { viewer { login } }", {})).rejects.toBeInstanceOf(GitHubDeadline);
		expect(bounded.sleeps).toEqual([10_000]);
	});

	test("other GraphQL errors fail without waiting", async () => {
		const { github, sleeps } = fixture([
			json({ errors: [{ type: "NOT_FOUND", message: "Not Found" }, { message: "Not mergeable" }] }),
		]);
		const error = await github.graphql("query { viewer { login } }", {}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(GitHubGraphQLError);
		expect(error).toMatchObject({
			message: "GitHub GraphQL error: Not Found; Not mergeable",
			types: ["NOT_FOUND", undefined],
		});
		expect(sleeps).toEqual([]);
	});

	test("a mutation whose response body was cut off is confirmed, not sent again", async () => {
		const disable =
			"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }";
		const { github, calls } = fixture([cut(), json({ data: { node: { autoMergeRequest: null } } })]);
		expect(await github.graphql(disable, { id: "PR_1" })).toEqual({});
		expect(calls.map(({ body }) => body?.query?.split("(")[0])).toEqual(["mutation", "query"]);
	});

	test("a mutation without a confirmation never repeats", async () => {
		const { github, calls } = fixture([bad(502)]);
		await expect(
			github.graphql('mutation($id: ID!) { addComment(input: { subjectId: $id, body: "x" }) { clientMutationId } }', {
				id: "PR_1",
			}),
		).rejects.toThrow("GitHub HTTP 502");
		expect(calls).toHaveLength(1);
	});
});

describe("confirmed thread and queue mutations", () => {
	const thread = (node: unknown) => json({ data: { node } });

	test("a resolved thread is confirmed, and an unresolved one is resolved again", async () => {
		const done = fixture([bad(502), thread({ isResolved: true })]);
		expect(await done.github.graphql(WRITE.resolveReviewThread, { id: "T" })).toEqual({
			resolveReviewThread: { thread: { id: "T" } },
		});
		expect(done.calls).toHaveLength(2);

		const again = fixture([dropped(), thread({ isResolved: false }), json({ data: {} })]);
		await again.github.graphql(WRITE.resolveReviewThread, { id: "T" });
		expect(again.calls.map(({ body }) => body?.query?.split("(")[0])).toEqual(["mutation", "query", "mutation"]);
	});

	test("a label whose reply was lost is confirmed with the label events its reply would list", async () => {
		const pull = {
			labels: { nodes: [{ id: "L" }], pageInfo: { hasNextPage: false } },
			timelineItems: { nodes: [{ __typename: "LabeledEvent", id: "LE_1" }] },
		};
		const { github, calls } = fixture([bad(502), thread(pull)]);
		expect(await github.graphql(WRITE.addLabelsToLabelable, { id: "PR_1", label: "L" })).toMatchObject({
			addLabelsToLabelable: { labelable: { timelineItems: pull.timelineItems } },
		});
		expect(calls).toHaveLength(2);
		for (const { body } of calls) expect(body?.query).toContain("LABELED_EVENT");
	});

	test("a dequeue is confirmed only when the pull request left the queue unmerged", async () => {
		const done = fixture([bad(502), thread({ merged: false, mergeQueueEntry: null })]);
		await done.github.graphql(WRITE.dequeuePullRequest, { id: "PR_1" });
		expect(done.calls).toHaveLength(2);

		for (const node of [
			{ merged: false, mergeQueueEntry: { state: "QUEUED" } },
			{ merged: true, mergeQueueEntry: null },
		]) {
			const again = fixture([bad(502), thread(node), json({ data: {} })]);
			await again.github.graphql(WRITE.dequeuePullRequest, { id: "PR_1" });
			expect(again.calls).toHaveLength(3);
		}
	});

	test("a thread reply is confirmed by its body among comments posted since", async () => {
		const variables = { id: "T", body: "Fixed" };
		const anchor = () => thread({ comments: { pageInfo: { endCursor: "c1" } } });
		const since = (nodes: unknown[]) => thread({ comments: { nodes, pageInfo: { hasNextPage: false } } });
		const posted = { body: "Fixed", url: "https://github.com/c/2" };
		const done = fixture([anchor(), bad(502), since([posted])]);
		expect(await done.github.graphql(WRITE.addPullRequestReviewThreadReply, variables)).toEqual({
			addPullRequestReviewThreadReply: { comment: posted },
		});
		expect(done.calls[2].body?.variables).toEqual({ id: "T", after: "c1" });

		const again = fixture([anchor(), dropped(), since([]), json({ data: {} })]);
		await again.github.graphql(WRITE.addPullRequestReviewThreadReply, variables);
		expect(again.calls).toHaveLength(4);
	});
});

describe("storage downloads", () => {
	const path = `${repo}/actions/artifacts/1/zip`;
	const pointer = () => new Response(null, { status: 302, headers: { location: "https://storage.test/1" } });

	test("a 5xx, a dropped connection, and a body cut off each retry with a fresh URL", async () => {
		const { github, calls, sleeps } = fixture([
			pointer(),
			bad(503),
			pointer(),
			dropped(),
			pointer(),
			cut(),
			pointer(),
			new Response("zip"),
		]);
		expect(new TextDecoder().decode((await github.download(path, 100))!)).toBe("zip");
		expect(sleeps).toEqual([1000, 2000, 4000]);
		expect(calls).toHaveLength(8);
	});

	test("a persistent outage fails after bounded retries, and a refusal or an oversized body at once", async () => {
		const down = fixture(Array.from({ length: 5 }, () => [pointer(), bad(503)]).flat());
		await expect(down.github.download(path, 100)).rejects.toThrow(`storage HTTP 503 for ${path}`);
		expect(down.sleeps).toEqual([1000, 2000, 4000, 8000]);

		const refused = fixture([pointer(), bad(400)]);
		await expect(refused.github.download(path, 100)).rejects.toThrow("storage HTTP 400");
		const large = fixture([pointer(), new Response("zip")]);
		await expect(large.github.download(path, 2)).rejects.toThrow("serves over 2 bytes");
		expect([refused.sleeps, large.sleeps]).toEqual([[], []]);
	});

	test("a storage read carries a timeout, and one that passes the deadline ends the download", async () => {
		const { github } = fixture([]);
		let now = 0;
		const signals: (AbortSignal | null | undefined)[] = [];
		const read = (deadline?: number) =>
			new GitHub(
				{
					...github.deps,
					token: "token",
					credentialSource: undefined,
					now: () => now,
					fetch: (async (input, init) => {
						if (!String(input).startsWith("https://storage.test")) return pointer();
						signals.push(init?.signal);
						if (deadline === undefined) return new Response("zip");
						now = deadline;
						throw new DOMException("timed out", "TimeoutError");
					}) as typeof fetch,
				},
				deadline,
			).download(path, 100);
		await read();
		await expect(read(5000)).rejects.toBeInstanceOf(GitHubDeadline);
		expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
		expect(signals).toHaveLength(2);
	});
});

describe("credentials", () => {
	test.each([200, 401])("a write retries a 401 once with a fresh credential, then sees HTTP %i", async (status) => {
		const sent: string[] = [];
		const rejected: string[] = [];
		const remaining: string[] = [];
		const github = new GitHub({
			...fixture([]).github.deps,
			credentialSource: undefined,
			token: async () => `token-${rejected.length}`,
			invalidateToken: (value) => rejected.push(value),
			onRateLimit: (headers) => remaining.push(headers.get("x-ratelimit-remaining")!),
			fetch: (async (_input, init) => {
				sent.push(new Headers(init?.headers).get("authorization")!);
				return json({}, sent.length === 1 ? 401 : status, { "x-ratelimit-remaining": String(10 - sent.length) });
			}) as typeof fetch,
		});
		const write = github.request(`${repo}/issues/1/comments`, { body: { body: "comment" }, repeat: false });
		if (status === 401) await expect(write).rejects.toThrow("GitHub HTTP 401");
		else expect((await write).ok).toBe(true);
		expect(rejected).toEqual(["token-0"]);
		expect(sent).toEqual(["Bearer token-0", "Bearer token-1"]);
		expect(remaining).toEqual(["9", "8"]);
	});

	test("reading revalidates across token rotations only within the writer's cache identity", async () => {
		let issued = 0;
		const tags: (string | null)[] = [];
		const deps: GitHubDependencies = {
			...fixture([]).github.deps,
			credentialSource: undefined,
			token: async () => `token-${++issued}`,
			cacheIdentity: () => "queue",
			cache: memoryResponseCache(),
			fetch: (async (_input, init) => {
				const tag = new Headers(init?.headers).get("if-none-match");
				tags.push(tag);
				return tag ? new Response(null, { status: 304 }) : json({ issued }, 200, { etag: '"v1"' });
			}) as typeof fetch,
		};
		const get = async (writer: GitHubDependencies) =>
			(await new GitHubReader(reading(writer)).request(`${repo}/pulls/1`)).json();
		expect(await get(deps)).toEqual({ issued: 1 });
		expect(await get(deps)).toEqual({ issued: 1 });
		expect(await get({ ...deps, cacheIdentity: () => "probe" })).toEqual({ issued: 3 });
		expect(tags).toEqual([null, '"v1"', null]);
	});

	test.each([
		["a 401", () => json({ message: "Bad credentials" }, 401)],
		["a spent quota", () => json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" })],
	])("a credential that %s replaces midway neither lends nor takes cached answers", async (_, refuse) => {
		const sent: [string, string | null][] = [];
		let token = "app-1";
		let refusing = false;
		const fallBack = () => {
			token = "personal";
		};
		const reader = new GitHubReader({
			readToken: async () => token,
			cacheIdentity: (value) => (value.startsWith("app-") ? "app" : undefined),
			invalidateToken: fallBack,
			exhaustToken: fallBack,
			cache: memoryResponseCache(),
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (_input, init) => {
				const headers = new Headers(init?.headers);
				const bearer = headers.get("authorization")!.slice("Bearer ".length);
				const tag = headers.get("if-none-match");
				sent.push([bearer, tag]);
				if (refusing && bearer.startsWith("app-")) return refuse();
				const own = bearer.startsWith("app-") ? "app" : bearer;
				return tag === `"${own}"`
					? new Response(null, { status: 304 })
					: json({ seenBy: own }, 200, { etag: `"${own}"` });
			}) as typeof fetch,
		});
		const get = async () => (await reader.request(`${repo}/pulls/1`)).json();
		expect(await get()).toEqual({ seenBy: "app" });
		refusing = true;
		expect(await get()).toEqual({ seenBy: "personal" });
		expect(await get()).toEqual({ seenBy: "personal" });
		// The App's next token still revalidates what its last one read.
		refusing = false;
		token = "app-2";
		expect(await get()).toEqual({ seenBy: "app" });
		expect(sent).toEqual([
			["app-1", null],
			["app-1", '"app"'],
			["personal", null],
			["personal", '"personal"'],
			["app-2", '"app"'],
		]);
	});

	/** A reader on a token that rotates to `next` once invalidated, whose GitHub accepts only `accepted`. */
	function rotating(next: () => string, accepted: string) {
		const seen: string[] = [];
		const invalidated: string[] = [];
		let token = "stale";
		const reader = new GitHubReader({
			readToken: async () => token,
			invalidateToken: (rejected) => {
				invalidated.push(rejected);
				token = "";
			},
			credentialSource: (value) => (value === "stale" ? "broker_app_cached" : "gh_cli"),
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (_input, init) => {
				const bearer = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
				seen.push(bearer);
				return bearer === accepted ? json({ data: { ok: true } }) : json({ message: "Bad credentials" }, 401);
			}) as typeof fetch,
		});
		(reader.deps as { readToken: () => Promise<string> }).readToken = async () => (token ||= next());
		return { reader, seen, invalidated };
	}

	test("a 401 drops the token and sends a GET or a query once more with the next one", async () => {
		const rest = rotating(() => "fresh", "fresh");
		await rest.reader.request(`${repo}/pulls/1`);
		expect(rest.seen).toEqual(["stale", "fresh"]);
		expect(rest.invalidated).toEqual(["stale"]);

		const graphql = rotating(() => "fresh", "fresh");
		expect(await graphql.reader.graphql("query { ok }", {})).toEqual({ ok: true });
		expect(graphql.seen).toEqual(["stale", "fresh"]);
	});

	test("a token provider outage while replacing a rejected credential stays transient", async () => {
		const outage = new GitHubOutage("GitHub App request failed: HTTP 503");
		const { reader, seen } = rotating(() => {
			throw outage;
		}, "none");
		await expect(reader.request(`${repo}/pulls/1`)).rejects.toBe(outage);
		expect(seen).toEqual(["stale"]);
	});

	test("a second 401, the same token again, or no other token fails naming the credential it was sent with", async () => {
		const second = rotating(() => "other", "none");
		await expect(second.reader.request(`${repo}/pulls/1`)).rejects.toThrow(
			`GitHub HTTP 401 for ${repo}/pulls/1; Bad credentials (credential: gh_cli)`,
		);
		expect(second.seen).toEqual(["stale", "other"]);

		const same = rotating(() => "stale", "none");
		await expect(same.reader.request(`${repo}/pulls/1`)).rejects.toThrow("(credential: broker_app_cached)");
		expect(same.seen).toEqual(["stale"]);

		const none = rotating(() => {
			throw new Error("set GH_TOKEN");
		}, "none");
		await expect(none.reader.request(`${repo}/pulls/1`)).rejects.toThrow(
			"Bad credentials (credential: broker_app_cached); no other credential: set GH_TOKEN",
		);
	});

	test("a spent primary REST or GraphQL rate limit rotates via exhaustToken before failing or waiting", async () => {
		const now = Date.parse("2030-03-04T12:00:00Z");
		const resetSeconds = Math.floor((now + 20 * 60_000) / 1000);
		const seen: string[] = [];
		const exhausted: { token: string; resource: string; resetAt: number | undefined }[] = [];
		const pool = ["app1", "app2", "personal"];
		let active = pool.shift()!;
		const reader = new GitHubReader({
			readToken: async () => active,
			exhaustToken: (token, info) => {
				exhausted.push({ token, ...info });
				if (pool.length > 0) active = pool.shift()!;
			},
			quota: "fail",
			now: () => now,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (input, init) => {
				const bearer = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
				seen.push(bearer);
				const path = new URL(String(input)).pathname;
				if (path === "/graphql") {
					if (bearer === "app1")
						return json(
							{ errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit exceeded" }] },
							200,
							{
								"x-ratelimit-remaining": "0",
								"x-ratelimit-reset": String(resetSeconds),
								"x-ratelimit-resource": "graphql",
								date: new Date(now + 120_000).toUTCString(),
							},
						);
					return json({ data: { ok: true } });
				}
				if (bearer === "app2")
					return json({ message: "API rate limit exceeded" }, 403, {
						"x-ratelimit-remaining": "0",
						"x-ratelimit-reset": String(resetSeconds),
						"x-ratelimit-resource": "core",
						date: new Date(now + 120_000).toUTCString(),
					});
				return json({ ok: true });
			}) as typeof fetch,
		});

		// GraphQL primary limit rotates app1 -> app2 without sleeping or failing, adjusting resetAt for +2m server skew.
		expect(await reader.graphql("query { ok }", {})).toEqual({ ok: true });
		// REST primary limit rotates app2 -> personal seamlessly.
		expect(await (await reader.request(`${repo}/pulls/1`)).json()).toEqual({ ok: true });
		expect(seen).toEqual(["app1", "app2", "app2", "personal"]);
		expect(exhausted).toEqual([
			{ token: "app1", resource: "graphql", resetAt: resetSeconds * 1000 - 120_000 },
			{ token: "app2", resource: "core", resetAt: resetSeconds * 1000 - 120_000 },
		]);
	});

	test("secondary rate limits do not exhaust a token, and an empty pool still fails with GitHubRateLimitError", async () => {
		const now = Date.parse("2030-03-04T12:00:00Z");
		const resetSeconds = Math.floor((now + 15 * 60_000) / 1000);
		const exhausted: string[] = [];
		const secondary = new GitHubReader({
			readToken: async () => "app1",
			exhaustToken: (token) => exhausted.push(token),
			quota: "fail",
			now: () => now,
			sleep: async () => {},
			warn: () => {},
			fetch: (async () =>
				json({ errors: [{ type: "RATE_LIMITED", message: "You have exceeded a secondary rate limit" }] }, 200, {
					"retry-after": "60",
				})) as typeof fetch,
		});
		await expect(secondary.graphql("query { ok }", {})).rejects.toBeInstanceOf(GitHubRateLimitError);
		expect(exhausted).toEqual([]);

		// Spending a small per-minute bucket like `search` does not exhaust the whole App installation.
		const search = new GitHubReader({
			readToken: async () => "app1",
			exhaustToken: (token) => exhausted.push(token),
			quota: "fail",
			now: () => now,
			sleep: async () => {},
			warn: () => {},
			fetch: (async () =>
				json({ message: "API rate limit exceeded" }, 403, {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(resetSeconds),
					"x-ratelimit-resource": "search",
				})) as typeof fetch,
		});
		await expect(search.request("/search/issues?q=test")).rejects.toBeInstanceOf(GitHubRateLimitError);
		expect(exhausted).toEqual([]);

		const spent = new GitHubReader({
			readToken: async () => "only",
			exhaustToken: (token) => exhausted.push(token),
			quota: "fail",
			now: () => now,
			sleep: async () => {},
			warn: () => {},
			fetch: (async () =>
				json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, 200, {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(resetSeconds),
					"x-ratelimit-resource": "graphql",
				})) as typeof fetch,
		});
		await expect(spent.graphql("query { ok }", {})).rejects.toBeInstanceOf(GitHubRateLimitError);
		expect(exhausted).toEqual(["only"]);
	});

	test("access errors name the credential over REST and GraphQL, and others do not", async () => {
		const run = async (reply: Response, graphql = false) => {
			const { github } = fixture([]);
			const client = new GitHub({
				...github.deps,
				token: "token",
				credentialSource: "env:GH_TOKEN",
				fetch: (async () => reply) as unknown as typeof fetch,
			});
			const request = graphql ? client.graphql("query { ok }", {}) : client.request(`${repo}/pulls/1`);
			return String(await request.catch((error: unknown) => error));
		};
		const named = "(credential: env:GH_TOKEN)";
		for (const status of [401, 403, 404]) expect(await run(json({ message: "no" }, status))).toContain(named);
		expect(await run(json({ message: "no" }, 422))).not.toContain(named);
		const error = (type: string) => json({ errors: [{ type, message: "no" }] });
		expect(await run(error("FORBIDDEN"), true)).toContain(named);
		expect(await run(error("UNPROCESSABLE"), true)).not.toContain(named);
	});
});

test("an answer of the wrong shape names the operation and field, and what came instead", async () => {
	const { github } = fixture([json({ data: null }), json({ data: { viewer: null } }), json({ rows: [] })]);
	await expect(github.graphql("query Probe { viewer { login } }", {})).rejects.toThrow(
		"invalid GitHub response for GraphQL query Probe data: expected an object, got null",
	);
	await expect(github.viewer()).rejects.toThrow("for viewer: expected an object, got null");
	await expect(github.all(`${repo}/labels?per_page=100`)).rejects.toThrow(
		`for ${repo}/labels: expected an array, got object`,
	);
	expect(() => string("", "title")).toThrow("for title: expected a nonempty string, got an empty string");
});

describe("batched PR reads", () => {
	/** A GraphQL fake answering each aliased `p<number>` with `answer`, recording each query's repository and PRs. */
	const fake = (answer: (repo: string, number: number) => unknown) => {
		const queries: { repo: string; numbers: number[] }[] = [];
		const reader = new GitHubReader({
			readToken: "token",
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (_input, init) => {
				const { query, variables } = JSON.parse(String(init?.body)) as {
					query: string;
					variables: Record<string, string>;
				};
				const numbers = [...query.matchAll(/\bp(\d+): pullRequest\(number: (\d+)\)/g)].map((match) => {
					expect(match[1]).toBe(match[2]);
					return Number(match[1]);
				});
				const repo = `${variables.owner}/${variables.repo}`;
				queries.push({ repo, numbers });
				return json({
					data: {
						repository: Object.fromEntries(numbers.map((number) => [`p${number}`, answer(repo, number)])),
					},
				});
			}) as typeof fetch,
		});
		return { reader, queries };
	};

	test("chunk each repository's PRs, dedupe repeats, and decode aliases back into order", async () => {
		const { reader, queries } = fake((repo, number) => ({ id: `${repo}#${number}` }));
		const pulls = [
			...Array.from({ length: 30 }, (_, index) => ({ owner: "example", repo: "project", number: index + 1 })),
			...Array.from({ length: 15 }, (_, index) => ({ owner: "example", repo: "other", number: index + 1 })),
			// GitHub's names ignore case, so this repeats #5.
			{ owner: "Example", repo: "Project", number: 5 },
		];
		const found = await eachPull(reader, pulls, { operation: "Probe", select: () => "{ id }" });
		expect(found.map((row) => row.id)).toEqual(
			pulls.map(
				(pull) => `${pull.owner === "Example" ? "example/project" : `${pull.owner}/${pull.repo}`}#${pull.number}`,
			),
		);
		expect(queries.map((query) => [query.repo, query.numbers.length])).toEqual([
			["example/project", CHUNK],
			["example/project", 30 - CHUNK],
			["example/other", 15],
		]);
	});

	test("fail the whole read when GitHub shows no such PR", async () => {
		const { reader } = fake((_repo, number) => (number === 2 ? null : { id: number }));
		const pulls = [1, 2, 3].map((number) => ({ owner: "example", repo: "project", number }));
		await expect(eachPull(reader, pulls, { operation: "Probe", select: () => "{ id }" })).rejects.toThrow(
			"example/project#2 is not a pull request",
		);
	});

	test("read review statuses' newest pages together and only a long PR's older pages alone", async () => {
		const status = (oid: string, at: string) => ({
			commit: { oid, status: { context: { id: oid, state: "SUCCESS", createdAt: at } } },
		});
		const calls: string[] = [];
		const reader = new GitHubReader({
			readToken: "token",
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (_input, init) => {
				const { query, variables } = JSON.parse(String(init?.body)) as {
					query: string;
					variables: Record<string, unknown>;
				};
				if (query.includes("query ReviewStatuses(")) {
					calls.push(`ReviewStatuses #${variables.number} before ${variables.before}`);
					const commits = {
						pageInfo: { hasPreviousPage: false },
						nodes: [status("a1", "2026-01-01T00:00:00Z")],
					};
					return json({ data: { repository: { pullRequest: { commits } } } });
				}
				calls.push("ReviewStatusPages");
				const commits = (more: boolean, nodes: unknown[]) => ({
					commits: { pageInfo: { hasPreviousPage: more, startCursor: more ? "older" : null }, nodes },
				});
				return json({
					data: {
						repository: {
							p1: commits(true, [status("a2", "2026-01-02T00:00:00Z")]),
							p2: commits(false, [status("b1", "2026-01-03T00:00:00Z"), { commit: { oid: "b2", status: null } }]),
						},
					},
				});
			}) as typeof fetch,
		});
		const [first, second] = await reviewStatusesOf(reader, [
			{ owner: "example", repo: "project", number: 1 },
			{ owner: "example", repo: "project", number: 2 },
		]);
		expect(first!.map((each) => each.oid)).toEqual(["a2", "a1"]);
		expect(second!.map((each) => each.oid)).toEqual(["b1"]);
		expect(calls).toEqual(["ReviewStatusPages", "ReviewStatuses #1 before older"]);
	});
});
