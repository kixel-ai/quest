import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { base64url, fromBase64 } from "@kixel-ai/quest-protocol/crypto";
import { ISSUER, OIDC_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";
import {
	parseTaskCacheEvent,
	parseTaskLookupAnswer,
	parseTaskPass,
	TASK_ANONYMOUS_LOOKUP_LIMIT,
	TASK_CACHE_EVENTS_PATH,
} from "@kixel-ai/quest-protocol/task-cache";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import worker from "../src/index";
import { lookup, network } from "../src/tasks";

const SITE = "https://kixel.quest";
const NIX = "https://nix.kixel.quest";
const R2 = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const B2 = "https://s3.us-east-005.backblazeb2.com";
const MINT =
	"https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/r2/temp-access-credentials";
const NOW = Date.parse("2030-03-04T12:00:00Z");
const KID = "oidc-test";
const OWNER_ID = env.GITHUB_OWNER_IDS["moq-dev"];

const scope = { repository: "moq-dev/open", os: "linux", arch: "x86_64" };
const unit = { task: "check", crate: null, digest: "a".repeat(64) };
const result = { task: unit.task, crate: unit.crate, seconds: 12, reports: [] };
const taskKey = `${scope.repository}/linux/x86_64/check/-/${unit.digest}.json`;
const query = { ...scope, units: [unit] };
const pass = { ...scope, visibility: "public", digest: unit.digest, result };
const STORE_PATH = "/nix/store/0c2fk2lmqz4c3gmy3zwy1fzb2gqvczhf-hello-2.12";
const HASH = STORE_PATH.slice(11, 43);
const NARINFO = `${HASH}.narinfo`;
const FILE = "0z8435id4avn01wc5c8dk4bc5z5fb0sm262lwipycy8bqsd3h7lv";
const NAR = `nar/${FILE}.nar.zst`;
const NAR_BODY = "nar-bytes";
const CHECKSUM = "mx44msYLeeZv5FQYUTVYrvzCFpkNscJ4AHYr0mIZBH0=";
const narinfo = `StorePath: ${STORE_PATH}\nURL: ${NAR}\nCompression: zstd\nFileHash: sha256:${FILE}\nFileSize: ${NAR_BODY.length}\nNarHash: sha256:1${"2".repeat(51)}\nNarSize: 120\nReferences: \n`;

const buckets: Record<string, string> = {
	"tasks-public": "TASKS_B2_PUBLIC",
	"tasks-private": "TASKS_B2_PRIVATE",
	"nix-public-release": "NIX_R2_PUBLIC_RELEASE",
	"nix-public-ci": "NIX_R2_PUBLIC_CI",
	"nix-private-kixel-ai": "NIX_R2_PRIVATE_KIXEL_AI",
	"nix-private-kixelated": "NIX_R2_PRIVATE_KIXELATED",
	"nix-private-moq-dev": "NIX_R2_PRIVATE_MOQ_DEV",
};

let keys: CryptoKeyPair;
let outbound: string[];
let copied: string[];
/** Stored objects; `modified` is the upload time R2 reports, `NOW` when unset and no `Last-Modified` when null. */
let objects: Map<string, { body: string; seconds?: string; modified?: number | null }>;
let tagRules: string[];
let minting: Record<string, unknown>[];
let cacheEvents: unknown[];
let cacheEventResponse: Response | Promise<Response>;
/**
 * Queued R2 failures, keyed by `METHOD /bucket/key`: each such request takes the next answer instead, or throws the next
 * error, until none is left.
 */
let faults: Map<string, (Response | Error)[]>;
/** The waits the Worker slept, in milliseconds, which return at once. */
let waits: number[];

async function token(claims: Record<string, unknown> = {}): Promise<string> {
	const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
	const signed = `${encode({ alg: "RS256", kid: KID })}.${encode({
		iss: ISSUER,
		aud: OIDC_AUDIENCE,
		exp: NOW / 1000 + 300,
		repository: "MOQ-Dev/Open",
		repository_id: "321",
		repository_owner_id: String(OWNER_ID),
		repository_visibility: "public",
		ref: "refs/heads/main",
		ref_protected: "true",
		event_name: "push",
		...claims,
	})}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signed));
	return `${signed}.${base64url(new Uint8Array(signature))}`;
}

function nixToken(claims: Record<string, unknown> = {}): Promise<string> {
	const workflow = `${claims.repository ?? scope.repository}/.github/workflows/nix-cache.yml@${claims.ref ?? "refs/heads/main"}`;
	return token({ workflow_ref: workflow, job_workflow_ref: workflow, ...claims });
}

async function route(url: string, init?: RequestInit): Promise<Response> {
	const ctx = createExecutionContext();
	const request = new Request(url, init) as Request<unknown, IncomingRequestCfProperties>;
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

function post(url: string, body: unknown, credential?: string, extra?: HeadersInit): Promise<Response> {
	const text = JSON.stringify(body);
	const headers = new Headers({ "Content-Type": "application/json", "Content-Length": String(text.length) });
	if (credential !== undefined) headers.set("Authorization", `Bearer ${credential}`);
	if (extra !== undefined)
		new Headers(extra).forEach((value, name) => {
			headers.set(name, value);
		});
	return route(url, { method: "POST", body: text, headers });
}

async function storage(request: Request, url: URL): Promise<Response> {
	const [, bucket = ""] = url.pathname.split("/");
	const id = buckets[bucket];
	const authorization = request.headers.get("Authorization") ?? "";
	const credential = url.searchParams.get("X-Amz-Credential") ?? /Credential=([^,]+)/.exec(authorization)?.[1];
	if (url.origin === R2) expect(credential).toContain("/auto/s3/aws4_request");
	if (id === undefined || !credential?.startsWith(`${id}_`)) return new Response(null, { status: 403 });
	// A fault keyed with a Range answers only that ranged read.
	for (const key of [
		`${request.method} ${url.pathname} ${request.headers.get("Range")}`,
		`${request.method} ${url.pathname}`,
	]) {
		const fault = faults.get(key)?.shift();
		if (fault !== undefined) {
			if (faults.get(key)?.length === 0) faults.delete(key);
			if (fault instanceof Error) throw fault;
			return fault;
		}
	}
	if (request.method === "PUT") {
		expect(credential).toContain("_WRITE/");
		const source = request.headers.get("x-amz-copy-source");
		if (source !== null) {
			expect(source).toBe(url.pathname);
			const stored = objects.get(source);
			if (stored === undefined) {
				return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
			}
			// R2 stores a copy as a new upload.
			stored.modified = NOW;
			copied.push(source);
			return new Response("<CopyObjectResult><ETag>etag</ETag></CopyObjectResult>");
		}
		if (url.pathname.endsWith(`/${NAR}`)) {
			expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-encoding;host;x-amz-checksum-sha256");
			expect(request.headers.get("Content-Encoding")).toBe("identity");
			expect(request.headers.get("x-amz-checksum-sha256")).toBe(CHECKSUM);
		}
		objects.set(url.pathname, {
			body: await request.text(),
			seconds: request.headers.get("x-amz-meta-seconds") ?? undefined,
		});
		return new Response(null);
	}
	const found = objects.get(url.pathname);
	if (found === undefined) return new Response(null, { status: 404 });
	const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("Range") ?? "");
	if (range) {
		const start = Number(range[1]);
		const end = Math.min(range[2] === "" ? Number.POSITIVE_INFINITY : Number(range[2]), found.body.length - 1);
		return new Response(found.body.slice(start, end + 1), {
			status: 206,
			headers: {
				"Content-Range": `bytes ${start}-${end}/${found.body.length}`,
				ETag: '"etag"',
				...(found.modified === null ? {} : { "Last-Modified": new Date(found.modified ?? NOW).toUTCString() }),
			},
		});
	}
	return new Response(request.method === "HEAD" ? null : found.body, {
		headers: {
			"Content-Length": String(found.body.length),
			ETag: '"etag"',
			...(found.modified === null ? {} : { "Last-Modified": new Date(found.modified ?? NOW).toUTCString() }),
			"x-amz-checksum-sha256": CHECKSUM,
			"x-amz-version-id": "version",
			...(found.seconds === undefined ? {} : { "x-amz-meta-seconds": found.seconds }),
		},
	});
}

beforeAll(async () => {
	keys = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
});

beforeEach(() => {
	outbound = [];
	copied = [];
	objects = new Map();
	tagRules = ["creation", "update"];
	minting = [];
	cacheEvents = [];
	cacheEventResponse = new Response(null, { status: 204 });
	faults = new Map();
	waits = [];
	vi.spyOn(scheduler, "wait").mockImplementation(async (ms: number) => {
		waits.push(ms);
	});
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async () => undefined,
		put: async () => {},
	} as unknown as Cache);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (request.url === SITE + TASK_CACHE_EVENTS_PATH) {
			expect(request.method).toBe("POST");
			expect(request.headers.get("Authorization")).toBe("Bearer cache-test-token");
			expect(request.redirect).toBe("manual");
			cacheEvents.push(await request.json());
			return cacheEventResponse;
		}
		outbound.push(`${request.method} ${url.origin}${url.pathname}`);
		if (request.url === `${ISSUER}/.well-known/jwks`) {
			return Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: KID }] });
		}
		if (url.origin === R2 || url.origin === B2) {
			const nix = url.pathname.startsWith("/nix-");
			expect(url.origin).toBe(nix ? R2 : B2);
			return storage(request, url);
		}
		if (url.origin === "https://api.github.com") {
			if (
				Object.values(env.GITHUB_INSTALLATION_IDS).some(
					(id) => url.pathname === `/app/installations/${id}/access_tokens`,
				)
			) {
				expect(request.headers.get("Authorization")?.split(".")).toHaveLength(3);
				expect(await request.json()).toEqual({
					repository_ids: [321],
					permissions: { administration: "write" },
				});
				return Response.json({ token: url.pathname.split("/")[3], expires_at: new Date(NOW + 3600_000).toISOString() });
			}
			const owner = url.pathname.split("/")[2] as keyof typeof env.GITHUB_INSTALLATION_IDS;
			expect(request.headers.get("Authorization")).toBe(`Bearer ${env.GITHUB_INSTALLATION_IDS[owner]}`);
			if (owner !== "kixelated" && url.pathname.endsWith("/rulesets")) return Response.json([]);
			const rule = { id: 1, target: "tag", enforcement: "active" };
			if (url.pathname === "/repos/kixelated/open/rulesets") {
				expect(url.searchParams.get("includes_parents")).toBe("true");
				return Response.json([rule]);
			}
			if (url.pathname === "/repos/kixelated/open/rulesets/1") {
				return Response.json({
					...rule,
					conditions: { ref_name: { include: ["refs/tags/release-*", "refs/tags/v*"] } },
					bypass_actors: [],
					rules: tagRules.map((type) => ({ type })),
				});
			}
		}
		if (request.url === MINT) {
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			expect(request.method).toBe("POST");
			expect(request.headers.get("Authorization")).toBe("Bearer test-mbx-token");
			minting.push(await request.json());
			const fault = faults.get(MINT)?.shift();
			if (fault instanceof Error) throw fault;
			return (
				fault ??
				Response.json({
					success: true,
					result: { accessKeyId: "id", secretAccessKey: "secret", sessionToken: "session" },
				})
			);
		}
		throw new Error(`Unexpected outbound request to ${url.origin}${url.pathname}`);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

test.each(["", B2, `${R2}/bucket`, `${R2}?query`, `${R2}.example.org`])(
	"Nix rejects an invalid R2 origin %s before signing",
	async (endpoint) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request(`${NIX}/${NARINFO}`), { ...env, NIX_R2_ENDPOINT: endpoint }, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(500);
		expect(outbound).toEqual([]);
	},
);

test.each(["wrong", null])("Nix refuses a NAR with checksum %s even at the right size", async (checksum) => {
	const headers = new Headers({
		"Content-Length": String(NAR_BODY.length),
		"Last-Modified": new Date(NOW).toUTCString(),
	});
	if (checksum !== null) headers.set("x-amz-checksum-sha256", checksum);
	faults.set(`HEAD /nix-public-ci/${NAR}`, [new Response(null, { headers })]);
	const result = await post(`${NIX}/push/narinfo`, { cache: "public-ci", narinfos: [narinfo] }, await nixToken());
	expect(result.status).toBe(409);
	expect(faults.size).toBe(0);
	expect(objects.size).toBe(0);
});

test("Nix private objects require a static credential and are never served publicly", async () => {
	objects.set(`/nix-private-moq-dev/${NARINFO}`, { body: "private narinfo" });
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	expect((await route(`${NIX}/${NARINFO}`)).status).toBe(404);
	expect(outbound.some((url) => url.includes("/nix-private"))).toBe(false);
	expect((await route(`${NIX}/private/${NARINFO}`)).status).toBe(401);
	expect((await route(`${NIX}/private/${NARINFO}`, { headers: { Authorization: "Bearer runner" } })).status).toBe(401);
	expect((await route(`${NIX}/private/${NARINFO}`, { headers: { Authorization: "Bearer kixel-reader" } })).status).toBe(
		404,
	);
	const res = await route(`${NIX}/private/${NARINFO}`, {
		headers: { Authorization: `Basic ${btoa("quest:moq-reader")}` },
	});
	expect(res.headers.get("Cache-Control")).toBe("private, no-store");
	expect(res.headers.get("X-Cache-Worker-Version")).toBe(env.VERSION.id);
	expect(await res.text()).toBe("private narinfo");
	expect(new TextDecoder().decode(await (await route(`${NIX}/${NAR}`)).arrayBuffer())).toBe(NAR_BODY);
	expect(outbound.every((url) => url.includes(R2))).toBe(true);

	// An unavailable bucket's log line names R2's reason.
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const xml = "<Error><Code>ServiceUnavailable</Code><Message>slow down</Message></Error>";
	faults.set(
		`GET /nix-public-ci/${NARINFO}`,
		[1, 2, 3].map(() => new Response(xml, { status: 503 })),
	);
	await route(`${NIX}/${NARINFO}`);
	expect(errors.mock.calls.map((call) => call[0])).toContain(
		`Nix cache read unavailable: nix-public-ci/${NARINFO} answered 503 (ServiceUnavailable: slow down)`,
	);
});

test("Nix private reads search only the token's accounts, in fixed order before the public buckets", async () => {
	const moqNarinfo = `${"1".repeat(32)}.narinfo`;
	const moqNar = `nar/${"1".repeat(52)}.nar.zst`;
	objects.set(`/nix-private-kixel-ai/${NARINFO}`, { body: "kixel narinfo" });
	objects.set(`/nix-private-kixel-ai/${NAR}`, { body: "kixel NAR" });
	objects.set(`/nix-private-moq-dev/${moqNarinfo}`, { body: "moq narinfo" });
	objects.set(`/nix-private-moq-dev/${moqNar}`, { body: "moq NAR" });
	objects.set(`/nix-public-release/${moqNarinfo}`, { body: "public narinfo" });
	const read = (key: string, credential: string, method = "GET") =>
		route(`${NIX}/private/${key}`, { method, headers: { Authorization: `Bearer ${credential}` } });
	// Both GET and HEAD should behave as if the other organization's objects did not exist.
	for (const [key, method] of [
		[NARINFO, "GET"],
		[NAR, "GET"],
		[NAR, "HEAD"],
	] as const) {
		outbound.length = 0;
		expect((await read(key, "moq-reader", method)).status).toBe(404);
		expect(outbound.every((request) => !request.includes("/nix-private-kixel-ai/"))).toBe(true);
	}
	// A dual-account reader always sees kixel-ai's copy of an overlapping path.
	objects.set(`/nix-private-moq-dev/${NARINFO}`, { body: "moq overlap" });
	for (const [key, body] of [
		[NARINFO, "kixel narinfo"],
		[NAR, "kixel NAR"],
		[moqNarinfo, "moq narinfo"],
		[moqNar, "moq NAR"],
	] as const) {
		const response = await read(key, "both-reader");
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(body);
	}
	expect(await (await read(moqNarinfo, "kixel-reader")).text()).toBe("public narinfo");
	expect(outbound.every((request) => request.includes(R2))).toBe(true);
});

/** A NAR body that breaks after its first `bytes` characters, as a reset R2 stream does. */
function breaking(body: string, bytes: number): ReadableStream<Uint8Array> {
	let pulls = 0;
	return new ReadableStream({
		pull(controller) {
			if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(body.slice(0, bytes)));
			else controller.error(new Error("stream reset"));
		},
	});
}

test("Nix answers single byte ranges of a cold R2 read with 206 or 416, and the whole object otherwise", async () => {
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	const kept: Response[] = [];
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async () => undefined,
		put: async (_: Request, response: Response) => void kept.push(response),
	} as unknown as Cache);
	const get = (headers: Record<string, string>) => route(`${NIX}/${NAR}`, { headers });

	for (const [header, start, end] of [
		["bytes=2-4", 2, 4],
		["bytes=4-", 4, 8],
		["bytes=-3", 6, 8],
		["bytes=-100", 0, 8],
		["bytes=3-100", 3, 8],
		["bytes=0-", 0, 8],
	] as const) {
		const res = await get({ Range: header });
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${NAR_BODY.length}`);
		expect(res.headers.get("Content-Length")).toBe(String(end - start + 1));
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		expect(res.headers.get("ETag")).toBe('"etag"');
		expect(await res.text()).toBe(NAR_BODY.slice(start, end + 1));
	}
	// The edge keeps only the whole object, never a slice.
	expect(kept.map((response) => response.status)).toEqual(Array(6).fill(200));
	for (const response of kept) {
		expect(response.headers.get("ETag")).toBe('"etag"');
		expect(await response.text()).toBe(NAR_BODY);
	}

	for (const header of ["bytes=9-", "bytes=-0", "bytes=100-200"]) {
		const res = await get({ Range: header });
		expect(res.status, header).toBe(416);
		expect(res.headers.get("Content-Range")).toBe(`bytes */${NAR_BODY.length}`);
	}
	expect(kept).toHaveLength(6);
	// Malformed, multi-range, and other-version If-Range requests get the whole object.
	for (const headers of <Record<string, string>[]>[
		{ Range: "bytes=0-1,3-4" },
		{ Range: "bytes=5-2" },
		{ Range: "items=0-1" },
		{ Range: "bytes=-" },
		{ Range: "bytes=2-4", "If-Range": '"other"' },
	]) {
		const res = await get(headers);
		expect(res.status).toBe(200);
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		expect(await res.text()).toBe(NAR_BODY);
	}
	expect((await get({ Range: "bytes=2-4", "If-Range": '"etag"' })).status).toBe(206);
	const head = await route(`${NIX}/${NAR}`, { method: "HEAD", headers: { Range: "bytes=2-4" } });
	expect(head.status).toBe(200);
	expect(head.headers.get("ETag")).toBe('"etag"');
	expect(head.headers.get("Accept-Ranges")).toBe("bytes");
});

