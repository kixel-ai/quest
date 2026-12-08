import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, test } from "bun:test";

const NAMES = ["QUEST_INGEST_URL", "QUEST_INGEST_TOKEN", "QUEST_QUERY_TOKEN", "QUEST_KIXEL_URL"];
const PROBE = process.env.PRELOAD_ENV_PROBE === "1";

// The probe runs only in the child below: a fresh `bun test` with a host's variables exported loads bunfig.toml's
// preload first, as it does on an agent host.
test.skipIf(!PROBE)("probe: host ingest and query variables are gone", () => {
	for (const name of NAMES) expect(process.env[name], name).toBeUndefined();
});

test.skipIf(PROBE)("the test preload strips host ingest and query variables", () => {
	const host = Object.fromEntries(NAMES.map((name) => [name, "https://host.invalid"]));
	const child = spawnSync(process.execPath, ["test", fileURLToPath(import.meta.url), "-t", "probe:"], {
		env: { ...process.env, ...host, PRELOAD_ENV_PROBE: "1" },
		encoding: "utf8",
	});
	const output = child.stdout + child.stderr;
	expect(child.status, output).toBe(0);
	expect(output).toContain("1 pass");
});
