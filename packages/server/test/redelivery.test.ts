import { expect, test } from "bun:test";
import { redeliver } from "../src/redelivery";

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
	expect(sweep).toEqual({ failed: ["broken"], succeeded: ["recovered"], refused: [] });
});

test("redeliver rejects non-integer, string, zero, and negative delivery IDs", async () => {
	for (const rawId of ['"3858475133760979457"', "1.5", "0", "-4", "1e20", "null"]) {
		const body = `[{"guid":"broken","id":${rawId},"status":"Failed","delivered_at":"${AT}"}]`;
		await expect(
			redeliver(async () => new Response(body, { headers: { "content-type": "application/json" } }), 0),
		).rejects.toThrow("invalid delivery id");
	}
});