test("Nix HEAD probes distinguish missing, denied and unavailable objects without opening bodies", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const probe = () => route(`${NIX}/${NAR}`, { method: "HEAD" });
	const release = `HEAD /nix-public-release/${NAR}`;
	expect((await probe()).status).toBe(404);
	expect(outbound).toEqual([`HEAD ${R2}/nix-public-release/${NAR}`, `HEAD ${R2}/nix-public-ci/${NAR}`]);
	faults.set(release, [new Response(null, { status: 502 })]);
	expect((await probe()).status).toBe(503);
	expect(errors.mock.calls.flat().join(" ")).toContain(`nix-public-release/${NAR} answered 502`);
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	faults.set(release, [new Response(null, { status: 403 })]);
	expect((await probe()).status).toBe(500);
	faults.set(release, [new Response(null, { status: 502 })]);
	const hit = await probe();
	expect(hit.status).toBe(200);
	expect(hit.body).toBeNull();
	expect(hit.headers.get("Content-Length")).toBe(String(NAR_BODY.length));
	expect(outbound.every((call) => call.startsWith("HEAD "))).toBe(true);
});

test("Nix repeat pushes parse CI narinfos and probe only headers elsewhere", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const token = await nixToken();
	const ci = `${R2}/nix-public-ci`;
	const release = `${R2}/nix-public-release`;
	const check = async (action: string) => {
		outbound.length = 0;
		return post(`${NIX}/push/${action}`, { cache: "public-ci", hashes: [HASH] }, token);
	};
	objects.set(`/nix-public-release/${NARINFO}`, { body: "release" });
	for (const action of ["missing", "refresh"]) {
		expect((await check(action)).status).toBe(200);
		expect(outbound.filter((call) => call.includes(R2))).toEqual([
			`GET ${ci}/${NARINFO}`,
			`HEAD ${release}/${NARINFO}`,
		]);
	}
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo });
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	for (const action of ["missing", "refresh"]) {
		expect((await check(action)).status).toBe(200);
		expect(outbound).toEqual([`GET ${ci}/${NARINFO}`, `HEAD ${ci}/${NAR}`]);
		faults.set(`HEAD /nix-public-ci/${NAR}`, [new Response(null, { status: 403, headers: { "cf-ray": "ray-1" } })]);
		expect((await check(action)).status).toBe(500);
		expect(errors.mock.calls.at(-1)?.[0]).toContain(`nix-public-ci answered 403 to HEAD ${NAR} (request ray-1)`);
	}
});

