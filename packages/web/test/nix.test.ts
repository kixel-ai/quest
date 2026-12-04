import {
	applyD1Migrations,
	createExecutionContext,
	env,
	runInDurableObject,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { base64url, fromBase64, seal, sha256 } from "../src/crypto";
import worker from "../src/index";
import { narChecksum, parseNarInfo } from "../src/narinfo";
import { refMatches } from "../src/nix";
import { AUDIENCE, ISSUER } from "../src/oidc";

// The Nix cache against a fake B2 that checks which key signed each request, and a fake GitHub OIDC issuer.

const NOW = Date.parse("2030-03-04T12:00:00Z");
const B2 = "https://s3.us-east-005.backblazeb2.com";
const CACHE = "https://nix.kixel.quest";
const PUBLIC_REPO = 400;
const PRIVATE_REPO = 401;
/** moq-dev's account id, which the migrations allow. */
const MOQ_DEV = 248218914;
/** Can read the private repository. */
const MEMBER = 1;
/** Can read only public ones. */
const OUTSIDER = 2;

/** The key id each bucket's reads and writes must be signed with, as vitest.config.ts names them. */
const KEYS: Record<string, { read: string; write: string }> = {
	"nix-public-release": { read: "PUBLIC_RELEASE_READ", write: "PUBLIC_RELEASE_WRITE" },
	"nix-public-ci": { read: "PUBLIC_CI_READ", write: "PUBLIC_CI_WRITE" },
	"nix-private": { read: "PRIVATE_READ", write: "PRIVATE_WRITE" },
};

/** A stored object, and when it was uploaded. */
interface StoredObject {
	body: string;
	at: number;
}

/** Each bucket's objects, by key. */
let buckets: Map<string, Map<string, StoredObject>>;
/** Buckets that answer 503 to everything. */
let down: Set<string>;
/** Every B2 request, as `METHOD bucket/key`, a copy as `COPY`. */
let requests: string[];
/** What the data center's Cache API holds, by URL. */
let edge: Map<string, { body: string; headers: [string, string][] }>;
/** The alert webhook's posts, as the Nix cache's pager sends them. */
let pages: string[];
/** moq-dev/open's rulesets, as GitHub answers a single one's read. */
let rulesets: { id: number; target: string; enforcement: string; conditions: unknown; rules: { type: string }[] }[];
/** The status GitHub answers a ruleset read with, when not 200. */
let rulesetsDown: number | null;
/** Every GitHub API path the Worker read. */
let githubReads: string[];
/** Objects, by `bucket/key`, whose next whole read breaks after this many bytes; `meanwhile` runs once it is answered. */
let breaks: Map<string, { after: number; meanwhile?: () => void }>;

async function fakeB2(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const [, bucket = "", ...rest] = url.pathname.split("/");
	const key = rest.join("/");
	const source = request.headers.get("x-amz-copy-source");
	const range = request.headers.get("Range");
	requests.push(`${source === null ? request.method : "COPY"} ${bucket}/${key}${range === null ? "" : ` ${range}`}`);
	const credential =
		url.searchParams.get("X-Amz-Credential") ??
		/Credential=([^,]+)/.exec(request.headers.get("Authorization") ?? "")?.[1] ??
		"";
	const keys = KEYS[bucket];
	if (keys === undefined) return new Response(null, { status: 404 });
	const access = request.method === "PUT" ? keys.write : credential.startsWith(keys.write) ? keys.write : keys.read;
	if (!credential.startsWith(`${access}/`)) return new Response(null, { status: 403 });
	// Cloudflare may drop a conditional header from a subrequest, which breaks any signature that covers one.
	const signed = /SignedHeaders=([^,]+)/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? "";
	if (signed.split(";").some((name) => name.startsWith("if-"))) return new Response(null, { status: 403 });
	if (down.has(bucket)) return new Response(null, { status: 503 });
	if (request.method === "PUT" && source !== null) {
		// Only onto itself, as the Worker copies, which B2 stores as a new upload.
		if (source !== `/${bucket}/${key}`) return new Response(null, { status: 400 });
		const object = buckets.get(bucket)?.get(key);
		if (object === undefined) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
		put(bucket, key, object.body);
		return new Response("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>");
	}
	if (request.method === "PUT") {
		put(bucket, key, await request.text());
		return new Response(null, { status: 200 });
	}
	const object = buckets.get(bucket)?.get(key);
	if (object === undefined) {
		// As B2 answers a read key's HEAD of a missing NAR, though a GET of it, or a HEAD of a missing narinfo, is a 404.
		const denied = request.method === "HEAD" && access === keys.read && key.startsWith("nar/");
		return new Response(null, { status: denied ? 403 : 404 });
	}
	const bytes = new TextEncoder().encode(object.body);
	const checksum = base64(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
	const headers = {
		"Content-Length": String(bytes.length),
		// Of the contents, as B2's is, so a copy onto itself keeps it.
		ETag: `"${checksum}"`,
		"Last-Modified": new Date(object.at).toUTCString(),
		// As B2 keeps for an upload that sent it, which every presigned upload must.
		"x-amz-checksum-sha256": checksum,
	};
	if (request.method === "HEAD") return new Response(null, { headers });
	const from = /^bytes=(\d+)-$/.exec(range ?? "")?.[1];
	if (from !== undefined) {
		const rest = bytes.slice(Number(from));
		return new Response(rest, { status: 206, headers: { ...headers, "Content-Length": String(rest.length) } });
	}
	const broken = breaks.get(`${bucket}/${key}`);
	if (broken === undefined) return new Response(object.body, { headers });
	breaks.delete(`${bucket}/${key}`);
	broken.meanwhile?.();
	// The first bytes reach the reader before the connection resets.
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (pulls++ === 0) return controller.enqueue(bytes.slice(0, broken.after));
			controller.error(new Error("connection reset"));
		},
	});
	return new Response(body, { headers });
}

