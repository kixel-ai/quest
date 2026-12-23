import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import golden from "@kixel-ai/quest-protocol/test/host.json";
import { endpoint } from "@kixel-ai/quest-test-support/host-relay";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { Snapshot } from "@moq/json";
import { Clock, Origin, Path, Time } from "@moq/net";
import { recorder } from "../src/host-history";
import { historyConfig, recordHosts, subscriptionGrant } from "../src/host-subscription";

function grant(path: string, patch: Record<string, unknown> = {}) {
	const payload = Buffer.from(
		JSON.stringify({
			root: "project",
			subscribe: [golden.scope],
			exp: Math.floor(Date.now() / 1000) + 300,
			...patch,
		}),
	).toString("base64url");
	writeFileSync(path, `e30.${payload}.test`, { mode: 0o600 });
}

test("the recorder never dials with an expired, writable or overbroad grant", () => {
	const config = historyConfig({
		relay: "https://example.org/project",
		grant: join(tempDir(), "jwt"),
		hosts: ["build"],
	});
	for (const patch of [
		{ exp: 1 },
		{ root: "other" },
		{ publish: [] },
		{ put: [""] },
		{ get: [""] },
		{ subscribe: ["hosts"] },
		{ subscribe: [golden.scope, "hosts/other"] },
	]) {
		grant(config.grant, patch);
		expect(() => subscriptionGrant(config)).toThrow();
	}
	for (const path of [golden.scope, `${golden.scope}/**`]) {
		grant(config.grant, { subscribe: [path] });
		expect(subscriptionGrant(config).hosts).toEqual(["build"]);
	}
});

test("Bun receives the latest authorized snapshot, reconnects on rotation and closes a quiet reader", async () => {
	const origin = new Origin.Producer();
	const route = origin.route(Path.from(golden.scope));
	const track = route.broadcast.createTrack("snapshot", {
		timescale: Time.Timescale.MILLI,
		maxAge: Clock.Duration.ZERO,
	});
	if (!track) throw new Error("missing track");
	const producer = new Snapshot.Producer({ track, deltas: false });
	producer.update(golden, Time.Timestamp.fromMillis(golden.capturedAt));
	const server = endpoint(() => new Response(), origin.consume());
	const file = join(tempDir(), "jwt");
	grant(file, { jti: "one" });
	const inserted = Promise.withResolvers<string>();
	const db = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			inserted.resolve(await request.text());
			return new Response();
		},
	});
	const stop = new AbortController();
	const running = recordHosts(
		{ url: db.url.href, user: "default", password: "" },
		JSON.stringify({
			relay: server.relay,
			grant: file,
			hosts: ["build", "missing"],
		}),
		stop.signal,
	);
	try {
		const first = await server.accept();
		expect(await inserted.promise).toContain("INSERT INTO host_snapshots");
		grant(file, { jti: "two" });
		await first.session.closed;
		const second = await server.accept();
		stop.abort();
		await second.session.closed;
	} finally {
		stop.abort();
		await running;
		producer.close();
		origin.close();
		await db.stop(true);
	}
});

test("shutdown retries the newest pending sample per host after a stalled batch fails", async () => {
	const started = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<Response>();
	const writes: string[] = [];
	const db = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			writes.push(await request.text());
			if (writes.length > 1) return new Response();
			started.resolve();
			return fail.promise;
		},
	});
	try {
		const history = recorder({ url: db.url.href, user: "default", password: "" }, ["build", "other"], 60000);
		history.observe("build", golden);
		await started.promise;
		history.observe("other", { ...golden, scope: "hosts/other" });
		for (let sample = 4; sample <= 10; sample++)
			history.observe("build", { ...golden, sample }, Date.now() + sample * 60000);
		fail.resolve(new Response(null, { status: 503 }));
		await history.close();
		expect(writes).toHaveLength(2);
		expect(
			writes[1]
				?.split("\n")
				.slice(1)
				.map((line) => JSON.parse(line).sample),
		).toEqual([3, 3, 3, 10, 10, 10]);
	} finally {
		await db.stop(true);
	}
});