test("Nix resumes a broken ranged read from where it broke, up to the range's end", async () => {
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	vi.spyOn(console, "error").mockImplementation(() => {});
	const ranged = (start: number, end: number, body: ReadableStream<Uint8Array>) =>
		new Response(body, {
			status: 206,
			headers: { "Content-Range": `bytes ${start}-${end}/${NAR_BODY.length}`, ETag: '"etag"' },
		});
	faults.set(`GET /nix-public-ci/${NAR} bytes=2-6`, [ranged(2, 6, breaking(NAR_BODY.slice(2, 7), 2))]);
	faults.set(`GET /nix-public-ci/${NAR} bytes=4-6`, [ranged(4, 6, breaking(NAR_BODY.slice(4, 7), 1))]);
	const res = await route(`${NIX}/${NAR}`, { headers: { Range: "bytes=2-6" } });
	expect(res.status).toBe(206);
	expect(await res.text()).toBe(NAR_BODY.slice(2, 7));
	expect(faults.size).toBe(0);
});

test("Nix serves ranges of an authorized private read without touching the edge", async () => {
	objects.set(`/nix-private-moq-dev/${NAR}`, { body: "private NAR" });
	const put = vi.fn();
	vi.spyOn(caches, "default", "get").mockReturnValue({ match: async () => undefined, put } as unknown as Cache);
	const read = (credential: string) =>
		route(`${NIX}/private/${NAR}`, { headers: { Authorization: `Bearer ${credential}`, Range: "bytes=8-" } });
	expect((await read("runner")).status).toBe(401);
	const res = await read("moq-reader");
	expect(res.status).toBe(206);
	expect(res.headers.get("Cache-Control")).toBe("private, no-store");
	expect(res.headers.get("Content-Range")).toBe("bytes 8-10/11");
	expect(await res.text()).toBe("NAR");
	expect(put).not.toHaveBeenCalled();
});

test("Nix slices warm edge hits and refills entries kept without an ETag", async () => {
	// The Workers runtime's own Cache API, so its Range slicing is exercised rather than modeled.
	vi.spyOn(caches, "default", "get").mockRestore();
	const key = `nar/1${"3".repeat(51)}.nar.zst`;
	const body = "0123456789";
	objects.set(`/nix-public-ci/${key}`, { body });
	const edge = new Request(`${NIX}/${key}`);
	// An entry kept before the cache sent ETags is read from R2 again.
	await caches.default.put(
		edge,
		new Response("stale", {
			headers: { "Cache-Control": "public, max-age=31536000, immutable", "Content-Length": "5" },
		}),
	);
	const first = await route(`${NIX}/${key}`, { headers: { Range: "bytes=1-3" } });
	expect(await first.text()).toBe("123");
	expect(outbound).toContain(`GET ${R2}/nix-public-ci/${key}`);
	const refilled = await caches.default.match(edge);
	expect(refilled?.headers.get("ETag")).toBe('"etag"');
	expect(await refilled?.text()).toBe(body);

	outbound.length = 0;
	const hit = await route(`${NIX}/${key}`, { headers: { Range: "bytes=-4" } });
	expect(hit.status).toBe(206);
	expect(hit.headers.get("Content-Range")).toBe("bytes 6-9/10");
	expect(hit.headers.get("Content-Length")).toBe("4");
	expect(hit.headers.get("ETag")).toBe('"etag"');
	expect(hit.headers.get("Accept-Ranges")).toBe("bytes");
	expect(await hit.text()).toBe("6789");
	const whole = await route(`${NIX}/${key}`);
	expect(whole.status).toBe(200);
	expect(whole.headers.get("Accept-Ranges")).toBe("bytes");
	expect(await whole.text()).toBe(body);
	const past = await route(`${NIX}/${key}`, { headers: { Range: "bytes=10-" } });
	expect(past.status).toBe(416);
	expect(past.headers.get("Content-Range")).toBe("bytes */10");
	expect(outbound).toEqual([]);
	// The ranged answers never replaced the whole object.
	expect(await (await caches.default.match(edge))?.text()).toBe(body);
});

test("Nix verifies the owner, presigns NARs, signs narinfos, and leaves a just-uploaded pair as is on refresh", async () => {
	const upload = { cache: "public-ci", nars: [NAR] };
	const push = `${NIX}/push`;
	expect((await post(`${push}/upload`, upload, await nixToken({ repository_owner_id: "999" }))).status).toBe(403);
	expect((await post(`${push}/upload`, upload, await nixToken({ ref_protected: "false" }))).status).toBe(403);
	expect((await post(`${push}/upload`, upload, await nixToken({ repository_visibility: "private" }))).status).toBe(403);
	const answer = await post(`${push}/upload`, upload, await nixToken());
	expect(answer.status).toBe(200);
	const { uploads } = await answer.json<{
		uploads: Record<string, { url: string; headers: Record<string, string> }>;
	}>();
	const signed = uploads[NAR];
	if (signed === undefined) throw new Error("Nix returned no signed upload");
	expect(new URL(signed.url).pathname).toBe(`/nix-public-ci/${NAR}`);
	expect((await fetch(signed.url, { method: "PUT", headers: signed.headers, body: NAR_BODY })).status).toBe(200);
	expect((await post(`${push}/narinfo`, { cache: upload.cache, narinfos: [narinfo] }, await nixToken())).status).toBe(
		200,
	);
	expect(objects.get(`/nix-public-ci/${NARINFO}`)?.body).toContain("Sig: nix.test-1:");
	const refreshed = await post(`${push}/refresh`, { hashes: [HASH] }, await nixToken());
	expect(await refreshed.json()).toEqual({ hashes: { [HASH]: "refreshed" } });
	// Both were just uploaded, so the lifecycle already keeps them.
	expect(copied).toEqual([]);
});

const DAY = 24 * 60 * 60 * 1000;

test.each([
	["a 7-day-old pair whose NAR came first", NOW - 7 * DAY, NOW - 7 * DAY + 5000, []],
	["a stale NAR", NOW - 7 * DAY - 1, NOW - DAY, [NAR, NARINFO]],
	["a stale narinfo", NOW - DAY, NOW - 7 * DAY - 1, [NAR, NARINFO]],
	["a NAR with no upload time", null, NOW, [NAR, NARINFO]],
	["a narinfo with no upload time", NOW, null, [NAR, NARINFO]],
] as const)(
	"Nix refresh of %s copies the NAR, then the narinfo, only when either is over 7 days old",
	async (_, nar, info, copies) => {
		objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY, modified: nar });
		objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo, modified: info });
		const res = await post(`${NIX}/push/refresh`, { hashes: [HASH] }, await nixToken());
		expect(await res.json()).toEqual({ hashes: { [HASH]: "refreshed" } });
		expect(copied).toEqual(copies.map((key) => `/nix-public-ci/${key}`));
		for (const key of copies) expect(objects.get(`/nix-public-ci/${key}`)?.modified).toBe(NOW);
	},
);

test("Nix refresh copies a shared NAR once before all its stale narinfos", async () => {
	// Seven paths exceed the six workers, so the last one finds an already completed copy.
	const hashes = Array.from({ length: 7 }, (_, i) => String(i).repeat(32));
	const nar = `/nix-public-ci/${NAR}`;
	const infos = hashes.map((hash) => {
		const key = `/nix-public-ci/${hash}.narinfo`;
		objects.set(key, { body: narinfo.replace(HASH, hash), modified: NOW - 8 * DAY });
		return key;
	});
	const credential = await nixToken();
	const refresh = () => post(`${NIX}/push/refresh`, { hashes }, credential);
	const missing = await refresh();
	expect(missing.status).toBe(409);
	expect(await missing.json()).toMatchObject({ missing: hashes });
	expect(copied).toEqual([]);
	expect(outbound.filter((call) => call === `PUT ${R2}${nar}`)).toHaveLength(1);

	objects.set(nar, { body: NAR_BODY });
	const res = await refresh();
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ hashes: Object.fromEntries(hashes.map((hash) => [hash, "refreshed"])) });
	expect(copied[0]).toBe(nar);
	expect(copied.slice(1).sort()).toEqual(infos);
});

test("Nix refresh answers release-only paths and names paths whose CI NAR or narinfo is gone", async () => {
	const other = `${"1".repeat(32)}`;
	const gone = `${"2".repeat(32)}`;
	const push = `${NIX}/push/refresh`;
	objects.set(`/nix-public-release/${other}.narinfo`, { body: "release narinfo" });
	// A stale narinfo whose NAR the lifecycle already dropped.
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo, modified: NOW - 30 * DAY });
	const res = await post(push, { hashes: [HASH, other, gone] }, await nixToken());
	expect(res.status).toBe(409);
	expect(await res.json()).toEqual({
		error: "The cache no longer holds these paths; push them anew.",
		missing: [HASH, gone],
	});
	expect(copied).toEqual([]);
	// A fresh narinfo whose NAR is gone, which the probe finds before any copy.
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo });
	const fresh = await post(push, { hashes: [HASH] }, await nixToken());
	expect(await fresh.json()).toMatchObject({ missing: [HASH] });
	expect(copied).toEqual([]);

	const release = await post(push, { hashes: [other] }, await nixToken());
	expect(await release.json()).toEqual({ hashes: { [other]: "release" } });
});

