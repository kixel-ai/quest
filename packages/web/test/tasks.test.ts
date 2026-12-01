import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { parseTaskLookupAnswer, parseTaskPass, type TaskResult, type TaskUnit } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { base64url, sha256 } from "../src/crypto";
import { AUDIENCE, ISSUER } from "../src/oidc";

// The task result cache against a fake B2 that checks which key signed each request, and a fake GitHub OIDC issuer.

const NOW = Date.parse("2030-03-04T12:00:00Z");
const B2 = "https://s3.us-east-005.backblazeb2.com";
const SITE = "https://kixel.quest";
const PUBLIC_REPO = 600;
const PRIVATE_REPO = 601;
/** A private repository of an account the member does not belong to. */
const OTHER_PRIVATE = 602;
/** moq-dev's account id, which the migrations allow. */
const MOQ_DEV = 248218914;
/** kixel-ai's account id, which the migrations allow. */
const KIXEL_AI = 355263551;
/** Can read moq-dev's private repository. */
const MEMBER = 11;
/** Belongs only to kixel-ai. */
const OUTSIDER = 12;
/** The token vitest.config.ts gives the hash of. */
const RUNNER = "runner-token";

/** The key id each bucket's reads and writes must be signed with, as vitest.config.ts names them. */
const KEYS: Record<string, { read: string; write: string }> = {
	"tasks-public": { read: "TASKS_PUBLIC_READ", write: "TASKS_PUBLIC_WRITE" },
	"tasks-private": { read: "TASKS_PRIVATE_READ", write: "TASKS_PRIVATE_WRITE" },
};

/** A stored object version: its body, the `seconds` user metadata it was stored with, if any, and its version id. */
type Stored = { body: string; seconds: string | null; version: string };
/** Each bucket's objects, by key, oldest version first. */
let buckets: Map<string, Map<string, Stored[]>>;
/** The versions B2 has numbered so far. */
let versions = 0;
/** An object stored without the Worker, in one version. */
const stored = (body: string, seconds: string | null): Stored[] => [{ body, seconds, version: `v${++versions}` }];
/** Buckets that answer 503 to everything. */
let down: Set<string>;
/** Buckets whose connections reset before any answer. */
let broken: Set<string>;
/** Every B2 request, as `METHOD bucket/key`. */
let requests: string[];

async function fakeB2(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const [, bucket = "", ...rest] = url.pathname.split("/");
	const key = rest.join("/");
	requests.push(`${request.method} ${bucket}/${key}`);
	const keys = KEYS[bucket];
	if (keys === undefined) return new Response(null, { status: 404 });
	// A presigned URL carries its credential in the query, and only a download may be presigned.
	const credential =
		/Credential=([^,]+)/.exec(request.headers.get("Authorization") ?? "")?.[1] ??
		(request.method === "GET" && url.searchParams.get("X-Amz-Expires") === "900"
			? url.searchParams.get("X-Amz-Credential")
			: null) ??
		"";
	// Reads may use either key; writes only the write key.
	const allowed = request.method === "PUT" ? [keys.write] : [keys.read, keys.write];
	if (!allowed.some((id) => credential.startsWith(`${id}/`))) return new Response(null, { status: 403 });
	if (broken.has(bucket)) throw new TypeError("Network connection lost.");
	if (down.has(bucket)) return new Response(null, { status: 503 });
	const objects = buckets.get(bucket) ?? new Map<string, Stored[]>();
	buckets.set(bucket, objects);
	if (request.method === "PUT") {
		const object = stored(await request.text(), request.headers.get("x-amz-meta-seconds"));
		objects.set(key, [...(objects.get(key) ?? []), ...object]);
		return new Response(null, { status: 200 });
	}
	const asked = url.searchParams.get("versionId");
	const all = objects.get(key) ?? [];
	const object = asked === null ? all.at(-1) : all.find((each) => each.version === asked);
	if (object === undefined) return new Response(null, { status: 404 });
	const headers: Record<string, string> = { "x-amz-version-id": object.version };
	if (object.seconds !== null) headers["x-amz-meta-seconds"] = object.seconds;
	return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

let signing: CryptoKeyPair;
const KID = "tasks-kid";

/** A GitHub Actions OIDC token for `claims`, over the defaults of a public repository's push to main. */
async function oidcToken(claims: Record<string, unknown> = {}): Promise<string> {
	const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
	const head = encode({ alg: "RS256", kid: KID, typ: "JWT" });
	const body = encode({
		iss: ISSUER,
		aud: AUDIENCE,
		nbf: NOW / 1000 - 10,
		exp: NOW / 1000 + 300,
		repository: "moq-dev/Open",
		repository_id: String(PUBLIC_REPO),
		repository_owner_id: String(MOQ_DEV),
		repository_visibility: "public",
		ref: "refs/heads/main",
		ref_protected: "true",
		event_name: "push",
		...claims,
	});
	const sig = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signing.privateKey,
		new TextEncoder().encode(`${head}.${body}`),
	);
	return `${head}.${body}.${base64url(new Uint8Array(sig))}`;
}

