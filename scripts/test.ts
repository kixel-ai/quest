// Runs the test suite as `bun run test`, forwarding its arguments to `bun test`, such as
// `--changed=origin/main`, `-t <name>`, or file paths. Bun's own `--parallel` runs each file in a
// worker process, one test at a time, so test/budget.ts's per-process CPU stays exact.
//
// Bun has no global setup, so this runner marks the run and sweeps what tests leak: the scopes of
// test/scopes.ts, the land fixers of test/fixers.ts, and the temporary directories of test/temp.ts, including when
// it is signalled.
//
// `test/live` runs the real agent CLIs on the user's logins, so it runs only with QUEST_LIVE=1, and alone
// (`just review-sandbox`). A reviewer turn takes minutes; its timeout only bounds a hung CLI.

import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";

import fixers from "../test/fixers";
import scopes from "../test/scopes";
import temp from "../test/temp";

const live = process.env.QUEST_LIVE === "1";

const given = process.argv.slice(2);

// A live run selects only the live file: Bun treats each positional argument as one more path to run, which would
// add unit tests to a run on the user's logins. Only a name filter can narrow it.
const filter =
	(given.length === 2 && ["-t", "--test-name-pattern"].includes(given[0])) ||
	(given.length === 1 && given[0].startsWith("--test-name-pattern="));
if (live && given.length > 0 && !filter)
	throw new Error("a live run takes only `-t <name>`, such as `just review-sandbox -t codex`");

const args = live
	? ["--timeout", String(30 * 60_000), "test/live/", ...given]
	: [
			// Bun defaults to one worker per CPU. On Windows, where each process start is slow and contended, ten
			// workers finish the suite as fast as twenty on a 20-CPU host (its slowest file, test/start.test.ts,
			// bounds the run past about nine) with a tenth less CPU, a quarter less memory, and half the concurrent
			// process starts, which concurrent suites otherwise exhaust. A later `--parallel=<n>` argument overrides it.
			process.platform === "win32" ? `--parallel=${Math.min(10, availableParallelism())}` : "--parallel",
			// A test's CPU budget (test/budget.ts) bounds how slow it may be; this wall-clock
			// limit only catches a test awaiting what never comes, so a loaded host never reaches it.
			"--timeout",
			String(5 * 60_000),
			"--path-ignore-patterns",
			"{test/live,packages/cache,packages/web,packages/server}/**",
			...given,
		];

const teardowns = [...(live ? [] : [await scopes(), fixers()]), temp()];
let code = 1;
try {
	const child = spawn(process.execPath, ["test", ...args], { stdio: "inherit" });
	code = await new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		// A signalled child has no code: fail the run.
		child.once("close", (status) => resolve(status ?? 1));
	});
} finally {
	// One teardown that fails must not skip the rest.
	const failed: unknown[] = [];
	for (const teardown of teardowns)
		try {
			await teardown?.();
		} catch (error) {
			failed.push(error);
		}
	if (failed.length) throw new AggregateError(failed, `${failed.length} test teardowns failed`);
}
process.exit(code);