test.each([
	["moq-dev", "private", "MOQ_DEV"],
	["kixel-ai", "internal", "KIXEL_AI"],
	["kixelated", "private", "KIXELATED"],
] as const)("Nix binds %s pushes to its bucket and signing key", async (owner, visibility, key) => {
	const own = `/nix-private-${owner}`;
	const foreign = owner === "kixel-ai" ? "/nix-private-moq-dev" : "/nix-private-kixel-ai";
	const push = `${NIX}/push`;
	const claims = { repository: `${owner}/build`, repository_visibility: visibility, ref: "refs/heads/stable" };
	const credential = await nixToken({ ...claims, repository_owner_id: String(env.GITHUB_OWNER_IDS[owner]) });
	const otherOwner = owner === "kixel-ai" ? "moq-dev" : "kixel-ai";
	const wrongOwner = await nixToken({ ...claims, repository_owner_id: String(env.GITHUB_OWNER_IDS[otherOwner]) });
	expect((await post(`${push}/upload`, { cache: "private", nars: [NAR] }, wrongOwner)).status).toBe(403);
	expect((await post(`${push}/upload`, { cache: "private-kixel-ai", nars: [NAR] }, credential)).status).toBe(400);
	objects.set(`${foreign}/${NAR}`, { body: NAR_BODY });
	objects.set(`${foreign}/${NARINFO}`, { body: narinfo.replace("NarSize: 120", "NarSize: 121") });
	const query = { cache: "private", hashes: [HASH] };
	expect(await (await post(`${push}/missing`, query, credential)).json()).toEqual({ missing: [HASH] });
	const infos = { cache: "private", narinfos: [narinfo] };
	expect((await post(`${push}/narinfo`, infos, credential)).status).toBe(409);
	const upload = await post(`${push}/upload`, { cache: "private", nars: [NAR] }, credential);
	expect(upload.status).toBe(200);
	const { uploads } = await upload.json<{
		uploads: Record<string, { url: string; headers: Record<string, string> }>;
	}>();
	const signed = uploads[NAR];
	if (signed === undefined) throw new Error("Nix returned no signed upload");
	expect(new URL(signed.url).pathname).toBe(`${own}/${NAR}`);
	expect((await fetch(signed.url, { method: "PUT", headers: signed.headers, body: NAR_BODY })).status).toBe(200);
	expect((await post(`${push}/narinfo`, infos, credential)).status).toBe(200);
	expect(await (await post(`${push}/missing`, query, credential)).json()).toEqual({ missing: [] });
	expect((await post(`${push}/refresh`, query, credential)).status).toBe(403);
	expect(
		outbound.filter((request) => request.includes("/nix-private-")).every((request) => request.includes(`${own}/`)),
	).toBe(true);

	const [name, secret] = env[`NIX_SIGNING_KEY_PRIVATE_${key}`].split(":");
	const signature = objects.get(`${own}/${NARINFO}`)?.body.match(/^Sig: (.+):(.+)$/m);
	if (!secret || !signature?.[2]) throw new Error("Missing test key or narinfo signature");
	expect(signature[1]).toBe(name);
	const publicKey = await crypto.subtle.importKey("raw", fromBase64(secret).slice(32), "Ed25519", false, ["verify"]);
	const fingerprint = `1;${STORE_PATH};sha256:1${"2".repeat(51)};120;`;
	expect(
		await crypto.subtle.verify("Ed25519", publicKey, fromBase64(signature[2]), new TextEncoder().encode(fingerprint)),
	).toBe(true);
});

test("Nix names R2's reason when it refuses a NAR check, and a resent batch stores what a failed one left", async () => {
	const narinfos = { cache: "private", narinfos: [narinfo, narinfo.replace(HASH, "1".repeat(32))] };
	const oidc = await nixToken({ repository_visibility: "private" });
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const bucket = "/nix-private-moq-dev";
	objects.set(`${bucket}/${NAR}`, { body: NAR_BODY });
	// A HEAD's 403 says nothing more; the ranged GET after it shows the object is there.
	faults.set(`HEAD ${bucket}/${NAR}`, [new Response(null, { status: 403 })]);
	expect((await post(`${NIX}/push/narinfo`, narinfos, oidc)).status).toBe(500);
	expect(errors.mock.calls.at(-1)?.[0]).toContain(
		`nix-private-moq-dev answered 403 to HEAD ${NAR}, then 206 (bytes 0-0/${NAR_BODY.length}) to a ranged GET`,
	);
	expect(objects.has(`${bucket}/${NARINFO}`)).toBe(false);

	// One narinfo stored and the other refused through every try: sending the same batch again stores both, the first unchanged.
	const xml = "<Error><Code>InternalError</Code><Message>retry</Message></Error>";
	faults.set(
		`PUT ${bucket}/${"1".repeat(32)}.narinfo`,
		[1, 2, 3].map(() => new Response(xml, { status: 500 })),
	);
	expect((await post(`${NIX}/push/narinfo`, narinfos, oidc)).status).toBe(500);
	expect(errors.mock.calls.at(-1)?.[0]).toContain("answered 500 (InternalError: retry) to PUT");
	const first = objects.get(`${bucket}/${NARINFO}`)?.body;
	expect(first).toContain("Sig: nix.test-moq-dev-1:");
	expect(objects.has(`${bucket}/${"1".repeat(32)}.narinfo`)).toBe(false);
	expect((await post(`${NIX}/push/narinfo`, narinfos, oidc)).status).toBe(200);
	expect(objects.get(`${bucket}/${NARINFO}`)?.body).toBe(first);
	expect(objects.get(`${bucket}/${"1".repeat(32)}.narinfo`)?.body).toContain("Sig: nix.test-moq-dev-1:");
});

test("Nix pushes resend R2 calls answered 429, 500, or 503 a few times, and fail naming R2's code after the last", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const xml = (code: string) => `<Error><Code>${code}</Code><Message>incident id 1</Message></Error>`;
	const fail = (key: string, ...statuses: number[]) =>
		faults.set(
			key,
			statuses.map((status) => new Response(xml(status === 503 ? "ServiceUnavailable" : "InternalError"), { status })),
		);
	const missing = async (hashes: string[]) =>
		post(`${NIX}/push/missing`, { cache: "public-ci", hashes }, await nixToken());
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo });
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });

	// Recovering within the tries: the narinfo read on the second, the NAR read on the third.
	fail(`GET /nix-public-ci/${NARINFO}`, 503);
	fail(`HEAD /nix-public-ci/${NAR}`, 429, 500);
	const recovered = await missing([HASH]);
	expect(recovered.status).toBe(200);
	expect(await recovered.json()).toEqual({ missing: [] });
	expect(faults.size).toBe(0);
	// Jittered around 250 ms, doubling for the NAR's second resend.
	expect(waits).toHaveLength(3);
	for (const ms of waits) expect(ms).toBeGreaterThanOrEqual(125);
	expect(Math.max(...waits)).toBeGreaterThanOrEqual(250);
	expect(Math.max(...waits)).toBeLessThan(750);

	// Failing every try fails the request, naming R2's code, and sends no fourth.
	waits = [];
	fail(`GET /nix-public-ci/${NARINFO}`, 500, 503, 500, 200);
	expect((await missing([HASH])).status).toBe(500);
	expect(waits).toHaveLength(2);
	expect(faults.get(`GET /nix-public-ci/${NARINFO}`)).toHaveLength(1);
	expect(errors.mock.calls.at(-1)?.[0]).toContain(
		`nix-public-ci answered 500 (InternalError: incident id 1) to GET ${NARINFO}`,
	);
	faults.clear();

	// R2 throttles repeated writes to one key for a second.
	waits = [];
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo, modified: NOW - 30 * DAY });
	fail(`PUT /nix-public-ci/${NAR}`, 429, 429);
	expect((await post(`${NIX}/push/refresh`, { hashes: [HASH] }, await nixToken())).status).toBe(200);
	expect(waits).toHaveLength(2);
	expect(waits[0]).toBeGreaterThanOrEqual(1000);
	expect(waits[1]).toBeGreaterThanOrEqual(2000);

	// A copy's 524 is not resent.
	waits = [];
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo, modified: NOW - 30 * DAY });
	faults.set(`PUT /nix-public-ci/${NAR}`, [new Response(null, { status: 524 })]);
	expect((await post(`${NIX}/push/refresh`, { hashes: [HASH] }, await nixToken())).status).toBe(500);
	expect(errors.mock.calls.at(-1)?.[0]).toContain(`nix-public-ci answered 524 to copying ${NAR} onto itself`);
	expect(faults.size).toBe(0);
	expect(waits).toEqual([]);
});

