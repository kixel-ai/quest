import { afterEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { landedComment, landedHeads } from "@kixel-ai/quest-github/claims";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { recovery } from "../src/redelivery";
import { github } from "../src/shared/github";

afterEach(() => {
	(globalThis.fetch as unknown as { mockRestore?(): void }).mockRestore?.();
});

test("each repository listing and name lookup mints its own installation token, which only other reads may reuse", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	let minted = 0;
	const used: string[] = [];
	const scopes: unknown[] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens") {
			minted++;
			scopes.push(JSON.parse(String(init?.body)).permissions);
			return Response.json({ token: `t${minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		used.push(`${path} ${new Headers(init?.headers).get("authorization")}`);
		if (path === "/installation/repositories") return Response.json({ repositories: [] });
		if (path === "/repositories/7/issues") return Response.json([]);
		if (path === "/repositories/7/commits/refs%2Ftags%2Fv1") return Response.json({ sha: "b".repeat(40) });
		if (path === "/repos/old/name") return Response.json({ id: 7, full_name: "new/name" });
		return Response.json({ object: { sha: "a".repeat(40) } });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	await gh.tip(7, "main", 5);
	await gh.listing.repositories(5);
	await gh.listing.repositories(5);
	await gh.resolve("old/name", 5);
	await gh.tip(7, "main", 5);
	expect(used).toEqual([
		"/repositories/7/git/ref/heads/main Bearer t1",
		"/installation/repositories Bearer t2",
		"/installation/repositories Bearer t3",
		"/repos/old/name Bearer t4",
		"/repositories/7/git/ref/heads/main Bearer t4",
	]);
	expect(scopes[0]).toEqual({ contents: "read", pull_requests: "read" });
	// A seed's own reads each mint too, so none reuses a token older than the repository's admission.
	for (const read of [() => gh.claimToken(5), () => gh.openIssues(7, 5), () => gh.tagCommit(7, "v1", 5)])
		for (let i = 0; i < 2; i++) {
			const before = minted;
			await read();
			expect(minted).toBe(before + 1);
		}
});

test("a name resolves to the repository GitHub serves it as, by a moved repository's redirect without following it", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const redirects: RequestInit["redirect"][] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens")
			return Response.json({
				token: "t",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			});
		redirects.push(init?.redirect);
		const moved = (location: string) => new Response(null, { status: 301, headers: { location } });
		switch (path) {
			case "/repos/old/moved":
				return moved("https://api.github.com/repositories/42");
			case "/repos/old/elsewhere":
				return moved("https://example.com/repositories/42");
			case "/repos/new/here":
				return Response.json({ id: 7, full_name: "new/here" });
			case "/repos/old/gone":
				return new Response(null, { status: 404 });
			default:
				return new Response(null, { status: 500 });
		}
	}) as typeof fetch);
	const gh = await github(1, privateKey, async () => {});
	expect(await gh.resolve("old/moved", 5)).toBe(42);
	expect(await gh.resolve("new/here", 5)).toBe(7);
	expect(await gh.resolve("old/gone", 5)).toBeNull();
	expect(gh.resolve("old/elsewhere", 5)).rejects.toThrow("unexpected redirect");
	expect(gh.resolve("old/broken", 5)).rejects.toThrow("HTTP 500");
	expect(redirects.every((r) => r === "manual")).toBe(true);
});

test("review push grants and denials follow immutable IDs and cache for their TTL, but outages are never cached", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const requests: string[] = [];
	let current = 42;
	let answer: unknown = { permission: "write", user: { id: 42 } };
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens") {
			expect(JSON.parse(String(init?.body)).permissions).toEqual({
				contents: "read",
				pull_requests: "read",
			});
			return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		requests.push(path);
		if (path.startsWith("/user/")) return Response.json({ id: current, login: "renamed" });
		return answer instanceof Response ? answer : Response.json(answer);
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	const check = (now: number, repository = 7, sender = 42) =>
		gh.canPush({ installation: 5, repository, repositoryName: `org/repo-${repository}`, sender, now });
	expect(await check(0)).toBe(true);
	expect(await check(899_999)).toBe(true);
	expect(requests).toEqual(["/user/42", "/repositories/7/collaborators/renamed/permission"]);
	answer = { permission: "none" };
	expect(await check(0, 8)).toBe(false);
	current = 43;
	expect(await check(0, 7, 43)).toBe(false);
	await expect(check(900_000)).rejects.toThrow("ID");
	current = 42;
	answer = { permission: "read", user: { id: 42 } };
	expect(await check(900_000)).toBe(false);
	// A refusal stands for a minute, and a lookup already in flight answers whoever asks meanwhile.
	answer = { permission: "maintain", user: { id: 42 } };
	requests.length = 0;
	expect(await check(959_999)).toBe(false);
	expect(requests).toEqual([]);
	expect(await Promise.all([check(960_000), check(960_000), check(960_000, 9)])).toEqual([true, true, true]);
	expect(requests.sort()).toEqual([
		"/repositories/7/collaborators/renamed/permission",
		"/repositories/9/collaborators/renamed/permission",
		"/user/42",
	]);
	for (answer of [
		{ permission: "admin" },
		{ permission: "write", user: { id: 43 } },
		{ permission: "unknown" },
		new Response(null, { status: 404 }),
	]) {
		await expect(check(1_860_000)).rejects.toThrow();
	}
	answer = { permission: "maintain", user: { id: 42 } };
	expect(await check(1_860_000)).toBe(true);
	answer = { permission: "none" };
	expect(
		await gh.canPush({
			installation: 5,
			repository: 7,
			repositoryName: "org/repo-7",
			sender: 42,
			now: 1_860_001,
			fresh: true,
		}),
	).toBe(false);
	expect(await check(1_860_001)).toBe(false);
});

test("native membership requires a complete GraphQL result for the same head and base", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const pulls = [1, 2, 3, 4].map((number) => ({
		number,
		node_id: `p${number}`,
		state: "open",
		head: { sha: "head" },
		base: { ref: "main" },
	}));
	const nodes = pulls.map(({ number }) => ({
		number,
		headRefOid: number === 2 ? "old" : "head",
		baseRefName: number === 3 ? "next" : "main",
		mergeQueueEntry: number === 4 ? null : { id: "entry" },
	}));
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/app/installations/5/access_tokens")
			return Response.json({
				token: "t",
				expires_at: new Date(Date.now() + 3600000).toISOString(),
			});
		expect(JSON.parse(String(init?.body)).variables.ids).toEqual(["p1", "p2", "p3", "p4"]);
		return Response.json({ data: { nodes } });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	expect(await gh.queued(pulls, "t")).toEqual(new Set([1]));
	nodes.pop();
	await expect(gh.queued(pulls, "t")).rejects.toThrow("incomplete");
});

test("the claim token reads a landing receipt whose tested head has both check runs and commit statuses", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const [tested, commit] = ["a".repeat(40), "b".repeat(40)];
	const page = (nodes: object[]) => ({ nodes, pageInfo: { hasNextPage: false } });
	let granted: Record<string, string> = {};
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/app/installations/5/access_tokens") {
			granted = JSON.parse(String(init?.body)).permissions;
			return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		const { query } = JSON.parse(String(init?.body));
		if (query.includes("LandingComments")) {
			const author = { __typename: "Bot", login: "gate" };
			const body = landedComment("main", commit, tested, "https://example");
			return Response.json({
				data: { repository: { pullRequest: { comments: page([{ author, body, lastEditedAt: null }]) } } },
			});
		}
		if (!query.includes("QueueChecks")) throw new Error(query);
		// GitHub nulls each context the token cannot read and reports it as an error. The query selects no
		// StatusContext fields, so a readable status is an empty object.
		const contexts = [
			{ permission: "statuses", node: {} },
			{ permission: "checks", node: { name: QUEUE_CHECK, checkSuite: { app: { slug: "gate" } } } },
		].map(({ permission, node }) => (granted[permission] === "read" ? node : null));
		const errors = contexts.flatMap((node, index) =>
			node
				? []
				: {
						type: "FORBIDDEN",
						path: ["repository", "object", "statusCheckRollup", "contexts", "nodes", index],
						message: "Resource not accessible by integration",
					},
		);
		return Response.json({
			data: { repository: { object: { statusCheckRollup: { contexts: page(contexts as object[]) } } } },
			...(errors.length ? { errors } : {}),
		});
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	const reader = new GitHubReader({
		fetch,
		now: () => 0,
		sleep: async () => undefined,
		readToken: await gh.claimToken(5),
		warn: () => undefined,
		quota: "fail",
	});
	const row = { number: 4, state: "MERGED", headRefOid: commit, baseRefName: "main", mergeCommit: { oid: commit } };
	expect(await landedHeads(reader, { owner: "example", repo: "project" }, row)).toEqual([tested, commit]);
});

test("readToken mints a single-repository read-only token cached per installation and repository until ten minutes before expiry", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const base = Date.now();
	let now = base;
	let minted = 0;
	const bodies: unknown[] = [];
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		expect(path).toBe("/app/installations/5/access_tokens");
		bodies.push(JSON.parse(String(init?.body)));
		minted++;
		return Response.json({ token: `r${minted}`, expires_at: new Date(now + 60 * 60_000).toISOString() });
	}) as typeof fetch);
	const gh = await github(1, privateKey);
	const first = await gh.readToken(5, 7, now);
	expect(first.token).toBe("r1");
	// Same repo reuses cached token; another repo gets its own independent cached token.
	expect((await gh.readToken(5, 7, now)).token).toBe("r1");
	expect((await gh.readToken(5, 8, now)).token).toBe("r2");
	expect((await gh.readToken(5, 7, now)).token).toBe("r1");
	// Within ten minutes of expiry, refreshes cleanly.
	now += 50 * 60_000;
	expect((await gh.readToken(5, 7, now)).token).toBe("r3");
	expect(bodies).toEqual([
		{
			repository_ids: [7],
			permissions: {
				actions: "read",
				checks: "read",
				contents: "read",
				issues: "read",
				pull_requests: "read",
				statuses: "read",
			},
		},
		{
			repository_ids: [8],
			permissions: {
				actions: "read",
				checks: "read",
				contents: "read",
				issues: "read",
				pull_requests: "read",
				statuses: "read",
			},
		},
		{
			repository_ids: [7],
			permissions: {
				actions: "read",
				checks: "read",
				contents: "read",
				issues: "read",
				pull_requests: "read",
				statuses: "read",
			},
		},
	]);
});

/** A client whose GitHub mints `t1`, `t2`, … on demand and answers every read with `answer`. */
async function counting(answer: (path: string, token: string) => Response) {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const seen = { minted: 0, reads: [] as string[], slept: [] as number[] };
	spyOn(globalThis, "fetch").mockImplementation((async (input: URL, init?: RequestInit) => {
		const path = new URL(input).pathname;
		if (path === "/app/installations/5/access_tokens")
			return Response.json({ token: `t${++seen.minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
		seen.reads.push(token);
		return answer(path, token);
	}) as typeof fetch);
	const gh = await github(1, privateKey, async (ms) => void seen.slept.push(ms));
	return { gh, seen };
}

test("concurrent readToken calls share one mint, and only the cached token's own digest replaces it", async () => {
	const { gh, seen } = await counting(() => new Response(null, { status: 500 }));
	const sha256 = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
	const now = Date.now();
	const tokens = async (rejected?: string) =>
		(await Promise.all([1, 2, 3].map(() => gh.readToken(5, 7, now, rejected)))).map(({ token }) => token);
	expect(await tokens()).toEqual(["t1", "t1", "t1"]);
	expect(await tokens(sha256("t1"))).toEqual(["t2", "t2", "t2"]);
	// Another host reporting the replaced token gets the replacement.
	expect(await tokens(sha256("t1"))).toEqual(["t2", "t2", "t2"]);
	expect(seen.minted).toBe(2);
	// A caller rejecting every token cannot mint faster than the cooldown.
	const later = async (ms: number, rejected: string) => (await gh.readToken(5, 7, now + ms, sha256(rejected))).token;
	for (let i = 0; i < 10; i++) expect(await later(29_999, "t2")).toBe("t2");
	expect(await later(30_000, "t2")).toBe("t3");
	expect(await later(59_999, "t3")).toBe("t3");
	expect(seen.minted).toBe(3);
	// Another repository's token has its own.
	expect((await gh.readToken(5, 8, now)).token).toBe("t4");
	expect((await gh.readToken(5, 8, now, sha256("t4"))).token).toBe("t5");
});

test.if(process.platform !== "win32")(
	"a quest tree is sized before git runs, and no git command writes a file over the limit",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "quest-fake-git-"));
		const log = join(dir, "log");
		const path = process.env.PATH;
		// Stands in for git: logs each command, writes `$dir/fetched` bytes on fetch, and checks out one quest.
		writeFileSync(
			join(dir, "git"),
			`#!/bin/sh
echo "$1" >> "${log}"
case "$1" in
	fetch)
		size=$(cat "${dir}/fetched")
		[ "$size" -le $((64 * 1024 * 1024)) ] || exit 1
		head -c "$size" /dev/zero > pack
		;;
	checkout) mkdir -p quest/m0 && echo body > quest/m0/a.md && echo no > quest/m0/a.txt && echo lock > flake.lock ;;
esac
`,
		);
		chmodSync(join(dir, "git"), 0o755);
		const MiB = 1024 * 1024;
		const blob = (path: string, size: number) => ({ path, type: "blob", size });
		let truncated = false;
		let files: object[] = [];
		let root: object[] = [];
		const { gh } = await counting((path) =>
			Response.json(
				path === `/repositories/7/git/trees/${"a".repeat(40)}`
					? { truncated: false, tree: root }
					: { truncated, tree: files },
			),
		);
		const self = { id: 7, name: "org/a", created: null };
		const fetchTree = () => gh.fetchTree(self, "a".repeat(40), "t");
		try {
			process.env.PATH = `${dir}:${path}`;
			writeFileSync(join(dir, "fetched"), "10");
			root = [blob("README.md", 99 * MiB), blob("flake.lock", 5), { path: "quest", type: "tree", sha: "b".repeat(40) }];
			files = [blob("m0/a.md", MiB + 1)];
			await expect(fetchTree()).rejects.toThrow("m0/a.md is 1048577 bytes");
			files = Array.from({ length: 33 }, (_, i) => blob(`m0/${i}.md`, MiB));
			await expect(fetchTree()).rejects.toThrow("the quest tree is");
			files = [];
			truncated = true;
			await expect(fetchTree()).rejects.toThrow("too large a tree");
			truncated = false;
			root[1] = blob("flake.lock", MiB + 1);
			await expect(fetchTree()).rejects.toThrow("flake.lock is");
			root = [blob("README.md", 1)];
			expect(await fetchTree()).toEqual(new Map());
			expect(existsSync(log)).toBe(false);

			root = [{ path: "quest", type: "tree", sha: "b".repeat(40) }];
			// A file no quest reads counts toward the total alone.
			files = [blob("m0/a.md", MiB), blob("m0/diagram.png", 2 * MiB)];
			expect(await fetchTree()).toEqual(
				new Map([
					["flake.lock", "lock\n"],
					["quest/m0/a.md", "body\n"],
				]),
			);
			writeFileSync(join(dir, "fetched"), String(64 * MiB + 1));
			writeFileSync(log, "");
			await expect(fetchTree()).rejects.toThrow();
			expect(readFileSync(log, "utf8").trim().split("\n").at(-1)).toBe("fetch");
		} finally {
			process.env.PATH = path;
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("reads GitHub answers 401 share one replacement of the cached installation token, and retry only once", async () => {
	let revoked = ["t1"];
	const { gh, seen } = await counting((_, token) =>
		revoked.includes(token) ? new Response(null, { status: 401 }) : Response.json({ object: { sha: "a".repeat(40) } }),
	);
	const tips = () => Promise.all(["a", "b", "c"].map((branch) => gh.tip(7, branch, 5)));
	expect(await tips()).toEqual(Array(3).fill("a".repeat(40)));
	expect(seen.minted).toBe(2);
	expect(seen.reads).toEqual(["t1", "t1", "t1", "t2", "t2", "t2"]);
	revoked = ["t2", "t3"];
	await expect(gh.tip(7, "a", 5)).rejects.toThrow("HTTP 401");
	expect(seen.minted).toBe(3);
});

test("a read retries a transient failure twice, unless GitHub asks for a longer wait", async () => {
	const answers: Response[] = [];
	const { gh, seen } = await counting(() => answers.shift()!);
	const tip = () => Response.json({ object: { sha: "a".repeat(40) } });
	answers.push(new Response(null, { status: 502 }), new Response(null, { status: 429 }), tip());
	expect(await gh.tip(7, "main", 5)).toBe("a".repeat(40));
	expect(seen.slept).toEqual([250, 1_000]);
	answers.push(...[500, 502, 503].map((status) => new Response(null, { status })));
	await expect(gh.tip(7, "main", 5)).rejects.toThrow("HTTP 503");
	answers.push(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
	await expect(gh.tip(7, "main", 5)).rejects.toThrow("HTTP 429");
	expect(seen.slept).toHaveLength(4);
});

test("a redelivery sweep outlasts a transient failure partway through its listing, but never repeats a refused retry", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	const page = "https://api.github.com/app/hook/deliveries?per_page=100";
	const delivered_at = new Date().toISOString();
	const calls: string[] = [];
	const failures = [502];
	spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push(`${init?.method} ${url.replace("https://api.github.com/app/hook/deliveries", "")}`);
		if (init?.method === "POST") return new Response(null, { status: 502 });
		if (url === page) return Response.json([], { headers: { link: `<${page}&cursor=2>; rel="next"` } });
		const status = failures.shift();
		if (status) return new Response(null, { status });
		return Response.json([{ guid: "lost", id: 1, status: "Failed", delivered_at }]);
	}) as typeof fetch);
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		const sweeps = recovery((await github(1, privateKey, async () => {})).app);
		await sweeps.sweep();
		expect(calls).toEqual([
			"GET ?per_page=100",
			"GET ?per_page=100&cursor=2",
			"GET ?per_page=100&cursor=2",
			"POST /1/attempts",
		]);
		expect(sweeps.state()).toMatchObject({ status: "error", error: expect.stringContaining("retry delivery lost") });

		// An outage still fails the sweep.
		failures.push(502, 502, 502);
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ status: "error", failures: 2, error: "list deliveries: HTTP 502" });
	} finally {
		errors.mockRestore();
	}
});
