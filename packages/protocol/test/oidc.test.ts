import { beforeAll, expect, test } from "bun:test";

import { ISSUER, Refused, Unavailable, verifier } from "../src/oidc";

const NOW = Date.parse("2030-03-04T12:00:00Z");
const AUDIENCE = "test.audience";

type KeyPair = { privateKey: CryptoKey; publicKey: CryptoKey };

let key: KeyPair;
let jwk: object;

beforeAll(async () => {
	key = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as KeyPair;
	jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An Actions token whose payload is `claims` over valid defaults, signed by `signer` under `kid`. */
async function jwt(
	claims: Record<string, unknown> = {},
	{ signer = key.privateKey, kid = "k1", at = NOW }: { signer?: CryptoKey; kid?: string; at?: number } = {},
): Promise<string> {
	const signed = `${encode({ alg: "RS256", kid })}.${encode({
		iss: ISSUER,
		aud: AUDIENCE,
		exp: (at + 300_000) / 1000,
		nbf: at / 1000 - 10,
		job: "build",
		...claims,
	})}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer, new TextEncoder().encode(signed));
	return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

/** A verifier reading `kids` as GitHub's keys at a settable time, counting reads, and failing them while `down`. */
function harness(kids = ["k1"], shareFetch = false) {
	const state = { now: NOW, down: false, reads: 0, kids };
	const verify = verifier({
		shareFetch,
		audience: AUDIENCE,
		claims: (payload) => {
			if (typeof payload.job !== "string") throw new Refused("no job");
			return { job: payload.job };
		},
		now: () => state.now,
		fetch: (async (url: string | URL | Request) => {
			expect(String(url)).toBe(`${ISSUER}/.well-known/jwks`);
			state.reads++;
			if (state.down) throw new Error("connection refused");
			return Response.json({ keys: [...state.kids.map((kid) => ({ ...jwk, kid })), { kty: "EC", kid: "ec" }] });
		}) as unknown as typeof fetch,
	});
	return { state, verify };
}

test("a valid token yields the caller's claims, read once from a cached key", async () => {
	const { state, verify } = harness();
	expect(await verify(await jwt())).toEqual({ job: "build" });
	expect(await verify(await jwt({ aud: ["other", AUDIENCE], job: "lint" }))).toEqual({ job: "lint" });
	expect(state.reads).toBe(1);
});

test("refuses tokens that are malformed, mis-signed, for another audience or issuer, or out of their window", async () => {
	const { verify } = harness();
	const other = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign"],
	)) as KeyPair;
	const valid = await jwt();
	const [head, body] = valid.split(".");
	const cases: [string, string | Promise<string>, RegExp][] = [
		["not three segments", "a.b", /not a JWT/],
		["too long, though signed", jwt({ pad: "x".repeat(16 * 1024) }), /not a JWT/],
		["a header that is not JSON", `${Buffer.from("not json").toString("base64url")}.${body}.AAAA`, /not a JWT/],
		["a payload that is an array", `${head}.${encode([1])}.AAAA`, /not a JWT/],
		["a one-character signature", `${head}.${body}.a`, /not a JWT/],
		["another algorithm", `${encode({ alg: "HS256", kid: "k1" })}.${body}.AAAA`, /RS256/],
		["another signer", jwt({}, { signer: other.privateKey }), /signature does not match/],
		["another issuer", jwt({ iss: "https://example.com" }), /not issued by GitHub Actions/],
		["another audience", jwt({ aud: "kixel.quest" }), /`test\.audience` audience/],
		["an expiry past the skew", jwt({ exp: (NOW - 61_000) / 1000 }), /expired/],
		["no expiry", jwt({ exp: undefined }), /expired/],
		["a start past the skew", jwt({ nbf: (NOW + 61_000) / 1000 }), /not valid yet/],
		["claims the caller refuses", jwt({ job: 7 }), /no job/],
	];
	for (const [what, token, message] of cases) {
		const error = await verify(await token).catch((error: unknown) => error);
		expect(error, what).toBeInstanceOf(Refused);
		expect((error as Error).message, what).toMatch(message);
	}
	// Within the skew either side, a token still verifies.
	expect(await verify(await jwt({ exp: (NOW - 59_000) / 1000, nbf: (NOW + 59_000) / 1000 }))).toEqual({
		job: "build",
	});
});

test("keeps GitHub's cached keys through a failed read and reads again for a new key at most once a minute", async () => {
	const { state, verify } = harness();
	const at = (kid = "k1") => jwt({}, { kid, at: state.now });
	expect(await verify(await at())).toEqual({ job: "build" });
	// Past the keys' hour with GitHub down, the cached key still verifies, and the next read waits a minute.
	state.now += 60 * 60 * 1000;
	state.down = true;
	expect(await verify(await at())).toEqual({ job: "build" });
	expect(await verify(await at())).toEqual({ job: "build" });
	expect(state.reads).toBe(2);
	// A key GitHub rotated in is read once the minute passes, and refused only once a read lacks it.
	state.down = false;
	state.kids = ["k1", "k2"];
	state.now += 60 * 1000;
	expect(await verify(await at("k2"))).toEqual({ job: "build" });
	expect(state.reads).toBe(3);
	state.now += 60 * 1000;
	await expect(verify(await at("k3"))).rejects.toBeInstanceOf(Refused);
	// Refusals cannot move the refresh deadline forward.
	state.now += 59_999;
	await expect(verify(await at("k4"))).rejects.toBeInstanceOf(Refused);
	expect(state.reads).toBe(4);
	state.kids = ["k3"];
	state.now++;
	expect(await verify(await at("k3"))).toEqual({ job: "build" });
	await expect(verify(await at("k1"))).rejects.toBeInstanceOf(Refused);
	expect(state.reads).toBe(5);
});

test("a verifier that never read GitHub's keys answers retry-later while GitHub is down", async () => {
	const { state, verify } = harness();
	state.down = true;
	await expect(verify(await jwt())).rejects.toBeInstanceOf(Unavailable);
	await expect(verify(await jwt())).rejects.toBeInstanceOf(Unavailable);
	expect(state.reads).toBe(1);
	state.now += 60 * 1000;
	state.down = false;
	expect(await verify(await jwt({}, { at: state.now }))).toEqual({ job: "build" });
});

test("concurrent requests on a cold verifier each read GitHub's keys until one read settles", async () => {
	const { state, verify } = harness();
	const tokens = await Promise.all([jwt(), jwt({ job: "lint" }), jwt({ job: "test" })]);
	expect(await Promise.all(tokens.map((token) => verify(token)))).toEqual([
		{ job: "build" },
		{ job: "lint" },
		{ job: "test" },
	]);
	expect(state.reads).toBe(3);
	// Once a read settled, an unknown key waits out the minute rather than reading again.
	await expect(verify(await jwt({}, { kid: "k9" }))).rejects.toBeInstanceOf(Refused);
	expect(state.reads).toBe(3);
});

test("server requests coalesce cold reads, failed refreshes and rotations, then check their own key", async () => {
	const { state, verify } = harness(["k1"], true);
	const [valid, next] = await Promise.all([jwt(), jwt({}, { kid: "k2" })]);
	const check = () => Promise.all([valid!, next!].map((token) => verify(token).catch((e: unknown) => e)));
	expect(await check()).toEqual([{ job: "build" }, expect.any(Refused)]);
	expect(state.reads).toBe(1);
	state.now += 60_000;
	state.down = true;
	await expect(Promise.all([next!, next!].map(verify))).rejects.toBeInstanceOf(Unavailable);
	expect(state.reads).toBe(2);
	expect(await check()).toEqual([{ job: "build" }, expect.any(Unavailable)]);
	state.now += 60_000;
	state.down = false;
	state.kids.push("k2");
	expect(await Promise.all([next!, next!].map(verify))).toEqual([{ job: "build" }, { job: "build" }]);
	expect(state.reads).toBe(3);
});

test("mixed key sets skip malformed entries and keys intended for other uses", async () => {
	const keys = [
		null,
		{},
		{ kty: "RSA", kid: "bad" },
		{ ...jwk, kid: "bad", n: "!" },
		{ ...jwk, kid: "enc", use: "enc" },
		{ ...jwk, kid: "other", alg: "RS512" },
		{ ...jwk, kid: "sign", key_ops: ["sign"] },
		{ ...jwk, kid: "k1", use: "sig" },
	];
	const verify = verifier({
		audience: AUDIENCE,
		claims: (payload) => payload.job,
		now: () => NOW,
		fetch: (async () => Response.json({ keys })) as unknown as typeof fetch,
	});
	expect(await verify(await jwt())).toBe("build");
	for (const kid of ["bad", "enc", "other", "sign"])
		await expect(verify(await jwt({}, { kid }))).rejects.toBeInstanceOf(Refused);
});

test("another issuer's tokens verify against its own key set, and its outage names it", async () => {
	const issuer = "https://team.example.com";
	const jwks = `${issuer}/certs`;
	let status = 503;
	let cancelled = false;
	const reads: string[] = [];
	const state = { now: NOW };
	const verify = verifier({
		issuer,
		jwks,
		audience: AUDIENCE,
		claims: (payload) => payload.job,
		now: () => state.now,
		fetch: (async (url: string | URL | Request) => {
			reads.push(String(url));
			if (status === 503)
				return new Response(
					new ReadableStream({
						cancel() {
							cancelled = true;
						},
					}),
					{ status },
				);
			return Response.json({ keys: [{ ...jwk, kid: "k1" }] }, { status });
		}) as unknown as typeof fetch,
	});
	const failure = async (token: string) => (await verify(token).catch((error: unknown) => error)) as Error;

	const down = await failure(await jwt({ iss: issuer }));
	expect(down).toBeInstanceOf(Unavailable);
	expect(cancelled).toBe(true);
	expect(down.message).toBe(`reading ${issuer}'s OIDC keys failed`);
	expect((down.cause as Error).message).toBe(`${issuer}'s OIDC keys answered HTTP 503`);

	status = 200;
	state.now += 60 * 1000;
	expect(await verify(await jwt({ iss: issuer }))).toBe("build");
	expect(reads).toEqual([jwks, jwks]);
	const github = await failure(await jwt());
	expect(github).toBeInstanceOf(Refused);
	expect(github.message).toBe(`not issued by ${issuer}`);
});

test("a key set without a key list is an outage, not a refusal", async () => {
	const verify = verifier({
		audience: AUDIENCE,
		claims: () => null,
		now: () => NOW,
		fetch: (async () => Response.json({})) as unknown as typeof fetch,
	});
	await expect(verify(await jwt())).rejects.toBeInstanceOf(Unavailable);
});