test("Nix reads resend R2's brief refusals, answering 503 only once a bucket refused every try", async () => {
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
	const refuse = (key: string, ...statuses: number[]) =>
		faults.set(
			key,
			statuses.map((status) => new Response(`<Error><Code>${status}</Code></Error>`, { status })),
		);
	const reader = { headers: { Authorization: "Bearer moq-reader" } };
	objects.set(`/nix-public-ci/${NARINFO}`, { body: narinfo });
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });

	// A hit behind a refused bucket: the release bucket recovers on its second try, then misses, and CI answers.
	refuse(`GET /nix-public-release/${NARINFO}`, 503);
	const hit = await route(`${NIX}/${NARINFO}`);
	expect(hit.status).toBe(200);
	expect(await hit.text()).toBe(narinfo);
	expect(waits).toHaveLength(1);
	expect(warnings.mock.calls.map((call) => call[0])).toEqual([
		`R2 answered 503, resending: GET ${R2}/nix-public-release/${NARINFO}`,
	]);

	// A NAR whose own bucket recovers on its third try, after a 429 and a 500.
	waits = [];
	refuse(`GET /nix-public-ci/${NAR}`, 429, 500);
	const nar = await route(`${NIX}/${NAR}`);
	expect(nar.status).toBe(200);
	expect(new TextDecoder().decode(await nar.arrayBuffer())).toBe(NAR_BODY);
	// Jittered around 250 ms, then around 500 ms.
	expect(waits).toHaveLength(2);
	expect(waits[0]).toBeGreaterThanOrEqual(125);
	expect(waits[0]).toBeLessThan(375);
	expect(waits[1]).toBeGreaterThanOrEqual(250);
	expect(waits[1]).toBeLessThan(750);

	// A miss in every bucket stays a 404 once a refused bucket recovers, which Nix keeps rather than disabling the cache.
	waits = [];
	const other = `${"1".repeat(32)}.narinfo`;
	refuse(`GET /nix-public-release/${other}`, 503, 429);
	refuse(`GET /nix-public-ci/${other}`, 500);
	expect((await route(`${NIX}/${other}`)).status).toBe(404);
	expect(waits).toHaveLength(3);

	// So does a private read whose account bucket recovers.
	refuse(`GET /nix-private-moq-dev/${other}`, 503);
	expect((await route(`${NIX}/private/${other}`, reader)).status).toBe(404);
	expect(faults.size).toBe(0);

	// Refused on every try: the bucket may hold the path, so Nix gets a 503 to retry, and no fourth try is sent.
	waits = [];
	refuse(`GET /nix-public-release/${other}`, 503, 503, 503, 200);
	const exhausted = await route(`${NIX}/${other}`);
	expect(exhausted.status).toBe(503);
	expect(exhausted.headers.get("Retry-After")).toBe("5");
	expect(waits).toHaveLength(2);
	// Bounded well inside Nix's patience: about 250 ms then 500 ms, each jittered by up to half.
	expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(1125);
	expect(faults.get(`GET /nix-public-release/${other}`)).toHaveLength(1);
	expect(errors.mock.calls.map((call) => call[0])).toContain(
		`Nix cache read unavailable: nix-public-release/${other} answered 503 (503)`,
	);
	faults.clear();

	// Neither a thrown fetch, which no status explains, nor a definite answer is sent again.
	waits = [];
	faults.set(`GET /nix-public-release/${other}`, [new TypeError("Network connection lost."), new Response(null)]);
	expect((await route(`${NIX}/${other}`)).status).toBe(503);
	refuse(`GET /nix-public-release/${other}`, 404, 200);
	expect((await route(`${NIX}/${other}`)).status).toBe(404);
	expect(faults.get(`GET /nix-public-release/${other}`)).toHaveLength(1);
	expect(waits).toEqual([]);
	faults.clear();

	// Nor is an edge fill's read, which no one waits on.
	const whole = { "Content-Length": String(NAR_BODY.length), ETag: '"etag"' };
	faults.set(`GET /nix-public-ci/${NAR}`, [
		new Response(NAR_BODY, { headers: whole }),
		new Response(null, { status: 503 }),
	]);
	expect(new TextDecoder().decode(await (await route(`${NIX}/${NAR}`)).arrayBuffer())).toBe(NAR_BODY);
	expect(faults.size).toBe(0);
	expect(waits).toEqual([]);
	expect(errors.mock.calls.at(-1)?.[0]).toContain(`Nix cache edge fill failed: ${NIX}/${NAR}: R2 answered 503`);
});

test.each([
	["stable", "public", "public-ci", "private", "nix-public-ci"],
	["stable", "private", "private", "public-ci", "nix-private-moq-dev"],
	["release", "private", "private", "public-ci", "nix-private-moq-dev"],
	["release", "internal", "private", "public-ci", "nix-private-moq-dev"],
])(
	"protected %s pushes from %s repositories use the matching Nix bucket",
	async (branch, visibility, cache, other, bucket) => {
		const url = `${NIX}/push/upload`;
		const oidc = await nixToken({ ref: `refs/heads/${branch}`, repository_visibility: visibility });
		expect((await post(url, { cache: other, nars: [NAR] }, oidc)).status).toBe(403);
		const response = await post(url, { cache, nars: [NAR] }, oidc);
		expect(response.status).toBe(200);
		const { uploads } = await response.json<{ uploads: Record<string, { url: string }> }>();
		const signed = uploads[NAR];
		if (signed === undefined) throw new Error("Nix returned no signed upload");
		expect(new URL(signed.url).pathname).toBe(`/${bucket}/${NAR}`);
	},
);

test.each(["workflow_ref", "job_workflow_ref"])("Nix requires the repository's publisher in %s", async (claim) => {
	const publisher = "moq-dev/open/.github/workflows/nix-cache.yml@refs/heads/main";
	for (const value of [
		undefined,
		[publisher],
		publisher.replace("nix-cache", "build"),
		publisher.replace("nix-cache", "Nix-Cache"),
		publisher.replace("open", "other"),
		publisher.replace("main", "Main"),
		publisher.replace("main", "stable"),
	]) {
		const oidc = await nixToken({ [claim]: value });
		const response = await post(`${NIX}/push/upload`, { cache: "public-ci", nars: [NAR] }, oidc);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: expect.stringContaining(".github/workflows/nix-cache.yml"),
		});
	}
});

const SHARED = "kixel-ai/quest/.github/workflows/nix-cache-publish.yml";
const SHA = "0123456789abcdef0123456789abcdef01234567";

test.each([
	`${SHARED}@${SHA}`,
	`${SHARED}@refs/tags/v1.2.3`,
	`${SHARED}@refs/heads/main`,
	`Kixel-AI/Quest${SHARED.slice(14)}@${SHA}`,
])("Nix accepts a job the repository's publisher runs from %s", async (job) => {
	const body = { cache: "public-ci", nars: [NAR] };
	const push = async (claims: Record<string, unknown>) =>
		(await post(`${NIX}/push/upload`, body, await nixToken({ job_workflow_ref: job, ...claims }))).status;
	expect(await push({})).toBe(200);
	// The caller's own restrictions still hold.
	expect(await push({ workflow_ref: "moq-dev/open/.github/workflows/build.yml@refs/heads/main" })).toBe(403);
	expect(await push({ workflow_ref: job })).toBe(403);
	expect(await push({ ref_protected: "false" })).toBe(403);
	expect(await push({ event_name: "pull_request_target" })).toBe(403);
});

test.each([
	`${SHARED}@refs/heads/feature`,
	`${SHARED}@refs/heads/main2`,
	`${SHARED}@refs/tags/nightly`,
	`${SHARED}@refs/tags/v`,
	`${SHARED}@refs/tags/v1/x`,
	`${SHARED}@refs/pull/1/merge`,
	`${SHARED}@${SHA.slice(1)}`,
	`${SHARED}@${SHA}0`,
	`${SHARED}@${SHA.toUpperCase()}`,
	SHARED,
	`${SHARED.replace("publish", "Publish")}@${SHA}`,
	`${SHARED.replace("nix-cache-publish", "platform")}@${SHA}`,
	`${SHARED.replace("kixel-ai", "moq-dev")}@${SHA}`,
	`${SHARED.replace("quest", "quest2")}@${SHA}`,
	`evil/${SHARED}@${SHA}`,
])("Nix refuses a job defined by %s", async (job) => {
	const oidc = await nixToken({ job_workflow_ref: job });
	const response = await post(`${NIX}/push/upload`, { cache: "public-ci", nars: [NAR] }, oidc);
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ error: expect.stringContaining("nix-cache-publish.yml") });
});

test("Nix refuses other workflows on every push route before looking up tag rules", async () => {
	const workflow = "kixelated/open/.github/workflows/build.yml@refs/tags/release-v1";
	const oidc = await token({
		repository: "kixelated/open",
		repository_owner_id: String(env.GITHUB_OWNER_IDS.kixelated),
		ref: "refs/tags/release-v1",
		workflow_ref: workflow,
		job_workflow_ref: workflow,
	});
	for (const route of ["missing", "upload", "narinfo", "refresh"]) {
		const response = await post(`${NIX}/push/${route}`, {}, oidc);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: expect.stringContaining(".github/workflows/nix-cache.yml"),
		});
	}
	expect(outbound.some((request) => request.includes("api.github.com"))).toBe(false);
});

test.each([
	["refs/heads/main", "public-ci", "public-release"],
	["refs/heads/stable", "public-ci", "public-release"],
	["refs/tags/v1", "public-release", "public-ci"],
])("public Nix writes from %s target only %s", async (ref, cache, other) => {
	const oidc = await nixToken({ ref });
	const url = `${NIX}/push/upload`;
	expect((await post(url, { cache, nars: [NAR] }, oidc)).status).toBe(200);
	expect((await post(url, { cache: other, nars: [NAR] }, oidc)).status).toBe(403);
	objects.set(`/nix-public-release/${NARINFO}`, { body: narinfo });
	const refresh = await post(`${NIX}/push/refresh`, { hashes: [HASH] }, oidc);
	expect(refresh.status).toBe(cache === "public-ci" ? 200 : 403);
});

test("Nix refuses unprotected deploy branches, untrusted events on them, a public release branch, and others", async () => {
	const url = `${NIX}/push/upload`;
	const upload = { cache: "public-ci", nars: [NAR] };
	for (const claims of [
		{ ref: "refs/heads/stable", ref_protected: "false" },
		{ ref: "refs/heads/stable", event_name: "pull_request_target" },
		{ ref: "refs/heads/release", repository_visibility: "public" },
		{ ref: "refs/heads/feature" },
	]) {
		expect((await post(url, upload, await nixToken(claims))).status).toBe(403);
	}
	const release = { ref: "refs/heads/release", repository_visibility: "private" };
	for (const claims of [{ ref_protected: "false" }, { event_name: "pull_request_target" }]) {
		const oidc = await nixToken({ ...release, ...claims });
		expect((await post(url, { cache: "private", nars: [NAR] }, oidc)).status).toBe(403);
	}
});

test.each(["refs/tags/release-v1", "refs/tags/v1"])(
	"personal Nix tag %s requires creation and update restrictions",
	async (ref) => {
		const oidc = await nixToken({
			repository: "kixelated/open",
			repository_owner_id: String(env.GITHUB_OWNER_IDS.kixelated),
			ref,
		});
		const url = `${NIX}/push/upload`;
		const upload = { cache: "public-release", nars: [NAR] };
		expect((await post(url, upload, oidc)).status).toBe(200);
		tagRules = ["deletion"];
		expect((await post(url, upload, oidc)).status).toBe(403);
		expect(outbound.filter((url) => url.endsWith("/rulesets/1"))).toHaveLength(2);
	},
);

