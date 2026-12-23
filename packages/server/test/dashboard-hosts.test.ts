import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import golden from "@kixel-ai/quest-protocol/test/host.json";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { jwtVerify } from "jose";
import { dashboard } from "../dashboards/server";
import { decode, measurements } from "../dashboards/ui/live";
import { recorder } from "../src/host-history";
import { sharedClickHouse } from "./clickhouse";

test("Access scopes both historical reads and renewable browser grants, even on shared fleet hits", async () => {
	const { db, reader } = await sharedClickHouse();
	const history = recorder(db, ["build", "other"], 60000);
	history.observe("build", golden);
	history.observe("other", { ...golden, scope: "hosts/other" });
	await history.close();
	const key = join(tempDir(), "viewer.jwk");
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const k = Buffer.from(bytes).toString("base64url");
	writeFileSync(key, JSON.stringify({ kid: "viewer", kty: "oct", alg: "HS256", k }), { mode: 0o600 });
	const setting = JSON.stringify({
		relay: "https://relay.example/project",
		key,
		viewers: { alice: ["build", "missing"], bob: ["other"] },
	});
	const now = Date.now();
	const site = dashboard(
		async (r) => r.headers.get("test"),
		reader,
		{ expectedHosts: [], staleMinutes: 120, redelivery: () => ({ status: "unconfigured" }) },
		() => now,
		setting,
	);
	const get = (path: string, email = "alice") =>
		site(new Request(`http://dashboard/${path}`, { headers: { test: email } }));
	for (const path of ["live.js", "dashboard/hosts", "dashboard/grant?host=build"])
		expect((await get(path, "")).status).toBe(401);
	for (const query of ["", "?host=other", "?host=build&host=other", "?host=build&host=build"])
		expect((await get(`dashboard/grant${query}`)).status).toBe(403);
	const grant = await get("dashboard/grant?host=build");
	expect(grant.headers.get("cache-control")).toContain("no-store");
	const { token, expires } = (await grant.json()) as {
		token: string;
		expires: number;
	};
	const { payload } = await jwtVerify(token, bytes);
	expect(payload).toEqual({
		root: "project",
		subscribe: ["hosts/build"],
		exp: Math.floor(now / 1000) + 300,
		jti: expect.any(String),
	});
	expect(expires).toBe(Number(payload.exp) * 1000);
	expect((await get("")).headers.get("content-security-policy")).toContain("connect-src 'self' wss://relay.example;");
	const bundle = await get("live.js");
	expect(bundle.status).toBe(200);
	expect(await bundle.text()).not.toContain(k);
	expect(await (await get("dashboard/system/fleet")).json()).toMatchObject({
		hosts: ["build", "missing"],
	});
	expect(await (await get("dashboard/system/fleet", "bob")).json()).toMatchObject({ hosts: ["other"] });
	const response = await get("dashboard/hosts");
	expect(response.status).toBe(200);
	const frames = (await response.json()) as ReturnType<typeof decode>[];
	expect(frames).toHaveLength(1);
	expect(frames[0].host).toBe("build");
	expect(frames[0].sources).toEqual(expect.arrayContaining(decode("build", golden, 60000).sources));
	expect(await (await get("dashboard/hosts", "nobody")).json()).toEqual([]);
	writeFileSync(key, "invalid");
	expect((await get("dashboard/grant?host=build")).status).toBe(503);
	expect((await get("dashboard/hosts")).status).toBe(200);
});

test("replays cannot advance observation age, replace a restart or duplicate CPU intervals", () => {
	const frame = (sample: number, epoch = "boot") =>
		decode(
			"build",
			{
				...golden,
				sample,
				capturedAt: golden.capturedAt + 50000,
				sources: [
					{
						kind: "cpu",
						id: "host",
						status: "ok",
						observation: {
							observedAt: golden.capturedAt + sample,
							reading: {
								kind: "cpu",
								cores: 2,
								userSeconds: sample,
								systemSeconds: sample,
								idleSeconds: sample * 3,
								epoch,
							},
						},
					},
				],
			},
			5000,
		);
	const first = frame(1),
		next = frame(2);
	const result = measurements([next, first], [first, next], 5000, golden.capturedAt + 50000);
	expect(result).toHaveLength(2);
	expect(result[1]).toMatchObject({ state: "Stale", c: 40, at: golden.capturedAt + 2 });
	const restart = { ...frame(1, "new"), started_at: golden.startedAt + 1 };
	const last = measurements([restart], [next], 5000, golden.capturedAt + 5).at(-1);
	expect(last?.frame).toBe(restart);
	expect(last?.c).toBeUndefined();
	expect(() => decode("other", golden, 5000)).toThrow();
});