/** GitHub's ruleset reads for moq-dev/open, as its installation's token makes them. */
function fakeRulesets(request: Request): Response {
	const url = new URL(request.url);
	githubReads.push(`${url.pathname}${url.search}`);
	if (request.headers.get("Authorization") !== "Bearer inst-40") return new Response(null, { status: 401 });
	if (rulesetsDown !== null) return new Response("{}", { status: rulesetsDown });
	if (url.pathname === "/repos/moq-dev/open/rulesets") {
		expect(url.searchParams.get("targets")).toBe("tag");
		expect(url.searchParams.get("includes_parents")).toBe("true");
		return Response.json(rulesets.map(({ id, target, enforcement }) => ({ id, target, enforcement })));
	}
	const id = /^\/repos\/moq-dev\/open\/rulesets\/(\d+)$/.exec(url.pathname)?.[1];
	const ruleset = rulesets.find((r) => String(r.id) === id);
	return ruleset === undefined ? new Response(null, { status: 404 }) : Response.json(ruleset);
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

let signing: CryptoKeyPair;
const KID = "test-kid";

/** A GitHub Actions OIDC token for `claims`, over the defaults of a public repository's push to main. */
async function oidcToken(claims: Record<string, unknown> = {}, key = signing.privateKey): Promise<string> {
	const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
	const head = encode({ alg: "RS256", kid: KID, typ: "JWT" });
	const body = encode({
		iss: ISSUER,
		aud: AUDIENCE,
		iat: NOW / 1000 - 10,
		nbf: NOW / 1000 - 10,
		exp: NOW / 1000 + 300,
		repository: "moq-dev/open",
		repository_id: String(PUBLIC_REPO),
		repository_owner_id: String(MOQ_DEV),
		repository_visibility: "public",
		ref: "refs/heads/main",
		ref_protected: "true",
		event_name: "push",
		...claims,
	});
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
	return `${head}.${body}.${base64url(new Uint8Array(sig))}`;
}

const PATH_A = "/nix/store/0c2fk2lmqz4c3gmy3zwy1fzb2gqvczhf-hello-2.12";
const PATH_B = "/nix/store/1b9p07z77phvv2hf6gm9f28syp39f1ag-glibc-2.40";
const HASH_A = PATH_A.slice(11, 43);
const HASH_B = PATH_B.slice(11, 43);
const DAY = 24 * 60 * 60 * 1000;
/** The SHA-256 of {@link NAR_BODY} in Nix's base 32, as `nix hash convert --to nix32` writes it. */
const FILE = "0z8435id4avn01wc5c8dk4bc5z5fb0sm262lwipycy8bqsd3h7lv";
const NAR_KEY = `nar/${FILE}.nar.zst`;
const NAR_BODY = "nar-bytes";
/** {@link NAR_BODY}'s SHA-256 in base 64, as `openssl dgst -sha256 -binary | base64` writes it. */
const NAR_CHECKSUM = "mx44msYLeeZv5FQYUTVYrvzCFpkNscJ4AHYr0mIZBH0=";

/** A narinfo as `nix copy` writes one, for the NAR above. */
const narinfo = (extra = "") =>
	[
		`StorePath: ${PATH_A}`,
		`URL: ${NAR_KEY}`,
		"Compression: zstd",
		`FileHash: sha256:${FILE}`,
		`FileSize: ${NAR_BODY.length}`,
		`NarHash: sha256:1${"2".repeat(51)}`,
		"NarSize: 120",
		`References: ${PATH_A.slice(11)} ${PATH_B.slice(11)}`,
		`Deriver: ${"3".repeat(32)}-hello-2.12.drv`,
		extra,
	].join("\n");

const push = async (path: string, body: unknown, claims?: Record<string, unknown>) =>
	SELF.fetch(`${CACHE}/push/${path}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${await oidcToken(claims)}`, "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});

const tokens: Record<number, string> = { [MEMBER]: "member-token", [OUTSIDER]: "outsider-token" };
const basic = (token: string) => `Basic ${btoa(`quest:${token}`)}`;

beforeAll(async () => {
	await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
	signing = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO installations (id, account, account_id, updated_at, token, token_expires_at) VALUES (40, 'moq-dev', ?1, 0, ?2, ?3)",
		).bind(MOQ_DEV, await seal(env, "installation:40:token", "inst-40"), NOW + 365 * DAY),
		env.DB.prepare(
			`INSERT INTO repositories (id, installation_id, owner, name, default_branch, private) VALUES
			(${PUBLIC_REPO}, 40, 'moq-dev', 'open', 'main', 0), (${PRIVATE_REPO}, 40, 'moq-dev', 'closed', 'main', 1)`,
		),
		...[MEMBER, OUTSIDER].map((id) =>
			env.DB.prepare(
				"INSERT INTO people (github_id, login, added_at, members_at, members_retry_at) VALUES (?1, ?2, 0, ?3, 0)",
			).bind(id, `person${id}`, NOW),
		),
		// The member belongs to moq-dev, which holds the private repository; the outsider only to kixel-ai, which holds none.
		env.DB.prepare(
			"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
		).bind(MEMBER, MOQ_DEV, NOW),
		env.DB.prepare(
			"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, 355263551, 'member', ?)",
		).bind(OUTSIDER, NOW),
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
	requests = [];
	edge = new Map();
	breaks = new Map();
	pages = [];
	rulesets = [];
	rulesetsDown = null;
	githubReads = [];
	// The Cache API is off in tests, so one that holds what it is given stands in for the data center's.
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async (key: Request) => {
			const kept = edge.get(key.url);
			return kept && new Response(kept.body, { headers: kept.headers });
		},
		put: async (key: Request, res: Response) =>
			void edge.set(key.url, { body: await res.text(), headers: [...res.headers] }),
	} as unknown as Cache);
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === `${ISSUER}/.well-known/jwks`) {
			const jwk = await crypto.subtle.exportKey("jwk", signing.publicKey);
			return Response.json({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] });
		}
		if (request.url.startsWith(`${B2}/`)) return fakeB2(request);
		if (request.url.startsWith("https://api.github.com/")) return fakeRulesets(request);
		if (request.url === env.ALERT_WEBHOOK) {
			pages.push((await request.json<{ content: string }>()).content);
			return new Response(null, { status: 204 });
		}
		throw new Error(`unexpected fetch ${request.url}`);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** A read of `path`, once the edge fill it started, if any, is done. */
