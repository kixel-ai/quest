import { describe, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
import { github } from "../src/shared/github";
import { AllAppsExhaustedError, parseReadApps, readTokenPool } from "../src/shared/read-token-pool";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function pem(): string {
	return generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs1", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	}).privateKey;
}

describe("parseReadApps", () => {
	test("parses comma-separated appId=pemPath lists and rejects malformed or duplicate IDs", () => {
		expect(parseReadApps("", 1)).toEqual([]);
		expect(parseReadApps("  ", 1)).toEqual([]);
		expect(parseReadApps("2=/run/a.pem, 3=/run/b.pem,", 1)).toEqual([
			{ id: 2, pemPath: "/run/a.pem" },
			{ id: 3, pemPath: "/run/b.pem" },
		]);
		expect(() => parseReadApps("1=/run/a.pem", 1)).toThrow(/more than once|GITHUB_APP_ID/);
		expect(() => parseReadApps("2=/run/a.pem,2=/run/b.pem", 1)).toThrow(/more than once/);
		for (const bad of ["0=/a.pem", "-1=/a.pem", "abc=/a.pem", "2=", "2", "=/a.pem"]) {
			expect(() => parseReadApps(bad, 1)).toThrow(/GITHUB_READ_APPS/);
		}
	});
});

describe("readTokenPool", () => {
	const NOW = Date.parse("2030-03-04T12:00:00Z");

	async function makeApp(
		id: number,
		handler: (path: string, init?: RequestInit) => Response | Promise<Response>,
		now: () => number,
	) {
		return {
			id,
			client: await githubApp({
				id,
				pem: pem(),
				userAgent: "quest-test",
				now,
				fetch: (async (input: string | URL | Request, init?: RequestInit) =>
					handler(new URL(String(input)).pathname, init)) as typeof fetch,
			}),
		};
	}

	test("round-robins across healthy Apps, confirms exhaustion via /rate_limit, and fails over per installation", async () => {
		let clock = NOW;
		const counts = { app1: 0, app2: 0, app3: 0, lookups2: 0, rateLimitProbes: 0 };
		const spentTokens = new Map<string, { coreRemaining: number; graphqlRemaining: number; resetSec: number }>();

		const rateLimitAnswer = (init?: RequestInit) => {
			counts.rateLimitProbes++;
			const bearer = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			const state = spentTokens.get(bearer);
			return Response.json({
				resources: {
					core: { remaining: state?.coreRemaining ?? 5000, reset: state?.resetSec ?? Math.floor(clock / 1000) + 3600 },
					graphql: {
						remaining: state?.graphqlRemaining ?? 5000,
						reset: state?.resetSec ?? Math.floor(clock / 1000) + 3600,
					},
				},
			});
		};

		const app1 = await makeApp(
			100,
			(path, init) => {
				if (path === "/rate_limit") return rateLimitAnswer(init);
				if (path === "/app/installations/10/access_tokens") {
					counts.app1++;
					return Response.json({
						token: `a1_moq_${counts.app1}`,
						expires_at: new Date(clock + 3_600_000).toISOString(),
					});
				}
				if (path === "/app/installations/11/access_tokens") {
					counts.app1++;
					return Response.json({
						token: `a1_kix_${counts.app1}`,
						expires_at: new Date(clock + 3_600_000).toISOString(),
					});
				}
				throw new Error(`unexpected app1 ${path}`);
			},
			() => clock,
		);

		const app2 = await makeApp(
			200,
			(path, init) => {
				if (path === "/rate_limit") return rateLimitAnswer(init);
				if (path === "/app/installations") {
					counts.lookups2++;
					return Response.json([
						{ id: 20, account: { login: "moq-dev" }, repository_selection: "all" },
						{ id: 21, account: { login: "kixel-ai" }, repository_selection: "selected" },
					]);
				}
				if (path === "/repos/kixel-ai/quest/installation") {
					counts.lookups2++;
					return Response.json({ id: 21 });
				}
				if (path === "/app/installations/20/access_tokens") {
					counts.app2++;
					return Response.json({
						token: `a2_moq_${counts.app2}`,
						expires_at: new Date(clock + 3_600_000).toISOString(),
					});
				}
				if (path === "/app/installations/21/access_tokens") {
					counts.app2++;
					return Response.json({
						token: `a2_kix_${counts.app2}`,
						expires_at: new Date(clock + 3_600_000).toISOString(),
					});
				}
				throw new Error(`unexpected app2 ${path}`);
			},
			() => clock,
		);

		const app3 = await makeApp(
			300,
			(path) => {
				if (path === "/app/installations") return Response.json([]);
				throw new Error(`unexpected app3 ${path}`);
			},
			() => clock,
		);

		const pool = readTokenPool([{ ...app1, primary: true }, app2, app3]);

		// Round-robin alternates evenly between App 1 and App 2 even when App 3 does not cover moq-dev.
		const first = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		const second = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		const third = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		const fourth = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		expect([first.token, second.token, third.token, fourth.token]).toEqual([
			"a1_moq_1",
			"a2_moq_1",
			"a1_moq_1",
			"a2_moq_1",
		]);
		expect(counts.app1).toBe(1);
		expect(counts.app2).toBe(1);
		expect(counts.lookups2).toBe(1);

		// A false/spoofed exhaustion claim for a healthy minted token does NOT cool down the installation or waste a mint.
		const spoofed = await pool.readToken(10, 1, clock, undefined, {
			repositoryName: "moq-dev/moq",
			exhausted: [sha256("a1_moq_1")],
		});
		expect(spoofed.token).toBe("a1_moq_1");
		expect(counts.rateLimitProbes).toBe(1);
		expect(counts.app1).toBe(1);
		// Round-robin continues cleanly across both healthy Apps.
		const nextTwo = [
			(await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token,
			(await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token,
		];
		expect(nextTwo).toEqual(["a2_moq_1", "a1_moq_1"]);

		// When GitHub's /rate_limit confirms App 1's moq-dev graphql bucket is 0, a digest from another repository is
		// ignored, while the matching repository confirms exhaustion and cools App 1 down across all moq-dev repos,
		// keeping App 1 active on kixel-ai (installation 11).
		const reset1 = clock + 20 * 60_000;
		spentTokens.set("a1_moq_1", { coreRemaining: 4800, graphqlRemaining: 0, resetSec: Math.floor(reset1 / 1000) });
		await pool.readToken(10, 2, clock, undefined, {
			repositoryName: "moq-dev/hang.live",
			exhausted: [sha256("a1_moq_1")],
		});
		expect(counts.rateLimitProbes).toBe(1);
		const failover = await pool.readToken(10, 1, clock, undefined, {
			repositoryName: "moq-dev/moq",
			exhausted: [sha256("a1_moq_1")],
		});
		expect(failover.token).toBe("a2_moq_1");
		const otherMoqRepo = await pool.readToken(10, 2, clock, undefined, { repositoryName: "moq-dev/hang.live" });
		expect(otherMoqRepo.token).toBe("a2_moq_2");
		const kixelRepo = await pool.readToken(11, 3, clock, undefined, { repositoryName: "kixel-ai/quest" });
		expect(kixelRepo.token).toBe("a1_kix_3");

		// Once App 2's moq-dev bucket is also confirmed spent, AllAppsExhaustedError carries the earliest reset (reset1).
		const reset2 = clock + 35 * 60_000;
		spentTokens.set("a2_moq_1", { coreRemaining: 0, graphqlRemaining: 5000, resetSec: Math.floor(reset2 / 1000) });
		await expect(
			pool.readToken(10, 1, clock, undefined, {
				repositoryName: "moq-dev/moq",
				exhausted: [sha256("a1_moq_1"), sha256("a2_moq_1")],
			}),
		).rejects.toMatchObject({ resetAt: reset1 });

		// Once reset1 passes, App 1 recovers and mints a fresh token.
		clock = reset1;
		const recovered = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		expect(recovered.token).toBe("a1_moq_4");
	});

	test("prefers transient mint errors over AllAppsExhaustedError and logs misconfigured extra Apps", async () => {
		const clock = NOW;
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const resetSec = Math.floor((clock + 40 * 60_000) / 1000);
			let app1Fail = false;
			const app1 = await makeApp(
				100,
				(path) => {
					if (path === "/rate_limit")
						return Response.json({
							resources: { core: { remaining: 5000, reset: resetSec }, graphql: { remaining: 5000, reset: resetSec } },
						});
					if (app1Fail) return new Response("bad gateway", { status: 502 });
					return Response.json({ token: "a1_ok", expires_at: new Date(clock + 3_600_000).toISOString() });
				},
				() => clock,
			);
			const app2 = await makeApp(
				200,
				(path) => {
					if (path === "/app/installations")
						return Response.json([{ id: 20, account: { login: "moq-dev" }, repository_selection: "all" }]);
					if (path === "/rate_limit")
						return Response.json({
							resources: { core: { remaining: 0, reset: resetSec }, graphql: { remaining: 5000, reset: resetSec } },
						});
					return Response.json({ token: "a2_spent", expires_at: new Date(clock + 3_600_000).toISOString() });
				},
				() => clock,
			);

			const pool = readTokenPool([{ ...app1, primary: true }, app2]);
			expect((await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token).toBe("a1_ok");
			expect((await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token).toBe("a2_spent");

			// Confirm App 2 is spent while App 1 hits a transient 502: must throw 502 (not AllAppsExhaustedError).
			app1Fail = true;
			const err = await pool
				.readToken(10, 1, clock, sha256("a1_ok"), {
					repositoryName: "moq-dev/moq",
					exhausted: [sha256("a2_spent")],
				})
				.catch((e: unknown) => e);
			expect(err).not.toBeInstanceOf(AllAppsExhaustedError);
			expect(String(err)).toContain("HTTP 502");
			expect(errors).toHaveBeenCalled();
		} finally {
			errors.mockRestore();
		}
	});

	test("canPush fails over to an extra covering App when the primary App's core REST quota is exhausted", async () => {
		const now = NOW;
		const resetSec = Math.floor((now + 25 * 60_000) / 1000);
		const seenPushTokens: string[] = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			const path = new URL(String(input)).pathname;
			const auth = new Headers(init?.headers).get("authorization") ?? "";
			if (path === "/app/installations") {
				return Response.json([{ id: 20, account: { login: "moq-dev" }, repository_selection: "all" }]);
			}
			if (path === "/app/installations/10/access_tokens") {
				return Response.json({ token: "ghs_primary", expires_at: new Date(now + 3_600_000).toISOString() });
			}
			if (path === "/app/installations/20/access_tokens") {
				return Response.json({ token: "ghs_backup", expires_at: new Date(now + 3_600_000).toISOString() });
			}
			if (path === "/user/432854") {
				seenPushTokens.push(auth);
				if (auth === "Bearer ghs_primary") {
					return Response.json(
						{ message: "API rate limit exceeded" },
						{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSec) } },
					);
				}
				return Response.json({ id: 432854, login: "kixelated" });
			}
			if (path === "/repositories/7/collaborators/kixelated/permission") {
				seenPushTokens.push(auth);
				return Response.json({ permission: "admin", user: { id: 432854 } });
			}
			throw new Error(`unexpected ${path}`);
		}) as typeof fetch);

		try {
			const gh = await github(100, pem(), async () => {}, { readApps: [{ id: 200, pem: pem() }] });
			const allowed = await gh.canPush({
				installation: 10,
				repository: 7,
				repositoryName: "moq-dev/moq",
				sender: 432854,
				fresh: true,
				now,
			});
			expect(allowed).toBe(true);
			expect(seenPushTokens).toEqual(["Bearer ghs_primary", "Bearer ghs_backup", "Bearer ghs_backup"]);
			// Primary installation was marked exhausted by the 403, so readToken now hands out backup directly.
			const minted = await gh.readToken(10, 7, now, undefined, { repositoryName: "moq-dev/moq" });
			expect(minted.token).toBe("ghs_backup");
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
