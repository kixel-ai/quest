import { expect, test } from "bun:test";
import { parseHostSnapshot, resourceLimit } from "../src/host";
import golden from "./host.json";

test("decode the published trace and reject invalid identities, epochs, values, labels and coverage", () => {
	expect(parseHostSnapshot(golden, "hosts/build")).toEqual(golden);
	expect(() => parseHostSnapshot(golden, "hosts/other")).toThrow();
	const [cpu, cache] = golden.sources;
	const observation = cpu.observation!;
	for (const patch of [{ epoch: null }, { userSeconds: -1 }, { cores: 0 }, { kind: "cache" }, { user: "secret" }]) {
		const reading = { ...observation.reading, ...patch };
		expect(() =>
			parseHostSnapshot({ ...golden, sources: [{ ...cpu, observation: { ...observation, reading } }] }),
		).toThrow();
	}
	for (const patch of [
		{ version: 2 },
		{ scope: "hosts/**" },
		{ sample: 1.5 },
		{ capturedAt: golden.startedAt },
		{ sources: [cpu, cpu] },
		{ sources: [{ ...cache, status: "unavailable" }] },
		{ sources: Array.from({ length: resourceLimit + 1 }, (_, i) => ({ ...cpu, id: String(i) })) },
	]) {
		expect(() => parseHostSnapshot({ ...golden, ...patch })).toThrow();
	}
});
