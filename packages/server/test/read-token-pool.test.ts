import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { githubApp } from "@kixel-ai/quest-protocol/github-app";
import { stubGlobal } from "@kixel-ai/quest-test-support/stubs";
import { github } from "../src/shared/github";
import { AllAppsExhaustedError, parseReadApps, readTokenPool } from "../src/shared/read-token-pool";
import { pem, pushApps, spent } from "./push-apps";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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
		expect((await pool.installations(10, "moq-dev/moq", clock)).candidates.map((app) => app.appId)).toEqual([100, 200]);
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
		expect((await pool.installations(10, "moq-dev/moq", clock)).candidates.map((app) => app.appId)).toEqual([100]);

		// Once reset1 passes, App 1 recovers and mints a fresh token.
		clock = reset1;
		const recovered = await pool.readToken(10, 1, clock, undefined, { repositoryName: "moq-dev/moq" });
		expect(recovered.token).toBe("a1_moq_4");
	});

	test("a rejected replacement is kept when the other configured App is uninstalled", async () => {
		let minted = 0;
		const primary = await makeApp(
			1,
			() =>
				Response.json({
					token: `token-${++minted}`,
					expires_at: new Date(NOW + 3_600_000).toISOString(),
				}),
			() => NOW,
		);
		const missing = await makeApp(
			2,
			() => Response.json([]),
			() => NOW,
		);
		const pool = readTokenPool([{ ...primary, primary: true }, missing]);
		const read = (rejected?: string) => pool.readToken(1, 7, NOW, rejected, { repositoryName: "org/repo" });
		const first = await read();
		const second = await read(sha256(first.token));
		expect(second.token).toBe("token-2");
		expect(await read(sha256(second.token))).toEqual(second);
		expect(minted).toBe(2);
	});

	for (const other of ["rate-limited", "unavailable"])
		test(`a twice-rejected replacement is served while the other covering App is ${other}`, async () => {
			const errors = spyOn(console, "error").mockImplementation(() => {});
			try {
				let down = false;
				let minted = 0;
				const primary = await makeApp(
					1,
					() => Response.json({ token: `token-${++minted}`, expires_at: new Date(NOW + 3_600_000).toISOString() }),
					() => NOW,
				);
				const extra = await makeApp(
					2,
					(path) => {
						if (path === "/app/installations")
							return Response.json([{ id: 2, account: { login: "org" }, repository_selection: "all" }]);
						if (path === "/rate_limit")
							return Response.json({ resources: { core: { remaining: 0, reset: NOW / 1000 + 600 } } });
						if (down) return new Response(null, { status: 502 });
						return Response.json({ token: "extra", expires_at: new Date(NOW + 3_600_000).toISOString() });
					},
					() => NOW,
				);
				const pool = readTokenPool([{ ...primary, primary: true }, extra]);
				const read = (rejected?: string, exhausted?: string[]) =>
					pool.readToken(1, 7, NOW, rejected && sha256(rejected), { repositoryName: "org/repo", exhausted });
				expect((await read()).token).toBe("token-1");
				if (other === "rate-limited") {
					expect((await read()).token).toBe("extra");
					await read(undefined, [sha256("extra")]);
				}
				down = true;
				expect((await read("token-1")).token).toBe("token-2");
				expect((await read("token-2")).token).toBe("token-2");
				expect(minted).toBe(2);
			} finally {
				errors.mockRestore();
			}
		});

	test("core exhaustion is confirmed after GraphQL has already cooled the installation", async () => {
		const reset = NOW / 1000 + 600;
		let core = 5000;
		const app = await makeApp(
			1,
			(path) =>
				path === "/rate_limit"
					? Response.json({
							resources: { core: { remaining: core, reset }, graphql: { remaining: 0, reset } },
						})
					: Response.json({ token: "first", expires_at: new Date(NOW + 3_600_000).toISOString() }),
			() => NOW,
		);
		const pool = readTokenPool([{ ...app, primary: true }]);
		await pool.readToken(1, 7, NOW);
		const report = () => pool.readToken(1, 7, NOW, undefined, { exhausted: [sha256("first")] });
		const candidates = async () => (await pool.installations(1, "org/repo", NOW)).candidates.length;
		await expect(report()).rejects.toBeInstanceOf(AllAppsExhaustedError);
		expect(await candidates()).toBe(1);
		core = 0;
		await expect(report()).rejects.toBeInstanceOf(AllAppsExhaustedError);
		expect(await candidates()).toBe(0);
	});

	test("core and GraphQL recover independently when both are spent", async () => {
		const core = NOW + 120_000;
		const graphql = NOW + 240_000;
		const app = await makeApp(
			1,
			(path) =>
				path === "/rate_limit"
					? Response.json({
							resources: {
								core: { remaining: 0, reset: core / 1000 },
								graphql: { remaining: 0, reset: graphql / 1000 },
							},
						})
					: Response.json({ token: "first", expires_at: new Date(NOW + 3_600_000).toISOString() }),
			() => NOW,
		);
		const pool = readTokenPool([{ ...app, primary: true }]);
		const token = await pool.readToken(1, 7, NOW);
		await expect(pool.readToken(1, 7, NOW, undefined, { exhausted: [sha256(token.token)] })).rejects.toMatchObject({
			resetAt: graphql,
		});
		expect((await pool.installations(1, "org/repo", NOW)).candidates).toHaveLength(0);
		expect((await pool.installations(1, "org/repo", core)).candidates).toHaveLength(1);
		await expect(pool.readToken(1, 7, core)).rejects.toMatchObject({ resetAt: graphql });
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

	const check = {
		installation: 1,
		repository: 7,
		repositoryName: "kixel-ai/quest",
		sender: 432854,
		fresh: true,
		now: NOW,
	};

	test("concurrent extra-App push checks share one mint, and one replacement of a rejected token", async () => {
		const senders = [11, 12, 13, 14];
		const key = pem();
		let minted = 0;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			const path = new URL(input).pathname;
			const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
			if (path === "/app/installations")
				return Response.json([{ id: 2, account: { login: "org" }, repository_selection: "all" }]);
			if (path === "/app/installations/1/access_tokens") return new Response(null, { status: 502 });
			if (path === "/app/installations/2/access_tokens")
				return Response.json({
					token: `extra-${++minted}`,
					expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				});
			const sender = Number(/^\/user\/(\d+)$/.exec(path)?.[1] ?? /\/user(\d+)\//.exec(path)?.[1]);
			// The last refusal arrives after the first ones already replaced the token.
			if (token === "extra-1") {
				if (sender === senders.at(-1)) await Bun.sleep(20);
				return new Response(null, { status: 401 });
			}
			return path.startsWith("/user/")
				? Response.json({ id: sender, login: `user${sender}` })
				: Response.json({ permission: "write", user: { id: sender } });
		});
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			const gh = await github(1, key, async () => {}, { readApps: [{ id: 2, pem: key }] });
			const answers = senders.map((sender) => gh.canPush({ ...check, repositoryName: "org/repo", sender }));
			expect(await Promise.all(answers)).toEqual(senders.map(() => true));
			expect(minted).toBe(2);
		} finally {
			errors.mockRestore();
		}
	});

	test("canPush fails over on primary REST exhaustion and cools that installation for read tokens", async () => {
		const seen: string[] = [];
		const gh = await pushApps((id, step) => {
			if (step === "login" || step === "permission") seen.push(`${id} ${step}`);
			return id === 1 && step === "login" ? spent(NOW + 25 * 60_000) : undefined;
		});
		expect(await gh.canPush(check)).toBe(true);
		expect(seen).toEqual(["1 login", "2 login", "2 permission"]);
		const minted = await gh.readToken(1, 7, NOW, undefined, { repositoryName: check.repositoryName });
		expect(minted.token).toBe("ghs_2");
	});

	test("only a confirmed installation miss can be excluded from universal exhaustion", async () => {
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			let listed = false;
			let lookups = 0;
			const gh = await pushApps((id, step) => {
				if (id === 1 && step === "login") return spent(NOW + 180_000);
				if (step === "installations" && !listed) {
					listed = true;
					return Response.json([]);
				}
				if (step === "installations") return new Response(null, { status: 502 });
				if (step === "lookup") return new Response(null, { status: ++lookups === 1 ? 502 : 404 });
			});
			const token = (now: number) => gh.readToken(1, 7, now, undefined, { repositoryName: check.repositoryName });
			// A previous list had no installation. Once stale, that absence cannot settle a failed refresh.
			await expect(gh.canPush({ ...check, now: NOW - 15 * 60_000 })).rejects.toBeInstanceOf(AllAppsExhaustedError);
			for (const now of [NOW, NOW + 1]) {
				await expect(gh.canPush({ ...check, now })).rejects.toThrow("installation lookup");
				await expect(token(now)).rejects.toThrow("installation lookup");
			}
			expect(lookups).toBe(1);
			await expect(gh.canPush({ ...check, now: NOW + 60_000 })).rejects.toBeInstanceOf(AllAppsExhaustedError);
			await expect(token(NOW + 60_000)).rejects.toBeInstanceOf(AllAppsExhaustedError);
			expect(lookups).toBe(2);
		} finally {
			errors.mockRestore();
		}
	});

	test("a malformed primary or extra App key stops setup even when other keys are valid", async () => {
		const key = pem();
		const readApps = [
			{ id: 2, pem: key },
			{ id: 3, pem: "invalid" },
		];
		await expect(github(1, "invalid")).rejects.toThrow("PEM");
		await expect(github(1, key, undefined, { readApps })).rejects.toThrow("PEM");
	});

	for (const [failure, status] of [
		["mint", 401],
		["mint", 502],
		["login", 422],
		["permission", 503],
	] as const) {
		test(`canPush skips an extra App with HTTP ${status} on ${failure} while the primary cools down`, async () => {
			const errors = spyOn(console, "error").mockImplementation(() => {});
			try {
				const seen: string[] = [];
				const gh = await pushApps(
					(id, step) => {
						seen.push(`${id} ${step}`);
						if (id === 1 && step === "login") return spent(NOW + 180_000);
						if (id === 2 && step === failure) return new Response(null, { status });
					},
					[2, 3],
				);
				expect(await gh.canPush(check)).toBe(true);
				seen.length = 0;
				expect(await gh.canPush(check)).toBe(true);
				expect(seen[0]).toBe(failure === "mint" ? "2 mint" : "2 login");
				expect(seen).toContain(`2 ${failure}`);
				expect(seen.slice(-2)).toEqual(["3 login", "3 permission"]);
				expect(errors.mock.calls.some(([message]) => String(message).includes("App 2"))).toBe(true);
			} finally {
				errors.mockRestore();
			}
		});
	}

	test("canPush skips every exhausted REST installation until its own reset", async () => {
		const seen: number[] = [];
		const gh = await pushApps((id, step) => {
			if (step !== "login") return;
			seen.push(id);
			if (seen.length <= 2) return spent(NOW + id * 180_000);
		});
		for (const now of [NOW, NOW + 179_999])
			await expect(gh.canPush({ ...check, now })).rejects.toMatchObject({ resetAt: NOW + 180_000 });
		expect(seen).toEqual([1, 2]);
		expect(await gh.canPush({ ...check, now: NOW + 180_000 })).toBe(true);
		expect(seen).toEqual([1, 2, 1]);
	});

	test("canPush fails over if a permission response breaks in transit and preserves the last mint error", async () => {
		let broken = false;
		const gh = await pushApps((id, step) => {
			if (id === 1 && step === "permission")
				return new Response(
					new ReadableStream({ start: (controller) => controller.error(new Error("connection lost")) }),
				);
			if (id === 2 && step === "mint" && broken) return new Response(null, { status: 502 });
			if (id === 2 && step === "login" && broken) return new Response(null, { status: 401 });
		});
		expect(await gh.canPush(check)).toBe(true);
		broken = true;
		await expect(gh.canPush(check)).rejects.toThrow("HTTP 502");
	});

	test("a denial or unconfirmed identity stops the check before another App can grant access", async () => {
		const seen = new Set<number>();
		let login: unknown;
		let grant: unknown;
		const gh = await pushApps((id, step) => {
			if (step !== "installations") seen.add(id);
			if (id !== 1) return;
			if (step === "login" && login) return Response.json(login);
			if (step === "permission") return Response.json(grant);
		});
		for (grant of [{ permission: "none" }, { permission: "read", user: { id: check.sender } }])
			expect(await gh.canPush(check)).toBe(false);
		for (grant of [{ permission: "write", user: { id: 42 } }, { permission: "admin" }, { permission: "unknown" }])
			await expect(gh.canPush(check)).rejects.toThrow(/collaborator|permission/);
		login = { id: 42, login: "kixelated" };
		await expect(gh.canPush(check)).rejects.toThrow("ID");
		expect([...seen]).toEqual([1]);
	});
});
