// What caching saved: Nix's substitution tally and the pass's opted-in resources on the wire.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import { parseTaskResult } from "../packages/core/src/core";
import { nixLog, substituterName } from "../packages/cli/src/nix-log";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)), "utf8");

test("a real Nix log tallies its download by substituter and prints what Nix would have", () => {
	const log = nixLog([]);
	const text = log.read(`shell hook says hi\n${fixture("nix-substitute.jsonl")}`);
	// The download's last progress, not the NAR's unpacked size, from a LAN peer.
	expect(log.summary()).toEqual({ substituters: { peer: { paths: 1, downloadBytes: 100689 } }, builds: 0 });
	expect(text.split("\n").slice(0, 4)).toEqual([
		"shell hook says hi",
		"these 5 paths will be fetched (36.5 MiB download, 36.7 MiB unpacked):",
		"  /nix/store/754mnxiiif3q5jm5qvczm0a0d50bp9zf-glibc-2.44-57",
		"copying path '/nix/store/5yk9i4x442q0gi3xhjwlkmzq30m8dxmr-xgcc-16.2.0-libgcc' from 'http://192.0.2.1:5000'",
	]);
	// A second run adds to the tally, its ids its own.
	const event = (value: object) => `@nix ${JSON.stringify(value)}`;
	log.read(
		[
			event({
				action: "start",
				id: 7,
				parent: 0,
				type: 108,
				level: 0,
				fields: ["/nix/store/x", "https://cache.nixos.org"],
			}),
			event({ action: "start", id: 8, parent: 7, type: 100, level: 3, fields: [] }),
			event({ action: "start", id: 9, parent: 8, type: 101, level: 4, fields: [] }),
			event({ action: "result", id: 9, type: 105, fields: [50, 50, 0, 0] }),
			// A narinfo query's download serves no substitution.
			event({ action: "start", id: 10, parent: 0, type: 101, level: 4, fields: [] }),
			event({ action: "result", id: 10, type: 105, fields: [9, 9, 0, 0] }),
			event({
				action: "start",
				id: 11,
				parent: 0,
				type: 105,
				level: 3,
				text: "building '/nix/store/y.drv'",
				fields: [],
			}),
			"@nix {not json",
		].join("\n"),
	);
	expect(log.summary()).toEqual({
		substituters: { peer: { paths: 1, downloadBytes: 100689 }, "cache.nixos.org": { paths: 1, downloadBytes: 50 } },
		builds: 1,
	});
});

test("input that cannot be a Nix event passes through", () => {
	const log = nixLog([]);
	const lines = ["@nix null", "@nix 3", '@nix "text"', "@nix true", "@nix {", "@nix "];
	expect(log.read(lines.join("\n"))).toBe(lines.join("\n"));
	expect(log.summary()).toEqual({ substituters: {}, builds: 0 });
});

test("a substituter keeps its host name only when it is a public cache", () => {
	const named = ["https://nix.example.com/", "https://10.0.0.5"];
	expect(substituterName("https://cache.nixos.org", named)).toBe("cache.nixos.org");
	expect(substituterName("https://nix.kixel.quest/", named)).toBe("nix.kixel.quest");
	expect(substituterName("https://nix.example.com?priority=30", named)).toBe("nix.example.com");
	for (const peer of [
		"https://other.example.com",
		"https://10.0.0.5",
		"http://[fd00::1]:5000",
		"http://builder:5000",
		"https://cache.tail1234.ts.net",
		"https://box.local",
		"ssh-ng://cache.nixos.org",
		"s3://bucket",
		"daemon",
	])
		expect(substituterName(peer, named), peer).toBe("peer");
});

test("a pass carries its producer's resources only as an exact, opted-in block", () => {
	const pass = { task: "test", crate: null, seconds: 2, reports: [] };
	expect(parseTaskResult(pass)).toEqual(pass);
	expect(parseTaskResult(pass)).not.toHaveProperty("resources");
	const resources = { provenance: "remote", cpuMs: 10, peakMemBytes: null, ioReadBytes: 0, ioWriteBytes: 5 };
	expect(parseTaskResult({ ...pass, resources })).toEqual({ ...pass, resources });
	for (const bad of [
		{ ...resources, provenance: "elsewhere" },
		{ ...resources, cpuMs: -1 },
		{ ...resources, wallMs: 1 },
		{ provenance: "local", cpuMs: 1 },
		null,
	])
		expect(() => parseTaskResult({ ...pass, resources: bad }), JSON.stringify(bad)).toThrow(/resources/);
});

test("internal JSON keeps Nix build diagnostics", () => {
	const line = nixLog([]).stream();
	for (const type of [101, 107])
		expect(line(`@nix ${JSON.stringify({ action: "result", id: 1, type, fields: ["compiler error"] })}`)).toBe(
			"compiler error",
		);
});
