import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

import { PROBE, probes } from "./shared-process";

probes();

const files = [fileURLToPath(import.meta.url), fileURLToPath(new URL("shared-process-pair.test.ts", import.meta.url))];

// Without `--parallel`, Bun runs every file in one process, where a hook a shared module registers on import binds
// only to the first file that loads it.
for (const order of [files, [...files].reverse()])
	test.skipIf(PROBE)(
		`teardown runs for each file sharing a process (${order === files ? "first" : "second"} file loaded first)`,
		() => {
			const child = spawnSync(process.execPath, ["test", ...order, "-t", "probe:"], {
				env: { ...process.env, SHARED_PROCESS_PROBE: "1" },
				encoding: "utf8",
			});
			const output = child.stdout + child.stderr;
			expect(child.status, output).toBe(0);
			expect(output).toContain("4 pass");
		},
	);