async function read(path: string, init: RequestInit = {}): Promise<Response> {
	const ctx = createExecutionContext();
	const request = new Request(`${CACHE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
	const res = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** Stores `body` under `key`, uploaded now unless `at` says when. */
function put(bucket: string, key: string, body: string, at = Date.now()) {
	const objects = buckets.get(bucket) ?? new Map<string, StoredObject>();
	objects.set(key, { body, at });
	buckets.set(bucket, objects);
}

describe("reads", () => {
	test("the public cache serves its info, narinfos, and immutable NARs from the public buckets only", async () => {
		const info = await read("/nix-cache-info");
		expect(await info.text()).toBe("StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n");

		put("nix-private", `${"a".repeat(32)}.narinfo`, "private");
		put("nix-public-ci", `${"b".repeat(32)}.narinfo`, "ci narinfo");
		put("nix-public-release", NAR_KEY, NAR_BODY);

		const narinfo = await read(`/${"b".repeat(32)}.narinfo`);
		expect(narinfo.status).toBe(200);
		expect(await narinfo.text()).toBe("ci narinfo");
		expect(narinfo.headers.get("Cache-Control")).toBe("public, max-age=300");
		expect(narinfo.headers.get("Content-Type")).toBe("text/x-nix-narinfo");

		const nar = await read(`/${NAR_KEY}`);
		expect(await nar.text()).toBe(NAR_BODY);
		expect(nar.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(nar.headers.get("Content-Length")).toBe(String(NAR_BODY.length));

		// A path only nix-private holds is a miss, without asking it.
		const hidden = await read(`/${"a".repeat(32)}.narinfo`);
		expect(hidden.status).toBe(404);
		expect(requests.filter((r) => r.includes("nix-private"))).toEqual([]);
		// Release first, since it never expires.
		expect(requests.slice(0, 2)).toEqual([
			`GET nix-public-release/${"b".repeat(32)}.narinfo`,
			`GET nix-public-ci/${"b".repeat(32)}.narinfo`,
		]);
	});

	test("a HEAD of a NAR only nix-public-ci holds finds it past the release's miss", async () => {
		// A miss in both buckets is a 404, not a 403 read as a deploy error.
		expect((await read(`/${NAR_KEY}`, { method: "HEAD" })).status).toBe(404);
		put("nix-public-ci", NAR_KEY, NAR_BODY);
		const nar = await read(`/${NAR_KEY}`, { method: "HEAD" });
		expect(nar.status).toBe(200);
		expect(nar.body).toBeNull();
		expect(nar.headers.get("Content-Length")).toBe(String(NAR_BODY.length));
		expect(requests.filter((r) => r.startsWith("HEAD "))).toEqual([]);
	});

	test("anything but a narinfo or a NAR is never asked of B2", async () => {
		for (const path of ["/log/x", "/nar/../nix-private/x.narinfo", `/${"e".repeat(32)}.narinfo`, "/x.ls"]) {
			expect((await read(path)).status).toBe(404);
		}
		expect(requests).toEqual([]);
	});

	test("an unavailable bucket is no miss, while the other still serves", async () => {
		down.add("nix-public-release");
		const miss = await read(`/${"b".repeat(32)}.narinfo`);
		expect(miss.status).toBe(503);
		expect(miss.headers.get("Cache-Control")).toBe("no-store");

		put("nix-public-ci", `${"b".repeat(32)}.narinfo`, "ci narinfo");
		expect(await (await read(`/${"b".repeat(32)}.narinfo`)).text()).toBe("ci narinfo");
	});

	test("each data center keeps the public objects it served, and serves them again without B2", async () => {
		put("nix-public-ci", `${"b".repeat(32)}.narinfo`, "ci narinfo");
		put("nix-public-release", NAR_KEY, NAR_BODY);
		expect((await read(`/${"b".repeat(32)}.narinfo`)).status).toBe(200);
		expect((await read(`/${NAR_KEY}`)).status).toBe(200);
		// A miss and an unavailable bucket are never kept.
		expect((await read(`/${"c".repeat(32)}.narinfo`)).status).toBe(404);
		down.add("nix-public-release");
		expect((await read(`/${"d".repeat(32)}.narinfo`)).status).toBe(503);
		expect([...edge.keys()]).toEqual([`${CACHE}/${"b".repeat(32)}.narinfo`, `${CACHE}/${NAR_KEY}`]);

		buckets = new Map();
		requests = [];
		const narinfo = await read(`/${"b".repeat(32)}.narinfo`);
		expect(await narinfo.text()).toBe("ci narinfo");
		expect(narinfo.headers.get("Cache-Control")).toBe("public, max-age=300");
		expect(narinfo.headers.get("Content-Type")).toBe("text/x-nix-narinfo");
		const nar = await read(`/${NAR_KEY}`, { method: "HEAD" });
		expect(nar.status).toBe(200);
		expect(nar.body).toBeNull();
		expect(nar.headers.get("Content-Length")).toBe(String(NAR_BODY.length));
		expect(nar.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(requests).toEqual([]);
	});

	test("a NAR whose read breaks resumes from the same object, and a changed one ends the stream", async () => {
		put("nix-public-release", NAR_KEY, NAR_BODY);
		breaks.set(`nix-public-release/${NAR_KEY}`, { after: 3 });
		expect(await (await read(`/${NAR_KEY}`)).text()).toBe(NAR_BODY);
		expect(requests).toEqual([
			`GET nix-public-release/${NAR_KEY}`,
			`GET nix-public-release/${NAR_KEY}`, // the edge fill, which `read` waits for before the body is read
			`GET nix-public-release/${NAR_KEY} bytes=3-`, // the resume
		]);
		expect(edge.get(`${CACHE}/${NAR_KEY}`)?.body).toBe(NAR_BODY);

		edge.clear();
		breaks.set(`nix-public-release/${NAR_KEY}`, {
			after: 3,
			meanwhile: () => put("nix-public-release", NAR_KEY, "other-bytes"),
		});
		await expect((await read(`/${NAR_KEY}`)).text()).rejects.toThrow();
		// Nor does the edge fill, which read the changed object, keep it under the first answer's headers.
		expect(edge.size).toBe(0);
	});

	test("a NAR whose read breaks past every resume pages, as B2 failing a download leaves Nix building", async () => {
		// Another test's page may have started the Nix pager's quiet hour, which every test's clock shares.
		await runInDurableObject(env.PAGER.get(env.PAGER.idFromName("pager:nix")), (_, state) => state.storage.deleteAll());
		put("nix-public-release", NAR_KEY, NAR_BODY);
		breaks.set(`nix-public-release/${NAR_KEY}`, { after: 3, meanwhile: () => down.add("nix-public-release") });
		const res = await read(`/${NAR_KEY}`, { headers: { "cf-ray": "7a1b2c3d4e5f6a7b-AMS" } });
		await expect(res.text()).rejects.toThrow();
		expect(requests.filter((r) => r.endsWith("bytes=3-"))).toHaveLength(5);
		await vi.waitFor(() => expect(pages.filter((page) => page.includes("ray 7a1b2c3d4e5f6a7b-AMS"))).toHaveLength(1));
		expect(pages.find((page) => page.includes("ray 7a1b2c3d4e5f6a7b-AMS"))).toContain("route GET nix,");
	});

	test("the private cache never reads or fills the data center's cache", async () => {
		edge.set(`${CACHE}/${"b".repeat(32)}.narinfo`, { body: "kept", headers: [] });
		put("nix-private", `${"a".repeat(32)}.narinfo`, "private narinfo");
		put("nix-private", `${"b".repeat(32)}.narinfo`, "private b");
		const ask = (path: string) => read(`/private${path}`, { headers: { Authorization: basic(tokens[MEMBER] ?? "") } });
		expect(await (await ask(`/${"a".repeat(32)}.narinfo`)).text()).toBe("private narinfo");
		expect(await (await ask(`/${"b".repeat(32)}.narinfo`)).text()).toBe("private b");
		expect([...edge.keys()]).toEqual([`${CACHE}/${"b".repeat(32)}.narinfo`]);
	});

	test("the private cache refuses anyone without a token that can read a private repository", async () => {
		const none = await SELF.fetch(`${CACHE}/private/nix-cache-info`);
		expect(none.status).toBe(401);
		expect(none.headers.get("WWW-Authenticate")).toContain("Basic");
		expect(await none.text()).toContain("quest login");
		const forged = await SELF.fetch(`${CACHE}/private/nix-cache-info`, { headers: { Authorization: basic("nope") } });
		expect(forged.status).toBe(401);
		const outsider = await SELF.fetch(`${CACHE}/private/nix-cache-info`, {
			headers: { Authorization: basic(tokens[OUTSIDER] ?? "") },
		});
		expect(outsider.status).toBe(403);
		expect(requests).toEqual([]);
	});

	test("the private cache serves nix-private first, then the public buckets, never to be cached", async () => {
		put("nix-private", `${"a".repeat(32)}.narinfo`, "private narinfo");
		put("nix-public-release", `${"b".repeat(32)}.narinfo`, "public narinfo");
		const headers = { Authorization: basic(tokens[MEMBER] ?? "") };

		const info = await SELF.fetch(`${CACHE}/private/nix-cache-info`, { headers });
		expect(await info.text()).toContain("Priority: 42");
		const own = await SELF.fetch(`${CACHE}/private/${"a".repeat(32)}.narinfo`, { headers });
		expect(await own.text()).toBe("private narinfo");
		expect(own.headers.get("Cache-Control")).toBe("private, no-store");
		const shared = await SELF.fetch(`${CACHE}/private/${"b".repeat(32)}.narinfo`, {
			headers: { Authorization: `Bearer ${tokens[MEMBER]}` },
		});
		expect(await shared.text()).toBe("public narinfo");
		expect(shared.headers.get("Cache-Control")).toBe("private, no-store");
		expect(requests).toEqual([
			`GET nix-private/${"a".repeat(32)}.narinfo`,
			`GET nix-private/${"b".repeat(32)}.narinfo`,
			`GET nix-public-release/${"b".repeat(32)}.narinfo`,
		]);
	});

	test("a token revoked after it was admitted is refused at once", async () => {
		const token = "revoked-token";
		await env.DB.prepare("INSERT INTO record_tokens (hash, github_id, label, created_at) VALUES (?, ?, 'host', 0)")
			.bind(await sha256(token), MEMBER)
			.run();
		const ask = () => SELF.fetch(`${CACHE}/private/nix-cache-info`, { headers: { Authorization: basic(token) } });
		expect((await ask()).status).toBe(200);
		await env.DB.prepare("DELETE FROM record_tokens WHERE hash = ?")
			.bind(await sha256(token))
			.run();
		expect((await ask()).status).toBe(401);
	});

	test("a holder who leaves every account after admission is refused at once", async () => {
		const [id, token] = [3, "former-member-token"];
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO people (github_id, login, added_at, members_at, members_retry_at) VALUES (?1, 'person3', 0, ?2, 0)",
			).bind(id, NOW),
			env.DB.prepare(
				"INSERT INTO org_memberships (github_id, account_id, role, checked_at) VALUES (?, ?, 'member', ?)",
			).bind(id, MOQ_DEV, NOW),
			env.DB.prepare("INSERT INTO record_tokens (hash, github_id, label, created_at) VALUES (?, ?, 'host', 0)").bind(
				await sha256(token),
				id,
			),
		]);
		const ask = () => SELF.fetch(`${CACHE}/private/nix-cache-info`, { headers: { Authorization: basic(token) } });
		expect((await ask()).status).toBe(200);
		await env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ?").bind(id).run();
		expect((await ask()).status).toBe(403);
	});
});

describe("pushes", () => {
	test("a public repository's main run gets presigned uploads into a public bucket, signed by its write key", async () => {
		const res = await push("upload", { cache: "public-ci", nars: [NAR_KEY, NAR_KEY] });
		expect(res.status).toBe(200);
		const { uploads, expiresAt } = (await res.json()) as {
			uploads: Record<string, { url: string; headers: Record<string, string> }>;
			expiresAt: string;
		};
		expect(Object.keys(uploads)).toEqual([NAR_KEY]);
		expect(expiresAt).toBe("2030-03-04T13:00:00.000Z");
		// Bound to the hash the key names, which B2 checks the bytes against.
		// Bound to no content encoding too, which B2 would otherwise keep and the Worker's reads would decode.
		expect(uploads[NAR_KEY]?.headers).toEqual({
			"Content-Encoding": "identity",
			"x-amz-checksum-sha256": NAR_CHECKSUM,
		});
		const url = new URL(uploads[NAR_KEY]?.url ?? "");
		expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-encoding;host;x-amz-checksum-sha256");
		expect(`${url.origin}${url.pathname}`).toBe(`${B2}/nix-public-ci/${NAR_KEY}`);
		expect(url.searchParams.get("X-Amz-Credential")).toBe("PUBLIC_CI_WRITE/20300304/us-east-005/s3/aws4_request");
		expect(url.searchParams.get("X-Amz-Date")).toBe("20300304T120000Z");
		expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
		expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
		expect(requests).toEqual([]);
	});

	test("a NAR key's checksum is the SHA-256 it names in Nix's base 32", () => {
		expect(narChecksum(NAR_KEY)).toBe(NAR_CHECKSUM);
		// sha256("abc") and sha256(""), as `nix hash convert --to nix32` and `openssl dgst -sha256 -binary | base64` write them.
		expect(narChecksum("nar/1b8m03r63zqhnjf7l5wnldhh7c134ap5vpj0850ymkq1iyzicy5s.nar.xz")).toBe(
			"ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
		);
		expect(narChecksum("nar/0mdqa9w1p6cmli6976v4wi0sw9r4p5prkj7lzfd1877wk11c9c73.nar")).toBe(
			"47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
		);
		// The top digit carries past 256 bits.
		expect(() => narChecksum(`nar/2${"0".repeat(51)}.nar`)).toThrow();
	});

	test("a hash past 256 bits is a bad request, not a storage failure", async () => {
		const wide = `2${"0".repeat(51)}`;
		const upload = await push("upload", { cache: "public-ci", nars: [`nar/${wide}.nar.zst`] });
		expect(upload.status).toBe(400);
		for (const field of ["FileHash", "NarHash"]) {
			const bad = narinfo().replace(new RegExp(`${field}: .*`), `${field}: sha256:${wide}`);
			const res = await push("narinfo", { cache: "public-ci", narinfos: [bad] });
			expect(res.status).toBe(400);
		}
		expect(requests).toEqual([]);
	});

	test("a narinfo is signed with the cache's key and stored once its NAR is there whole", async () => {
		const early = await push("narinfo", { cache: "public-release", narinfos: [narinfo()] }, { ref: "refs/tags/v1" });
		expect(early.status).toBe(409);
		expect(await early.json()).toMatchObject({ missing: [NAR_KEY] });

		put("nix-public-release", NAR_KEY, NAR_BODY);
		const puts: string[] = [];
		const fake = vi.mocked(globalThis.fetch).getMockImplementation();
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (request.method === "PUT") puts.push(await request.clone().text());
			return fake?.(request) ?? new Response(null, { status: 500 });
		});
		const res = await push(
			"narinfo",
			{ cache: "public-release", narinfos: [narinfo("Sig: someone-else:AAAA")] },
			{ ref: "refs/tags/v1", event_name: "release" },
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ written: [PATH_A] });
		expect(requests.at(-1)).toBe(`PUT nix-public-release/${PATH_A.slice(11, 43)}.narinfo`);

		const stored = puts[0] ?? "";
		expect(stored).not.toContain("someone-else");
		const sig = /^Sig: nix\.test-1:(.+)$/m.exec(stored)?.[1];
		expect(sig).toBeDefined();
		// Checked against the public half of the test key, over Nix's fingerprint of the path.
		const secret = fromBase64(
			"OIcrHhDzzL2WqsV++6ETgBD4koUkHG5paGeNaCY+VnaLeHp3riERyN3avcSEjvzDzLWHopHaNY3hRM2R1EXThA==",
		);
		const key = await crypto.subtle.importKey("raw", secret.subarray(32), { name: "Ed25519" }, false, ["verify"]);
		const fingerprint = `1;${PATH_A};sha256:1${"2".repeat(51)};120;${PATH_A},${PATH_B}`;
		expect(
			await crypto.subtle.verify("Ed25519", key, fromBase64(sig ?? ""), new TextEncoder().encode(fingerprint)),
		).toBe(true);
		expect(parseNarInfo(stored).references).toEqual([PATH_A.slice(11), PATH_B.slice(11)]);
	});

	test("a NAR of another size or other bytes than its narinfo names is not there", async () => {
		put("nix-public-ci", NAR_KEY, "short");
		expect((await push("narinfo", { cache: "public-ci", narinfos: [narinfo()] })).status).toBe(409);
		put("nix-public-ci", NAR_KEY, "x".repeat(NAR_BODY.length));
		expect((await push("narinfo", { cache: "public-ci", narinfos: [narinfo()] })).status).toBe(409);
	});

	test("a stale public-ci NAR is copied onto itself before its narinfo, never uploaded again", async () => {
		put("nix-public-ci", NAR_KEY, NAR_BODY, NOW - 29 * DAY);
		expect((await push("narinfo", { cache: "public-ci", narinfos: [narinfo()] })).status).toBe(200);
		expect(requests.filter((r) => /^(COPY|PUT) /.test(r))).toEqual([
			`COPY nix-public-ci/${NAR_KEY}`,
			`PUT nix-public-ci/${HASH_A}.narinfo`,
		]);
		expect(buckets.get("nix-public-ci")?.get(NAR_KEY)?.at).toBe(NOW);
		// Pushing the same contents again rewrites the narinfo, and leaves the now fresh NAR alone.
		requests = [];
		expect((await push("narinfo", { cache: "public-ci", narinfos: [narinfo()] })).status).toBe(200);
		expect(requests.filter((r) => r.startsWith("COPY"))).toEqual([]);
	});

	test("a refresh copies each reused public-ci path onto itself, its NAR first, and leaves releases alone", async () => {
		const old = NOW - 29 * DAY;
		put("nix-public-ci", NAR_KEY, NAR_BODY, old);
		put("nix-public-ci", `${HASH_A}.narinfo`, narinfo("Sig: nix.test-1:AAAA"), old);
		// A path a release also holds still needs both copies in nix-public-ci, which serves it if the release goes.
		put("nix-public-release", `${HASH_A}.narinfo`, narinfo(), old);
		put("nix-public-release", `${HASH_B}.narinfo`, "released", old);
		const res = await push("refresh", { hashes: [HASH_A, HASH_B, HASH_A] });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ hashes: { [HASH_A]: "refreshed", [HASH_B]: "release" } });
		expect(requests.filter((r) => /^(COPY|PUT) /.test(r))).toEqual([
			`COPY nix-public-ci/${NAR_KEY}`,
			`COPY nix-public-ci/${HASH_A}.narinfo`,
		]);
		expect(buckets.get("nix-public-ci")?.get(NAR_KEY)?.at).toBe(NOW);
		expect(buckets.get("nix-public-ci")?.get(`${HASH_A}.narinfo`)?.at).toBe(NOW);
		expect(buckets.get("nix-public-release")?.get(`${HASH_B}.narinfo`)?.at).toBe(old);
	});

	test("a refresh fails naming each path the cache no longer holds, narinfo or NAR, to push anew", async () => {
		put("nix-public-ci", `${HASH_A}.narinfo`, narinfo());
		put("nix-public-release", `${HASH_A}.narinfo`, narinfo());
		const res = await push("refresh", { hashes: [HASH_A, HASH_B] });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ missing: [HASH_A, HASH_B] });
		// The narinfo whose NAR is gone is not kept alive past it.
		expect(requests.filter((r) => r.startsWith("COPY"))).toEqual([`COPY nix-public-ci/${NAR_KEY}`]);
	});

	test("a refresh comes only from a public repository, naming a bounded list of store path hashes", async () => {
		const closed = {
			repository: "moq-dev/closed",
			repository_id: String(PRIVATE_REPO),
			repository_visibility: "private",
		};
		expect((await push("refresh", { hashes: [HASH_A] }, closed)).status).toBe(403);
		expect((await push("refresh", { hashes: [HASH_A] }, { ref: "refs/heads/feature" })).status).toBe(403);
		expect((await push("refresh", { hashes: [PATH_A] })).status).toBe(400);
		expect((await push("refresh", { hashes: [`${HASH_A}/x`] })).status).toBe(400);
		expect((await push("refresh", { hashes: Array(1001).fill(HASH_A) })).status).toBe(413);
		expect(requests).toEqual([]);
	});

	test("a push asks which paths to upload: each bucket its readers ask, but a release only its own", async () => {
		const ask = async (cache: string, claims?: Record<string, unknown>) => {
			const res = await push("missing", { cache, hashes: [HASH_A, HASH_B, HASH_A] }, claims);
			expect(res.status).toBe(200);
			return ((await res.json()) as { missing: string[] }).missing;
		};
		const closed = {
			repository: "moq-dev/closed",
			repository_id: String(PRIVATE_REPO),
			repository_visibility: "private",
		};
		expect(await ask("public-ci")).toEqual([HASH_A, HASH_B]);
		put("nix-public-ci", `${HASH_A}.narinfo`, narinfo());
		put("nix-public-release", `${HASH_B}.narinfo`, "released");
		// nix-public-ci's lifecycle may hide a NAR before the narinfo naming it, which is then pushed anew.
		expect(await ask("public-ci")).toEqual([HASH_A]);
		put("nix-public-ci", NAR_KEY, NAR_BODY);
		expect(await ask("public-ci")).toEqual([]);
		// A tag build of a path main already pushed still uploads it, so the release keeps it once CI's copy expires.
		expect(await ask("public-release", { ref: "refs/tags/v1" })).toEqual([HASH_A]);
		expect(await ask("private", closed)).toEqual([]);
		// Even when a release holds it too, since a CI push refreshes both of nix-public-ci's copies; a private push
		// reads the release first.
		put("nix-public-release", `${HASH_A}.narinfo`, narinfo());
		buckets.get("nix-public-ci")?.delete(NAR_KEY);
		expect(await ask("public-ci")).toEqual([HASH_A]);
		expect(await ask("private", closed)).toEqual([]);
		buckets.delete("nix-public-ci");
		buckets.delete("nix-public-release");
		expect(await ask("private", closed)).toEqual([HASH_A, HASH_B]);
		put("nix-private", `${HASH_A}.narinfo`, narinfo());
		expect(await ask("private", closed)).toEqual([HASH_B]);
		// Only GETs, signed by each bucket's read key.
		expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
	});

	test("a missing query names a cache the job may write and a bounded list of store path hashes", async () => {
		expect((await push("missing", { cache: "private", hashes: [HASH_A] })).status).toBe(403);
		expect((await push("missing", { cache: "public-ci", hashes: [PATH_A] })).status).toBe(400);
		expect((await push("missing", { hashes: [HASH_A] })).status).toBe(400);
		expect((await push("missing", { cache: "public-ci", hashes: Array(1001).fill(HASH_A) })).status).toBe(413);
		expect(
			(await push("missing", { cache: "public-ci", hashes: [HASH_A] }, { event_name: "pull_request" })).status,
		).toBe(403);
		down.add("nix-public-release");
		expect((await push("missing", { cache: "public-ci", hashes: [HASH_A] })).status).toBe(500);
	});

	test("a release keeps its own build of a path nix-public-ci serves with other contents", async () => {
		const other = narinfo().replace(/NarHash: .*/, `NarHash: sha256:1${"4".repeat(51)}`);
		put("nix-public-ci", `${HASH_A}.narinfo`, other);
		put("nix-public-release", NAR_KEY, NAR_BODY);
		const res = await push("narinfo", { cache: "public-release", narinfos: [narinfo()] }, { ref: "refs/tags/v1" });
		expect(res.status).toBe(200);
	});

	test("a rewrite keeps the other keys' signatures of the same path, and drops its own key's old one", async () => {
		put("nix-public-release", NAR_KEY, NAR_BODY);
		const claims = { ref: "refs/tags/v1", event_name: "release" };
		const stored = () => buckets.get("nix-public-release")?.get(`${HASH_A}.narinfo`)?.body ?? "";
		// Nix signs the reference set, so a narinfo listing it in another order or with repeats signs the same path.
		const shuffled = `References: ${PATH_B.slice(11)} ${PATH_A.slice(11)} ${PATH_B.slice(11)}`;
		const stale = narinfo("Sig: nix.moq.dev-1:AAAA\nSig: nix.test-1:stale").replace(/^References: .*$/m, shuffled);
		put("nix-public-release", `${HASH_A}.narinfo`, stale);
		expect((await push("narinfo", { cache: "public-release", narinfos: [narinfo()] }, claims)).status).toBe(200);
		const sigs = [...stored().matchAll(/^Sig: (.+)$/gm)].map((match) => match[1]);
		expect(sigs).toHaveLength(2);
		expect(sigs[0]).toBe("nix.moq.dev-1:AAAA");
		expect(sigs[1]).toMatch(/^nix\.test-1:/);
		expect(sigs[1]).not.toBe("nix.test-1:stale");

		// Another reference set is another fingerprint, which the old signatures don't cover.
		put(
			"nix-public-release",
			`${HASH_A}.narinfo`,
			narinfo("Sig: nix.moq.dev-1:AAAA").replace(/^References: .*$/m, "References: "),
		);
		expect((await push("narinfo", { cache: "public-release", narinfos: [narinfo()] }, claims)).status).toBe(200);
		expect(stored()).not.toContain("nix.moq.dev-1");

		// One path with two reference sets in a batch is refused, so a kept signature can't land on the wrong one.
		const other = narinfo().replace(/^References: .*$/m, "References: ");
		expect((await push("narinfo", { cache: "public-release", narinfos: [narinfo(), other] }, claims)).status).toBe(400);
	});

	test("a storage failure partway through a push answers JSON, to send again", async () => {
		put("nix-public-ci", NAR_KEY, NAR_BODY);
		const fake = vi.mocked(globalThis.fetch).getMockImplementation();
		vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
			const request = new Request(input, init);
			if (request.method === "PUT") return new Response(null, { status: 500 });
			return fake?.(request) ?? new Response(null, { status: 500 });
		});
		const res = await push("narinfo", { cache: "public-ci", narinfos: [narinfo()] });
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ error: expect.stringContaining("send the same request again") });
	});

	test("a push without a Content-Length is refused before it is read", async () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(JSON.stringify({ cache: "public-ci", nars: [NAR_KEY] })));
				controller.close();
			},
		});
		const res = await SELF.fetch(`${CACHE}/push/upload`, {
			method: "POST",
			headers: { Authorization: `Bearer ${await oidcToken()}` },
			body,
			// @ts-expect-error: workerd takes a streamed body only half-duplex, which its types omit.
			duplex: "half",
		});
		expect(res.status).toBe(411);
	});

	test("a private repository pushes only to nix-private, signed by the private key", async () => {
		const claims = {
			repository: "moq-dev/closed",
			repository_id: String(PRIVATE_REPO),
			repository_visibility: "private",
		};
		expect((await push("upload", { cache: "public-ci", nars: [NAR_KEY] }, claims)).status).toBe(403);
		const res = await push("upload", { cache: "private", nars: [NAR_KEY] }, claims);
		expect(res.status).toBe(200);
		const { uploads } = (await res.json()) as { uploads: Record<string, { url: string }> };
		expect(new URL(uploads[NAR_KEY]?.url ?? "").pathname).toBe(`/nix-private/${NAR_KEY}`);

		put("nix-private", NAR_KEY, NAR_BODY);
		expect((await push("narinfo", { cache: "private", narinfos: [narinfo()] }, claims)).status).toBe(200);
		// A public repository may not.
		expect((await push("upload", { cache: "private", nars: [NAR_KEY] })).status).toBe(403);
	});

	test.each([
		["a pull request", { ref: "refs/pull/1/merge", event_name: "pull_request" }, 403],
		["a merge queue", { ref: "refs/heads/gh-readonly-queue/main/pr-1-abc", event_name: "merge_group" }, 403],
		["another branch", { ref: "refs/heads/feature" }, 403],
		["pull_request_target on main", { event_name: "pull_request_target" }, 403],
		["workflow_run on main", { event_name: "workflow_run" }, 403],
		["an unprotected tag", { ref: "refs/tags/v1", ref_protected: "false" }, 403],
		["a protected tag outside the release tags", { ref: "refs/tags/nightly" }, 403],
		["a tag under a release tag's name", { ref: "refs/tags/v1/x" }, 403],
		["a repository transferred to another owner", { repository_owner_id: "1" }, 403],
		["a repository without the App", { repository: "someone/else", repository_id: "999" }, 403],
		["a repository whose visibility changed", { repository_visibility: "private" }, 409],
		["another audience", { aud: "sts.amazonaws.com" }, 401],
		["another issuer", { iss: "https://example.com" }, 401],
		["an expired token", { exp: NOW / 1000 - 120 }, 401],
		["a token not valid yet", { nbf: NOW / 1000 + 120 }, 401],
	])("%s is refused", async (_, claims, status) => {
		expect((await push("upload", { cache: "public-ci", nars: [NAR_KEY] }, claims)).status).toBe(status);
	});

	describe("a tag outside v*", () => {
		// Each test's own tag, since the Worker keeps a tag's verdict for a minute and the clock stands still.
		let release = 0;
		let claims: Record<string, unknown>;
		beforeEach(() => {
			claims = { ref: `refs/tags/moq-relay-v1.2.${release++}`, event_name: "push" };
		});
		const tagRuleset = (id: number, include: string[], types: string[], extra: Record<string, unknown> = {}) => ({
			id,
			target: "tag",
			enforcement: "active",
			conditions: { ref_name: { include, exclude: [] } },
			rules: types.map((type) => ({ type })),
			bypass_actors: [],
			...extra,
		});
		const guarding = (bypass_actors: unknown = []) =>
			tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update"], { bypass_actors });
		const upload = () => push("upload", { cache: "public-release", nars: [NAR_KEY] }, claims);

		test("pushes once an active ruleset restricts creating and updating it", async () => {
			rulesets = [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update", "deletion"])];
			expect((await upload()).status).toBe(200);
			expect(githubReads).toEqual([
				"/repos/moq-dev/open/rulesets?targets=tag&includes_parents=true&per_page=100",
				"/repos/moq-dev/open/rulesets/1",
			]);
		});

		test("reads the rulesets again for each request of a guarded tag, but keeps refusing an unguarded one", async () => {
			rulesets = [guarding()];
			expect((await upload()).status).toBe(200);
			expect((await upload()).status).toBe(200);
			expect(githubReads).toHaveLength(4);
			// Loosened to let the Write role bypass it: the next request is refused.
			rulesets = [guarding([{ actor_id: 4, actor_type: "RepositoryRole" }])];
			expect((await upload()).status).toBe(403);
			expect((await upload()).status).toBe(403);
			expect(githubReads).toHaveLength(6);
		});

		test("pushes when everyone the ruleset lets bypass it is an owner, an admin or maintainer, or an App", async () => {
			// moq-dev/moq's "release tags": the Maintain role and the quest land App.
			rulesets = [
				guarding([
					{ actor_id: 2, actor_type: "RepositoryRole", bypass_mode: "always" },
					{ actor_id: 1039466, actor_type: "Integration", bypass_mode: "always" },
					{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
					{ actor_id: null, actor_type: "OrganizationAdmin", bypass_mode: "always" },
				]),
			];
			expect((await upload()).status).toBe(200);
		});

		test("pushes when two rulesets restrict creating and updating it between them", async () => {
			rulesets = [tagRuleset(1, ["~ALL"], ["creation"]), tagRuleset(2, ["refs/tags/moq-*"], ["update"])];
			expect((await upload()).status).toBe(200);
		});

		test.each([
			["only deletion is restricted", [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["deletion"])]],
			["only creation is restricted", [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "deletion"])]],
			["only update is restricted", [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["update", "deletion"])]],
			["no ruleset names it", [tagRuleset(1, ["refs/tags/moq-cli-v*"], ["creation", "update"])]],
			[
				"the ruleset excludes it",
				[
					tagRuleset(1, ["~ALL"], ["creation", "update"], {
						conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/tags/moq-relay-*"] } },
					}),
				],
			],
			[
				"the ruleset only evaluates",
				[tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update"], { enforcement: "evaluate" })],
			],
			["the Write role may bypass it", [guarding([{ actor_id: 4, actor_type: "RepositoryRole" }])]],
			["GitHub Actions may bypass it", [guarding([{ actor_id: 15368, actor_type: "Integration" }])]],
			["a deploy key may bypass it", [guarding([{ actor_id: null, actor_type: "DeployKey" }])]],
			["a team may bypass it", [guarding([{ actor_id: 7, actor_type: "Team" }])]],
			[
				"GitHub leaves out who may bypass it",
				[tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update"], { bypass_actors: undefined })],
			],
			["the ruleset is a branch one", [tagRuleset(1, ["~ALL"], ["creation", "update"], { target: "branch" })]],
			[
				"the ruleset's pattern is one this does not read",
				[tagRuleset(1, ["refs/tags/moq-relay-v[0-9]*"], ["creation", "update"])],
			],
		])("is refused when %s", async (_, given) => {
			rulesets = given;
			const res = await upload();
			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: expect.stringContaining("restricts both creating and updating"),
			});
			expect(requests).toEqual([]);
		});

		test("fails loudly when GitHub can't say which rulesets guard it", async () => {
			rulesets = [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update"])];
			for (const status of [403, 404, 500]) {
				rulesetsDown = status;
				const res = await upload();
				expect(res.status).toBe(503);
				expect(await res.json()).toEqual({
					error: "Kixel Quest could not read moq-dev/open's tag rulesets; push again.",
				});
			}
			expect(requests).toEqual([]);
		});

		test("is refused without a protection rule, before any ruleset read", async () => {
			rulesets = [tagRuleset(1, ["refs/tags/moq-relay-v*"], ["creation", "update"])];
			expect(
				(await push("upload", { cache: "public-ci", nars: [NAR_KEY] }, { ...claims, ref_protected: "false" })).status,
			).toBe(403);
			expect(githubReads).toEqual([]);
		});

		test("a v* tag and main read no rulesets", async () => {
			expect((await push("upload", { cache: "public-release", nars: [NAR_KEY] }, { ref: "refs/tags/v1" })).status).toBe(
				200,
			);
			expect((await push("upload", { cache: "public-ci", nars: [NAR_KEY] })).status).toBe(200);
			expect(githubReads).toEqual([]);
		});
	});

	test("GitHub's ref patterns match as fnmatch with `/` kept, and unread syntax says so", () => {
		expect(refMatches("refs/tags/moq-relay-v*", "refs/tags/moq-relay-v1.2.3")).toBe(true);
		expect(refMatches("refs/tags/moq-relay-v*", "refs/tags/moq-relay-v1/x")).toBe(false);
		expect(refMatches("refs/tags/v?", "refs/tags/v1")).toBe(true);
		expect(refMatches("refs/tags/v?", "refs/tags/v12")).toBe(false);
		expect(refMatches("refs/tags/c.v*", "refs/tags/cxv1")).toBe(false);
		expect(refMatches("~ALL", "refs/tags/anything/at/all")).toBe(true);
		for (const pattern of ["refs/tags/**", "refs/tags/v[0-9]", "refs/tags/{a,b}", "refs/tags/\\*", "~DEFAULT_BRANCH"]) {
			expect(refMatches(pattern, "refs/tags/v1")).toBeNull();
		}
	});

	test("a token GitHub did not sign, or no token, is refused", async () => {
		const other = (await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			false,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const forged = await SELF.fetch(`${CACHE}/push/upload`, {
			method: "POST",
			headers: { Authorization: `Bearer ${await oidcToken({}, other.privateKey)}` },
			body: JSON.stringify({ cache: "public-ci", nars: [NAR_KEY] }),
		});
		expect(forged.status).toBe(401);
		const none = await SELF.fetch(`${CACHE}/push/upload`, { method: "POST", body: "{}" });
		expect(none.status).toBe(401);
	});

	test("a malformed narinfo stores nothing", async () => {
		put("nix-public-ci", NAR_KEY, NAR_BODY);
		for (const bad of [
			narinfo("Unknown: field"),
			narinfo().replace("Compression: zstd", "Compression: xz"),
			narinfo().replace(/NarHash: .*/, "NarHash: sha256-AAAA"),
			narinfo().replace(/StorePath: .*/, "StorePath: /tmp/x"),
			narinfo().replace(/References: .*/, "References: ../escape"),
			`${narinfo()}\nNarSize: 1`,
			// The same path with other contents than the batch's first.
			narinfo().replace(/NarHash: .*/, `NarHash: sha256:1${"4".repeat(51)}`),
		]) {
			const res = await push("narinfo", { cache: "public-ci", narinfos: [narinfo(), bad] });
			expect(res.status).toBe(400);
		}
		expect(requests).toEqual([]);
	});
});
