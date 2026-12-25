import { expect, spyOn, test } from "bun:test";
import { recovery, redeliver } from "../src/redelivery";

const AT = "2026-12-08T15:00:00Z";

test("redeliver preserves exact 64-bit delivery IDs larger than MAX_SAFE_INTEGER", async () => {
	// Number(3858475133760979457) rounds to 3858475133760979500 in IEEE-754 double precision.
	const unsafeId = "3858475133760979457";
	expect(String(Number(unsafeId))).not.toBe(unsafeId);

	const calls: string[] = [];
	const body =
		`[{"guid":"recovered","id":3858475133760979999,"status":"OK","delivered_at":"${AT}"},` +
		`{"guid":"broken","id":${unsafeId},"status":"Failed","delivered_at":"${AT}"}]`;
	const sweep = await redeliver(async (path, method) => {
		calls.push(`${method} ${path}`);
		if (method === "POST") return new Response(null, { status: 202 });
		return new Response(body, { headers: { "content-type": "application/json" } });
	}, 0);

	expect(calls).toEqual(["GET /app/hook/deliveries?per_page=100", `POST /app/hook/deliveries/${unsafeId}/attempts`]);
	expect(sweep).toEqual({ failed: new Map([["broken", Date.parse(AT)]]), succeeded: ["recovered"], refused: [] });
});

test("redeliver rejects non-integer, string, zero, and negative delivery IDs", async () => {
	for (const rawId of ['"3858475133760979457"', "1.5", "0", "-4", "1e20", "null"]) {
		const body = `[{"guid":"broken","id":${rawId},"status":"Failed","delivered_at":"${AT}"}]`;
		await expect(
			redeliver(async () => new Response(body, { headers: { "content-type": "application/json" } }), 0),
		).rejects.toThrow("invalid delivery id");
	}
});

test("start follows up an unresolved or failed sweep in 30 s, doubling to hourly while it lasts", async () => {
	let clock = Date.parse(AT);
	let id = 1;
	let listing = 200;
	let retried = "OK";
	const attempts: { guid: string; id: number; status: string; delivered_at: string }[] = [];
	const deliver = (guid: string, status: string) =>
		attempts.unshift({ guid, id: id++, status, delivered_at: new Date(clock).toISOString() });
	const sweeps = recovery(
		async (path, method) => {
			if (method === "GET") return listing === 200 ? Response.json(attempts) : new Response(null, { status: listing });
			const retry = attempts.find((attempt) => path === `/app/hook/deliveries/${attempt.id}/attempts`);
			if (!retry) throw new Error(`unknown delivery ${path}`);
			deliver(retry.guid, retried);
			return new Response(null, { status: 202 });
		},
		() => clock,
	);

	const timers = spyOn(globalThis, "setTimeout");
	let sweep = sweeps.start;
	/** Run the next `count` sweeps, returning the seconds waited after each. */
	const waits = async (count: number) => {
		const seconds: number[] = [];
		while (seconds.length < count) {
			const armed = Promise.withResolvers<{ run: () => void; ms: number }>();
			timers.mockImplementation(((run: () => void, ms: number) =>
				armed.resolve({ run, ms })) as unknown as typeof setTimeout);
			sweep();
			const { run, ms } = await armed.promise;
			sweep = () => {
				clock += ms;
				run();
			};
			seconds.push(ms / 1000);
		}
		return seconds;
	};
	try {
		// A restart dropped one delivery and its retry succeeds: the follow-up confirms it.
		deliver("dropped", "Invalid HTTP Response: 502");
		expect(await waits(2)).toEqual([30, 3600]);
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: [] });

		// One the server always rejects backs off, however long it lasts.
		retried = "Invalid HTTP Response: 500";
		deliver("rejected", retried);
		expect(await waits(9)).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: ["rejected"] });

		// Once it succeeds, another failure starts over.
		deliver("rejected", "OK");
		expect(await waits(1)).toEqual([3600]);
		retried = "OK";
		deliver("later", "Invalid HTTP Response: 502");
		expect(await waits(2)).toEqual([30, 3600]);

		// So does a listing GitHub fails.
		listing = 502;
		expect(await waits(3)).toEqual([30, 60, 120]);
		expect(sweeps.state()).toMatchObject({ status: "error", failures: 3 });
		listing = 200;
		expect(await waits(1)).toEqual([3600]);
	} finally {
		timers.mockRestore();
	}
});

test("a delivery failing past GitHub's three-day window expires for good, though its last retry's failure is listed later", async () => {
	const HOUR = 3_600_000;
	let clock = Date.parse(AT);
	let retries = 0;
	let attempts = [{ guid: "lost", id: 1, status: "Failed", delivered_at: AT }];
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const sweeps = recovery(
		async (_, method) => {
			if (method === "GET") return Response.json(attempts);
			retries++;
			return new Response(null, { status: 202 });
		},
		() => clock,
	);
	const fail = (id: number) => {
		attempts = [{ guid: "lost", id, status: "Failed", delivered_at: new Date(clock).toISOString() }];
	};
	try {
		await sweeps.sweep();
		clock += 71 * HOUR;
		fail(2);
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ unresolved: ["lost"], expiredCount: 0 });
		expect(retries).toBe(2);

		clock += HOUR;
		fail(3);
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: [], expiredCount: 1 });
		// The retry of the sweep before last lands, and fails, only now.
		clock += HOUR;
		fail(4);
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: [], expiredCount: 1 });
		expect(retries).toBe(2);

		// Nothing can list it any more, so it is forgotten.
		attempts = [];
		clock += 72 * HOUR;
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: [], expiredCount: 0 });
	} finally {
		errors.mockRestore();
	}
});

test("a restart does not revive a delivery whose original attempt GitHub no longer lists", async () => {
	const clock = Date.parse(AT);
	const attempts = [
		{ guid: "lost", id: 3, status: "Failed", redelivery: true, delivered_at: AT },
		{ guid: "recent", id: 2, status: "Failed", redelivery: true, delivered_at: AT },
		{ guid: "recent", id: 1, status: "Failed", redelivery: false, delivered_at: AT },
	];
	const retried: string[] = [];
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const sweeps = recovery(
		async (path, method) => {
			if (method === "GET") return Response.json(attempts);
			retried.push(path);
			return new Response(null, { status: 202 });
		},
		() => clock,
	);
	try {
		await sweeps.sweep();
		expect(sweeps.state()).toMatchObject({ status: "ok", unresolved: ["recent"], expiredCount: 1 });
		expect(retried).toEqual(["/app/hook/deliveries/2/attempts"]);
	} finally {
		errors.mockRestore();
	}
});
