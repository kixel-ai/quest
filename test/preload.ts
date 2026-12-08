// Runs before each test file, as bunfig.toml's `[test] preload`: isolates the environment, gives each test
// its own state directories, and applies the CPU budget outside live runs.

import { afterAll, afterEach } from "bun:test";

// Reads no environment on load, so importing it before the variables below are set is safe.
import { endProcess, endTest } from "./teardown";

// Git reads none of the caller's own configuration, such as commit signing
// with a key or program the fixtures cannot reach; each fixture sets its identity.
// Git for Windows maps "/dev/null" to its null device but rejects os.devNull's "\\.\nul".
// An agent session's ID would log the gates tests run as that session's waits (packages/cli/src/waits.ts).
// The developer's own quest login would send reads to Kixel Quest where it serves this repository.
// An exported QUEST_FORGE=github would skip the Kixel Quest fakes the forge tests serve.
// A `quest test` task inherits QUEST_GATE_GROUP=1, which would tell the gates under test that an
// enclosing owner signals their group, so the signal tests would wait for signals that never come.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.QUEST_FORGE = "";
process.env.QUEST_GATE_GROUP = "";
// An agent host exports the real ingest and query endpoints and tokens, which would post fake runs to the live
// server; a test that wants one passes a fake local server in its own `env`.
for (const name of ["QUEST_INGEST_URL", "QUEST_INGEST_TOKEN", "QUEST_QUERY_TOKEN", "QUEST_KIXEL_URL"]) {
	delete process.env[name];
}
process.env.CLAUDE_CODE_SESSION_ID = "";
process.env.CODEX_THREAD_ID = "";
// A configured Kixel Quest query token would send reviews' writer reads to the developer's server.
process.env.QUEST_QUERY_TOKEN = "";
process.env.QUEST_INGEST_URL = "";
process.env.QUEST_CLAUDE_SESSION = "";

// Registered before test/state.ts's and test/budget.ts's hooks, which Bun runs in registration order, so a test's
// processes exit before its state directories are removed and before its CPU is sampled.
afterEach(endTest);
afterAll(endProcess);

await import("./state");
// `test/live` runs the real agent CLIs, whose turns take minutes: no CPU budget, only a hung CLI's timeout.
if (process.env.QUEST_LIVE !== "1") await import("./budget");