test("mbx accepts a bodyless writer request and can narrow the actual R2 permissions", async () => {
	const url = `${SITE}/mbx/credentials`;
	const writer = await token();
	const original = await route(url, { method: "POST", headers: { Authorization: `Bearer ${writer}` } });
	expect(await original.json()).toEqual({
		mode: "read-write",
		bucket: "mbx-public",
		endpoint: R2,
		region: "auto",
		accessKeyId: "id",
		secretAccessKey: "secret",
		sessionToken: "session",
		expires: new Date(NOW + 21600_000).toISOString(),
	});
	const narrowed = await post(url, { mode: "read-only" }, writer);
	expect(await narrowed.json()).toMatchObject({ mode: "read-only" });
	const scope = { bucket: "mbx-public", parentAccessKeyId: "MBX", ttlSeconds: 21600 };
	expect(minting).toEqual([
		{ ...scope, permission: "object-read-write" },
		{ ...scope, permission: "object-read-only" },
	]);
});

test("mbx fails closed on R2 errors and incomplete credentials", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const upstream = new Response("upstream detail", { status: 403 });
	faults.set(MINT, [
		upstream,
		Response.json({ success: true, result: { accessKeyId: "id", secretAccessKey: "secret" } }),
	]);
	for (let i = 0; i < 2; i++) {
		const response = await post(`${SITE}/mbx/credentials`, {}, await token());
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: "Cache request failed." });
	}
	expect(minting).toHaveLength(2);
	expect(upstream.bodyUsed).toBe(true);
});

test("mbx refuses write requests and malformed restrictions before minting", async () => {
	const url = `${SITE}/mbx/credentials`;
	const reader = await token({ event_name: "pull_request" });
	expect((await post(url, { mode: "read-write" }, reader)).status).toBe(400);
	const writer = await token();
	for (const invalid of [null, [], { mode: false }, { mode: "readonly" }, { write: false }]) {
		expect((await post(url, invalid, writer)).status).toBe(400);
	}
	expect((await post(url, { mode: "x".repeat(2048) }, writer)).status).toBe(413);
	expect(minting).toEqual([]);
});

test("mbx and task routes refuse other methods and paths, oversized bodies, and invalid UTF-8", async () => {
	for (const path of ["/mbx/credentials", "/tasks/lookup", "/tasks/upload"]) {
		const response = await route(`${SITE}${path}`);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "Not Found" });
		const invalid = await route(`${SITE}${path}`, { method: "POST", body: new Uint8Array([0x22, 0xff, 0x22]) });
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "Not UTF-8." });
	}
	expect((await post(`${SITE}/tasks/lookup/`, query)).status).toBe(404);
	const url = `${SITE}/mbx/credentials`;
	// A stream declares no length, so only the bytes read can refuse it.
	const stream = (bytes: number) => new Response("x".repeat(bytes)).body?.pipeThrough(new TransformStream());
	for (const body of ["x".repeat(1025), stream(1025)]) {
		const over = await route(url, { method: "POST", body });
		expect(over.status).toBe(413);
		expect(over.headers.get("Cache-Control")).toBe("no-store");
		expect(await over.json()).toEqual({ error: "Over 1024 bytes." });
	}
	// At the limit the handler answers instead.
	expect((await route(url, { method: "POST", body: stream(1024) })).status).not.toBe(413);
	expect(minting).toEqual([]);
});

test("mbx and task jobs may run in another workflow", async () => {
	const workflow = "moq-dev/open/.github/workflows/build.yml@refs/heads/main";
	const oidc = await token({ workflow_ref: workflow, job_workflow_ref: workflow });
	expect((await post(`${SITE}/mbx/credentials`, {}, oidc)).status).toBe(200);
	expect((await post(`${SITE}/tasks/upload`, pass, oidc)).status).toBe(200);
	expect((await post(`${SITE}/tasks/lookup`, query, oidc)).status).toBe(200);
});

test("mbx returns scoped read or write keys for public GitHub jobs under the allowed owner ID", async () => {
	const url = `${SITE}/mbx/credentials`;
	expect((await post(url, {}, await token({ repository_owner_id: "999" }))).status).toBe(403);
	expect((await post(url, {}, await token({ repository_visibility: "internal" }))).status).toBe(403);
	expect((await post(url, {}, await token({ repository_visibility: "private" }))).status).toBe(403);
	const read = await post(url, {}, await token({ event_name: "pull_request" }));
	expect(read.headers.get("Cache-Control")).toBe("no-store");
	expect(await read.json()).toMatchObject({ bucket: "mbx-public", mode: "read-only" });
	const write = await post(url, {}, await token({ event_name: "schedule" }));
	expect(await write.json()).toMatchObject({ bucket: "mbx-public", mode: "read-write" });
	const stable = await post(url, {}, await token({ ref: "refs/heads/stable" }));
	expect(await stable.json()).toMatchObject({ bucket: "mbx-public", mode: "read-only" });
	expect(minting).toMatchObject([
		{ permission: "object-read-only" },
		{ permission: "object-read-write" },
		{ permission: "object-read-only" },
	]);
});

test("task lookup respects visibility and scopes static reads to the token's organizations", async () => {
	const lookup = `${SITE}/tasks/lookup`;
	objects.set(`/tasks-private/${taskKey}`, { body: JSON.stringify(result), seconds: "12" });
	expect(await (await post(lookup, query)).json()).toEqual({ results: [null] });
	expect(outbound).toEqual([`HEAD ${B2}/tasks-public/${taskKey}`]);
	const privateQuery = { ...query, visibility: "private" };
	for (const reader of [undefined, "kixel-reader"]) expect((await post(lookup, privateQuery, reader)).status).toBe(404);
	expect((await post(lookup, privateQuery, "runner")).status).toBe(200);
	const response = await post(lookup, privateQuery, "moq-reader");
	expect(response.status).toBe(200);
	const {
		results: [hit],
	} = parseTaskLookupAnswer(await response.json(), [unit]);
	if (hit == null) throw new Error("Private task lookup missed");
	const signed = new URL(hit.url);
	expect(signed.pathname).toBe(`/tasks-private/${taskKey}`);
	expect(signed.searchParams.get("versionId")).toBe("version");
	expect(parseTaskPass(await (await fetch(signed)).json(), unit)).toEqual(result);
	expect((await post(lookup, query, "runner")).status).toBe(400);
	expect((await post(lookup, { ...query, repository: "third-party/open" }, "runner")).status).toBe(404);
	expect((await post(lookup, { ...query, repository: "moq-dev/.." }, "moq-reader")).status).toBe(400);
	objects.set(`/tasks-public/${taskKey}`, { body: JSON.stringify(result), seconds: "12" });
	expect(await (await post(lookup, query, "kixel-reader")).json()).toMatchObject({ results: [{ seconds: 12 }] });
});

test("a mixed lookup returns while its hit and miss event is still pending", async () => {
	objects.set(`/tasks-public/${taskKey}`, { body: JSON.stringify(result), seconds: "0" });
	const missing = { ...unit, task: "build", digest: "b".repeat(64) };
	const pending = Promise.withResolvers<Response>();
	cacheEventResponse = pending.promise;
	const ctx = createExecutionContext();
	try {
		const response = await worker.fetch(
			new Request(`${SITE}/tasks/lookup`, {
				method: "POST",
				body: JSON.stringify({ ...query, units: [unit, missing] }),
			}) as Request<unknown, IncomingRequestCfProperties>,
			env,
			ctx,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ results: [{ seconds: 0 }, null] });
	} finally {
		pending.resolve(new Response(null, { status: 204 }));
		await waitOnExecutionContext(ctx);
	}
	expect(cacheEvents.map(parseTaskCacheEvent)).toEqual([
		{
			repository: scope.repository,
			authenticated: false,
			units: [
				{ task: unit.task, seconds: 0 },
				{ task: missing.task, seconds: null },
			],
		},
	]);
});

test("task lookup logs a bounded caller class alongside verified authentication", async () => {
	const logs: Record<string, unknown>[] = [];
	vi.spyOn(console, "log").mockImplementation((entry) => logs.push(entry as Record<string, unknown>));
	const lookup = `${SITE}/tasks/lookup`;
	const caller = async (
		value: string | undefined,
		credential?: string,
		body: typeof query & { visibility?: "public" | "private" } = query,
	) => {
		const headers = value === undefined ? undefined : { "X-Quest-Cache-Caller": value };
		const response = await post(lookup, body, credential, headers);
		expect(response.status).toBe(200);
	};

	await caller("gha-no-oidc");
	await caller("fallback");
	await caller("local");
	await caller(undefined);
	await caller("");
	await caller("unexpected caller value");
	await caller("x".repeat(2048));
	await caller(undefined, "moq-reader");
	await caller("local", "runner", { ...query, visibility: "public" });
	await caller("local", await token());

	expect(logs.map((entry) => entry.anonymous_caller)).toEqual([
		"gha-no-oidc",
		"fallback",
		"local",
		"none",
		"none",
		"other",
		"other",
		undefined,
		undefined,
		undefined,
	]);
	expect(logs.map((entry) => entry.auth_kind)).toEqual([
		"anonymous",
		"anonymous",
		"anonymous",
		"anonymous",
		"anonymous",
		"anonymous",
		"anonymous",
		"org",
		"runner",
		"oidc",
	]);
	for (const [index, entry] of logs.entries()) {
		expect(entry).toMatchObject({ event: "task_cache_lookup", allowed_org: true, lookups: 1, hits: 0, misses: 1 });
		expect(Object.keys(entry).sort()).toEqual(
			(index < 7
				? ["allowed_org", "anonymous_caller", "auth_kind", "event", "hits", "lookups", "misses"]
				: ["allowed_org", "auth_kind", "event", "hits", "lookups", "misses"]
			).sort(),
		);
	}
	expect(JSON.stringify(logs)).not.toContain("unexpected caller value");
	expect(JSON.stringify(logs)).not.toContain("x".repeat(2048));
});

