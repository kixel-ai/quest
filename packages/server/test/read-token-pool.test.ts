import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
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

	test("round-robins across healthy Apps, discovers extra installations, and fails over per installation on exhaustion", async () => {
		let clock = NOW;
		const counts = { app1: 0, app2: 0, app3: 0, lookups2: 0, lookups3: 0 };

		const app1 = await makeApp(
			100,
			(path) => {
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

		// App 2 covers all moq-dev repos via repository_selection: "all", and selected repos on kixel-ai.
		const app2 = await makeApp(
			200,
			(path) => {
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

		// App 3 is not installed on moq-dev at all (skipped cleanly).
		const app3 = await makeApp(
			300,
			(path) => {
				if (path === "/app/installations") {
					counts.lookups3++;
					return Response.json([]);
				}
				throw new Error(`unexpected app3 ${path}`);
			},
			() => clock,
		);

		const pool = readTokenPool([{ ...app1, primary: true }, app2, app3]);

		// Round-robin alternates between App 1 and App 2 (skipping App 3 which does not cover moq-dev).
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
		// Each App minted once and cached its token.
		expect(counts.app1).toBe(1);
		expect(counts.app2).toBe(1);
		// App 2 resolved moq-dev via /app/installations (all) with zero per-repo lookups.
		expect(counts.lookups2).toBe(1);

		// A forged digest (never minted by this pool) does not cool down any installation.
		const afterForge = await pool.readToken(10, 1, clock, undefined, {
			repositoryName: "moq-dev/moq",
			exhausted: [sha256("forged")],
			resetAt: clock + 30 * 60_000,
		});
		expect(afterForge.token).toBe("a1_moq_1");

		// Exhausting App 1 on moq-dev/moq cools down App 1 across ALL moq-dev repos (same installation 10),
		// routing both moq-dev/moq and moq-dev/hang.live to App 2, while leaving App 1 active on kixel-ai (installation 11).
		const reset1 = clock + 20 * 60_000;
		const failover = await pool.readToken(10, 1, clock, undefined, {
			repositoryName: "moq-dev/moq",
			exhausted: [sha256("a1_moq_1")],
			resetAt: reset1,
		});
		expect(failover.token).toBe("a2_moq_1");
		const otherMoqRepo = await pool.readToken(10, 2, clock, undefined, { repositoryName: "moq-dev/hang.live" });
		expect(otherMoqRepo.token).toBe("a2_moq_2");
		const kixelRepo = await pool.readToken(11, 3, clock, undefined, { repositoryName: "kixel-ai/quest" });
		expect(kixelRepo.token).toBe("a1_kix_2");

		// Exhausting App 2 on moq-dev as well throws AllAppsExhaustedError with the earliest reset time (reset1).
		const reset2 = clock + 35 * 60_000;
		await expect(
			pool.readToken(10, 1, clock, undefined, {
				repositoryName: "moq-dev/moq",
				exhausted: [sha256("a1_moq_1"), sha256("a2_moq_1")],
				resetAt: reset2,
			}),
		).rejects.toMatchObject({ resetAt: reset1 });

		// Once reset1 passes, App 1 becomes eligible again and mints a fresh token (its old cached one was evicted).
		clock = reset1;
		const recovered = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		expect(recovered.token).toBe("a1_moq_3");
	});

	test("falls back to next App if an extra App returns 422 on mint for a selected repository", async () => {
		const clock = NOW;
		const app1 = await makeApp(
			100,
			() => Response.json({ token: "primary_ok", expires_at: new Date(clock + 3_600_000).toISOString() }),
			() => clock,
		);
		const app2 = await makeApp(
			200,
			(path) => {
				if (path === "/app/installations")
					return Response.json([{ id: 20, account: { login: "moq-dev" }, repository_selection: "all" }]);
				return Response.json({ message: "not installed" }, { status: 422 });
			},
			() => clock,
		);
		const pool = readTokenPool([{ ...app1, primary: true }, app2]);
		// First request hits app1, second starts at app2 -> 422 -> falls through to app1 seamlessly.
		expect((await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token).toBe("primary_ok");
		expect((await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" })).token).toBe("primary_ok");
	});

	test("clamps excessive client-reported resetAt to 65 minutes", async () => {
		let clock = NOW;
		const app1 = await makeApp(
			100,
			() => Response.json({ token: "a1", expires_at: new Date(clock + 3_600_000).toISOString() }),
			() => clock,
		);
		const pool = readTokenPool([{ ...app1, primary: true }]);
		await pool.readToken(10, 1, clock);
		const error = await pool
			.readToken(10, 1, clock, undefined, {
				exhausted: [sha256("a1")],
				resetAt: clock + 24 * 60 * 60_000,
			})
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(AllAppsExhaustedError);
		expect((error as AllAppsExhaustedError).resetAt).toBe(clock + 65 * 60_000);
		clock += 65 * 60_000;
		expect((await pool.readToken(10, 1, clock)).token).toBe("a1");
	});
});
