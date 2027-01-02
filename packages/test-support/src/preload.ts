// Runs before each test file, as bunfig.toml's `[test] preload`: isolates the environment, gives each test
// its own state directories, and applies the CPU budget outside live runs.

import { afterAll, afterEach } from "bun:test";

// Reads no environment on load, so importing it before the variables below are set is safe.
import { endProcess, endTest } from "./teardown";

// Git reads none of the caller's own configuration, such as commit signing
// with a key or program the fixtures cannot reach; each fixture sets its identity.
// Git for Windows maps "/dev/null" to its null device but rejects os.devNull's "\\.\nul".
// An agent session's ID would log the gates tests run as that session's waits (packages/cli/src/pr/waits.ts).
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
// An agent host exports the real ingest and query endpoints and tokens, which would post fake runs to the live
// server; a test that wants one passes a fake local server in its own `env`.
for (const name of [
	"QUEST_INGEST_URL",
	"QUEST_INGEST_TOKEN",
	"QUEST_QUERY_TOKEN",
	"QUEST_GITHUB_READ_TOKEN",
	"QUEST_GITHUB_VIEWER",
	"QUEST_GITHUB_APP_ID",
	"QUEST_GITHUB_APP_KEY",
]) {
	delete process.env[name];
}
// `quest test` names the package it runs, which the gates and runs under test would record as their own unit.
delete process.env.QUEST_UNITS;
delete process.env.QUEST_BUN_FILTERS;
// The queue build sets the commit its own `quest test` diffs against, which no fixture repository has, and
// `quest test` marks its tasks as that build's.
delete process.env.QUEST_LAND_BASE;
delete process.env.QUEST_GATE_CONTEXT;
// The gate around the suite holds a lease in the host's ledger, which no test's own has: one that runs a gate starts it
// inside a lease of its own (admittedEnv in packages/cli/test/gate-shared.ts), so it never waits on the host's others.
delete process.env.QUEST_GATE_LEASE;
delete process.env.QUEST_GATE_CPUS;
delete process.env.QUEST_GATE_COMMAND;
delete process.env.QUEST_GATE_ADMIT_LEASE;
delete process.env.QUEST_GATE_BOUNDED;
process.env.CLAUDE_CODE_SESSION_ID = "";
process.env.CODEX_THREAD_ID = "";
process.env.ANTIGRAVITY_CONVERSATION_ID = "";

// Registered before state.ts's and budget.ts's hooks, which Bun runs in registration order, so a test's
// processes exit before its state directories are removed and before its CPU is sampled.
afterEach(endTest);
afterAll(endProcess);

await import("./state");
// `test/live` runs the real agent CLIs, whose turns take minutes: no CPU budget, only a hung CLI's timeout.
if (process.env.QUEST_LIVE !== "1") {
	const { installCpuBudget } = await import("./budget");
	installCpuBudget();
}
