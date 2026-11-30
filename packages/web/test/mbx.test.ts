import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { base64url } from "../src/crypto";
import { AUDIENCE, ISSUER } from "../src/oidc";

// The mbx cache's key exchange against a fake B2 key API and a fake GitHub OIDC issuer.

const NOW = Date.parse("2030-03-04T12:00:00Z");
const PUBLIC_REPO = 500;
const PRIVATE_REPO = 501;
/** A public repository whose installation the account table does not allow. */
const STRAY_REPO = 502;
/** moq-dev's account id, which the migrations allow. */
const MOQ_DEV = 248218914;
const API = "https://api005.backblazeb2.test";
const BUCKET_ID = "b3c56c69a44d1deda12c0a18";

/** Each `b2_create_key` body, and how many times the minting key authorized. */
let minted: Record<string, unknown>[];
let authorizations: number;
/** What `b2_create_key` answers instead of a key, if set. */
let refusal: Response | null;

let signing: CryptoKeyPair;
const KID = "mbx-kid";

/** A GitHub Actions OIDC token for `claims`, over the defaults of a public repository's push to main. */
async function oidcToken(claims: Record<string, unknown> = {}): Promise<string> {
	const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
	const head = encode({ alg: "RS256", kid: KID, typ: "JWT" });
	const body = encode({
		iss: ISSUER,
		aud: AUDIENCE,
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
	const sig = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signing.privateKey,
		new TextEncoder().encode(`${head}.${body}`),
	);
	return `${head}.${body}.${base64url(new Uint8Array(sig))}`;
}

const ask = async (claims?: Record<string, unknown>) =>
	SELF.fetch("https://kixel.quest/mbx/credentials", {
		method: "POST",
		headers: { Authorization: `Bearer ${await oidcToken(claims)}` },
	});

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
			(50, 'moq-dev', ${MOQ_DEV}, 0), (51, 'stranger', 999, 0)`,
		),
		env.DB.prepare(
			`INSERT INTO repositories (id, installation_id, owner, name, default_branch, private) VALUES
			(${PUBLIC_REPO}, 50, 'moq-dev', 'open', 'main', 0), (${PRIVATE_REPO}, 50, 'moq-dev', 'closed', 'main', 1),
			(${STRAY_REPO}, 51, 'stranger', 'open', 'main', 0)`,
		),
	]);
});

beforeEach(() => {
	minted = [];
	authorizations = 0;
	refusal = null;
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);
		if (request.url === `${ISSUER}/.well-known/jwks`) {
			const jwk = await crypto.subtle.exportKey("jwk", signing.publicKey);
			return Response.json({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] });
		}
		if (request.url === "https://api.backblazeb2.com/b2api/v4/b2_authorize_account") {
			if (request.headers.get("Authorization") !== `Basic ${btoa("MINT:MINT_SECRET")}`)
				return new Response(null, { status: 401 });
			authorizations++;
			return Response.json({
				accountId: "account",
				authorizationToken: "session",
				apiInfo: { storageApi: { apiUrl: API } },
			});
		}
		if (request.url === `${API}/b2api/v4/b2_create_key`) {
			if (request.headers.get("Authorization") !== "session") return new Response(null, { status: 401 });
			if (refusal !== null) return refusal;
			const body = (await request.json()) as Record<string, unknown>;
			minted.push(body);
			return Response.json({
				applicationKeyId: `id-${minted.length}`,
				applicationKey: `secret-${minted.length}`,
				expirationTimestamp: Date.now() + (body.validDurationInSeconds as number) * 1000,
			});
		}
		throw new Error(`unexpected fetch ${request.url}`);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("a public repository's protected main gets a read+write key scoped to mbx-public that expires", async () => {
	let first: number | undefined;
	for (const event of ["push", "schedule"]) {
		const res = await ask({ event_name: event });
		first ??= authorizations;
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({
			bucket: "mbx-public",
			endpoint: "https://s3.us-east-005.backblazeb2.com",
			region: "us-east-005",
			mode: "read-write",
			accessKeyId: `id-${minted.length}`,
			secretAccessKey: `secret-${minted.length}`,
			expires: "2030-03-04T18:00:00.000Z",
		});
	}
	expect(minted).toHaveLength(2);
	expect(minted[0]).toEqual({
		accountId: "account",
		keyName: `mbx-${PUBLIC_REPO}-rw`,
		capabilities: ["listBuckets", "listFiles", "readFiles", "writeFiles"],
		bucketIds: [BUCKET_ID],
		validDurationInSeconds: 6 * 60 * 60,
	});
	// One authorization serves every key the isolate mints: the first mint's, or an earlier one still cached.
	expect(authorizations).toBe(first);
});

test("any other ref or event of a public repository gets a read-only key", async () => {
	const others = [
		{ ref: "refs/pull/7/merge", ref_protected: "false", event_name: "pull_request" },
		{ ref: "refs/heads/gh-readonly-queue/main/pr-7-abc", ref_protected: "false", event_name: "merge_group" },
		{ event_name: "pull_request_target" },
		{ event_name: "workflow_run" },
		{ event_name: "workflow_dispatch" },
		{ ref_protected: "false" },
		{ ref: "refs/heads/feature", ref_protected: "false" },
		{ ref: "refs/tags/v1.0.0" },
	];
	for (const claims of others) {
		const res = await ask(claims);
		expect(res.status, JSON.stringify(claims)).toBe(200);
		expect(((await res.json()) as { mode: string }).mode).toBe("read-only");
	}
	expect(minted).toHaveLength(others.length);
	for (const body of minted) {
		expect(body.keyName).toBe(`mbx-${PUBLIC_REPO}-ro`);
		expect(body.capabilities).toEqual(["listBuckets", "listFiles", "readFiles"]);
		expect(body.bucketIds).toEqual([BUCKET_ID]);
	}
});

test("private, uninstalled, mismatched, and foreign-audience tokens get nothing", async () => {
	const refused: [Record<string, unknown>, number][] = [
		[{ repository_id: String(PRIVATE_REPO), repository_visibility: "private" }, 403],
		[{ repository_visibility: "internal" }, 403],
		// GitHub says public, while Kixel Quest still has it private.
		[{ repository_id: String(PRIVATE_REPO) }, 409],
		[{ repository_id: "999999" }, 403],
		// The installation exists, but not under an account the migrations allow.
		[{ repository_id: String(STRAY_REPO), repository_owner_id: "999" }, 403],
		// Transferred: the id is known but the owner is another account now.
		[{ repository_owner_id: "12345" }, 403],
		[{ aud: "sts.amazonaws.com" }, 401],
		[{ exp: NOW / 1000 - 3600 }, 401],
	];
	for (const [claims, status] of refused) {
		const res = await ask(claims);
		expect(res.status, JSON.stringify(claims)).toBe(status);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
	}
	const missing = await SELF.fetch("https://kixel.quest/mbx/credentials", { method: "POST" });
	expect(missing.status).toBe(401);
	// A signature of one character, which no base64 decodes, is refused rather than failing the request.
	const [head, body] = (await oidcToken()).split(".");
	const malformed = await SELF.fetch("https://kixel.quest/mbx/credentials", {
		method: "POST",
		headers: { Authorization: `Bearer ${head}.${body}.A` },
	});
	expect(malformed.status).toBe(401);
	expect(minted).toEqual([]);
});

test("a key B2 refuses to mint fails the request without a key, and the next one authorizes anew", async () => {
	expect((await ask()).status).toBe(200);
	const before = authorizations;
	refusal = Response.json({ code: "expired_auth_token", status: 401 }, { status: 401 });
	const res = await ask();
	expect(res.status).toBe(500);
	expect(await res.text()).not.toContain("secret");
	refusal = null;
	expect((await ask()).status).toBe(200);
	expect(authorizations).toBe(before + 1);

	// A failure other than the session's keeps it.
	refusal = new Response(null, { status: 503 });
	expect((await ask()).status).toBe(500);
	refusal = null;
	expect((await ask()).status).toBe(200);
	expect(authorizations).toBe(before + 1);
});
