// Runs before each test file, as bunfig.toml's `[test] preload`: isolates the environment, gives each test
// its own state directories, and applies the CPU budget outside live runs.

// Git reads none of the caller's own configuration, such as commit signing
// with a key or program the fixtures cannot reach; each fixture sets its identity.
// Git for Windows maps "/dev/null" to its null device but rejects os.devNull's "\\.\nul".
// An agent session's ID would log the gates tests run as that session's waits (packages/cli/src/waits.ts).
// The developer's own quest login would send reads to Kixel Quest where it serves this repository.
// An exported QUEST_FORGE=github would skip the Kixel Quest fakes the forge tests serve.
// A `quest run` task inherits QUEST_GATE_GROUP=1, which would tell the gates under test that an
// enclosing owner signals their group, so the signal tests would wait for signals that never come.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.QUEST_FORGE = "";
process.env.QUEST_GATE_GROUP = "";
process.env.CLAUDE_CODE_SESSION_ID = "";
process.env.CODEX_THREAD_ID = "";
// A configured Kixel Quest query token would send reviews' writer reads to the developer's server.
process.env.QUEST_QUERY_TOKEN = "";
process.env.QUEST_INGEST_URL = "";
process.env.QUEST_CLAUDE_SESSION = "";

export {};
await import("./state");
// `test/live` runs the real agent CLIs, whose turns take minutes: no CPU budget, only a hung CLI's timeout.
if (process.env.QUEST_LIVE !== "1") await import("./budget");
