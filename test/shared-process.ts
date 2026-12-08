// The probe tests test/shared-process.test.ts runs in one non-parallel `bun test` process over two files, in both
// orders, to check that each file's teardown runs, not only the first file's to load test/fixture.ts.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { onTestEnd, template, tempDir } from "./fixture";
import { stubEnv, stubGlobal } from "./stubs";

/** Whether this process is the probe run, not the suite. */
export const PROBE = process.env.SHARED_PROCESS_PROBE === "1";

/** One template for the whole process, as a shared fixture module such as test/land-shared.ts holds one. */
const shared = template((dir) => writeFileSync(join(dir, "built"), ""));

/** Defines the probe pair: a test that leaves state for teardown, then one checking teardown cleared it. */
export function probes(): void {
	const fetch = globalThis.fetch;
	let dir = "";
	let copy = "";
	let closed = false;

	test.skipIf(!PROBE)("probe: a test leaves a directory, stubs, and a closer", () => {
		dir = tempDir();
		copy = shared();
		onTestEnd(async () => {
			closed = true;
		});
		stubEnv("PATH", "");
		stubEnv("SHARED_PROCESS_LEAK", "1");
		stubGlobal("fetch", () => {});
	});

	test.skipIf(!PROBE)("probe: the next test starts clean", () => {
		expect(closed).toBe(true);
		expect(existsSync(dir)).toBe(false);
		expect(existsSync(copy)).toBe(false);
		expect(process.env.SHARED_PROCESS_LEAK).toBeUndefined();
		expect(globalThis.fetch).toBe(fetch);
		// An emptied PATH that leaked would hide git.
		expect(execFileSync("git", ["--version"], { encoding: "utf8" })).toStartWith("git version");
		// The shared template outlives the file that built it.
		expect(existsSync(join(shared(), "built"))).toBe(true);
	});
}
