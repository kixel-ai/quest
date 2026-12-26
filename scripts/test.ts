// Runs the test suite as `bun run test`, forwarding its arguments to `bun test`, such as
// `--changed=origin/main`, `-t <name>`, or file paths. Bun's own `--parallel` runs each file in a
// worker process, one test at a time, so packages/test-support's per-process CPU stays exact.
//
// Bun has no global setup, so this runner marks the run and sweeps what tests leak: the scopes of
// packages/cli/test/scopes.ts and the temporary directories of packages/test-support, including when
// it is signalled.
//
// `test/live` runs the real agent CLIs on the user's logins, so it runs only with QUEST_LIVE=1, and alone
// (`just review-sandbox`). A reviewer turn takes minutes; its timeout only bounds a hung CLI. Unfiltered, it runs each
// expected CLI's tests (packages/cli/test/sandbox.ts) in their own `bun test`, failing a CLI whose `--version` fails rather than
// skipping it, and ends with each CLI's version and status, so a host timer's alert names the release that broke.

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";

import { expectedClis, SANDBOX_CLIS_VAR, sandbox, summary } from "../packages/cli/test/sandbox";
import scopes from "../packages/cli/test/scopes";
import temp from "../packages/test-support/src/temp";

const live = process.env.QUEST_LIVE === "1";

const given = process.argv.slice(2);

// A live run selects only the live file: Bun treats each positional argument as one more path to run, which would
// add unit tests to a run on the user's logins. Only a name filter can narrow it.
const filter =
	(given.length === 2 && ["-t", "--test-name-pattern"].includes(given[0])) ||
	(given.length === 1 && given[0].startsWith("--test-name-pattern="));
if (live && given.length > 0 && !filter)
	throw new Error("a live run takes only `-t <name>`, such as `just review-sandbox -t codex`");

// `quest-land` ships only for Linux and macOS (nix/mk-flake.nix), and its many git processes start slowly on Windows.
const windows = process.platform === "win32";
const ignored = [
	"test/live",
	"packages/cache",
	// The server's suites need ClickHouse, except the one checking that its migrations load on every host.
	...readdirSync("packages/server/test")
		.filter((name) => name !== "server-migrations.test.ts")
		.map((name) => `packages/server/test/${name}`),
	"packages/protocol",
	"scripts",
	"tests",
	...(windows ? ["packages/land"] : []),
];

/** The worker count `quest test` gives each of its tasks, sharing the CPUs among those running, or undefined outside one. */
const budget = process.env.QUEST_WORKERS ? Number(process.env.QUEST_WORKERS) : undefined;

const LIVE = ["--timeout", String(30 * 60_000), "test/live/"];
const UNIT = [
	// One worker per CPU by default, or what `quest test` gives this suite. On Windows, where process starts are slow and contended, ten workers
	// finish as fast as more with half the concurrent spawns (measured in kixel-ai/quest#1771); a later
	// `--parallel=<n>` argument overrides it.
	`--parallel=${Math.min(windows ? 10 : Infinity, budget ?? availableParallelism())}`,
	// A test's CPU budget (packages/test-support/src/budget.ts) bounds how slow it may be; this wall-clock
	// limit only catches a test awaiting what never comes, so a loaded host never reaches it.
	"--timeout",
	String(5 * 60_000),
	"--path-ignore-patterns",
	`{${ignored.join(",")}}/**`,
	...given,
];

/** Run `bun test` with `args`, resolving its exit code. */
const bunTest = (args: string[]) => {
	const child = spawn(process.execPath, ["test", ...args], { stdio: "inherit" });
	return new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		// A signalled child has no code: fail the run.
		child.once("close", (status) => resolve(status ?? 1));
	});
};

/** Each expected CLI's live tests in turn, then the summary, failing unless every CLI passed. */
async function liveRun(): Promise<number> {
	const outcomes = await sandbox(expectedClis(process.env[SANDBOX_CLIS_VAR]), (cli) =>
		// Bun names each test after its describe blocks, which start with the CLI's name.
		bunTest([...LIVE, "-t", `^${cli} `]),
	);
	console.log(`\n${summary(outcomes)}`);
	return outcomes.every((outcome) => outcome.status === "pass") ? 0 : 1;
}

const teardowns = [...(live ? [] : [await scopes()]), temp()];
// One failure must not skip the teardowns after it, nor hide another.
const failed: unknown[] = [];
let code = 1;
try {
	code = !live ? await bunTest(UNIT) : filter ? await bunTest([...LIVE, ...given]) : await liveRun();
} catch (error) {
	failed.push(error);
}
for (const teardown of teardowns)
	try {
		await teardown?.();
	} catch (error) {
		failed.push(error);
	}
if (failed.length) throw new AggregateError(failed, "the test run or its teardowns failed");
process.exit(code);