test.each([
	["192.0.2.1", "192.0.2.1"],
	["::FFFF:192.0.2.1", "192.0.2.1"],
	["0:0:0:0:0:ffff:c000:0201", "192.0.2.1"],
	["::ffff:0:c000:201", "0:0:0:0"],
	["2001:0DB8:0001:0002::1", "2001:db8:1:2"],
	["2001:db8:1:2:3:4:5:6", "2001:db8:1:2"],
	["2001:db8:1:2::1", "2001:db8:1:2"],
	["2001::1:a:b:c:d", "2001:0:0:1"],
	["2001::2:a:b:c:d", "2001:0:0:2"],
	["2001:0:0:1:f::1", "2001:0:0:1"],
	["2001:db9::1", "2001:db9:0:0"],
	["2001:db9:0::1", "2001:db9:0:0"],
	["2001:db9:0:0:1:2:3:4", "2001:db9:0:0"],
])("the anonymous quota key for %s is %s", (ip, expected) => {
	expect(network(ip)).toBe(expected);
});

test("lookup applies per-network and global anonymous quotas, while credentials bypass both", async () => {
	// One request left per key, independent of Miniflare's minute boundary.
	const spent = new Set<string>();
	const limit = vi.fn<RateLimit["limit"]>(async ({ key }) => {
		if (spent.has(key)) return { success: false };
		spent.add(key);
		return { success: true };
	});
	const directEnv = { ...env, ANONYMOUS_LOOKUPS: { limit } };
	const direct = async (ip: string, authorization?: string) => {
		const ctx = createExecutionContext();
		const response = await lookup(directEnv, authorization, JSON.stringify(query), NOW, ctx, ip);
		await waitOnExecutionContext(ctx);
		return response;
	};

	expect((await direct("2001:db8:1:2:3:4:5:6")).status).toBe(200);
	expect(limit).toHaveBeenCalledWith({ key: "events" });
	expect(cacheEvents).toHaveLength(1);
	const denied = await direct("2001:db8:1:2::ffff");
	expect(denied.status).toBe(429);
	expect(denied.headers.get("Retry-After")).toBe("60");
	expect(outbound).toHaveLength(1);
	expect((await direct("2001:db8:1:3::1")).status).toBe(200);
	expect((await direct("192.0.2.1")).status).toBe(200);
	expect((await direct("192.0.2.1")).status).toBe(429);
	expect((await direct("192.0.2.2")).status).toBe(200);
	expect(cacheEvents).toHaveLength(1);

	limit.mockClear();
	expect((await direct("192.0.2.1", "Bearer moq-reader")).status).toBe(200);
	expect(limit).not.toHaveBeenCalled();
	expect(cacheEvents.map(parseTaskCacheEvent).map((event) => event.authenticated)).toEqual([false, true]);
});

test("the lookup route caps anonymous batches and passes caller addresses to the limiter", async () => {
	const lookup = `${SITE}/tasks/lookup`;
	const units = Array.from({ length: TASK_ANONYMOUS_LOOKUP_LIMIT + 1 }, (_, i) => ({ ...unit, task: `t${i}` }));
	expect((await post(lookup, { ...query, units })).status).toBe(429);
	expect(outbound).toEqual([]);
	expect((await post(lookup, { ...query, units }, "moq-reader")).status).toBe(200);

	const limit = vi.spyOn(env.ANONYMOUS_LOOKUPS, "limit");
	expect((await post(lookup, query, undefined, { "cf-connecting-ip": "198.51.100.1" })).status).toBe(200);
	expect(limit).toHaveBeenCalledWith({ key: "198.51.100.1" });
	expect((await post(lookup, query, undefined, { "cf-connecting-ip": "2001:db8::1" })).status).toBe(200);
	expect(limit).toHaveBeenCalledWith({ key: "2001:db8:0:0" });
});

test("failed lookups emit nothing and an ingest failure leaves the answer intact", async () => {
	const lookup = `${SITE}/tasks/lookup`;
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	expect((await post(lookup, { ...query, units: [] })).status).toBe(400);
	expect((await post(lookup, { ...query, visibility: "private" })).status).toBe(404);
	expect((await post(lookup, query, "unknown-token")).status).toBe(401);
	faults.set(`HEAD /tasks-public/${taskKey}`, [new Response(null, { status: 503 })]);
	expect((await post(lookup, query)).status).toBe(503);
	expect(cacheEvents).toEqual([]);

	cacheEventResponse = new Response(null, { status: 502 });
	expect(await (await post(lookup, query, "moq-reader")).json()).toEqual({ results: [null] });
	expect(errors.mock.calls.at(-1)?.[0]).toBe("Task cache lookup metrics failed: ingest answered HTTP 502");
	expect(cacheEvents.map(parseTaskCacheEvent)).toEqual([
		{ repository: scope.repository, authenticated: true, units: [{ task: unit.task, seconds: null }] },
	]);
});

test("task uploads require the runner or a protected OIDC job and use name-based storage", async () => {
	const upload = `${SITE}/tasks/upload`;
	const lookup = `${SITE}/tasks/lookup`;
	const publicJob = await token();
	expect((await post(upload, pass, "moq-reader")).status).toBe(403);
	expect((await post(upload, pass)).status).toBe(401);
	expect((await post(upload, pass, await token({ event_name: "pull_request_target" }))).status).toBe(403);
	expect((await post(upload, { ...pass, repository: "moq-dev/different" }, publicJob)).status).toBe(403);
	expect((await post(upload, { ...pass, visibility: "private" }, publicJob)).status).toBe(409);
	expect((await post(upload, { ...pass, repositoryId: 321 }, "runner")).status).toBe(400);
	expect(outbound.some((url) => url.startsWith("PUT "))).toBe(false);
	expect(await (await post(upload, pass, publicJob)).json()).toEqual({ stored: true });
	expect(objects.get(`/tasks-public/${taskKey}`)?.body).toBe(JSON.stringify(result));
	expect((await post(upload, { ...pass, visibility: "private" }, "runner")).status).toBe(200);
	const privateJob = await token({ repository_visibility: "private", ref: "refs/heads/nightly" });
	expect(await (await post(lookup, query, privateJob)).json()).toMatchObject({
		results: [{ url: expect.stringContaining("/tasks-private/") }],
	});
	expect(
		(await post(lookup, query, await token({ repository_visibility: "private", event_name: "pull_request" }))).status,
	).toBe(403);
});

test("bare crates and scoped packages get distinct task objects at the same digest", async () => {
	const cases = [
		[null, "-"],
		["moq-lite", "moq-lite"],
		["@moq/lite", "%40moq%2Flite"],
		["@kixel-ai/quest-core", "%40kixel-ai%2Fquest-core"],
	] as const;
	const units = cases.map(([crate]) => ({ ...unit, crate }));
	const passes = units.map(({ crate }, seconds) => ({ ...result, crate, seconds }));
	for (const result of passes)
		expect((await post(`${SITE}/tasks/upload`, { ...pass, result }, "runner")).status).toBe(200);

	const response = await post(`${SITE}/tasks/lookup`, { ...query, units });
	const { results } = parseTaskLookupAnswer(await response.json(), units);
	for (const [index, [, key]] of cases.entries()) {
		const hit = results[index];
		if (hit == null) throw new Error(`Task lookup missed ${key}`);
		const signed = new URL(hit.url);
		// S3 decodes the URL once to read the key. The unit must still be a single segment after that decode.
		expect(decodeURIComponent(signed.pathname)).toBe(
			`/tasks-public/${scope.repository}/linux/x86_64/check/${key}/${unit.digest}.json`,
		);
		expect(signed.searchParams.get("versionId")).toBe("version");
		expect(hit.seconds).toBe(index);
		expect(parseTaskPass(await (await fetch(signed)).json(), units[index]!)).toEqual(passes[index]);
	}
});

test("malformed package names are refused before reaching task storage", async () => {
	for (const crate of ["../x", "@a/b/c", "@/x", "@a/x\n", `@a/${"x".repeat(198)}`]) {
		expect((await post(`${SITE}/tasks/lookup`, { ...query, units: [{ ...unit, crate }] })).status).toBe(400);
		expect((await post(`${SITE}/tasks/upload`, { ...pass, result: { ...result, crate } }, "runner")).status).toBe(400);
	}
	expect(outbound).toEqual([]);
});

test("only a protected stable branch records and reads private task passes", async () => {
	const upload = `${SITE}/tasks/upload`;
	const lookup = `${SITE}/tasks/lookup`;
	const privatePass = { ...pass, visibility: "private" };
	const unprotected = { repository_visibility: "private", ref: "refs/heads/stable", ref_protected: "false" };
	const oidc = await token(unprotected);
	expect((await post(upload, privatePass, oidc)).status).toBe(403);
	expect((await post(lookup, query, oidc)).status).toBe(403);
	const stable = await token({ repository_visibility: "private", ref: "refs/heads/stable" });
	expect(await (await post(upload, privatePass, stable)).json()).toEqual({ stored: true });
	expect(await (await post(lookup, query, stable)).json()).toMatchObject({
		results: [{ url: expect.stringContaining(`/tasks-private/${taskKey}`) }],
	});
});

test("protected queue candidate pushes record and read private task passes", async () => {
	const upload = `${SITE}/tasks/upload`;
	const lookup = `${SITE}/tasks/lookup`;
	const privatePass = { ...pass, visibility: "private" };
	const candidate = (base: string) => `refs/heads/quest-queue/${base}/candidate`;
	for (const claims of [
		{ ref: candidate("main"), ref_protected: "false" },
		{ ref: candidate("main"), event_name: "workflow_dispatch" },
		{ ref: candidate("release") },
	]) {
		const oidc = await token({ repository_visibility: "private", ...claims });
		expect((await post(upload, privatePass, oidc)).status).toBe(403);
		expect((await post(lookup, query, oidc)).status).toBe(403);
	}
	expect(objects.has(`/tasks-private/${taskKey}`)).toBe(false);
	for (const base of ["main", "nightly", "stable"]) {
		objects.delete(`/tasks-private/${taskKey}`);
		const oidc = await token({ repository_visibility: "private", ref: candidate(base) });
		expect(await (await post(upload, privatePass, oidc)).json()).toEqual({ stored: true });
		expect(await (await post(lookup, query, oidc)).json()).toMatchObject({
			results: [{ url: expect.stringContaining(`/tasks-private/${taskKey}`) }],
		});
	}
});