/** The claims of moq-dev/closed's run. */
const PRIVATE_JOB = {
	repository: "moq-dev/closed",
	repository_id: String(PRIVATE_REPO),
	repository_visibility: "private",
};

const MEMBER_TOKEN = "member-token";
const OUTSIDER_TOKEN = "outsider-token";
const tokens: Record<number, string> = { [MEMBER]: MEMBER_TOKEN, [OUTSIDER]: OUTSIDER_TOKEN };

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_B2 = "c".repeat(64);

const junit = btoa('<testsuite name="a" tests="1"/>');
const pass = (task: string, crate: string | null, seconds = 42): TaskResult => ({
	task,
	crate,
	seconds,
	reports: [{ name: "junit.xml", base64: junit }],
});

type Auth = string | null;

async function post(path: string, body: unknown, auth: Auth): Promise<Response> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (auth !== null) headers.Authorization = auth;
	return SELF.fetch(`${SITE}/tasks/${path}`, {
		method: "POST",
		headers,
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

/** Each repository's GitHub id and visibility, as its runs see them. */
const SEEN: Record<string, { repositoryId: number; visibility: string }> = {
	"moq-dev/open": { repositoryId: PUBLIC_REPO, visibility: "public" },
	"moq-dev/closed": { repositoryId: PRIVATE_REPO, visibility: "private" },
};

const upload = (auth: Auth, digest: string, result: TaskResult, repository = "moq-dev/open", seen = SEEN[repository]) =>
	post("upload", { repository, ...seen, os: "linux", arch: "x86_64", digest, result }, auth);

const lookup = (auth: Auth, units: TaskUnit[], repository = "moq-dev/open") =>
	post("lookup", { repository, os: "linux", arch: "x86_64", units }, auth);

/** A lookup answer's results, each hit's pass fetched from its URL as a client does. */
async function passes(res: Response, units: TaskUnit[]): Promise<(TaskResult | null)[]> {
	expect(res.status).toBe(200);
	const { results } = parseTaskLookupAnswer(await res.json(), units);
	return Promise.all(
		results.map(async (hit, index) => {
			if (hit === null) return null;
			const got = await fetch(hit.url);
			expect(got.status).toBe(200);
			const result = parseTaskPass(await got.json(), units[index] as TaskUnit);
			expect(hit.seconds).toBe(result.seconds);
			return result;
		}),
	);
}

const bearer = (token: string) => `Bearer ${token}`;
const job = async (claims?: Record<string, unknown>) => bearer(await oidcToken(claims));

beforeAll(async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	signing = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO installations (id, account, account_id, updated_at) VALUES
			(60, 'moq-dev', ${MOQ_DEV}, 0), (61, 'kixel-ai', ${KIXEL_AI}, 0)`,
		),
		env.DB.prepare(
			`INSERT INTO repositories (id, installation_id, owner, name, default_branch, private) VALUES
			(${PUBLIC_REPO}, 60, 'moq-dev', 'Open', 'main', 0), (${PRIVATE_REPO}, 60, 'moq-dev', 'closed', 'main', 1),
			(${OTHER_PRIVATE}, 61, 'kixel-ai', 'secret', 'main', 1)`,
		),
		...[MEMBER, OUTSIDER].map((id) =>
			env.DB.prepare(
				"INSERT INTO people (github_id, login, added_at, members_at, members_retry_at) VALUES (?1, ?2, 0, ?3, 0)",
			).bind(id, `person${id}`, NOW),
		),
		env.DB.prepare(
			"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
		).bind(MEMBER, MOQ_DEV, NOW),
		env.DB.prepare(
			"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
		).bind(OUTSIDER, KIXEL_AI, NOW),
	]);
	for (const [id, token] of Object.entries(tokens)) {
		await env.DB.prepare("INSERT INTO record_tokens (hash, github_id, label, created_at) VALUES (?, ?, 'host', 0)")
			.bind(await sha256(token), Number(id))
			.run();
	}
});

beforeEach(() => {
	buckets = new Map();
	down = new Set();
	broken = new Set();
	requests = [];
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === `${ISSUER}/.well-known/jwks`) {
			const jwk = await crypto.subtle.exportKey("jwk", signing.publicKey);
			return Response.json({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] });
		}
		if (request.url.startsWith(`${B2}/`)) return fakeB2(request);
		throw new Error(`unexpected fetch ${request.url}`);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("writes", () => {
	test("a protected main, nightly, or release run records passes another host's lookup takes", async () => {
		for (const ref of ["refs/heads/main", "refs/heads/nightly", "refs/heads/release"]) {
			for (const event of ["push", "schedule"]) {
				const res = await upload(await job({ ref, event_name: event }), DIGEST_A, pass("test", null));
				expect(res.status, `${ref} ${event}`).toBe(200);
				expect(res.headers.get("Cache-Control")).toBe("no-store");
				expect(await res.json()).toEqual({ stored: true });
			}
		}
		expect([...(buckets.get("tasks-public")?.keys() ?? [])]).toEqual([
			`${PUBLIC_REPO}/linux/x86_64/test/-/${DIGEST_A}.json`,
		]);

		// Anyone reads a public repository's passes, a pull request's run included.
		for (const auth of [
			null,
			await job({ ref: "refs/pull/7/merge", ref_protected: "false", event_name: "pull_request" }),
		]) {
			const units = [{ task: "test", crate: null, digest: DIGEST_A }];
			expect(await passes(await lookup(auth, units), units)).toEqual([pass("test", null)]);
		}
		// Another system's run of the same digest is no hit.
		const other = await post(
			"lookup",
			{
				repository: "moq-dev/open",
				os: "darwin",
				arch: "aarch64",
				units: [{ task: "test", crate: null, digest: DIGEST_A }],
			},
			null,
		);
		expect(await other.json()).toEqual({ results: [null] });
	});

	test("a merge-queue candidate's, a pull request's, or a dispatched run's token only reads a public repository", async () => {
		const readers = [
			{ ref: "refs/heads/quest-queue/main/7", ref_protected: "false" },
			{ ref: "refs/heads/quest-queue/main/7", ref_protected: "true" },
			{ ref: "refs/heads/gh-readonly-queue/main/pr-7-abc", ref_protected: "false", event_name: "merge_group" },
			{ ref: "refs/pull/7/merge", ref_protected: "false", event_name: "pull_request" },
			{ event_name: "workflow_dispatch" },
			{ event_name: "pull_request_target" },
			{ event_name: "workflow_run" },
			{ ref_protected: "false" },
			{ ref: "refs/heads/feature", ref_protected: "false" },
			{ ref: "refs/tags/v1.0.0" },
		];
		const unit = [{ task: "test", crate: null, digest: DIGEST_A }];
		for (const claims of readers) {
			const auth = await job(claims);
			const res = await upload(auth, DIGEST_A, pass("test", null));
			expect(res.status, JSON.stringify(claims)).toBe(403);
			expect((await lookup(auth, unit)).status).toBe(200);
			// A private repository's candidates look up through the queue runner instead.
			const closed = await job({ ...PRIVATE_JOB, ...claims });
			expect((await lookup(closed, unit, "moq-dev/closed")).status, JSON.stringify(claims)).toBe(403);
		}
		expect(requests.every((r) => r.startsWith("HEAD tasks-public/"))).toBe(true);
	});

	test("the queue runner's token records any repository's passes; a quest login token or none records nothing", async () => {
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null), "moq-dev/closed")).status).toBe(200);
		expect((await upload(bearer(RUNNER), DIGEST_B, pass("test", null))).status).toBe(200);
		expect([...(buckets.get("tasks-private")?.keys() ?? [])]).toEqual([
			`${PRIVATE_REPO}/linux/x86_64/test/-/${DIGEST_A}.json`,
		]);
		expect([...(buckets.get("tasks-public")?.keys() ?? [])]).toEqual([
			`${PUBLIC_REPO}/linux/x86_64/test/-/${DIGEST_B}.json`,
		]);

		const before = requests.length;
		expect((await upload(bearer(MEMBER_TOKEN), DIGEST_A, pass("test", null), "moq-dev/closed")).status).toBe(403);
		expect((await upload(bearer(MEMBER_TOKEN), DIGEST_A, pass("test", null))).status).toBe(403);
		expect((await upload(null, DIGEST_A, pass("test", null))).status).toBe(401);
		// The runner's hash is no token: only the token whose hash the Worker holds is the runner's.
		const hash = env.TASKS_RUNNER_TOKEN_SHA256;
		expect((await upload(bearer(hash), DIGEST_A, pass("test", null))).status).toBe(401);
		expect(requests.length).toBe(before);
	});

	test("a runner's pass for a repository that since changed visibility or id is not recorded", async () => {
		const runner = bearer(RUNNER);
		// Published after its candidate started: the private run's reports never reach the public bucket.
		const published = { repositoryId: PUBLIC_REPO, visibility: "private" };
		expect((await upload(runner, DIGEST_A, pass("test", null), "moq-dev/open", published)).status).toBe(409);
		// Deleted and made anew under the same name.
		const renamed = { repositoryId: 599, visibility: "public" };
		expect((await upload(runner, DIGEST_A, pass("test", null), "moq-dev/open", renamed)).status).toBe(409);
		// An Actions token's own repository, as it saw it.
		expect((await upload(await job(), DIGEST_A, pass("test", null), "moq-dev/open", published)).status).toBe(409);
		expect(requests).toEqual([]);
	});

	test("a private repository's protected main records only to tasks-private", async () => {
		expect((await upload(await job(PRIVATE_JOB), DIGEST_A, pass("test", "alpha"), "moq-dev/closed")).status).toBe(200);
		expect(requests).toEqual([`PUT tasks-private/${PRIVATE_REPO}/linux/x86_64/test/alpha/${DIGEST_A}.json`]);
	});
});

describe("reads", () => {
	test("an edit to one crate misses only that crate, in the order asked", async () => {
		const runner = bearer(RUNNER);
		expect((await upload(runner, DIGEST_A, pass("test", "alpha", 30))).status).toBe(200);
		expect((await upload(runner, DIGEST_B, pass("test", "beta", 12))).status).toBe(200);
		// beta changed, so its digest did; alpha's did not.
		const units = [
			{ task: "test", crate: "beta", digest: DIGEST_B2 },
			{ task: "test", crate: "alpha", digest: DIGEST_A },
		];
		expect(await passes(await lookup(null, units), units)).toEqual([null, pass("test", "alpha", 30)]);
		// A pass recorded for one crate never answers another's lookup of the same digest.
		const crossed = await lookup(null, [{ task: "test", crate: "beta", digest: DIGEST_A }]);
		expect(await crossed.json()).toEqual({ results: [null] });
	});

	test("a private repository's lookups read only tasks-private, for its readers alone", async () => {
		await upload(bearer(RUNNER), DIGEST_A, pass("test", null), "moq-dev/closed");
		// The same digest in the public bucket under the private repository's id is never read.
		buckets
			.get("tasks-public")
			?.set(`${PRIVATE_REPO}/linux/x86_64/test/-/${DIGEST_B}.json`, stored(JSON.stringify(pass("test", null)), "42"));
		requests = [];
		const units = [
			{ task: "test", crate: null, digest: DIGEST_A },
			{ task: "test", crate: null, digest: DIGEST_B },
		];
		for (const auth of [bearer(MEMBER_TOKEN), bearer(RUNNER), await job(PRIVATE_JOB)]) {
			expect(await passes(await lookup(auth, units, "moq-dev/closed"), units)).toEqual([pass("test", null), null]);
		}
		expect(requests.every((r) => /^(HEAD|GET) tasks-private\//.test(r))).toBe(true);

		// To anyone else, it is no repository at all.
		requests = [];
		for (const auth of [null, bearer(OUTSIDER_TOKEN)]) {
			const res = await lookup(auth, units, "moq-dev/closed");
			expect(res.status).toBe(404);
			const unknown = await lookup(auth, units, "moq-dev/nothing");
			expect(await unknown.json()).toEqual({
				error: "Kixel Quest keeps no task results for moq-dev/nothing that this caller may read.",
			});
		}
		// The member's own account's repositories only.
		expect((await lookup(bearer(MEMBER_TOKEN), units, "kixel-ai/secret")).status).toBe(404);
		expect(requests).toEqual([]);
	});

	test("a public repository's lookups never read tasks-private", async () => {
		buckets.set(
			"tasks-private",
			new Map([
				[`${PUBLIC_REPO}/linux/x86_64/test/-/${DIGEST_A}.json`, stored(JSON.stringify(pass("test", null)), "42")],
			]),
		);
		const res = await lookup(bearer(RUNNER), [{ task: "test", crate: null, digest: DIGEST_A }]);
		expect(await res.json()).toEqual({ results: [null] });
		expect(requests).toEqual([`HEAD tasks-public/${PUBLIC_REPO}/linux/x86_64/test/-/${DIGEST_A}.json`]);
	});

	test("an Actions token reaches only its own repository, as Kixel Quest sees it", async () => {
		const unit = [{ task: "test", crate: null, digest: DIGEST_A }];
		expect((await lookup(await job(), unit, "moq-dev/closed")).status).toBe(403);
		// GitHub says public, while Kixel Quest still has it private.
		expect(
			(await lookup(await job({ ...PRIVATE_JOB, repository_visibility: "public" }), unit, "moq-dev/closed")).status,
		).toBe(409);
		// Transferred: the id is known, but under another account now.
		expect((await lookup(await job({ repository_owner_id: "12345" }), unit)).status).toBe(403);
		expect(requests).toEqual([]);
	});

	test("a credential that does not check out is refused, never read as none", async () => {
		const unit = [{ task: "test", crate: null, digest: DIGEST_A }];
		for (const auth of [
			bearer("never-issued"),
			"Basic abc",
			await job({ aud: "sts.amazonaws.com" }),
			await job({ exp: NOW / 1000 - 3600 }),
		]) {
			expect((await lookup(auth, unit)).status, auth).toBe(401);
		}
		expect(requests).toEqual([]);
	});

	test("an unavailable bucket is a 503 to retry, never a miss", async () => {
		down.add("tasks-public");
		const res = await lookup(null, [{ task: "test", crate: null, digest: DIGEST_A }]);
		expect(res.status).toBe(503);
		expect(res.headers.get("Retry-After")).toBe("5");
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null))).status).toBe(503);

		// A connection B2 resets before answering is the same outage.
		down.clear();
		broken.add("tasks-public");
		const reset = await lookup(null, [{ task: "test", crate: null, digest: DIGEST_A }]);
		expect(reset.status).toBe(503);
		expect(reset.headers.get("Retry-After")).toBe("5");
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null))).status).toBe(503);
	});

	test("a hit's download is the version the lookup answered for, even once replaced", async () => {
		const units = [{ task: "test", crate: null, digest: DIGEST_A }];
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null, 30))).status).toBe(200);
		const answer = await lookup(null, units);
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null, 12))).status).toBe(200);
		expect(await passes(answer, units)).toEqual([pass("test", null, 30)]);
		expect(await passes(await lookup(null, units), units)).toEqual([pass("test", null, 12)]);
	});

	test("a stored object without its seconds is a miss the next upload replaces", async () => {
		const key = `${PUBLIC_REPO}/linux/x86_64/test/-/${DIGEST_A}.json`;
		buckets.set("tasks-public", new Map([[key, stored("{", null)]]));
		const units = [{ task: "test", crate: null, digest: DIGEST_A }];
		expect(await passes(await lookup(null, units), units)).toEqual([null]);
		expect((await upload(bearer(RUNNER), DIGEST_A, pass("test", null, 7))).status).toBe(200);
		expect(await passes(await lookup(null, units), units)).toEqual([pass("test", null, 7)]);
	});
});

test("malformed requests are refused before any storage", async () => {
	const unit = { task: "test", crate: null, digest: DIGEST_A };
	const scope = { repository: "moq-dev/open", os: "linux", arch: "x86_64" };
	const seen = SEEN["moq-dev/open"];
	const lookups: unknown[] = [
		"not json",
		{ ...scope, units: [] },
		{ ...scope, units: Array.from({ length: 257 }, () => unit) },
		{ ...scope, units: [{ ...unit, digest: "A".repeat(64) }] },
		{ ...scope, units: [{ ...unit, task: "../x" }] },
		{ ...scope, units: [{ ...unit, crate: "-" }] },
		{ ...scope, os: "windows", units: [unit] },
		{ ...scope, repository: "Moq-dev/open", units: [unit] },
		{ ...scope, units: [unit], extra: 1 },
		{ ...scope, units: [{ ...unit, task: "t".repeat(201) }] },
	];
	for (const body of lookups) expect((await post("lookup", body, null)).status, JSON.stringify(body)).toBe(400);
	const runner = bearer(RUNNER);
	const results: unknown[] = [
		{ ...pass("test", null), reports: [{ name: "../../etc/passwd", base64: junit }] },
		{ ...pass("test", null), reports: [{ name: "junit.xml", base64: "not base64!" }] },
		{
			...pass("test", null),
			reports: [
				{ name: "junit.xml", base64: junit },
				{ name: "junit.xml", base64: junit },
			],
		},
		{ ...pass("test", null), seconds: -1 },
		{ ...pass("test", null), outcome: "failed" },
		pass("t".repeat(201), null),
		pass("test", "crate/../x"),
	];
	for (const result of results)
		expect(
			(await post("upload", { ...scope, ...seen, digest: DIGEST_A, result }, runner)).status,
			JSON.stringify(result),
		).toBe(400);
	// The repository's id and visibility as the run saw them are required.
	for (const sent of [{ visibility: "public" }, { repositoryId: PUBLIC_REPO }, { ...seen, repositoryId: "600" }]) {
		const res = await post("upload", { ...scope, ...sent, digest: DIGEST_A, result: pass("test", null) }, runner);
		expect(res.status, JSON.stringify(sent)).toBe(400);
	}
	const huge = await post(
		"upload",
		{
			...scope,
			...seen,
			digest: DIGEST_A,
			result: { ...pass("test", null), reports: [{ name: "junit.xml", base64: "A".repeat(17 * 1024 * 1024) }] },
		},
		runner,
	);
	expect(huge.status).toBe(413);
	expect(requests).toEqual([]);
});