test("the three cache surfaces are isolated by hostname", async () => {
	expect((await route(`${SITE}/nix-cache-info`)).status).toBe(404);
	expect((await post(`${NIX}/mbx/credentials`, {})).status).toBe(404);
	expect((await post("https://unrelated.test/tasks/lookup", query)).status).toBe(404);
	expect(outbound).toEqual([]);
});

test("Nix bounds the actual stream even when its declared size fits", async () => {
	const authorization = `Bearer ${await nixToken()}`;
	const send = (length: string | null, body: string) => {
		const headers = new Headers({ authorization });
		if (length !== null) headers.set("Content-Length", length);
		return route(`${NIX}/push/upload`, {
			method: "POST",
			headers,
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(body));
					controller.close();
				},
			}),
		});
	};
	const body = JSON.stringify({ cache: "public-ci", nars: [] });
	for (const length of ["", "-1", "1e2", "0x30"]) expect((await send(length, body)).status).toBe(413);
	expect((await send(null, body)).status).toBe(411);
	expect((await send("1", body)).status).toBe(400);
	expect((await send("1", body.padEnd(1024 * 1024 + 1))).status).toBe(413);
	expect((await send(String(1024 * 1024), body.padEnd(1024 * 1024))).status).toBe(200);
});

test("Nix rejects conflicting fingerprints before writes and stores duplicate paths once", async () => {
	const key = `/nix-public-ci/${NARINFO}`;
	objects.set(`/nix-public-ci/${NAR}`, { body: NAR_BODY });
	const credential = await nixToken();
	const push = (...narinfos: string[]) => post(`${NIX}/push/narinfo`, { cache: "public-ci", narinfos }, credential);
	objects.set(key, { body: `${narinfo}CA: invalid\n` });
	const malformed = await push(narinfo);
	expect(malformed.status).toBe(409);
	expect(await malformed.json()).toMatchObject({ conflicts: [STORE_PATH] });
	objects.set(key, { body: `${narinfo}Sig: other:original\n` });
	for (const changed of [
		narinfo.replace(STORE_PATH, `${STORE_PATH}-other`),
		narinfo.replace("References: ", `References: ${HASH}-other`),
	]) {
		expect((await push(narinfo, changed)).status).toBe(400);
		const res = await push(changed);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ conflicts: [changed.split("\n")[0]!.slice("StorePath: ".length)] });
	}
	const puts = () => outbound.filter((req) => req === `PUT ${R2}${key}`);
	expect(puts()).toEqual([]);
	expect(await (await push(narinfo, narinfo)).json()).toEqual({ written: [STORE_PATH] });
	expect(puts()).toHaveLength(1);
	expect(objects.get(key)?.body).toContain("Sig: other:original\n");
});

test("a clean short whole object resumes at its first unsent byte through transient failures", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const key = `/nix-private-moq-dev/${NAR}`;
	objects.set(key, { body: NAR_BODY });
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(NAR_BODY.slice(0, 2)));
			controller.close();
		},
	});
	faults.set(`GET ${key}`, [
		new Response(stream, { headers: { "Content-Length": String(NAR_BODY.length), ETag: '"etag"' } }),
	]);
	faults.set(`GET ${key} bytes=2-8`, [new Response(null, { status: 503 }), new Error("connection lost")]);
	const result = await route(`${NIX}/private/${NAR}`, { headers: { Authorization: "Bearer moq-reader" } });
	expect(new TextDecoder().decode(await result.arrayBuffer())).toBe(NAR_BODY);
	expect(faults.size).toBe(0);
	expect(waits).toHaveLength(3);
});

// Advance one byte per short read. Even with progress, the five resumes belong to the response as a whole.
test.each([0, 1, 2, 3, 4, 5, 6])(
	"an initial range followed by %i clean truncations respects the resume budget",
	async (cuts) => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const key = `/nix-private-moq-dev/${NAR}`;
		objects.set(key, { body: NAR_BODY });
		for (let i = 0; i < cuts; i++) {
			const at = 1 + i;
			faults.set(`GET ${key} bytes=${at}-8`, [
				new Response(NAR_BODY.slice(at, at + 1), {
					status: 206,
					headers: { ETag: '"etag"', "Content-Range": `bytes ${at}-8/9` },
				}),
			]);
		}
		const result = await route(`${NIX}/private/${NAR}`, {
			headers: { Authorization: "Bearer moq-reader", Range: "bytes=1-8" },
		});
		expect(result.status).toBe(206);
		if (cuts > 5) await expect(result.arrayBuffer()).rejects.toThrow();
		else expect(new TextDecoder().decode(await result.arrayBuffer())).toBe(NAR_BODY.slice(1));
		expect(faults.size).toBe(0);
		expect(
			errors.mock.calls.filter(([message]) => String(message).startsWith("Nix cache request failed:")),
		).toHaveLength(cuts > 5 ? 1 : 0);
		expect(waits).toHaveLength(Math.min(cuts, 5));
		for (const [i, ms] of waits.entries()) {
			expect(ms).toBeGreaterThanOrEqual(125 * 2 ** i);
			expect(ms).toBeLessThan(375 * 2 ** i);
		}
	},
);

// Exhaust the policy classes with real signed jobs. The only repository ruleset here guards
// kixelated/open's release-* and v* tags. Both organizations rely on their shared v* rule.
const refs = [
	// ref, public Nix target, private Nix allowed, trusted task events
	["heads/main", "public-ci", true, ["push", "schedule"]],
	["heads/stable", "public-ci", true, ["push", "schedule"]],
	["heads/nightly", null, false, ["push", "schedule"]],
	["heads/quest-queue/main/candidate", null, false, ["push"]],
	["heads/release", null, true, []],
	["heads/feature", null, false, []],
	["tags/v1", "public-release", true, []],
	["tags/release-1", "public-release", true, []],
	["tags/v1/sub", null, false, []],
] as const;
const accounts = [...Object.entries(env.GITHUB_OWNER_IDS), ["outsider", 123] as const];
const jobs = accounts.flatMap(([owner, id]) =>
	["public", "private", "internal"].map((visibility) => ({ owner, id, visibility })),
);

test.each(jobs)("OIDC isolation across cache surfaces for $owner ($visibility)", async ({ owner, id, visibility }) => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	const repository = `${owner}/open`;
	const admitted = owner !== "outsider";
	const shared = visibility === "public";
	for (const [name, publicTarget, privateAllowed, taskEvents] of refs) {
		for (const event of ["push", "schedule", "workflow_dispatch", "release", "pull_request_target", "workflow_run"]) {
			for (const protectedRef of [false, true]) {
				const context = `${name} ${event} protected=${protectedRef}`;
				const token = await nixToken({
					repository,
					repository_owner_id: String(id),
					repository_visibility: visibility,
					ref: `refs/${name}`,
					ref_protected: String(protectedRef),
					event_name: event,
				});
				const active = admitted && protectedRef;
				const publish =
					active &&
					!["pull_request_target", "workflow_run"].includes(event) &&
					(name !== "tags/release-1" || owner === "kixelated");
				const expected = publish && (shared ? publicTarget : privateAllowed ? "private" : null);
				for (const cache of ["public-ci", "public-release", "private"]) {
					const upload = await post(`${NIX}/push/upload`, { cache, nars: [NAR] }, token);
					expect(upload.status, context).toBe(cache === expected ? 200 : 403);
					if (upload.ok) {
						const { uploads } = await upload.json<{ uploads: Record<string, { url: string }> }>();
						const bucket = shared ? `nix-${cache}` : `nix-private-${owner}`;
						expect(new URL(uploads[NAR]!.url).pathname, context).toBe(`/${bucket}/${NAR}`);
					}
				}
				const mint = await post(`${SITE}/mbx/credentials`, {}, token);
				expect(mint.status, context).toBe(admitted && shared ? 200 : 403);
				if (mint.ok) {
					const write = active && name === "heads/main" && ["push", "schedule"].includes(event);
					expect(minting.at(-1), context).toMatchObject({
						bucket: "mbx-public",
						permission: write ? "object-read-write" : "object-read-only",
					});
				}
				const trusted = active && taskEvents.some((allowed) => allowed === event);
				for (const bucket of ["public", "private"]) {
					const mismatch = admitted && (bucket === "public") !== shared;
					const before = outbound.length;
					const read = await post(`${SITE}/tasks/lookup`, { ...query, repository, visibility: bucket }, token);
					const write = await post(`${SITE}/tasks/upload`, { ...pass, repository, visibility: bucket }, token);
					expect(read.status, context).toBe(mismatch ? 409 : admitted && (shared || trusted) ? 200 : 403);
					expect(write.status, context).toBe(mismatch ? 409 : trusted ? 200 : 403);
					const url = `${B2}/tasks-${bucket}/${repository}/linux/x86_64/check/-/${unit.digest}.json`;
					expect(outbound.slice(before), context).toEqual([
						...(read.ok ? [`HEAD ${url}`] : []),
						...(write.ok ? [`PUT ${url}`] : []),
					]);
				}
			}
		}
	}
});

test.each([undefined, "runner", "moq.reader", "kixel-reader", "both-reader"])(
	"static and anonymous cache isolation for %s",
	async (token) => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		expect((await post(`${SITE}/mbx/credentials`, {}, token)).status).toBe(401);
		for (const cache of ["public-ci", "public-release", "private"]) {
			expect((await post(`${NIX}/push/upload`, { cache, nars: [NAR] }, token)).status).toBe(401);
		}
		for (const [owner] of accounts) {
			const repository = `${owner}/open`;
			const reader =
				owner === "moq-dev"
					? token === "moq.reader" || token === "both-reader"
					: owner === "kixel-ai" && (token === "kixel-reader" || token === "both-reader");
			for (const visibility of ["private", "public"]) {
				const read = await post(`${SITE}/tasks/lookup`, { ...query, repository, visibility }, token);
				expect(read.status).toBe(
					owner !== "outsider" && (visibility === "public" || token === "runner" || reader) ? 200 : 404,
				);
				const write = await post(`${SITE}/tasks/upload`, { ...pass, repository, visibility }, token);
				expect(write.status).toBe(token === "runner" ? (owner === "outsider" ? 404 : 200) : token ? 403 : 401);
			}
		}
	},
);
